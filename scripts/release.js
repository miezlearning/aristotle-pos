/**
 * Automation Script for Aristotle POS Releases
 * Usage:
 *   node scripts/release.js [versionName] [changelog items...]
 * Examples:
 *   node scripts/release.js 1.1.4 "Fitur Tiket Dapur" "Peningkatan printer"
 *   node scripts/release.js patch "Perbaikan bug minor"
 */

import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';

const versionJsonPath = path.resolve('version.json');
const gradlePath = path.resolve('android/app/build.gradle');
const indexPath = path.resolve('index.html');
const releaseNotesPath = path.resolve('RELEASE_NOTES.md');

if (!fs.existsSync(versionJsonPath)) {
  console.error('Error: version.json not found!');
  process.exit(1);
}

const currentVersionData = JSON.parse(fs.readFileSync(versionJsonPath, 'utf-8'));
let currentCode = currentVersionData.versionCode || 5;
let currentName = currentVersionData.versionName || '1.1.3';

const args = process.argv.slice(2);
let targetVersion = args[0];
let changelogArgs = args.slice(1);

if (!targetVersion || targetVersion === 'patch') {
  const parts = currentName.split('.').map(Number);
  parts[2] = (parts[2] || 0) + 1;
  targetVersion = parts.join('.');
} else if (targetVersion === 'minor') {
  const parts = currentName.split('.').map(Number);
  parts[1] = (parts[1] || 0) + 1;
  parts[2] = 0;
  targetVersion = parts.join('.');
}

const newVersionCode = currentCode + 1;
const today = new Date().toISOString().split('T')[0];
const changelog = changelogArgs.length > 0 
  ? changelogArgs 
  : currentVersionData.changelog || ['Peningkatan performa dan stabilitas aplikasi'];

console.log(`Bumping version: v${currentName} (code ${currentCode}) -> v${targetVersion} (code ${newVersionCode})`);

// 1. Update version.json
const updatedVersionData = {
  versionCode: newVersionCode,
  versionName: targetVersion,
  apkUrl: `https://github.com/miezlearning/aristotle-pos/releases/download/v${targetVersion}/Aristotle-POS.apk`,
  windowsUrl: `https://github.com/miezlearning/aristotle-pos/releases/download/v${targetVersion}/Aristotle-POS-Windows.exe`,
  windowsMsiUrl: `https://github.com/miezlearning/aristotle-pos/releases/download/v${targetVersion}/Aristotle-POS-Windows.msi`,
  windowsSetupUrl: `https://github.com/miezlearning/aristotle-pos/releases/download/v${targetVersion}/Aristotle-POS-Setup.exe`,
  windowsX86Url: `https://github.com/miezlearning/aristotle-pos/releases/download/v${targetVersion}/Aristotle-POS-Windows-x86.exe`,
  windowsX86MsiUrl: `https://github.com/miezlearning/aristotle-pos/releases/download/v${targetVersion}/Aristotle-POS-Windows-x86.msi`,
  windowsX86SetupUrl: `https://github.com/miezlearning/aristotle-pos/releases/download/v${targetVersion}/Aristotle-POS-Setup-x86.exe`,
  changelog: changelog,
  releaseDate: today
};
fs.writeFileSync(versionJsonPath, JSON.stringify(updatedVersionData, null, 2) + '\n');
console.log('Updated version.json');

// 2b. Update Windows Rust app metadata
const winCargoPath = path.resolve('windows/Cargo.toml');
if (fs.existsSync(winCargoPath)) {
  let cargoToml = fs.readFileSync(winCargoPath, 'utf-8');
  cargoToml = cargoToml.replace(/^version\s*=\s*"[^"]+"/m, `version = "${targetVersion}"`);
  fs.writeFileSync(winCargoPath, cargoToml);
  console.log('Updated windows/Cargo.toml');
}
const winMainRsPath = path.resolve('windows/src/main.rs');
if (fs.existsSync(winMainRsPath)) {
  let mainRs = fs.readFileSync(winMainRsPath, 'utf-8');
  mainRs = mainRs.replace(/const APP_VERSION_CODE:\s*i32\s*=\s*\d+;/, `const APP_VERSION_CODE: i32 = ${newVersionCode};`);
  fs.writeFileSync(winMainRsPath, mainRs);
  console.log('Updated windows/src/main.rs');
}

// 2. Update android/app/build.gradle
if (fs.existsSync(gradlePath)) {
  let gradleContent = fs.readFileSync(gradlePath, 'utf-8');
  gradleContent = gradleContent.replace(/def appVersionCode = [^\n]+/, `def appVersionCode = project.hasProperty('customVersionCode') ? project.property('customVersionCode').toInteger() : ${newVersionCode}`);
  gradleContent = gradleContent.replace(/def appVersionName = [^\n]+/, `def appVersionName = project.hasProperty('customVersionName') ? project.property('customVersionName') : "${targetVersion}"`);
  fs.writeFileSync(gradlePath, gradleContent);
  console.log('Updated android/app/build.gradle');
}

