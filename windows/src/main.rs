#![windows_subsystem = "windows"]

mod printer;
mod updater;

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;
use base64::Engine;
use printer::{
    clear_printer_queue, get_installed_printers, normalize_printer_name, resolve_target_printer,
    resolve_target_printer_from, send_raw_bytes, InstalledPrinterInfo,
};
use serde::{Deserialize, Serialize};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::platform::windows::WindowExtWindows;
use tao::window::WindowBuilder;
use windows_sys::Win32::Foundation::HWND;
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::Shell::ShellExecuteW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    LoadImageW, SendMessageW, ICON_BIG, ICON_SMALL, IMAGE_ICON, LR_DEFAULTSIZE, LR_SHARED,
    SW_SHOWNORMAL, WM_SETICON,
};
use wry::{WebContext, WebViewBuilder};

const APP_VERSION_NAME: &str = env!("CARGO_PKG_VERSION");
const APP_VERSION_CODE: i32 = 175;
const PRODUCTION_URL: &str = "https://miezlearning.github.io/aristotle-pos/";

enum UserEvent {
    PrintCompleted {
        callback_id: String,
        success: bool,
        error_msg: String,
    },
    RefreshState,
    UpdateProgress {
        percent: i32,
        downloaded: u64,
        total: u64,
    },
    UpdateError {
        message: String,
    },
    UpdateReadyToInstall,
}

struct PrintJob {
    base64_data: String,
    printer_name: String,
    callback_id: String,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PrefsFile {
    preferred_printer: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BridgeStateSnapshot {
    version_name: &'static str,
    version_code: i32,
    install_mode: &'static str,
    arch: &'static str,
    has_downloaded_update: bool,
    downloaded_update_version: i32,
    installed_printers: Vec<InstalledPrinterInfo>,
    preferred_printer: String,
    connected_printer: String,
    connected_port: String,
    connected_status_text: String,
    connected_queued_jobs: u32,
    is_ready: bool,
}

#[derive(Deserialize)]
#[serde(tag = "cmd", rename_all = "camelCase")]
enum IpcCommand {
    #[serde(rename = "setPreferredPrinter")]
    SetPreferredPrinter {
        #[serde(rename = "printerName", default)]
        printer_name: String,
    },
    #[serde(rename = "printRawAsync")]
    PrintRawAsync {
        #[serde(rename = "base64Data", default)]
        base64_data: String,
        #[serde(rename = "printerName", default)]
        printer_name: String,
        #[serde(rename = "callbackId", default)]
        callback_id: String,
    },
    #[serde(rename = "cancelActivePrint")]
    CancelActivePrint,
    #[serde(rename = "openPrintersSettings")]
    OpenPrintersSettings,
    #[serde(rename = "refreshPrinters")]
    RefreshPrinters,
    #[serde(rename = "clearPrinterQueue")]
    ClearPrinterQueue {
        #[serde(rename = "printerName", default)]
        printer_name: String,
    },
    #[serde(rename = "downloadAndInstallUpdate")]
    DownloadAndInstallUpdate {
        #[serde(default)]
        url: String,
        #[serde(rename = "versionCode", default)]
        version_code: i32,
    },
    #[serde(rename = "installDownloadedUpdate")]
    InstallDownloadedUpdate,
}

fn app_data_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    let dir = base.join("AristotlePOS");
    let _ = fs::create_dir_all(&dir);
    dir
}

fn load_preferred_printer(prefs_path: &PathBuf) -> String {
    if let Ok(raw) = fs::read_to_string(prefs_path) {
        if let Ok(parsed) = serde_json::from_str::<PrefsFile>(&raw) {
            return normalize_printer_name(&parsed.preferred_printer);
        }
    }
    String::new()
}

fn save_preferred_printer(prefs_path: &PathBuf, preferred: &str) {
    let data = PrefsFile {
        preferred_printer: preferred.to_string(),
    };
    if let Ok(json) = serde_json::to_string(&data) {
        let _ = fs::write(prefs_path, json);
    }
}

fn is_first_party_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    lower.starts_with("https://miezlearning.github.io/aristotle-pos")
}

