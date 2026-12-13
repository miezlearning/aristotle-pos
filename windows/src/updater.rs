use std::ffi::{c_void, OsStr};
use std::fs::{self, File};
use std::io::Write;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::ptr::{null, null_mut};
use std::time::{Duration, Instant};
use serde::{Deserialize, Serialize};
use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, STILL_ACTIVE};
use windows_sys::Win32::Networking::WinHttp::{
    WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest,
    WinHttpQueryDataAvailable, WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse,
    WinHttpSendRequest, WinHttpSetOption, WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
    WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, WINHTTP_FLAG_SECURE, WINHTTP_OPTION_REDIRECT_POLICY,
    WINHTTP_OPTION_REDIRECT_POLICY_NEVER, WINHTTP_QUERY_CONTENT_LENGTH,
    WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_LOCATION, WINHTTP_QUERY_STATUS_CODE,
};
use windows_sys::Win32::Security::Cryptography::{
    BCryptCloseAlgorithmProvider, BCryptCreateHash, BCryptDestroyHash, BCryptFinishHash,
    BCryptHashData, BCryptOpenAlgorithmProvider, BCRYPT_ALG_HANDLE, BCRYPT_HASH_HANDLE,
    BCRYPT_SHA256_ALGORITHM,
};
use windows_sys::Win32::System::Threading::{
    GetExitCodeProcess, OpenProcess, WaitForSingleObject, INFINITE, PROCESS_SYNCHRONIZE,
};
use windows_sys::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW};
use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

const TRUSTED_UPDATE_HOST: &str = "github.com";
const TRUSTED_UPDATE_PATH_PREFIX: &str = "/miezlearning/aristotle-pos/releases/download/";
const TRUSTED_REDIRECT_HOSTS: &[&str] = &[
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "github-releases.githubusercontent.com",
];

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PendingUpdateMeta {
    pub version_code: i32,
    pub file_path: String,
    pub mode: String,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct CachedUpdateState {
    pub has_downloaded_update: bool,
    pub downloaded_update_version: i32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ParsedHttpsUrl {
    host: String,
    port: u16,
    path_and_query: String,
}

fn to_wide_null(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

pub fn detect_install_mode_for_path(exe_path: &Path, has_inno_uninstaller: bool) -> &'static str {
    if has_inno_uninstaller {
        return "setup";
    }
    let lower = exe_path.to_string_lossy().to_ascii_lowercase();
    if lower.contains("\\program files\\") || lower.contains("\\program files (x86)\\") {
        return "msi";
    }
    "portable"
}

pub fn detect_install_mode() -> &'static str {
    if let Ok(exe) = std::env::current_exe() {
        let has_unins = exe
            .parent()
            .map(|dir| dir.join("unins000.exe").is_file())
            .unwrap_or(false);
        return detect_install_mode_for_path(&exe, has_unins);
    }
    "portable"
}

fn meta_file_path(updates_dir: &Path) -> PathBuf {
    updates_dir.join("pending_meta.json")
}

pub fn get_cached_update_state(updates_dir: &Path, current_version_code: i32) -> CachedUpdateState {
    let meta_path = meta_file_path(updates_dir);
    let Ok(raw) = fs::read_to_string(&meta_path) else {
        return CachedUpdateState::default();
    };
    let Ok(meta) = serde_json::from_str::<PendingUpdateMeta>(&raw) else {
        return CachedUpdateState::default();
    };
    if meta.version_code > current_version_code && Path::new(&meta.file_path).is_file() {
        CachedUpdateState {
            has_downloaded_update: true,
            downloaded_update_version: meta.version_code,
        }
    } else {
        CachedUpdateState::default()
    }
}

pub fn cleanup_old_updates(updates_dir: &Path, current_version_code: i32) {
    let _ = fs::remove_file(updates_dir.join("updater-helper.exe"));
    let _ = fs::remove_file(updates_dir.join("pending.tmp"));

    let meta_path = meta_file_path(updates_dir);
    if let Ok(raw) = fs::read_to_string(&meta_path) {
        if let Ok(meta) = serde_json::from_str::<PendingUpdateMeta>(&raw) {
            if meta.version_code <= current_version_code {
                let _ = fs::remove_file(&meta.file_path);
                let _ = fs::remove_file(&meta_path);
            }
        } else {
            let _ = fs::remove_file(&meta_path);
        }
    }
}

fn parse_https_url(raw: &str) -> Result<ParsedHttpsUrl, String> {
    let trimmed = raw.trim();
    let rest = trimmed
        .strip_prefix("https://")
        .or_else(|| {
            if trimmed.len() >= 8 && trimmed[..8].eq_ignore_ascii_case("https://") {
                Some(&trimmed[8..])
            } else {
                None
            }
        })
        .ok_or_else(|| "URL pembaruan harus memakai HTTPS.".to_string())?;

    let (authority, path_raw) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };

    if authority.is_empty() || authority.contains('@') {
        return Err("Host URL pembaruan tidak valid.".to_string());
    }

    let (host, port) = match authority.rfind(':') {
        Some(colon) => {
            let h = &authority[..colon];
            let p_str = &authority[colon + 1..];
            let p: u16 = p_str
                .parse()
                .map_err(|_| "Port URL pembaruan tidak valid.".to_string())?;
            (h.to_ascii_lowercase(), p)
        }
        None => (authority.to_ascii_lowercase(), 443),
    };

    if host.is_empty() {
        return Err("Host URL pembaruan kosong.".to_string());
    }

    Ok(ParsedHttpsUrl {
        host,
        port,
        path_and_query: if path_raw.is_empty() {
            "/".to_string()
        } else {
            path_raw.to_string()
        },
    })
}

