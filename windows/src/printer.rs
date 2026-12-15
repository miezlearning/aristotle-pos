use std::ffi::OsStr;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use serde::Serialize;
use windows_sys::core::GUID;
use windows_sys::Win32::Devices::DeviceAndDriverInstallation::{
    SetupDiDestroyDeviceInfoList, SetupDiEnumDeviceInterfaces, SetupDiGetClassDevsW,
    SetupDiGetDeviceInterfaceDetailW, SetupDiGetDeviceRegistryPropertyW,
    SetupDiOpenDeviceInterfaceRegKey, DIGCF_DEVICEINTERFACE, DIGCF_PRESENT,
    SPDRP_DEVICEDESC, SPDRP_FRIENDLYNAME, SP_DEVICE_INTERFACE_DATA,
    SP_DEVICE_INTERFACE_DETAIL_DATA_W, SP_DEVINFO_DATA,
};
use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_SUCCESS, GENERIC_WRITE, GetLastError, BOOL, HANDLE, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Graphics::Printing::{
    ClosePrinter, EndDocPrinter, EndPagePrinter, EnumJobsW, EnumPrintersW, GetDefaultPrinterW,
    GetJobW, GetPrinterW, OpenPrinterW, SetJobW, StartDocPrinterW, StartPagePrinter, WritePrinter,
    DOC_INFO_1W, JOB_CONTROL_DELETE, JOB_INFO_1W, JOB_STATUS_COMPLETE, JOB_STATUS_ERROR,
    JOB_STATUS_OFFLINE, JOB_STATUS_PAPEROUT, JOB_STATUS_PAUSED, JOB_STATUS_PRINTED,
    JOB_STATUS_USER_INTERVENTION, PRINTER_ATTRIBUTE_WORK_OFFLINE, PRINTER_ENUM_CONNECTIONS,
    PRINTER_ENUM_LOCAL, PRINTER_INFO_2W, PRINTER_STATUS_DOOR_OPEN, PRINTER_STATUS_ERROR,
    PRINTER_STATUS_NOT_AVAILABLE, PRINTER_STATUS_OFFLINE, PRINTER_STATUS_PAPER_OUT,
    PRINTER_STATUS_PAUSED,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FlushFileBuffers, QueryDosDeviceW, WriteFile, FILE_SHARE_READ, FILE_SHARE_WRITE,
    OPEN_EXISTING,
};
use windows_sys::Win32::System::Registry::{
    RegCloseKey, RegQueryValueExW, HKEY, KEY_READ, REG_DWORD, REG_SZ,
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActiveUsbPrinter {
    pub port_name: String,
    pub device_path: String,
    pub friendly_name: String,
}

const GUID_DEVINTERFACE_USBPRINT: GUID = GUID {
    data1: 0x28d78fad,
    data2: 0x5a12,
    data3: 0x11d1,
    data4: [0xae, 0x5b, 0x00, 0x00, 0xf8, 0x03, 0xa8, 0xc2],
};

const THERMAL_KEYWORDS: &[&str] = &[
    "rpp02", "pos-58", "pos58", "pos-80", "pos80", "58mm", "80mm", "thermal", "xprinter", "xp-",
    "epson", "tm-", "vsc", "panda", "bixolon", "putian", "zonerich", "rongta", "gprinter", "star",
];

const VIRTUAL_KEYWORDS: &[&str] = &[
    "print to pdf",
    "xps document writer",
    "onenote",
    "fax",
    "send to onenote",
];

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPrinterInfo {
    pub name: String,
    pub address: String,
    pub transport: String,
    pub port_name: String,
    pub is_default: bool,
    pub is_thermal_candidate: bool,
    pub is_online: bool,
    pub status_text: String,
    pub queued_jobs: u32,
}

fn to_wide_null(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

unsafe fn pwstr_to_string(ptr: *const u16) -> String {
    if ptr.is_null() {
        return String::new();
    }
    let mut len = 0usize;
    while *ptr.add(len) != 0 {
        len += 1;
    }
    let slice = std::slice::from_raw_parts(ptr, len);
    std::ffi::OsString::from_wide(slice).to_string_lossy().into_owned()
}

pub fn is_thermal_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    THERMAL_KEYWORDS.iter().any(|kw| lower.contains(kw))
}

pub fn is_virtual_printer(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    VIRTUAL_KEYWORDS.iter().any(|kw| lower.contains(kw))
}

pub fn normalize_printer_name(s: &str) -> String {
    let trimmed = s.trim();
    if trimmed.len() >= 9 && trimmed[..9].eq_ignore_ascii_case("winspool:") {
        trimmed[9..].trim().to_string()
    } else {
        trimmed.to_string()
    }
}

fn evaluate_printer_status(attributes: u32, status: u32) -> (bool, &'static str) {
    if (status & PRINTER_STATUS_PAPER_OUT) != 0 {
        return (false, "Kertas habis");
    }
    if (status & PRINTER_STATUS_DOOR_OPEN) != 0 {
        return (false, "Tutup terbuka");
    }
    if (status & PRINTER_STATUS_PAUSED) != 0 {
        return (false, "Dijeda (Paused)");
    }
    if (status & PRINTER_STATUS_ERROR) != 0 {
        return (false, "Error printer");
    }
    if (attributes & PRINTER_ATTRIBUTE_WORK_OFFLINE) != 0
        || (status & PRINTER_STATUS_OFFLINE) != 0
        || (status & PRINTER_STATUS_NOT_AVAILABLE) != 0
    {
        return (false, "Offline / USB tidak terdeteksi");
    }
    (true, "Siap (Online)")
}

unsafe fn read_dev_reg_prop_string(
    hdev: isize,
    dev_info: &SP_DEVINFO_DATA,
    prop: u32,
) -> String {
    let mut reg_type: u32 = 0;
    let mut needed: u32 = 0;
    let mut buf = vec![0u8; 512];
    if SetupDiGetDeviceRegistryPropertyW(
        hdev,
        dev_info,
        prop,
        &mut reg_type,
        buf.as_mut_ptr(),
        buf.len() as u32,
        &mut needed,
    ) == 0
        || needed < 2
    {
        return String::new();
    }
    let byte_len = (needed as usize).min(buf.len()) & !1usize;
    let mut u16s: Vec<u16> = buf[..byte_len]
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    if let Some(pos) = u16s.iter().position(|&c| c == 0) {
        u16s.truncate(pos);
    }
    std::ffi::OsString::from_wide(&u16s)
        .to_string_lossy()
        .trim()
        .to_string()
}

fn get_active_usb_print_devices() -> Option<Vec<ActiveUsbPrinter>> {
    unsafe {
        let hdev = SetupDiGetClassDevsW(
            &GUID_DEVINTERFACE_USBPRINT,
            null(),
            null_mut(),
            DIGCF_PRESENT | DIGCF_DEVICEINTERFACE,
        );
        if hdev == -1isize || hdev == 0 {
            return None;
        }

        let mut devices = Vec::new();
        let val_port_num = to_wide_null("Port Number");
        let val_base_name = to_wide_null("Base Name");
        let mut member_index = 0u32;

        loop {
            let mut iface_data: SP_DEVICE_INTERFACE_DATA = std::mem::zeroed();
            iface_data.cbSize = std::mem::size_of::<SP_DEVICE_INTERFACE_DATA>() as u32;
            if SetupDiEnumDeviceInterfaces(
                hdev,
                null(),
                &GUID_DEVINTERFACE_USBPRINT,
                member_index,
                &mut iface_data,
            ) == 0
            {
                break;
            }
            member_index += 1;

            let mut dev_info: SP_DEVINFO_DATA = std::mem::zeroed();
            dev_info.cbSize = std::mem::size_of::<SP_DEVINFO_DATA>() as u32;
            let mut req_size: u32 = 0;
            SetupDiGetDeviceInterfaceDetailW(
                hdev,
                &iface_data,
                null_mut(),
                0,
                &mut req_size,
                &mut dev_info,
            );

            let mut device_path = String::new();
            let min_detail_size = std::mem::size_of::<SP_DEVICE_INTERFACE_DETAIL_DATA_W>() as u32;
            if req_size >= min_detail_size {
                let mut detail_buf = vec![0u8; req_size as usize];
                let detail_ptr = detail_buf.as_mut_ptr() as *mut SP_DEVICE_INTERFACE_DETAIL_DATA_W;
                (*detail_ptr).cbSize = min_detail_size;
                if SetupDiGetDeviceInterfaceDetailW(
                    hdev,
                    &iface_data,
                    detail_ptr,
                    req_size,
                    &mut req_size,
                    &mut dev_info,
                ) != 0
                {
                    let device_path_ptr =
                        std::ptr::addr_of!((*detail_ptr).DevicePath) as *const u16;
                    device_path = pwstr_to_string(device_path_ptr);
                }
            }

            let mut friendly = read_dev_reg_prop_string(hdev, &dev_info, SPDRP_FRIENDLYNAME);
            if friendly.is_empty() {
                friendly = read_dev_reg_prop_string(hdev, &dev_info, SPDRP_DEVICEDESC);
            }
            if friendly.is_empty() {
                friendly = "Printer Thermal USB".to_string();
            }

            let mut port_name = String::new();
            let hkey: HKEY = SetupDiOpenDeviceInterfaceRegKey(hdev, &iface_data, 0, KEY_READ);
            if !hkey.is_null() && hkey != (INVALID_HANDLE_VALUE as HKEY) {
                let mut reg_type: u32 = 0;
                let mut port_num: u32 = 0;
                let mut buf_size: u32 = std::mem::size_of::<u32>() as u32;
                let rc = RegQueryValueExW(
                    hkey,
                    val_port_num.as_ptr(),
                    null(),
                    &mut reg_type,
                    (&mut port_num as *mut u32) as *mut u8,
                    &mut buf_size,
                );

                if rc == ERROR_SUCCESS && reg_type == REG_DWORD && port_num > 0 {
                    let mut base_type: u32 = 0;
                    let mut base_buf = [0u16; 32];
                    let mut base_bytes = (base_buf.len() * std::mem::size_of::<u16>()) as u32;
                    let base_rc = RegQueryValueExW(
                        hkey,
                        val_base_name.as_ptr(),
                        null(),
                        &mut base_type,
                        base_buf.as_mut_ptr() as *mut u8,
                        &mut base_bytes,
                    );
                    let base_name = if base_rc == ERROR_SUCCESS && base_type == REG_SZ && base_bytes >= 2 {
                        let len = base_buf.iter().position(|&c| c == 0).unwrap_or(base_buf.len());
                        let s = std::ffi::OsString::from_wide(&base_buf[..len])
                            .to_string_lossy()
                            .trim()
                            .to_ascii_uppercase();
                        if s.is_empty() {
                            "USB".to_string()
                        } else {
                            s
                        }
                    } else {
                        "USB".to_string()
                    };
                    port_name = format!("{base_name}{port_num:03}");
                }
                RegCloseKey(hkey);
            }

            if port_name.is_empty() {
                port_name = format!("USB{member_index:03}");
            }

            if !device_path.is_empty() {
                devices.push(ActiveUsbPrinter {
                    port_name,
                    device_path,
                    friendly_name: friendly,
                });
            }
        }

        SetupDiDestroyDeviceInfoList(hdev);
        Some(devices)
    }
}

fn send_raw_bytes_usb_direct(
    device_path: &str,
    data: &[u8],
    cancel_flag: &AtomicBool,
) -> Result<(), String> {
    if data.is_empty() {
        return Err("Data struk kosong.".to_string());
    }
    if cancel_flag.load(Ordering::SeqCst) {
        return Err("Pencetakan dibatalkan.".to_string());
    }

    let wide_path = to_wide_null(device_path);
    unsafe {
        let handle = CreateFileW(
            wide_path.as_ptr(),
            GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            null(),
            OPEN_EXISTING,
            0,
            null_mut(),
        );
        if handle == INVALID_HANDLE_VALUE || handle.is_null() {
            let code = GetLastError();
            return Err(format!(
                "Port USB printer sedang sibuk atau terputus (Win32 error {code}). Pastikan kabel USB terpasang dan printer menyala."
            ));
        }

        let mut offset = 0usize;
        let mut write_err: Option<String> = None;
        while offset < data.len() {
            if cancel_flag.load(Ordering::SeqCst) {
                write_err = Some("Pencetakan dibatalkan.".to_string());
                break;
            }
            let chunk_len = (data.len() - offset).min(4096) as u32;
            let mut written: u32 = 0;
            if WriteFile(
                handle,
                data[offset..].as_ptr(),
                chunk_len,
                &mut written,
                null_mut(),
            ) == 0
                || written == 0
            {
                let code = GetLastError();
                write_err = Some(format!(
                    "Gagal mengirim data langsung ke kabel USB printer (Win32 error {code})."
                ));
                break;
            }
            offset += written as usize;
        }

        if write_err.is_none() {
            FlushFileBuffers(handle);
        }
        CloseHandle(handle);

        match write_err {
            Some(err) => Err(err),
            None => Ok(()),
        }
    }
}

fn is_com_port_present(port_token: &str) -> bool {
    let clean = port_token.trim().trim_end_matches(':');
    if clean.is_empty() {
        return false;
    }
    let wide = to_wide_null(clean);
    let mut target_buf = [0u16; 260];
    unsafe { QueryDosDeviceW(wide.as_ptr(), target_buf.as_mut_ptr(), target_buf.len() as u32) != 0 }
}

fn is_virtual_port_token(tok: &str) -> bool {
    matches!(tok, "PORTPROMPT" | "NUL" | "FILE" | "SHRFAX" | "XPSPORT" | "FAX")
}

fn is_usb_port_token(tok: &str) -> bool {
    tok.len() > 3 && tok.starts_with("USB") && tok[3..].bytes().all(|b| b.is_ascii_digit())
}

fn is_com_port_token(tok: &str) -> bool {
    tok.len() > 3 && tok.starts_with("COM") && tok[3..].bytes().all(|b| b.is_ascii_digit())
}

fn evaluate_port_and_spool_status<F>(
    printer_name: &str,
    port_name: &str,
    attributes: u32,
    status: u32,
    active_usb_devices: Option<&[ActiveUsbPrinter]>,
    com_checker: F,
) -> (bool, String, String)
where
    F: Fn(&str) -> bool,
{
    let raw_port = port_name.trim().to_string();
    if is_virtual_printer(printer_name) {
        return (false, "Printer virtual (bukan thermal)".to_string(), raw_port);
    }

    let tokens: Vec<String> = port_name
        .split(',')
        .map(|s| s.trim().trim_end_matches(':').to_ascii_uppercase())
        .filter(|s| !s.is_empty())
        .collect();

    if !tokens.is_empty() && tokens.iter().all(|t| is_virtual_port_token(t)) {
        return (false, "Printer virtual (bukan thermal)".to_string(), raw_port);
    }

    let usb_tokens: Vec<&String> = tokens.iter().filter(|t| is_usb_port_token(t)).collect();
    let com_tokens: Vec<&String> = tokens.iter().filter(|t| is_com_port_token(t)).collect();

    if !usb_tokens.is_empty() {
        if let Some(devices) = active_usb_devices {
            if let Some(exact) = devices
                .iter()
                .find(|d| usb_tokens.iter().any(|t| d.port_name.eq_ignore_ascii_case(t)))
            {
                let (spool_ok, spool_text) = evaluate_printer_status(attributes, status);
                if !spool_ok && (status & (PRINTER_STATUS_PAPER_OUT | PRINTER_STATUS_DOOR_OPEN | PRINTER_STATUS_PAUSED | PRINTER_STATUS_ERROR)) != 0 {
                    return (false, spool_text.to_string(), exact.port_name.clone());
                }
                if !spool_ok {
                    return (
                        true,
                        format!("Siap (USB Langsung • {})", exact.port_name),
                        exact.port_name.clone(),
                    );
                }
                return (true, "Siap (Online)".to_string(), exact.port_name.clone());
            }

            if devices.len() == 1 {
                let target = &devices[0];
                if (status & (PRINTER_STATUS_PAPER_OUT | PRINTER_STATUS_DOOR_OPEN | PRINTER_STATUS_PAUSED | PRINTER_STATUS_ERROR)) != 0 {
                    let (_, spool_text) = evaluate_printer_status(attributes, status);
                    return (false, spool_text.to_string(), target.port_name.clone());
                }
                return (
                    true,
                    format!("Siap (USB Langsung • {})", target.port_name),
                    target.port_name.clone(),
                );
            }

            if devices.len() > 1 {
                let first_usb = usb_tokens[0];
                let mut ports: Vec<&str> = devices.iter().map(|d| d.port_name.as_str()).collect();
                ports.sort_unstable();
                return (
                    false,
                    format!(
                        "Salah port USB (driver di {first_usb}, kabel di {})",
                        ports.join(", ")
                    ),
                    raw_port,
                );
            }

            // devices.is_empty(): periksa apakah COM fallback ikut terpasang
            if !com_tokens.is_empty() && com_tokens.iter().any(|t| com_checker(t)) {
                let (online, text) = evaluate_printer_status(attributes, status);
                return (online, text.to_string(), raw_port);
            }

            return (false, "Kabel USB tercabut / printer mati".to_string(), raw_port);
        }
    }

    if !com_tokens.is_empty() && !com_tokens.iter().any(|t| com_checker(t)) {
        return (
            false,
            format!("Port {} tidak terdeteksi / tercabut", com_tokens[0]),
            raw_port,
        );
    }

    let (online, text) = evaluate_printer_status(attributes, status);
    (online, text.to_string(), raw_port)
}

unsafe fn inspect_printer_handle_raw(handle: HANDLE) -> Option<(String, u32, u32, u32)> {
    let mut needed: u32 = 0;
    GetPrinterW(handle, 2, null_mut(), 0, &mut needed);
    if needed == 0 {
        return None;
    }
    let mut buf = vec![0u8; needed as usize];
    if GetPrinterW(handle, 2, buf.as_mut_ptr(), needed, &mut needed) == 0 {
        return None;
    }
    let info = &*(buf.as_ptr() as *const PRINTER_INFO_2W);
    let port_name = pwstr_to_string(info.pPortName).trim().to_string();
    Some((port_name, info.Attributes, info.Status, info.cJobs))
}

fn get_default_printer_name() -> String {
    unsafe {
        let mut needed: u32 = 0;
        GetDefaultPrinterW(null_mut(), &mut needed);
        if needed == 0 {
            return String::new();
        }
        let mut buf = vec![0u16; needed as usize];
        if GetDefaultPrinterW(buf.as_mut_ptr(), &mut needed) != 0 {
            pwstr_to_string(buf.as_ptr())
        } else {
            String::new()
        }
    }
}

pub fn get_installed_printers() -> Vec<InstalledPrinterInfo> {
    let default_name = get_default_printer_name();
    let active_usb = get_active_usb_print_devices();
    let mut list: Vec<InstalledPrinterInfo> = Vec::new();
    let flags = PRINTER_ENUM_LOCAL | PRINTER_ENUM_CONNECTIONS;

    unsafe {
        let mut bytes_needed: u32 = 0;
        let mut count: u32 = 0;
        EnumPrintersW(flags, null_mut(), 2, null_mut(), 0, &mut bytes_needed, &mut count);
        if bytes_needed > 0 {
            let mut buffer = vec![0u8; bytes_needed as usize];
            let ok: BOOL = EnumPrintersW(
                flags,
                null_mut(),
                2,
                buffer.as_mut_ptr(),
                bytes_needed,
                &mut bytes_needed,
                &mut count,
            );
            if ok != 0 && count > 0 {
                let infos = std::slice::from_raw_parts(
                    buffer.as_ptr() as *const PRINTER_INFO_2W,
                    count as usize,
                );
                for info in infos {
                    let raw_name = pwstr_to_string(info.pPrinterName);
                    let trimmed = raw_name.trim().to_string();
                    if trimmed.is_empty() {
                        continue;
                    }
                    if list.iter().any(|p| p.name.eq_ignore_ascii_case(&trimmed)) {
                        continue;
                    }
                    let port_name = pwstr_to_string(info.pPortName).trim().to_string();
                    let is_default =
                        !default_name.is_empty() && trimmed.eq_ignore_ascii_case(&default_name);
                    let is_thermal = is_thermal_name(&trimmed);
                    let (is_online, status_text, effective_port) = evaluate_port_and_spool_status(
                        &trimmed,
                        &port_name,
                        info.Attributes,
                        info.Status,
                        active_usb.as_deref(),
                        is_com_port_present,
                    );
                    list.push(InstalledPrinterInfo {
                        address: format!("winspool:{trimmed}"),
                        name: trimmed,
                        transport: "winspool".to_string(),
                        port_name: effective_port,
                        is_default,
                        is_thermal_candidate: is_thermal,
                        is_online,
                        status_text,
                        queued_jobs: info.cJobs,
                    });
                }
            }
        }
    }

    if let Some(devices) = active_usb.as_ref() {
        for dev in devices {
            let already_covered = list.iter().any(|p| {
                p.is_online
                    && !is_virtual_printer(&p.name)
                    && p.port_name.eq_ignore_ascii_case(&dev.port_name)
            });
            if !already_covered {
                let display = if dev.friendly_name.eq_ignore_ascii_case("USB Printing Support") {
                    format!("Printer USB ({})", dev.port_name)
                } else {
                    format!("{} (USB Langsung)", dev.friendly_name)
                };
                list.push(InstalledPrinterInfo {
                    address: format!("usbdirect:{}", dev.port_name),
                    name: display,
                    transport: "winspool".to_string(),
                    port_name: dev.port_name.clone(),
                    is_default: false,
                    is_thermal_candidate: true,
                    is_online: true,
                    status_text: format!("Siap (USB Langsung • {})", dev.port_name),
                    queued_jobs: 0,
                });
            }
        }
    }

    list.sort_by(|a, b| {
        b.is_online
            .cmp(&a.is_online)
            .then_with(|| b.is_thermal_candidate.cmp(&a.is_thermal_candidate))
            .then_with(|| (!is_virtual_printer(&a.name)).cmp(&(!is_virtual_printer(&b.name))))
            .then_with(|| b.is_default.cmp(&a.is_default))
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });

    list
}

fn match_installed_printer<'a>(
    installed: &'a [InstalledPrinterInfo],
    needle_raw: &str,
) -> Option<&'a InstalledPrinterInfo> {
    let needle = normalize_printer_name(needle_raw);
    if needle.is_empty() {
        return None;
    }
    if let Some(found) = installed
        .iter()
        .find(|p| p.name.eq_ignore_ascii_case(&needle) || p.address.eq_ignore_ascii_case(&needle))
    {
        return Some(found);
    }
    if needle.len() >= 10 && needle[..10].eq_ignore_ascii_case("usbdirect:") {
        return installed
            .iter()
            .find(|p| p.is_online && p.address.to_ascii_lowercase().starts_with("usbdirect:"));
    }
    None
}