fn build_state_snapshot(preferred: &str, updates_dir: &PathBuf) -> BridgeStateSnapshot {
    let installed_printers = get_installed_printers();
    let connected = resolve_target_printer_from(&installed_printers, None, Some(preferred)).unwrap_or_default();
    let matched = installed_printers
        .iter()
        .find(|p| !connected.is_empty() && (p.name.eq_ignore_ascii_case(&connected) || p.address.eq_ignore_ascii_case(&connected)));
    let is_ready = matched.map(|p| p.is_online).unwrap_or(false);
    let connected_port = matched.map(|p| p.port_name.clone()).unwrap_or_default();
    let connected_status_text = matched
        .map(|p| p.status_text.clone())
        .unwrap_or_else(|| "Belum terpasang".to_string());
    let connected_queued_jobs = matched.map(|p| p.queued_jobs).unwrap_or(0);
    let cached = updater::get_cached_update_state(updates_dir, APP_VERSION_CODE);
    BridgeStateSnapshot {
        version_name: APP_VERSION_NAME,
        version_code: APP_VERSION_CODE,
        install_mode: updater::detect_install_mode(),
        arch: if cfg!(target_arch = "x86") { "x86" } else { "x64" },
        has_downloaded_update: cached.has_downloaded_update,
        downloaded_update_version: cached.downloaded_update_version,
        installed_printers,
        preferred_printer: preferred.to_string(),
        connected_printer: connected,
        connected_port,
        connected_status_text,
        connected_queued_jobs,
        is_ready,
    }
}