fn is_trusted_redirect_host(host: &str) -> bool {
    TRUSTED_REDIRECT_HOSTS
        .iter()
        .any(|allowed| allowed.eq_ignore_ascii_case(host.trim()))
}

fn validate_initial_update_url(url: &str) -> Result<ParsedHttpsUrl, String> {
    let parsed = parse_https_url(url)?;
    if !parsed.host.eq_ignore_ascii_case(TRUSTED_UPDATE_HOST) {
        return Err("Sumber pembaruan bukan host rilis resmi.".to_string());
    }
    let path_only = parsed
        .path_and_query
        .split('?')
        .next()
        .unwrap_or(&parsed.path_and_query);
    if !path_only.starts_with(TRUSTED_UPDATE_PATH_PREFIX) {
        return Err("Lokasi paket pembaruan bukan rilis resmi aplikasi.".to_string());
    }
    let lower_path = path_only.to_ascii_lowercase();
    if !lower_path.ends_with(".msi") && !lower_path.ends_with(".exe") {
        return Err("Format paket pembaruan Windows harus .msi atau .exe.".to_string());
    }
    Ok(parsed)
}

fn parse_sha256_sidecar(raw: &str) -> Option<String> {
    let token = raw.split_whitespace().next()?.trim();
    if token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(token.to_ascii_lowercase())
    } else {
        None
    }
}

struct BCryptSha256 {
    alg: BCRYPT_ALG_HANDLE,
    hash: BCRYPT_HASH_HANDLE,
}

impl BCryptSha256 {
    fn new() -> Result<Self, String> {
        unsafe {
            let mut alg: BCRYPT_ALG_HANDLE = null_mut();
            let st = BCryptOpenAlgorithmProvider(&mut alg, BCRYPT_SHA256_ALGORITHM, null(), 0);
            if st < 0 || alg.is_null() {
                return Err(format!("Gagal membuka provider SHA-256 (0x{:08X}).", st as u32));
            }
            let mut hash: BCRYPT_HASH_HANDLE = null_mut();
            let st_hash = BCryptCreateHash(alg, &mut hash, null_mut(), 0, null(), 0, 0);
            if st_hash < 0 || hash.is_null() {
                BCryptCloseAlgorithmProvider(alg, 0);
                return Err(format!(
                    "Gagal membuat hash SHA-256 (0x{:08X}).",
                    st_hash as u32
                ));
            }
            Ok(Self { alg, hash })
        }
    }