pub fn resolve_target_printer_from(
    installed: &[InstalledPrinterInfo],
    requested: Option<&str>,
    preferred: Option<&str>,
) -> Option<String> {
    if installed.is_empty() {
        return None;
    }

    if let Some(req_raw) = requested {
        if let Some(found) = match_installed_printer(installed, req_raw) {
            return Some(if found.address.starts_with("usbdirect:") {
                found.address.clone()
            } else {
                found.name.clone()
            });
        }
    }

    if let Some(pref_raw) = preferred {
        if let Some(found) = match_installed_printer(installed, pref_raw) {
            return Some(if found.address.starts_with("usbdirect:") {
                found.address.clone()
            } else {
                found.name.clone()
            });
        }
    }

    if let Some(online_thermal) = installed
        .iter()
        .find(|p| p.is_online && p.is_thermal_candidate)
    {
        return Some(if online_thermal.address.starts_with("usbdirect:") {
            online_thermal.address.clone()
        } else {
            online_thermal.name.clone()
        });
    }

    if let Some(online_def_real) = installed
        .iter()
        .find(|p| p.is_online && p.is_default && !is_virtual_printer(&p.name))
    {
        return Some(online_def_real.name.clone());
    }

    if let Some(online_real) = installed
        .iter()
        .find(|p| p.is_online && !is_virtual_printer(&p.name))
    {
        return Some(if online_real.address.starts_with("usbdirect:") {
            online_real.address.clone()
        } else {
            online_real.name.clone()
        });
    }

    if let Some(thermal) = installed.iter().find(|p| p.is_thermal_candidate) {
        return Some(thermal.name.clone());
    }

    installed
        .iter()
        .find(|p| !is_virtual_printer(&p.name))
        .map(|p| p.name.clone())
}

