# Aristotle POS v1.2.121

**Tanggal Rilis:** 2026-12-20

## Unduh Aplikasi

| Platform | Jenis Paket | Tautan Unduh |
| --- | --- | --- |
| Windows PC / Laptop | Installer Resmi (.msi) | [Unduh Windows MSI](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.121/Aristotle-POS-Windows.msi) |
| Windows PC / Laptop | Wizard Setup (.exe) | [Unduh Windows Setup](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.121/Aristotle-POS-Setup.exe) |
| Windows PC / Laptop | Portabel Langsung (.exe) | [Unduh Windows Portabel](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.121/Aristotle-POS-Windows.exe) |
| Windows PC / Laptop 32-bit | Installer Resmi (.msi) | [Unduh Windows 32-bit MSI](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.121/Aristotle-POS-Windows-x86.msi) |
| Windows PC / Laptop 32-bit | Wizard Setup (.exe) | [Unduh Windows 32-bit Setup](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.121/Aristotle-POS-Setup-x86.exe) |
| Windows PC / Laptop 32-bit | Portabel Langsung (.exe) | [Unduh Windows 32-bit Portabel](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.121/Aristotle-POS-Windows-x86.exe) |
| Android HP / Tablet | Aplikasi Android (.apk) | [Unduh Android APK](https://github.com/miezlearning/aristotle-pos/releases/download/v1.2.121/Aristotle-POS.apk) |
| Web / PWA | Buka Langsung di Browser | [Buka Web / PWA](https://miezlearning.github.io/aristotle-pos/) |

## Perubahan pada Versi Ini

- Pilihan peran perangkat sejak awal (Kasir Utama vs Kasir Sekunder) dengan deteksi otomatis host aktif agar beberapa perangkat tidak bentrok
- Jaringan cetak dua arah (Desktop USB Utama dan HP Bluetooth Sekunder) sehingga struk, tiket dapur, laci kasir, dan laporan shift Z bisa dicetak dari perangkat mana saja
- Mode Jeda pada printer lokal tetap menjaga perangkat terhubung ke jaringan printer toko, lengkap dengan strip status Utama & Sekunder di halaman utama POS
- Isolasi konfigurasi hardware printer per perangkat, klaim job cetak atomik + TTL 90 detik anti-dobel/basi, dan perbaikan loop re-render UI 2,5 detik

---
Checklist integritas file (`.sha256`) tersedia di daftar **Assets** di bawah. Pembaruan juga bisa diperiksa langsung dari dalam aplikasi.