    fn update(&mut self, data: &[u8]) -> Result<(), String> {
        if data.is_empty() {
            return Ok(());
        }
        unsafe {
            let st = BCryptHashData(self.hash, data.as_ptr(), data.len() as u32, 0);
            if st < 0 {
                return Err(format!("Gagal menghitung hash data (0x{:08X}).", st as u32));
            }
            Ok(())
        }
    }

    fn finish(mut self) -> Result<String, String> {
        let mut digest = [0u8; 32];
        unsafe {
            let st = BCryptFinishHash(self.hash, digest.as_mut_ptr(), digest.len() as u32, 0);
            if !self.hash.is_null() {
                BCryptDestroyHash(self.hash);
                self.hash = null_mut();
            }
            if !self.alg.is_null() {
                BCryptCloseAlgorithmProvider(self.alg, 0);
                self.alg = null_mut();
            }
            if st < 0 {
                return Err(format!("Gagal menyelesaikan hash SHA-256 (0x{:08X}).", st as u32));
            }
        }
        let mut hex = String::with_capacity(64);
        for b in digest {
            hex.push_str(&format!("{b:02x}"));
        }
        Ok(hex)
    }
}

impl Drop for BCryptSha256 {
    fn drop(&mut self) {
        unsafe {
            if !self.hash.is_null() {
                BCryptDestroyHash(self.hash);
                self.hash = null_mut();
            }
            if !self.alg.is_null() {
                BCryptCloseAlgorithmProvider(self.alg, 0);
                self.alg = null_mut();
            }
        }
    }
}

struct WinHttpHandle(*mut c_void);

impl Drop for WinHttpHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                WinHttpCloseHandle(self.0);
            }
            self.0 = null_mut();
        }
    }
}

struct OpenHttpStream {
    _session: WinHttpHandle,
    _connect: WinHttpHandle,
    request: WinHttpHandle,
    content_length: u64,
}

unsafe fn query_header_wide_string(request: *mut c_void, info_level: u32) -> Option<String> {
    let mut byte_len: u32 = 0;
    WinHttpQueryHeaders(request, info_level, null(), null_mut(), &mut byte_len, null_mut());
    if byte_len == 0 || byte_len > 32768 {
        return None;
    }
    let u16_cap = (byte_len as usize + 1) / 2;
    let mut buf = vec![0u16; u16_cap];
    let mut actual_bytes = (buf.len() * std::mem::size_of::<u16>()) as u32;
    if WinHttpQueryHeaders(
        request,
        info_level,
        null(),
        buf.as_mut_ptr() as *mut c_void,
        &mut actual_bytes,
        null_mut(),
    ) == 0
    {
        return None;
    }
    let used = (actual_bytes as usize / 2).min(buf.len());
    let trim_len = buf[..used].iter().position(|&c| c == 0).unwrap_or(used);
    Some(
        std::ffi::OsString::from_wide(&buf[..trim_len])
            .to_string_lossy()
            .into_owned(),
    )
}

