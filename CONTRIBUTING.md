# Panduan Kontribusi Aristotle POS

Terima kasih sudah ingin membantu mengembangkan Aristotle POS. Dokumen ini menjelaskan struktur proyek, cara menjalankan secara lokal, dan alur pengajuan perubahan.

## Struktur Proyek

- `index.html`: Antarmuka utama POS (halaman kasir, laporan, kelola menu, dan modal pengaturan).
- `js/app.js`, `js/state.js`, `js/firebase.js`: Pengendali utama aplikasi, penyimpanan lokal, dan sinkronisasi Firebase.
- `js/modules/`: Modul fitur (seperti `printer.js`, `setupWizard.js`, `payment.js`, `pos.js`, `report.js`, `shift.js`, `updater.js`).
- `css/input.css` dan `css/tailwind.css`: Sumber gaya Tailwind dan hasil build CSS minified.
- `windows/`: Proyek desktop .NET 8 WinForms WebView2 (`AristotlePOS.csproj`) dan skrip installer (`Package.wxs`, `AristotlePOS.iss`).
- `android/`: Proyek aplikasi native Android (Gradle + assets web tersinkronisasi).
- `sw.js`: Service Worker untuk dukungan PWA dan cache offline.

## Menjalankan di Komputer Lokal

1. Pasang dependensi Node.js:
   ```bash
   npm install
   ```
2. Jika mengubah kelas tampilan di `index.html` atau `js/`, kompilasi ulang Tailwind CSS:
   ```bash
   npm run build:css
   ```
3. Jalankan server statis dari folder root untuk membuka `index.html`, misalnya:
   ```bash
   python -m http.server 8080
   ```

## Panduan Perubahan dan Pengujian

- Pastikan tidak ada error sintaks JavaScript sebelum commit (`node --check js/app.js`).
- Jika menambahkan modul JS baru yang harus tersedia offline, masukkan path file ke daftar `PRECACHE_ASSETS` di `sw.js`.
- Jika mengubah `index.html`, `js/`, atau `css/` untuk rilis Android, sinkronkan folder aset Android atau gunakan `node scripts/release.js`.
- Hindari meng-commit berkas rahasia (`js/firebase-config.js`, keystore rilis, atau file `.env`) serta hasil build biner (`dist-windows/`, `*.apk`, `*.exe`, `*.msi`).

## Format Commit dan Pull Request

Gunakan pesan commit yang jelas dan singkat, misalnya:

- `feat(printer): tambah dukungan ...`
- `fix(pos): perbaiki hitungan ...`
- `ci(release): perbaiki alur build ...`
- `docs: perbarui panduan ...`

Saat membuka Pull Request, sertakan ringkasan perubahan, platform yang sudah diuji, serta tangkapan layar bila mengubah tampilan antarmuka.