fn build_init_script(initial_snapshot: &BridgeStateSnapshot) -> String {
    let snapshot_json = serde_json::to_string(initial_snapshot).unwrap_or_else(|_| "{}".to_string());
    format!(
        r#"(() => {{
  try {{
    const allowed = location.protocol === 'https:' && location.hostname === 'miezlearning.github.io' && location.pathname.startsWith('/aristotle-pos');
    if (!allowed) return;
    window.__ARISTOTLE_WIN_STATE = {snapshot_json};
    let lastRefreshAt = 0;
    const sendIpc = (payload) => {{
      try {{
        if (window.ipc && typeof window.ipc.postMessage === 'function') {{
          window.ipc.postMessage(JSON.stringify(payload));
        }}
      }} catch (_) {{}}
    }};
    const maybeRefresh = () => {{
      const now = Date.now();
      if (now - lastRefreshAt > 900) {{
        lastRefreshAt = now;
        sendIpc({{ cmd: 'refreshPrinters' }});
      }}
    }};
    window.WindowsBridge = {{
      getAppVersionName: () => String(window.__ARISTOTLE_WIN_STATE?.versionName || '{APP_VERSION_NAME}'),
      getAppVersionCode: () => Number(window.__ARISTOTLE_WIN_STATE?.versionCode || {APP_VERSION_CODE}),
      getInstalledPrinters: () => {{
        maybeRefresh();
        return JSON.stringify(window.__ARISTOTLE_WIN_STATE?.installedPrinters || []);
      }},
      getPreferredPrinter: () => String(window.__ARISTOTLE_WIN_STATE?.preferredPrinter || ''),
      setPreferredPrinter: (name) => {{
        const raw = String(name || '').trim();
        const clean = raw.replace(/^winspool:/i, '').trim();
        if (window.__ARISTOTLE_WIN_STATE) {{
          window.__ARISTOTLE_WIN_STATE.preferredPrinter = clean;
          const list = window.__ARISTOTLE_WIN_STATE.installedPrinters || [];
          const hit = list.find(p => p && (
            String(p.name || '').toLowerCase() === clean.toLowerCase() ||
            String(p.address || '').toLowerCase() === raw.toLowerCase() ||
            String(p.address || '').toLowerCase() === clean.toLowerCase()
          ));
          if (hit) {{
            window.__ARISTOTLE_WIN_STATE.connectedPrinter = hit.name;
            window.__ARISTOTLE_WIN_STATE.connectedPort = hit.portName || '';
            window.__ARISTOTLE_WIN_STATE.connectedStatusText = hit.statusText || '';
            window.__ARISTOTLE_WIN_STATE.connectedQueuedJobs = Number(hit.queuedJobs || 0);
            window.__ARISTOTLE_WIN_STATE.isReady = Boolean(hit.isOnline);
          }}
        }}
        sendIpc({{ cmd: 'setPreferredPrinter', printerName: clean }});
        return true;
      }},
      isPrinterReady: () => Boolean(window.__ARISTOTLE_WIN_STATE?.isReady),
      getConnectedPrinterInfo: () => String(window.__ARISTOTLE_WIN_STATE?.connectedPrinter || ''),
      getConnectedPrinterStatus: () => JSON.stringify({{
        name: String(window.__ARISTOTLE_WIN_STATE?.connectedPrinter || ''),
        portName: String(window.__ARISTOTLE_WIN_STATE?.connectedPort || ''),
        isOnline: Boolean(window.__ARISTOTLE_WIN_STATE?.isReady),
        statusText: String(window.__ARISTOTLE_WIN_STATE?.connectedStatusText || ''),
        queuedJobs: Number(window.__ARISTOTLE_WIN_STATE?.connectedQueuedJobs || 0)
      }}),
      clearPrinterQueue: (name) => sendIpc({{ cmd: 'clearPrinterQueue', printerName: String(name || '') }}),
      printRawAsync: (base64Data, printerName, callbackId) => {{
        sendIpc({{
          cmd: 'printRawAsync',
          base64Data: String(base64Data || ''),
          printerName: String(printerName || ''),
          callbackId: String(callbackId || '')
        }});
      }},
      cancelActivePrint: () => sendIpc({{ cmd: 'cancelActivePrint' }}),
      openPrintersSettings: () => sendIpc({{ cmd: 'openPrintersSettings' }}),
      refreshPrintersNow: () => sendIpc({{ cmd: 'refreshPrinters' }}),
      getInstallMode: () => String(window.__ARISTOTLE_WIN_STATE?.installMode || 'portable'),
      getArch: () => String(window.__ARISTOTLE_WIN_STATE?.arch || 'x64'),
      hasDownloadedUpdate: (targetCode) => Boolean(window.__ARISTOTLE_WIN_STATE?.hasDownloadedUpdate && (!targetCode || Number(window.__ARISTOTLE_WIN_STATE?.downloadedUpdateVersion || 0) >= Number(targetCode))),
      downloadAndInstallUpdate: (url, versionCode) => sendIpc({{ cmd: 'downloadAndInstallUpdate', url: String(url || ''), versionCode: Number(versionCode || 0) }}),
      installDownloadedUpdate: () => sendIpc({{ cmd: 'installDownloadedUpdate' }})
    }};
  }} catch (err) {{
    console.warn('WindowsBridge init note:', err);
  }}
}})();"#
    )
}

fn set_window_icon_from_exe_resource(hwnd: isize) {
    unsafe {
        let hinst = GetModuleHandleW(std::ptr::null());
        if hinst.is_null() {
            return;
        }
        // Resource ID 1 is where winresource embeds app.ico
        let res_id = 1usize as *const u16;
        let hicon = LoadImageW(
            hinst,
            res_id,
            IMAGE_ICON,
            0,
            0,
            LR_DEFAULTSIZE | LR_SHARED,
        );
        if !hicon.is_null() {
            SendMessageW(hwnd as HWND, WM_SETICON, ICON_BIG as usize, hicon as isize);
            SendMessageW(hwnd as HWND, WM_SETICON, ICON_SMALL as usize, hicon as isize);
        }
    }
}

fn open_windows_printer_settings() {
    let verb: Vec<u16> = "open\0".encode_utf16().collect();
    let target: Vec<u16> = "ms-settings:printers\0".encode_utf16().collect();
    unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        );
    }
}