fn winhttp_open_following_trusted_redirects(initial_url: &str) -> Result<OpenHttpStream, String> {
    let mut current_url = initial_url.trim().to_string();
    let agent = to_wide_null("AristotlePOS-Windows-Updater/1.0");
    let verb = to_wide_null("GET");

    unsafe {
        let mut h_session = WinHttpOpen(
            agent.as_ptr(),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            null(),
            null(),
            0,
        );
        if h_session.is_null() {
            h_session = WinHttpOpen(
                agent.as_ptr(),
                WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                null(),
                null(),
                0,
            );
        }
        if h_session.is_null() {
            let code = GetLastError();
            return Err(format!("Gagal inisialisasi koneksi WinHTTP ({code})."));
        }
        let session = WinHttpHandle(h_session);

        for _ in 0..6 {
            let parsed = parse_https_url(&current_url)?;
            if !is_trusted_redirect_host(&parsed.host) {
                return Err(format!("Host unduhan tidak dipercaya: {}", parsed.host));
            }

            let wide_host = to_wide_null(&parsed.host);
            let h_connect = WinHttpConnect(session.0, wide_host.as_ptr(), parsed.port, 0);
            if h_connect.is_null() {
                let code = GetLastError();
                return Err(format!("Gagal menyambung ke {} ({code}).", parsed.host));
            }
            let connect = WinHttpHandle(h_connect);

            let wide_path = to_wide_null(&parsed.path_and_query);
            let h_request = WinHttpOpenRequest(
                connect.0,
                verb.as_ptr(),
                wide_path.as_ptr(),
                null(),
                null(),
                null(),
                WINHTTP_FLAG_SECURE,
            );
            if h_request.is_null() {
                let code = GetLastError();
                return Err(format!("Gagal membuka permintaan HTTP ({code})."));
            }
            let request = WinHttpHandle(h_request);

            let no_redir = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
            WinHttpSetOption(
                request.0,
                WINHTTP_OPTION_REDIRECT_POLICY,
                (&no_redir as *const u32) as *const c_void,
                std::mem::size_of::<u32>() as u32,
            );

            if WinHttpSendRequest(request.0, null(), 0, null(), 0, 0, 0) == 0 {
                let code = GetLastError();
                return Err(format!("Gagal mengirim permintaan ke server ({code})."));
            }
            if WinHttpReceiveResponse(request.0, null_mut()) == 0 {
                let code = GetLastError();
                return Err(format!("Server pembaruan tidak merespons ({code})."));
            }

            let mut status_code: u32 = 0;
            let mut status_len: u32 = std::mem::size_of::<u32>() as u32;
            if WinHttpQueryHeaders(
                request.0,
                WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                null(),
                (&mut status_code as *mut u32) as *mut c_void,
                &mut status_len,
                null_mut(),
            ) == 0
            {
                let code = GetLastError();
                return Err(format!("Gagal membaca kode status HTTP ({code})."));
            }

            if matches!(status_code, 301 | 302 | 303 | 307 | 308) {
                let location = query_header_wide_string(request.0, WINHTTP_QUERY_LOCATION)
                    .ok_or_else(|| "Redirect server pembaruan tidak memiliki tujuan.".to_string())?;
                current_url = if location.starts_with('/') {
                    format!("https://{}{}", parsed.host, location)
                } else {
                    location
                };
                continue;
            }

            if status_code != 200 {
                return Err(format!("Server mengembalikan HTTP {status_code}."));
            }

            let content_length = query_header_wide_string(request.0, WINHTTP_QUERY_CONTENT_LENGTH)
                .and_then(|s| s.trim().parse::<u64>().ok())
                .unwrap_or(0);

            return Ok(OpenHttpStream {
                _session: session,
                _connect: connect,
                request,
                content_length,
            });
        }

        Err("Terlalu banyak pengalihan (redirect) saat mengunduh pembaruan.".to_string())
    }
}

fn fetch_expected_sha256(sidecar_url: &str) -> Result<String, String> {
    let stream = winhttp_open_following_trusted_redirects(sidecar_url)
        .map_err(|_| "Tanda verifikasi pembaruan (.sha256) tidak ditemukan.".to_string())?;
    let mut collected = Vec::with_capacity(256);
    let mut buf = [0u8; 512];

    unsafe {
        loop {
            let mut avail: u32 = 0;
            if WinHttpQueryDataAvailable(stream.request.0, &mut avail) == 0 {
                break;
            }
            if avail == 0 {
                break;
            }
            let want = (avail as usize).min(buf.len()).min(1024usize.saturating_sub(collected.len()));
            if want == 0 {
                break;
            }
            let mut read: u32 = 0;
            if WinHttpReadData(
                stream.request.0,
                buf.as_mut_ptr() as *mut c_void,
                want as u32,
                &mut read,
            ) == 0
                || read == 0
            {
                break;
            }
            collected.extend_from_slice(&buf[..read as usize]);
        }
    }

    let text = String::from_utf8_lossy(&collected);
    parse_sha256_sidecar(&text)
        .ok_or_else(|| "Tanda verifikasi pembaruan tidak ditemukan atau rusak.".to_string())
}