// 3. Update index.html badges
if (fs.existsSync(indexPath)) {
  let indexContent = fs.readFileSync(indexPath, 'utf-8');
  indexContent = indexContent.replace(/<span id="appVersionBadge"[^>]*>v[^<]+<\/span>/, `<span id="appVersionBadge" class="hidden">v${targetVersion}</span>`);
  indexContent = indexContent.replace(/<p id="appVersionLabel"[^>]*>v[^<]+<\/p>/, `<p id="appVersionLabel" class="text-[10px] text-stone-500 truncate mt-0.5">v${targetVersion} (Terkini)</p>`);
  indexContent = indexContent.replace(/<span id="updateModalVersionBadge"[^>]*>v[^<]+<\/span>/, `<span id="updateModalVersionBadge" class="px-2 py-0.5 rounded-full bg-amber-400 text-stone-900 font-black text-[10px] tracking-wide shadow-sm">v${targetVersion}</span>`);
  fs.writeFileSync(indexPath, indexContent);
  console.log('Updated index.html badges');
}

// 4. Update package.json
const pkgPath = path.resolve('package.json');
if (fs.existsSync(pkgPath)) {
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
  pkg.version = targetVersion;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  console.log('Updated package.json');
}

// 5. Update sw.js CACHE_NAME
const swPath = path.resolve('sw.js');
if (fs.existsSync(swPath)) {
  let swContent = fs.readFileSync(swPath, 'utf-8');
  swContent = swContent.replace(/const CACHE_NAME = 'aristotle-pos-v[^']+';/, `const CACHE_NAME = 'aristotle-pos-v${newVersionCode}';`);
  fs.writeFileSync(swPath, swContent);
  console.log('Updated sw.js CACHE_NAME');
}

// 5. Update RELEASE_NOTES.md
const baseDownloadUrl = `https://github.com/miezlearning/aristotle-pos/releases/download/v${targetVersion}`;
const notesLines = [
  `# Aristotle POS v${targetVersion}`,
  '',
  `**Tanggal Rilis:** ${today}`,
  '',
  '## Unduh Aplikasi',
  '',
  '| Platform | Jenis Paket | Tautan Unduh |',
  '| --- | --- | --- |',
  `| Windows PC / Laptop | Installer Resmi (.msi) | [Unduh Windows MSI](${baseDownloadUrl}/Aristotle-POS-Windows.msi) |`,
  `| Windows PC / Laptop | Wizard Setup (.exe) | [Unduh Windows Setup](${baseDownloadUrl}/Aristotle-POS-Setup.exe) |`,
  `| Windows PC / Laptop | Portabel Langsung (.exe) | [Unduh Windows Portabel](${baseDownloadUrl}/Aristotle-POS-Windows.exe) |`,
  `| Windows PC / Laptop 32-bit | Installer Resmi (.msi) | [Unduh Windows 32-bit MSI](${baseDownloadUrl}/Aristotle-POS-Windows-x86.msi) |`,
  `| Windows PC / Laptop 32-bit | Wizard Setup (.exe) | [Unduh Windows 32-bit Setup](${baseDownloadUrl}/Aristotle-POS-Setup-x86.exe) |`,
  `| Windows PC / Laptop 32-bit | Portabel Langsung (.exe) | [Unduh Windows 32-bit Portabel](${baseDownloadUrl}/Aristotle-POS-Windows-x86.exe) |`,
  `| Android HP / Tablet | Aplikasi Android (.apk) | [Unduh Android APK](${baseDownloadUrl}/Aristotle-POS.apk) |`,
  '| Web / PWA | Buka Langsung di Browser | [Buka Web / PWA](https://miezlearning.github.io/aristotle-pos/) |',
  '',
  '## Perubahan pada Versi Ini',
  '',
  ...changelog.map(item => `- ${item}`),
  '',
  '---',
  'Checklist integritas file (`.sha256`) tersedia di daftar **Assets** di bawah. Pembaruan juga bisa diperiksa langsung dari dalam aplikasi.'
];
fs.writeFileSync(releaseNotesPath, notesLines.join('\n') + '\n');
console.log('Updated RELEASE_NOTES.md');

// 6. Build Tailwind statis DULU agar android assets & Pages dapat CSS terbaru
try {
  console.log('Building Tailwind CSS...');
  execSync('npm run build:css', { stdio: 'inherit' });
} catch (e) {
  console.error('GAGAL build Tailwind CSS. Jalankan `npm install` lalu coba lagi.');
  process.exit(1);
}

// 7. Sync to Android Assets
const assetsDir = path.resolve('android/app/src/main/assets');
if (fs.existsSync(assetsDir)) {
  ['index.html', 'version.json', 'sw.js', 'manifest.json', 'icon.svg', 'favicon.png', 'icon.png', 'icon-192.png', 'icon-512.png'].forEach(f => {
    const src = path.resolve(f);
    const dest = path.join(assetsDir, f);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, dest);
      console.log(`Synced ${f} to android assets`);
    }
  });

  ['js', 'css', 'fonts'].forEach(dir => {
    const srcDir = path.resolve(dir);
    const destDir = path.join(assetsDir, dir);
    if (fs.existsSync(srcDir)) {
      fs.cpSync(srcDir, destDir, { recursive: true });
      console.log(`Synced ${dir}/ recursively to android assets`);
    }
  });
}

console.log(`\nBerhasil memperbarui ke v${targetVersion}! Tinggal 'git commit' dan 'git push' ke master untuk memicu rilis CI/CD otomatis.`);