fn main() {
    if updater::maybe_run_apply_update_helper() {
        return;
    }

    let data_dir = app_data_dir();
    let web_data_dir = data_dir.join("WebView2");
    let updates_dir = data_dir.join("updates");
    let _ = fs::create_dir_all(&web_data_dir);
    let _ = fs::create_dir_all(&updates_dir);
    updater::cleanup_old_updates(&updates_dir, APP_VERSION_CODE);
    let prefs_path = data_dir.join("printer-prefs.json");

    let initial_pref = load_preferred_printer(&prefs_path);
    let preferred_printer = Arc::new(Mutex::new(initial_pref.clone()));
    let current_url = Arc::new(Mutex::new(PRODUCTION_URL.to_string()));
    let cancel_flag = Arc::new(AtomicBool::new(false));
    let update_busy = Arc::new(AtomicBool::new(false));

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let (job_tx, job_rx) = mpsc::channel::<PrintJob>();
    let worker_pref = Arc::clone(&preferred_printer);
    let worker_cancel = Arc::clone(&cancel_flag);
    let worker_proxy = proxy.clone();

    std::thread::Builder::new()
        .name("AristotlePrintWorker".to_string())
        .spawn(move || {
            while let Ok(job) = job_rx.recv() {
                if worker_cancel.load(Ordering::SeqCst) {
                    let _ = worker_proxy.send_event(UserEvent::PrintCompleted {
                        callback_id: job.callback_id,
                        success: false,
                        error_msg: "Pencetakan dibatalkan oleh pengguna.".to_string(),
                    });
                    continue;
                }
                let decoded = base64::engine::general_purpose::STANDARD.decode(job.base64_data.trim());
                match decoded {
                    Ok(bytes) => {
                        let pref_snap = worker_pref.lock().map(|g| g.clone()).unwrap_or_default();
                        let req_opt = if job.printer_name.trim().is_empty() {
                            None
                        } else {
                            Some(job.printer_name.as_str())
                        };
                        let pref_opt = if pref_snap.trim().is_empty() {
                            None
                        } else {
                            Some(pref_snap.as_str())
                        };
                        match resolve_target_printer(req_opt, pref_opt) {
                            Some(target) => {
                                let res = send_raw_bytes(&target, &bytes, &worker_cancel);
                                let _ = worker_proxy.send_event(UserEvent::PrintCompleted {
                                    callback_id: job.callback_id,
                                    success: res.is_ok(),
                                    error_msg: res.err().unwrap_or_default(),
                                });
                            }
                            None => {
                                let _ = worker_proxy.send_event(UserEvent::PrintCompleted {
                                    callback_id: job.callback_id,
                                    success: false,
                                    error_msg: "Belum ada printer Windows yang terpasang. Colok kabel USB atau instal driver printer.".to_string(),
                                });
                            }
                        }
                    }
                    Err(e) => {
                        let _ = worker_proxy.send_event(UserEvent::PrintCompleted {
                            callback_id: job.callback_id,
                            success: false,
                            error_msg: format!("Data cetak tidak valid: {e}"),
                        });
                    }
                }
            }
        })
        .expect("Failed to spawn print worker");

    let monitor_pref = Arc::clone(&preferred_printer);
    let monitor_proxy = proxy.clone();
    let monitor_updates_dir = updates_dir.clone();
    std::thread::Builder::new()
        .name("AristotlePrinterMonitor".to_string())
        .spawn(move || {
            let mut last_json = String::new();
            loop {
                std::thread::sleep(Duration::from_millis(900));
                let pref_now = monitor_pref.lock().map(|g| g.clone()).unwrap_or_default();
                let snap = build_state_snapshot(&pref_now, &monitor_updates_dir);
                if let Ok(json) = serde_json::to_string(&snap) {
                    if json != last_json {
                        last_json = json;
                        let _ = monitor_proxy.send_event(UserEvent::RefreshState);
                    }
                }
            }
        })
        .expect("Failed to spawn printer monitor");

    let window = WindowBuilder::new()
        .with_title("Aristotle POS - Kasir UMKM Pintar")
        .with_inner_size(tao::dpi::LogicalSize::new(1280.0, 820.0))
        .with_min_inner_size(tao::dpi::LogicalSize::new(920.0, 620.0))
        .with_maximized(true)
        .build(&event_loop)
        .expect("Failed to create window");

    set_window_icon_from_exe_resource(window.hwnd());

    let initial_snapshot = build_state_snapshot(&initial_pref, &updates_dir);
    let init_script = build_init_script(&initial_snapshot);

    let mut web_context = WebContext::new(Some(web_data_dir));
    let ipc_url = Arc::clone(&current_url);
    let ipc_pref = Arc::clone(&preferred_printer);
    let ipc_prefs_path = prefs_path.clone();
    let ipc_cancel = Arc::clone(&cancel_flag);
    let ipc_update_busy = Arc::clone(&update_busy);
    let ipc_updates_dir = updates_dir.clone();
    let ipc_proxy = proxy.clone();

    let nav_url = Arc::clone(&current_url);
    let nav_proxy = proxy.clone();

    let devtools_enabled = cfg!(debug_assertions);

    let webview = WebViewBuilder::with_web_context(&mut web_context)
        .with_url(PRODUCTION_URL)
        .with_initialization_script(&init_script)
        .with_devtools(devtools_enabled)
        .with_navigation_handler(move |uri| {
            if let Ok(mut g) = nav_url.lock() {
                *g = uri.clone();
            }
            let _ = nav_proxy.send_event(UserEvent::RefreshState);
            true
        })
        .with_ipc_handler(move |req| {
            let url_now = ipc_url.lock().map(|g| g.clone()).unwrap_or_default();
            let req_url = req.uri().to_string();
            if !is_first_party_url(&req_url) && !is_first_party_url(&url_now) {
                return;
            }
            let Ok(cmd) = serde_json::from_str::<IpcCommand>(req.body()) else {
                return;
            };
            match cmd {
                IpcCommand::SetPreferredPrinter { printer_name } => {
                    let clean = normalize_printer_name(&printer_name);
                    if let Ok(mut g) = ipc_pref.lock() {
                        *g = clean.clone();
                    }
                    save_preferred_printer(&ipc_prefs_path, &clean);
                    let _ = ipc_proxy.send_event(UserEvent::RefreshState);
                }
                IpcCommand::PrintRawAsync {
                    base64_data,
                    printer_name,
                    callback_id,
                } => {
                    if base64_data.trim().is_empty() {
                        let _ = ipc_proxy.send_event(UserEvent::PrintCompleted {
                            callback_id,
                            success: false,
                            error_msg: "Data struk kosong.".to_string(),
                        });
                        return;
                    }
                    ipc_cancel.store(false, Ordering::SeqCst);
                    let _ = job_tx.send(PrintJob {
                        base64_data,
                        printer_name,
                        callback_id,
                    });
                }
                IpcCommand::CancelActivePrint => {
                    ipc_cancel.store(true, Ordering::SeqCst);
                }
                IpcCommand::OpenPrintersSettings => {
                    open_windows_printer_settings();
                }
                IpcCommand::RefreshPrinters => {
                    let _ = ipc_proxy.send_event(UserEvent::RefreshState);
                }
                IpcCommand::ClearPrinterQueue { printer_name } => {
                    let fallback = ipc_pref.lock().map(|g| g.clone()).unwrap_or_default();
                    let target = if printer_name.trim().is_empty() {
                        fallback
                    } else {
                        printer_name
                    };
                    let _ = clear_printer_queue(&target);
                    let _ = ipc_proxy.send_event(UserEvent::RefreshState);
                }
                IpcCommand::DownloadAndInstallUpdate { url, version_code } => {
                    if ipc_update_busy.swap(true, Ordering::SeqCst) {
                        return;
                    }
                    let thread_busy = Arc::clone(&ipc_update_busy);
                    let thread_proxy = ipc_proxy.clone();
                    let thread_dir = ipc_updates_dir.clone();
                    std::thread::Builder::new()
                        .name("AristotleUpdaterDownload".to_string())
                        .spawn(move || {
                            let res = updater::download_and_verify_update(
                                &url,
                                version_code,
                                &thread_dir,
                                |percent, downloaded, total| {
                                    let _ = thread_proxy.send_event(UserEvent::UpdateProgress {
                                        percent,
                                        downloaded,
                                        total,
                                    });
                                },
                            );
                            thread_busy.store(false, Ordering::SeqCst);
                            match res {
                                Ok(_) => {
                                    let _ = thread_proxy.send_event(UserEvent::RefreshState);
                                    let _ = thread_proxy.send_event(UserEvent::UpdateReadyToInstall);
                                }
                                Err(message) => {
                                    let _ = thread_proxy.send_event(UserEvent::UpdateError { message });
                                }
                            }
                        })
                        .ok();
                }
                IpcCommand::InstallDownloadedUpdate => {
                    let _ = ipc_proxy.send_event(UserEvent::UpdateReadyToInstall);
                }
            }
        })
        .build(&window)
        .expect("Failed to build WebView2");

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;

        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                *control_flow = ControlFlow::Exit;
            }
            Event::UserEvent(UserEvent::PrintCompleted {
                callback_id,
                success,
                error_msg,
            }) => {
                let cb_json = serde_json::to_string(&callback_id).unwrap_or_else(|_| "\"\"".to_string());
                let err_json = serde_json::to_string(&error_msg).unwrap_or_else(|_| "\"\"".to_string());
                let ok_lit = if success { "true" } else { "false" };
                let script = format!(
                    "try{{const fn=window.__nativePrintCallbacks&&window.__nativePrintCallbacks[{cb_json}];if(typeof fn==='function')fn({ok_lit},{err_json});}}catch(_){{}}"
                );
                let _ = webview.evaluate_script(&script);
                let _ = proxy.send_event(UserEvent::RefreshState);
            }
            Event::UserEvent(UserEvent::RefreshState) => {
                let pref_now = preferred_printer.lock().map(|g| g.clone()).unwrap_or_default();
                let snap = build_state_snapshot(&pref_now, &updates_dir);
                if let Ok(json) = serde_json::to_string(&snap) {
                    let script = format!(
                        "try{{if(location.protocol==='https:'&&location.hostname==='miezlearning.github.io'&&location.pathname.startsWith('/aristotle-pos')){{window.__ARISTOTLE_WIN_STATE={json};window.dispatchEvent(new CustomEvent('aristotle-win-state-updated',{{detail:window.__ARISTOTLE_WIN_STATE}}));if(window.KasirApp&&typeof window.KasirApp.updatePrinterUIStatus==='function')window.KasirApp.updatePrinterUIStatus(true);}}}}catch(_){{}}"
                    );
                    let _ = webview.evaluate_script(&script);
                }
            }
            Event::UserEvent(UserEvent::UpdateProgress {
                percent,
                downloaded,
                total,
            }) => {
                let script = format!(
                    "try{{window.KasirApp&&window.KasirApp.onUpdateDownloadProgress&&window.KasirApp.onUpdateDownloadProgress({percent},{downloaded},{total});}}catch(_){{}}"
                );
                let _ = webview.evaluate_script(&script);
                if percent >= 100 {
                    let _ = proxy.send_event(UserEvent::RefreshState);
                }
            }
            Event::UserEvent(UserEvent::UpdateError { message }) => {
                let msg_json = serde_json::to_string(&message).unwrap_or_else(|_| "\"Gagal\"".to_string());
                let script = format!(
                    "try{{window.KasirApp&&window.KasirApp.onUpdateDownloadError&&window.KasirApp.onUpdateDownloadError({msg_json});}}catch(_){{}}"
                );
                let _ = webview.evaluate_script(&script);
            }
            Event::UserEvent(UserEvent::UpdateReadyToInstall) => {
                match updater::launch_installer_helper(&updates_dir) {
                    Ok(()) => {
                        *control_flow = ControlFlow::Exit;
                    }
                    Err(message) => {
                        let msg_json = serde_json::to_string(&message).unwrap_or_else(|_| "\"Gagal memasang pembaruan.\"".to_string());
                        let script = format!(
                            "try{{window.KasirApp&&window.KasirApp.onUpdateDownloadError&&window.KasirApp.onUpdateDownloadError({msg_json});}}catch(_){{}}"
                        );
                        let _ = webview.evaluate_script(&script);
                    }
                }
            }
            _ => {}
        }
    });
}
