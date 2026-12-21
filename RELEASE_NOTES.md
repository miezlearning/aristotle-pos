# Aristotle POS v1.2.127

**Tanggal Rilis:** 2026-12-21

## Unduh Aplikasi

| Platform | Jenis Paket | Tautan Unduh |
| --- | --- | --- |
| Windows PC / Laptop | Installer Resmi (.msi) | [Unduh Windows MSI](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.127/Aristotle-POS-Windows.msi) |
| Windows PC / Laptop | Wizard Setup (.exe) | [Unduh Windows Setup](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.127/Aristotle-POS-Setup.exe) |
| Windows PC / Laptop | Portabel Langsung (.exe) | [Unduh Windows Portabel](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.127/Aristotle-POS-Windows.exe) |
| Windows PC / Laptop 32-bit | Installer Resmi (.msi) | [Unduh Windows 32-bit MSI](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.127/Aristotle-POS-Windows-x86.msi) |
| Windows PC / Laptop 32-bit | Wizard Setup (.exe) | [Unduh Windows 32-bit Setup](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.127/Aristotle-POS-Setup-x86.exe) |
| Windows PC / Laptop 32-bit | Portabel Langsung (.exe) | [Unduh Windows 32-bit Portabel](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.127/Aristotle-POS-Windows-x86.exe) |
| Android HP / Tablet | Aplikasi Android (.apk) | [Unduh Android APK](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.127/Aristotle-POS.apk) |
| Web / PWA | Buka Langsung di Browser | [Buka Web / PWA](https://miezlearning.github.io/aristotle-pos/) |

## Perubahan pada Versi Ini

- Perketat keamanan Android APK terhadap deteksi false-positive Play Protect: migrasi WebView ke origin HTTPS resmi (WebViewAssetLoader) tanpa flag akses file:// berbahaya
- Ganti izin cleartext global dengan network_security_config HTTPS-only serta komunikasi LAN printer port 8088 khusus IP privat via raw socket
- Tingkatkan target SDK Android ke API 35 (Android 15) dengan dukungan edge-to-edge WindowInsets dan migrasi satu kali data toko (localStorage) otomatis

---
Checklist integritas file (`.sha256`) tersedia di daftar **Assets** di bawah. Pembaruan juga bisa diperiksa langsung dari dalam aplikasi.