pub fn resolve_target_printer(requested: Option<&str>, preferred: Option<&str>) -> Option<String> {
    let installed = get_installed_printers();
    resolve_target_printer_from(&installed, requested, preferred)
}

fn describe_job_error(status: u32) -> &'static str {
    if (status & JOB_STATUS_PAPEROUT) != 0 {
        "Kertas printer habis"
    } else if (status & JOB_STATUS_PAUSED) != 0 {
        "Antrean cetak dijeda (Paused)"
    } else if (status & JOB_STATUS_OFFLINE) != 0 {
        "Printer offline / kabel USB tidak terdeteksi"
    } else if (status & JOB_STATUS_USER_INTERVENTION) != 0 {
        "Printer butuh pengecekan fisik (tutup/kertas)"
    } else if (status & JOB_STATUS_ERROR) != 0 {
        "Error saat mengirim ke port printer"
    } else {
        "Printer belum merespons"
    }
}

unsafe fn verify_job_delivered(
    handle: HANDLE,
    job_id: u32,
    port_label: &str,
    cancel_flag: &AtomicBool,
) -> Result<(), String> {
    for _ in 0..25 {
        if cancel_flag.load(Ordering::SeqCst) {
            SetJobW(handle, job_id, 0, null(), JOB_CONTROL_DELETE);
            return Err("Pencetakan dibatalkan.".to_string());
        }

        let mut needed: u32 = 0;
        GetJobW(handle, job_id, 1, null_mut(), 0, &mut needed);
        if needed == 0 {
            return Ok(());
        }

        let mut buf = vec![0u8; needed as usize];
        if GetJobW(handle, job_id, 1, buf.as_mut_ptr(), needed, &mut needed) == 0 {
            return Ok(());
        }

        let job = &*(buf.as_ptr() as *const JOB_INFO_1W);
        let st = job.Status;

        if (st
            & (JOB_STATUS_ERROR
                | JOB_STATUS_OFFLINE
                | JOB_STATUS_PAPEROUT
                | JOB_STATUS_PAUSED
                | JOB_STATUS_USER_INTERVENTION))
            != 0
        {
            SetJobW(handle, job_id, 0, null(), JOB_CONTROL_DELETE);
            let reason = describe_job_error(st);
            return Err(format!(
                "{reason} (Port {port_label}). Periksa kabel USB dan daya printer."
            ));
        }

        if (st & (JOB_STATUS_COMPLETE | JOB_STATUS_PRINTED)) != 0 {
            return Ok(());
        }

        std::thread::sleep(Duration::from_millis(100));
    }

    SetJobW(handle, job_id, 0, null(), JOB_CONTROL_DELETE);
    Err(format!(
        "Data tertahan di antrean Windows (Port {port_label}) dan printer fisik tidak merespons. Periksa kabel USB, daya printer, atau cek Port USB di Printer Properties Windows."
    ))
}

