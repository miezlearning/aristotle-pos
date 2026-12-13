use std::ffi::OsStr;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use serde::Serialize;
use windows_sys::Win32::Foundation::{GetLastError, BOOL, HANDLE};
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

unsafe fn inspect_printer_handle(handle: HANDLE) -> Option<(String, bool, &'static str, u32)> {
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
    let (is_online, status_text) = evaluate_printer_status(info.Attributes, info.Status);
    Some((port_name, is_online, status_text, info.cJobs))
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
                    let port_name = pwstr_to_string(info.pPortName).trim().to_string();
                    let is_default =
                        !default_name.is_empty() && trimmed.eq_ignore_ascii_case(&default_name);
                    let is_thermal = is_thermal_name(&trimmed);
                    let (is_online, status_text) =
                        evaluate_printer_status(info.Attributes, info.Status);
                    list.push(InstalledPrinterInfo {
                        address: format!("winspool:{trimmed}"),
                        name: trimmed,
                        transport: "winspool".to_string(),
                        port_name,
                        is_default,
                        is_thermal_candidate: is_thermal,
                        is_online,
                        status_text: status_text.to_string(),
                        queued_jobs: info.cJobs,
                    });
                }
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

    if let Some(online_thermal) = installed
        .iter()
        .find(|p| p.is_online && p.is_thermal_candidate)
    {
        return Some(online_thermal.name.clone());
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
        return Some(online_real.name.clone());
    }

    if let Some(thermal) = installed.iter().find(|p| p.is_thermal_candidate) {
        return Some(thermal.name.clone());
    }

    installed
        .iter()
        .find(|p| !is_virtual_printer(&p.name))
        .map(|p| p.name.clone())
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
        if OpenPrinterW(wide_printer.as_ptr() as *mut u16, &mut handle, null()) == 0
            || handle.is_null()
        {
            let code = GetLastError();
            return Err(format!(
                "Printer {printer_name} tidak dapat dibuka (Win32 error {code})."
            ));
        }

        let (port_name, is_online, status_text, _) = inspect_printer_handle(handle)
            .unwrap_or_else(|| (String::new(), true, "Siap (Online)", 0));
        let port_label = if port_name.is_empty() {
            "-".to_string()
        } else {
            port_name.clone()
        };

        if !is_online {
            ClosePrinter(handle);
            return Err(format!(
                "Printer {printer_name} sedang {status_text} (Port {port_label}). Pastikan printer menyala, kabel USB terpasang di port yang cocok, dan 'Use Printer Offline' tidak aktif."
            ));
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
                    "Gagal memulai antrean cetak ke {printer_name} (Win32 error {code})."
                ));
            }
            doc_started = true;

            if StartPagePrinter(handle) == 0 {
                let code = GetLastError();
                return Err(format!(
                    "Gagal memulai halaman cetak ke {printer_name} (Win32 error {code})."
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
                        "Gagal mengirim data ke printer {printer_name} (Win32 error {code})."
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