pub fn download_and_verify_update<F>(
    url: &str,
    version_code: i32,
    updates_dir: &Path,
    mut on_progress: F,
) -> Result<PendingUpdateMeta, String>
where
    F: FnMut(i32, u64, u64),
{
    let parsed = validate_initial_update_url(url)?;
    let path_only = parsed
        .path_and_query
        .split('?')
        .next()
        .unwrap_or(&parsed.path_and_query)
        .to_ascii_lowercase();
    let ext = if path_only.ends_with(".msi") {
        "msi"
    } else {
        "exe"
    };

    let sidecar_url = format!("{}.sha256", url.trim());
    let expected_sha = fetch_expected_sha256(&sidecar_url)?;

    fs::create_dir_all(updates_dir)
        .map_err(|e| format!("Gagal menyiapkan folder pembaruan: {e}"))?;

    let tmp_path = updates_dir.join("pending.tmp");
    let _ = fs::remove_file(&tmp_path);
    let mut out_file =
        File::create(&tmp_path).map_err(|e| format!("Gagal membuat file sementara: {e}"))?;

    let stream = winhttp_open_following_trusted_redirects(url.trim())?;
    let total = stream.content_length;
    let mut downloaded: u64 = 0;
    let mut hasher = BCryptSha256::new()?;
    let mut chunk = [0u8; 16384];
    let mut last_percent: i32 = -2;
    let mut last_emit = Instant::now() - Duration::from_secs(1);

    unsafe {
        loop {
            let mut avail: u32 = 0;
            if WinHttpQueryDataAvailable(stream.request.0, &mut avail) == 0 {
                let code = GetLastError();
                let _ = fs::remove_file(&tmp_path);
                return Err(format!("Koneksi unduhan terputus ({code})."));
            }
            if avail == 0 {
                break;
            }
            let want = (avail as usize).min(chunk.len());
            let mut read: u32 = 0;
            if WinHttpReadData(
                stream.request.0,
                chunk.as_mut_ptr() as *mut c_void,
                want as u32,
                &mut read,
            ) == 0
            {
                let code = GetLastError();
                let _ = fs::remove_file(&tmp_path);
                return Err(format!("Gagal membaca data pembaruan ({code})."));
            }
            if read == 0 {
                break;
            }

            let slice = &chunk[..read as usize];
            if let Err(e) = out_file.write_all(slice) {
                let _ = fs::remove_file(&tmp_path);
                return Err(format!("Gagal menyimpan paket pembaruan: {e}"));
            }
            if let Err(e) = hasher.update(slice) {
                let _ = fs::remove_file(&tmp_path);
                return Err(e);
            }
            downloaded += read as u64;

            let pct = if total > 0 {
                ((downloaded.saturating_mul(100)) / total).min(99) as i32
            } else {
                -1
            };
            if pct != last_percent || last_emit.elapsed() >= Duration::from_millis(120) {
                last_percent = pct;
                last_emit = Instant::now();
                on_progress(pct, downloaded, total);
            }
        }
    }

    if let Err(e) = out_file.flush() {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Gagal menyelesaikan penyimpanan file: {e}"));
    }
    drop(out_file);

    let actual_sha = match hasher.finish() {
        Ok(h) => h,
        Err(e) => {
            let _ = fs::remove_file(&tmp_path);
            return Err(e);
        }
    };

    if !actual_sha.eq_ignore_ascii_case(&expected_sha) {
        let _ = fs::remove_file(&tmp_path);
        return Err("Verifikasi keaslian paket gagal (SHA-256 tidak cocok).".to_string());
    }

    let final_path = updates_dir.join(format!("Aristotle-POS-update.{ext}"));
    let _ = fs::remove_file(&final_path);
    fs::rename(&tmp_path, &final_path)
        .map_err(|e| format!("Gagal memindahkan paket pembaruan: {e}"))?;

    let mode = detect_install_mode().to_string();
    let meta = PendingUpdateMeta {
        version_code,
        file_path: final_path.to_string_lossy().into_owned(),
        mode,
    };
    let meta_json = serde_json::to_string_pretty(&meta)
        .map_err(|e| format!("Gagal mencatat metadata pembaruan: {e}"))?;
    fs::write(meta_file_path(updates_dir), meta_json)
        .map_err(|e| format!("Gagal menulis metadata pembaruan: {e}"))?;

    let final_total = if total > 0 { total } else { downloaded };
    on_progress(100, downloaded, final_total);

    Ok(meta)
}

