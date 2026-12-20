# Aristotle POS v1.2.124

**Tanggal Rilis:** 2026-12-20

## Unduh Aplikasi

| Platform | Jenis Paket | Tautan Unduh |
| --- | --- | --- |
| Windows PC / Laptop | Installer Resmi (.msi) | [Unduh Windows MSI](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.124/Aristotle-POS-Windows.msi) |
| Windows PC / Laptop | Wizard Setup (.exe) | [Unduh Windows Setup](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.124/Aristotle-POS-Setup.exe) |
| Windows PC / Laptop | Portabel Langsung (.exe) | [Unduh Windows Portabel](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.124/Aristotle-POS-Windows.exe) |
| Windows PC / Laptop 32-bit | Installer Resmi (.msi) | [Unduh Windows 32-bit MSI](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.124/Aristotle-POS-Windows-x86.msi) |
| Windows PC / Laptop 32-bit | Wizard Setup (.exe) | [Unduh Windows 32-bit Setup](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.124/Aristotle-POS-Setup-x86.exe) |
| Windows PC / Laptop 32-bit | Portabel Langsung (.exe) | [Unduh Windows 32-bit Portabel](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.124/Aristotle-POS-Windows-x86.exe) |
| Android HP / Tablet | Aplikasi Android (.apk) | [Unduh Android APK](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.124/Aristotle-POS.apk) |
| Web / PWA | Buka Langsung di Browser | [Buka Web / PWA](https://miezlearning.github.io/aristotle-pos/) |

## Perubahan pada Versi Ini

- Tambahkan kalibrasi jam server Firestore & antrean print_jobs terbaru-duluan agar cetak lintas perangkat HP dan Desktop tidak pernah tersumbat atau kedaluwarsa palsu
- Perbaiki koneksi Bluetooth Android (Xiaomi HyperOS + RPP02N) dengan 3-tier Insecure SPP, serialisasi Cek tanpa bentrok, promosi socket langsung siap cetak, dan lepas otomatis saat idle
- Bersihkan otomatis daftar printer asing sisa sinkronisasi lama antar Windows dan Android serta samakan status & urutan Semua Printer Toko di HP dan Desktop
- Rapikan izin AndroidManifest (hapus izin galeri tidak perlu & batasi izin lokasi ke Android 11 ke bawah)

---
Checklist integritas file (`.sha256`) tersedia di daftar **Assets** di bawah. Pembaruan juga bisa diperiksa langsung dari dalam aplikasi.
