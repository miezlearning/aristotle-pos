# Aristotle POS v1.2.122

**Tanggal Rilis:** 2026-12-20

## Unduh Aplikasi

| Platform | Jenis Paket | Tautan Unduh |
| --- | --- | --- |
| Windows PC / Laptop | Installer Resmi (.msi) | [Unduh Windows MSI](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.122/Aristotle-POS-Windows.msi) |
| Windows PC / Laptop | Wizard Setup (.exe) | [Unduh Windows Setup](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.122/Aristotle-POS-Setup.exe) |
| Windows PC / Laptop | Portabel Langsung (.exe) | [Unduh Windows Portabel](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.122/Aristotle-POS-Windows.exe) |
| Windows PC / Laptop 32-bit | Installer Resmi (.msi) | [Unduh Windows 32-bit MSI](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.122/Aristotle-POS-Windows-x86.msi) |
| Windows PC / Laptop 32-bit | Wizard Setup (.exe) | [Unduh Windows 32-bit Setup](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.122/Aristotle-POS-Setup-x86.exe) |
| Windows PC / Laptop 32-bit | Portabel Langsung (.exe) | [Unduh Windows 32-bit Portabel](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.122/Aristotle-POS-Windows-x86.exe) |
| Android HP / Tablet | Aplikasi Android (.apk) | [Unduh Android APK](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.122/Aristotle-POS.apk) |
| Web / PWA | Buka Langsung di Browser | [Buka Web / PWA](https://miezlearning.github.io/aristotle-pos/) |

## Perubahan pada Versi Ini

- Perbaiki bug rekursi tak terbatas di HP Kasir Sekunder yang menyebabkan lag parah / tertahan di loading 20%, dilengkapi cache status hardware lokal
- Kunci ketat peran Kasir Utama saat sudah ada Kasir Utama aktif online: perangkat baru otomatis masuk sebagai Kasir Sekunder
- Tambahkan tombol Jadikan Utama di Jaringan Printer Toko agar pengalihan Kasir Utama hanya bisa dilakukan secara resmi dari perangkat Kasir Utama
- Isolasi perangkat versi lama (dokumen otoritatif host_authority & status antrean cetak queued/pending) agar tablet belum update tidak menimpa Kasir Utama atau merebut struk

---
Checklist integritas file (`.sha256`) tersedia di daftar **Assets** di bawah. Pembaruan juga bisa diperiksa langsung dari dalam aplikasi.