pub fn launch_installer_helper(updates_dir: &Path) -> Result<(), String> {
    let raw = fs::read_to_string(meta_file_path(updates_dir))
        .map_err(|_| "Paket pembaruan belum diunduh.".to_string())?;
    let meta = serde_json::from_str::<PendingUpdateMeta>(&raw)
        .map_err(|_| "Metadata pembaruan tidak valid.".to_string())?;
    if !Path::new(&meta.file_path).is_file() {
        return Err("File paket pembaruan tidak ditemukan di perangkat.".to_string());
    }

    let current_exe = std::env::current_exe()
        .map_err(|e| format!("Tidak dapat membaca lokasi aplikasi saat ini: {e}"))?;
    let helper_path = updates_dir.join("updater-helper.exe");
    let _ = fs::remove_file(&helper_path);
    fs::copy(&current_exe, &helper_path)
        .map_err(|e| format!("Gagal menyiapkan helper pembaruan: {e}"))?;

    let pid = std::process::id().to_string();
    Command::new(&helper_path)
        .args([
            "--apply-update",
            &pid,
            &meta.mode,
            &meta.file_path,
            &current_exe.to_string_lossy(),
        ])
        .spawn()
        .map_err(|e| format!("Gagal menjalankan pemasang pembaruan: {e}"))?;

    Ok(())
}

fn wait_for_parent_exit(pid: u32) {
    if pid > 0 {
        unsafe {
            let h = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
            if !h.is_null() {
                WaitForSingleObject(h, 20_000);
                CloseHandle(h);
            }
        }
    }
    std::thread::sleep(Duration::from_millis(350));
}

fn run_shell_execute_and_wait(file: &str, params: &str) -> Result<u32, String> {
    let wide_verb = to_wide_null("open");
    let wide_file = to_wide_null(file);
    let wide_params = to_wide_null(params);

    unsafe {
        let mut sei: SHELLEXECUTEINFOW = std::mem::zeroed();
        sei.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
        sei.fMask = SEE_MASK_NOCLOSEPROCESS;
        sei.lpVerb = wide_verb.as_ptr();
        sei.lpFile = wide_file.as_ptr();
        sei.lpParameters = if params.is_empty() {
            null()
        } else {
            wide_params.as_ptr()
        };
        sei.nShow = SW_SHOWNORMAL;

        if ShellExecuteExW(&mut sei) == 0 || sei.hProcess.is_null() {
            let code = GetLastError();
            return Err(format!("Gagal membuka pemasang pembaruan ({code})."));
        }

        WaitForSingleObject(sei.hProcess, INFINITE);
        let mut exit_code: u32 = 1;
        GetExitCodeProcess(sei.hProcess, &mut exit_code);
        CloseHandle(sei.hProcess);
        if exit_code as i32 == STILL_ACTIVE {
            exit_code = 0;
        }
        Ok(exit_code)
    }
}

