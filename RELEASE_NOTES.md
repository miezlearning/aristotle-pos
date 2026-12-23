# Aristotle POS v1.2.130

**Tanggal Rilis:** 2026-12-23

## Unduh Aplikasi

| Platform | Jenis Paket | Tautan Unduh |
| --- | --- | --- |
| Windows PC / Laptop | Installer Resmi (.msi) | [Unduh Windows MSI](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.130/Aristotle-POS-Windows.msi) |
| Windows PC / Laptop | Wizard Setup (.exe) | [Unduh Windows Setup](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.130/Aristotle-POS-Setup.exe) |
| Windows PC / Laptop | Portabel Langsung (.exe) | [Unduh Windows Portabel](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.130/Aristotle-POS-Windows.exe) |
| Windows PC / Laptop 32-bit | Installer Resmi (.msi) | [Unduh Windows 32-bit MSI](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.130/Aristotle-POS-Windows-x86.msi) |
| Windows PC / Laptop 32-bit | Wizard Setup (.exe) | [Unduh Windows 32-bit Setup](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.130/Aristotle-POS-Setup-x86.exe) |
| Windows PC / Laptop 32-bit | Portabel Langsung (.exe) | [Unduh Windows 32-bit Portabel](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.130/Aristotle-POS-Windows-x86.exe) |
| Android HP / Tablet | Aplikasi Android (.apk) | [Unduh Android APK](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.130/Aristotle-POS.apk) |
| Web / PWA | Buka Langsung di Browser | [Buka Web / PWA](https://miezlearning.github.io/aristotle-pos/) |

## Perubahan pada Versi Ini

- Perkuat sinyal ESC/POS pembuka laci (Pin 2/5 100ms, Sinyal kuat 200ms), tambahkan mode Kompatibel (DLE DC4 / BEL), dan awali perintah standalone dengan ESC @
- Perbaiki Tes Buka Laci 4 tahap untuk printer lokal maupun jaringan multi-device dengan abort dini saat gagal, simpan dropdown otomatis, dan sinkronisasi custom select
- Perbaiki jalur buka laci Android USB OTG, cegah fallthrough ganda di Windows spooler, perjelas peringatan mode Dialog Browser, dan buat status laci lebih akurat

---
Checklist integritas file (`.sha256`) tersedia di daftar **Assets** di bawah. Pembaruan juga bisa diperiksa langsung dari dalam aplikasi.