fn find_matching_usb_device<'a>(
    active_usb: &'a [ActiveUsbPrinter],
    port_name: &str,
) -> Option<(&'a ActiveUsbPrinter, bool)> {
    let tokens: Vec<String> = port_name
        .split(',')
        .map(|s| s.trim().trim_end_matches(':').to_ascii_uppercase())
        .filter(|s| !s.is_empty())
        .collect();
    if let Some(exact) = active_usb
        .iter()
        .find(|d| tokens.iter().any(|t| d.port_name.eq_ignore_ascii_case(t)))
    {
        return Some((exact, false));
    }
    if active_usb.len() == 1 {
        return Some((&active_usb[0], true));
    }
    None
}

pub fn send_raw_bytes(
    printer_name: &str,
    data: &[u8],
    cancel_flag: &AtomicBool,
) -> Result<(), String> {
    let clean_target = normalize_printer_name(printer_name);
    if clean_target.is_empty() {
        return Err("Printer USB Windows belum dipilih atau belum terpasang.".to_string());
    }
    if data.is_empty() {
        return Err("Data struk kosong.".to_string());
    }
    if cancel_flag.load(Ordering::SeqCst) {
        return Err("Pencetakan dibatalkan.".to_string());
    }

    let active_usb = get_active_usb_print_devices();

    if clean_target.len() >= 10 && clean_target[..10].eq_ignore_ascii_case("usbdirect:") {
        let port_hint = clean_target[10..].trim();
        let list = active_usb.unwrap_or_default();
        if let Some((dev, _)) = find_matching_usb_device(&list, port_hint) {
            return send_raw_bytes_usb_direct(&dev.device_path, data, cancel_flag);
        }
        return Err("Kabel USB printer tercabut atau printer sedang mati.".to_string());
    }

    let wide_printer = to_wide_null(&clean_target);
    let wide_doc = to_wide_null("Aristotle POS Struk");
    let wide_raw = to_wide_null("RAW");

    unsafe {
        let mut handle: HANDLE = null_mut();
        if OpenPrinterW(wide_printer.as_ptr() as *mut u16, &mut handle, null()) == 0
            || handle.is_null()
        {
            if let Some(list) = active_usb.as_ref() {
                if list.len() == 1 {
                    return send_raw_bytes_usb_direct(&list[0].device_path, data, cancel_flag);
                }
            }
            let code = GetLastError();
            return Err(format!(
                "Printer {clean_target} tidak dapat dibuka (Win32 error {code})."
            ));
        }

        let (raw_port, attrs, status, _) =
            inspect_printer_handle_raw(handle).unwrap_or_else(|| (String::new(), 0, 0, 0));
        let (is_online, status_text, effective_port) = evaluate_port_and_spool_status(
            &clean_target,
            &raw_port,
            attrs,
            status,
            active_usb.as_deref(),
            is_com_port_present,
        );
        let port_label = if effective_port.is_empty() {
            "-".to_string()
        } else {
            effective_port.clone()
        };

        if !is_online {
            ClosePrinter(handle);
            return Err(format!(
                "Printer {clean_target} sedang {status_text} (Port {port_label}). Pastikan printer menyala, kabel USB terpasang di port yang cocok, dan 'Use Printer Offline' tidak aktif."
            ));
        }

        let has_usb_port = raw_port
            .split(',')
            .map(|s| s.trim().trim_end_matches(':').to_ascii_uppercase())
            .any(|t| is_usb_port_token(&t));
        let direct_candidate: Option<(&ActiveUsbPrinter, bool)> = if has_usb_port {
            active_usb
                .as_deref()
                .and_then(|list| find_matching_usb_device(list, &raw_port))
        } else {
            None
        };

        let spool_is_offline = (attrs & PRINTER_ATTRIBUTE_WORK_OFFLINE) != 0
            || (status
                & (PRINTER_STATUS_OFFLINE | PRINTER_STATUS_NOT_AVAILABLE))
                != 0;
        if let Some((usb_dev, port_mismatched)) = direct_candidate {
            if port_mismatched || spool_is_offline {
                ClosePrinter(handle);
                return send_raw_bytes_usb_direct(&usb_dev.device_path, data, cancel_flag);
            }
        }

        let mut doc_started = false;
        let mut page_started = false;
        let mut job_id: u32 = 0;

        let write_result = (|| -> Result<(), String> {
            let di = DOC_INFO_1W {
                pDocName: wide_doc.as_ptr() as *mut u16,
                pOutputFile: null_mut(),
                pDatatype: wide_raw.as_ptr() as *mut u16,
            };

            job_id = StartDocPrinterW(handle, 1, &di);
            if job_id == 0 {
                let code = GetLastError();
                return Err(format!(
                    "Gagal memulai antrean cetak ke {clean_target} (Win32 error {code})."
                ));
            }
            doc_started = true;

            if StartPagePrinter(handle) == 0 {
                let code = GetLastError();
                return Err(format!(
                    "Gagal memulai halaman cetak ke {clean_target} (Win32 error {code})."
                ));
            }
            page_started = true;

            if cancel_flag.load(Ordering::SeqCst) {
                return Err("Pencetakan dibatalkan.".to_string());
            }

            let mut offset = 0usize;
            while offset < data.len() {
                if cancel_flag.load(Ordering::SeqCst) {
                    return Err("Pencetakan dibatalkan.".to_string());
                }
                let chunk_len = (data.len() - offset).min(4096) as u32;
                let mut written: u32 = 0;
                let ptr = data[offset..].as_ptr() as *const _;
                if WritePrinter(handle, ptr, chunk_len, &mut written) == 0 || written == 0 {
                    let code = GetLastError();
                    return Err(format!(
                        "Gagal mengirim data ke printer {clean_target} (Win32 error {code})."
                    ));
                }
                offset += written as usize;
            }

            Ok(())
        })();

        if page_started {
            EndPagePrinter(handle);
        }
        if doc_started {
            EndDocPrinter(handle);
        }

        let final_result = match write_result {
            Ok(()) if job_id > 0 => {
                verify_job_delivered(handle, job_id, &port_label, cancel_flag)
            }
            other => other,
        };

        ClosePrinter(handle);

        if final_result.is_err() && !cancel_flag.load(Ordering::SeqCst) {
            if let Some((usb_dev, _)) = direct_candidate {
                return send_raw_bytes_usb_direct(&usb_dev.device_path, data, cancel_flag);
            }
        }
        final_result
    }
}