fn apply_portable_replace(pkg_path: &Path, target_exe: &Path) -> Result<(), String> {
    let bak_path = target_exe.with_extension("exe.bak");
    let _ = fs::remove_file(&bak_path);

    let mut moved_old = false;
    for _ in 0..15 {
        if fs::rename(target_exe, &bak_path).is_ok() {
            moved_old = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    if !moved_old && target_exe.exists() {
        return Err("File aplikasi lama masih terkunci Windows.".to_string());
    }

    if let Err(e) = fs::copy(pkg_path, target_exe) {
        if moved_old {
            let _ = fs::rename(&bak_path, target_exe);
        }
        return Err(format!("Gagal menyalin file aplikasi baru: {e}"));
    }

    let _ = fs::remove_file(&bak_path);
    Ok(())
}

pub fn maybe_run_apply_update_helper() -> bool {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(|s| s.as_str()) != Some("--apply-update") || args.len() < 6 {
        return false;
    }

    let parent_pid: u32 = args[2].parse().unwrap_or(0);
    let mode = args[3].as_str();
    let pkg_path = PathBuf::from(&args[4]);
    let target_exe = PathBuf::from(&args[5]);

    wait_for_parent_exit(parent_pid);

    let mut applied_ok = false;
    match mode {
        "portable" => {
            if apply_portable_replace(&pkg_path, &target_exe).is_ok() {
                applied_ok = true;
            }
        }
        "setup" => {
            if let Ok(code) = run_shell_execute_and_wait(
                &pkg_path.to_string_lossy(),
                "/SILENT /NORESTART /CLOSEAPPLICATIONS",
            ) {
                if code == 0 {
                    applied_ok = true;
                }
            }
        }
        _ => {
            let pkg_str = pkg_path.to_string_lossy();
            let params = format!("/i \"{pkg_str}\" /qb");
            if let Ok(code) = run_shell_execute_and_wait("msiexec.exe", &params) {
                if code == 0 {
                    applied_ok = true;
                }
            }
        }
    }

    if applied_ok {
        if let Some(dir) = pkg_path.parent() {
            let _ = fs::remove_file(meta_file_path(dir));
        }
        let _ = fs::remove_file(&pkg_path);
        let _ = Command::new(&target_exe).spawn();
    } else if target_exe.is_file() {
        let _ = Command::new(&target_exe).spawn();
    }

    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_validation_rejects_untrusted_sources() {
        assert!(validate_initial_update_url(
            "https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.115/Aristotle-POS-Windows.msi"
        )
        .is_ok());
        assert!(validate_initial_update_url(
            "https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.115/Aristotle-POS-Windows.exe"
        )
        .is_ok());
        assert!(validate_initial_update_url(
            "http://github.com/miezlearning/aristotle-pos/releases/download/v1.2.115/Aristotle-POS-Windows.msi"
        )
        .is_err());
        assert!(validate_initial_update_url(
            "https://evil.com/miezlearning/aristotle-pos/releases/download/v1.2.115/Aristotle-POS-Windows.msi"
        )
        .is_err());
        assert!(validate_initial_update_url(
            "https://github.com/other/repo/releases/download/v1.0.0/Aristotle-POS-Windows.exe"
        )
        .is_err());
        assert!(validate_initial_update_url(
            "https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.115/Aristotle-POS.apk"
        )
        .is_err());
    }

    #[test]
    fn redirect_and_sha_sidecar_parsing() {
        assert!(is_trusted_redirect_host("objects.githubusercontent.com"));
        assert!(is_trusted_redirect_host("RELEASE-ASSETS.GITHUBUSERCONTENT.COM"));
        assert!(!is_trusted_redirect_host("evil-cdn.example.com"));

        let valid_sha = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        assert_eq!(
            parse_sha256_sidecar(&format!("{}  Aristotle-POS-Windows.msi\n", valid_sha.to_ascii_uppercase())),
            Some(valid_sha.to_string())
        );
        assert_eq!(parse_sha256_sidecar("not-a-hash file.msi"), None);
    }

    #[test]
    fn install_mode_detection_cases() {
        assert_eq!(
            detect_install_mode_for_path(
                Path::new(r"C:\Program Files\Aristotle POS\Aristotle-POS-Windows.exe"),
                true
            ),
            "setup"
        );
        assert_eq!(
            detect_install_mode_for_path(
                Path::new(r"C:\Program Files\Aristotle POS\Aristotle-POS-Windows.exe"),
                false
            ),
            "msi"
        );
        assert_eq!(
            detect_install_mode_for_path(
                Path::new(r"D:\Kasir\Aristotle-POS-Windows.exe"),
                false
            ),
            "portable"
        );
    }

    #[test]
    fn bcrypt_sha256_known_vectors() {
        let empty = BCryptSha256::new().unwrap();
        assert_eq!(
            empty.finish().unwrap(),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );

        let mut hello = BCryptSha256::new().unwrap();
        hello.update(b"hel").unwrap();
        hello.update(b"lo").unwrap();
        assert_eq!(
            hello.finish().unwrap(),
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
    }
}
