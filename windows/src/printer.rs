use std::ffi::OsStr;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, Ordering};
use serde::Serialize;
use windows_sys::Win32::Foundation::{GetLastError, BOOL, HANDLE};
use windows_sys::Win32::Graphics::Printing::{
    ClosePrinter, EndDocPrinter, EndPagePrinter, EnumPrintersW, GetDefaultPrinterW, OpenPrinterW,
    StartDocPrinterW, StartPagePrinter, WritePrinter, DOC_INFO_1W, PRINTER_ENUM_CONNECTIONS,
    PRINTER_ENUM_LOCAL, PRINTER_INFO_2W,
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
    pub is_default: bool,
    pub is_thermal_candidate: bool,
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
                    let is_default = !default_name.is_empty() && trimmed.eq_ignore_ascii_case(&default_name);
                    let is_thermal = is_thermal_name(&trimmed);
                    list.push(InstalledPrinterInfo {
                        address: format!("winspool:{trimmed}"),
                        name: trimmed,
                        transport: "winspool".to_string(),
                        is_default,
                        is_thermal_candidate: is_thermal,
                    });
                }
            }
        }
    }

    list.sort_by(|a, b| {
        b.is_thermal_candidate
            .cmp(&a.is_thermal_candidate)
            .then_with(|| (!is_virtual_printer(&a.name)).cmp(&(!is_virtual_printer(&b.name))))
            .then_with(|| b.is_default.cmp(&a.is_default))
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });

    list
}

pub fn resolve_target_printer(requested: Option<&str>, preferred: Option<&str>) -> Option<String> {
    let installed = get_installed_printers();
    if installed.is_empty() {
        return None;
    }

    if let Some(req_raw) = requested {
        let req = normalize_printer_name(req_raw);
        if !req.is_empty() {
            if let Some(found) = installed.iter().find(|p| p.name.eq_ignore_ascii_case(&req)) {
                return Some(found.name.clone());
            }
        }
    }

    if let Some(pref_raw) = preferred {
        let pref = normalize_printer_name(pref_raw);
        if !pref.is_empty() {
            if let Some(found) = installed.iter().find(|p| p.name.eq_ignore_ascii_case(&pref)) {
                return Some(found.name.clone());
            }
        }
    }

    if let Some(thermal) = installed.iter().find(|p| p.is_thermal_candidate) {
        return Some(thermal.name.clone());
    }

    if let Some(def_real) = installed.iter().find(|p| p.is_default && !is_virtual_printer(&p.name)) {
        return Some(def_real.name.clone());
    }

    installed
        .iter()
        .find(|p| !is_virtual_printer(&p.name))
        .map(|p| p.name.clone())
}

pub fn send_raw_bytes(
    printer_name: &str,
    data: &[u8],
    cancel_flag: &AtomicBool,
) -> Result<(), String> {
    if printer_name.trim().is_empty() {
        return Err("Printer USB Windows belum dipilih atau belum terpasang.".to_string());
    }
    if data.is_empty() {
        return Err("Data struk kosong.".to_string());
    }
    if cancel_flag.load(Ordering::SeqCst) {
        return Err("Pencetakan dibatalkan.".to_string());
    }

    let wide_printer = to_wide_null(printer_name);
    let wide_doc = to_wide_null("Aristotle POS Struk");
    let wide_raw = to_wide_null("RAW");

    unsafe {
        let mut handle: HANDLE = null_mut();
        if OpenPrinterW(wide_printer.as_ptr() as *mut u16, &mut handle, null()) == 0 || handle.is_null() {
            let code = GetLastError();
            return Err(format!("Printer {printer_name} tidak dapat dibuka (Win32 error {code})."));
        }

        let mut doc_started = false;
        let mut page_started = false;

        let result = (|| -> Result<(), String> {
            let di = DOC_INFO_1W {
                pDocName: wide_doc.as_ptr() as *mut u16,
                pOutputFile: null_mut(),
                pDatatype: wide_raw.as_ptr() as *mut u16,
            };

            let job_id = StartDocPrinterW(handle, 1, &di);
            if job_id == 0 {
                let code = GetLastError();
                return Err(format!("Gagal memulai antrean cetak ke {printer_name} (Win32 error {code})."));
            }
            doc_started = true;

            if StartPagePrinter(handle) == 0 {
                let code = GetLastError();
                return Err(format!("Gagal memulai halaman cetak ke {printer_name} (Win32 error {code})."));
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
                    return Err(format!("Gagal mengirim data ke printer {printer_name} (Win32 error {code})."));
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
        ClosePrinter(handle);
        result
    }
}