pub fn clear_printer_queue(printer_name: &str) -> Result<u32, String> {
    let clean = normalize_printer_name(printer_name);
    let target = resolve_target_printer(
        if clean.is_empty() {
            None
        } else {
            Some(clean.as_str())
        },
        None,
    )
    .ok_or_else(|| "Belum ada printer Windows yang terpasang.".to_string())?;

    let wide_printer = to_wide_null(&target);
    unsafe {
        let mut handle: HANDLE = null_mut();
        if OpenPrinterW(wide_printer.as_ptr() as *mut u16, &mut handle, null()) == 0
            || handle.is_null()
        {
            let code = GetLastError();
            return Err(format!(
                "Printer {target} tidak dapat dibuka (Win32 error {code})."
            ));
        }

        let mut needed: u32 = 0;
        let mut count: u32 = 0;
        EnumJobsW(handle, 0, 128, 1, null_mut(), 0, &mut needed, &mut count);
        let mut deleted: u32 = 0;

        if needed > 0 {
            let mut buf = vec![0u8; needed as usize];
            if EnumJobsW(
                handle,
                0,
                128,
                1,
                buf.as_mut_ptr(),
                needed,
                &mut needed,
                &mut count,
            ) != 0
                && count > 0
            {
                let jobs = std::slice::from_raw_parts(
                    buf.as_ptr() as *const JOB_INFO_1W,
                    count as usize,
                );
                for job in jobs {
                    if SetJobW(handle, job.JobId, 0, null(), JOB_CONTROL_DELETE) != 0 {
                        deleted += 1;
                    }
                }
            }
        }

        ClosePrinter(handle);
        Ok(deleted)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_usb(port: &str) -> ActiveUsbPrinter {
        ActiveUsbPrinter {
            port_name: port.to_string(),
            device_path: format!(r"\\?\usb#mock#{port}"),
            friendly_name: "YICHIP POS58 Printer".to_string(),
        }
    }

    #[test]
    fn evaluate_usb_plugged_and_unplugged() {
        let active = vec![mk_usb("USB001")];

        let (ok, text, eff_port) = evaluate_port_and_spool_status(
            "POS-58",
            "USB001",
            0,
            0,
            Some(&active),
            |_| false,
        );
        assert!(ok);
        assert_eq!(text, "Siap (Online)");
        assert_eq!(eff_port, "USB001");

        let (ok_offline_bypass, text_offline_bypass, _) = evaluate_port_and_spool_status(
            "POS-58(copy of 1)",
            "USB001",
            PRINTER_ATTRIBUTE_WORK_OFFLINE,
            PRINTER_STATUS_OFFLINE,
            Some(&active),
            |_| false,
        );
        assert!(ok_offline_bypass);
        assert!(text_offline_bypass.contains("USB Langsung"));

        let empty: Vec<ActiveUsbPrinter> = Vec::new();
        let (ok_unplugged, text_unplugged, _) = evaluate_port_and_spool_status(
            "POS-58(copy of 1)",
            "USB001",
            0,
            0,
            Some(&empty),
            |_| false,
        );
        assert!(!ok_unplugged);
        assert_eq!(text_unplugged, "Kabel USB tercabut / printer mati");
    }

    #[test]
    fn evaluate_usb_auto_bridge_and_multi_port_mismatch() {
        let single_usb2 = vec![mk_usb("USB002")];
        let (ok_bridge, text_bridge, eff_port) = evaluate_port_and_spool_status(
            "POS-58(copy of 1)",
            "USB001",
            PRINTER_ATTRIBUTE_WORK_OFFLINE,
            0,
            Some(&single_usb2),
            |_| false,
        );
        assert!(ok_bridge);
        assert!(text_bridge.contains("USB Langsung"));
        assert!(text_bridge.contains("USB002"));
        assert_eq!(eff_port, "USB002");

        let two_usb = vec![mk_usb("USB002"), mk_usb("USB003")];
        let (ok_mismatch, text_mismatch, _) = evaluate_port_and_spool_status(
            "POS-58(copy of 1)",
            "USB001",
            0,
            0,
            Some(&two_usb),
            |_| false,
        );
        assert!(!ok_mismatch);
        assert!(text_mismatch.contains("Salah port USB"));
        assert!(text_mismatch.contains("USB001"));
        assert!(text_mismatch.contains("USB002"));
    }

    #[test]
    fn evaluate_com_virtual_and_spool_flags() {
        let empty: Vec<ActiveUsbPrinter> = Vec::new();

        let (ok_com_off, text_com_off, _) = evaluate_port_and_spool_status(
            "POS-58",
            "COM10:",
            0,
            0,
            Some(&empty),
            |_| false,
        );
        assert!(!ok_com_off);
        assert_eq!(text_com_off, "Port COM10 tidak terdeteksi / tercabut");

        let (ok_com_on, _, _) = evaluate_port_and_spool_status(
            "POS-58",
            "COM10:",
            0,
            0,
            Some(&empty),
            |p| p == "COM10",
        );
        assert!(ok_com_on);

        let (ok_pdf, text_pdf, _) = evaluate_port_and_spool_status(
            "Microsoft Print to PDF",
            "PORTPROMPT:",
            0,
            0,
            Some(&empty),
            |_| false,
        );
        assert!(!ok_pdf);
        assert_eq!(text_pdf, "Printer virtual (bukan thermal)");

        let active = vec![mk_usb("USB001")];
        let (ok_paper, text_paper, _) = evaluate_port_and_spool_status(
            "POS-58",
            "USB001",
            0,
            PRINTER_STATUS_PAPER_OUT,
            Some(&active),
            |_| false,
        );
        assert!(!ok_paper);
        assert_eq!(text_paper, "Kertas habis");
    }

    #[test]
    fn host_installed_printers_smoke() {
        let active_usb = get_active_usb_print_devices();
        println!("Active USBPRINT devices: {:?}", active_usb);
        let list = get_installed_printers();
        for p in &list {
            println!(
                "Printer: name={:?}, addr={:?}, port={:?}, online={}, status={:?}",
                p.name, p.address, p.port_name, p.is_online, p.status_text
            );
        }
    }
}
