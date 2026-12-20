/**
 * Panduan Setup 1 Kali & Utilitas Teknisi Instalasi (Aristotle POS)
 * Membantu pemilik toko mengecek kesiapan operasional serta ekspor/impor profil instalasi.
 */

import {
  state,
  saveStoreProfile,
  saveProducts,
  savePrinterConfig,
  saveTaxConfig,
  saveNotificationConfig,
  saveQrisPayload
} from '../state.js';
import { DEFAULT_QRIS_PAYLOAD } from '../config.js';
import { showToast, playClick, escapeHtml } from '../utils.js';
import {
  syncSaveStoreProfile,
  syncSavePrinterConfig,
  syncSaveTaxConfig,
  syncSaveQrisPayload,
  syncSaveProduct
} from '../firebase.js';
import {
  getPrinterList,
  getLivePrinterState,
  getCurrentDeviceIdentitySnapshot,
  getRuntimeEnvironment,
  syncRuntimeEnvironmentUI,
  updatePrinterUIStatus,
  renderPrinterList
} from './printer.js';

function getSetupCompletedStorageKey() {
  return `aristotle_setup_completed_${state.storeId || 'default'}`;
}

export function isSetupWizardCompleted() {
  return localStorage.getItem(getSetupCompletedStorageKey()) === '1';
}

export function getSetupChecklistItems() {
  const cfg = state.printerConfig || {};
  const printers = getPrinterList();
  const live = getLivePrinterState();
  const env = getRuntimeEnvironment();
  const mode = localStorage.getItem('aristotle_printer_mode') || 'host';
  const identity = getCurrentDeviceIdentitySnapshot();

  const hasStoreName = Boolean((state.storeProfile?.name || cfg.headerStoreName || '').trim())
    && (state.storeProfile?.name || '') !== 'Aristotle POS';
  const hasAddressOrPhone = Boolean(
    (cfg.headerAddress || state.storeProfile?.city || '').trim()
    || (cfg.headerPhone || state.auth?.phone || '').trim()
  );

  const hasPrintTest = Object.values(cfg.printStats || {}).some(s => s && s.ok);
  const hasAnyPrinter = printers.length > 0 || live.isConnected;
  const productsCount = Array.isArray(state.products) ? state.products.length : 0;
  const hasCustomQris = Boolean(state.qrisPayload && state.qrisPayload !== DEFAULT_QRIS_PAYLOAD);
  const cashiersCount = Array.isArray(state.auth?.cashiers) ? state.auth.cashiers.length : 0;
  const hasSecuritySetup = Boolean(state.auth?.pinHash || state.auth?.requirePinForAdmin || cashiersCount > 0);

  return [
    {
      id: 'store_header',
      title: 'Profil Toko & Header Struk',
      done: hasStoreName && hasAddressOrPhone,
      statusText: hasStoreName && hasAddressOrPhone
        ? `${cfg.headerStoreName || state.storeProfile?.name || 'Toko'} • Alamat/Kontak siap`
        : 'Lengkapi nama toko, alamat, dan nomor HP untuk struk pelanggan.',
      actionLabel: 'Atur Struk',
      actionType: 'open_printer_header'
    },
    {
      id: 'device_role',
      title: 'Peran Perangkat & Aplikasi',
      done: Boolean(mode && env.platform),
      statusText: `${identity.roleMode === 'host' ? 'Kasir Utama' : 'Kasir Sekunder'} • ${env.appFullLabel || env.label}`,
      actionLabel: 'Cek Peran',
      actionType: 'open_printer_role'
    },
    {
      id: 'printer_ready',
      title: 'Printer & Nama Pos Cetak',
      done: Boolean(live.isConnected || (hasAnyPrinter && hasPrintTest)),
      statusText: live.isConnected
        ? `${live.displayName}${live.hardwareName ? ' (' + live.hardwareName + ')' : ''} • ${live.transportLabel}`
        : (hasAnyPrinter ? 'Printer tersimpan, sambungkan lalu jalankan Tes Struk.' : 'Tambahkan printer USB atau Bluetooth lalu jalankan Tes Struk.'),
      actionLabel: 'Atur Printer',
      actionType: 'open_printer_list'
    },
    {
      id: 'menu_qris',
      title: 'Katalog Menu & Pembayaran QRIS',
      done: productsCount > 0,
      statusText: productsCount > 0
        ? `${productsCount} menu tersedia • QRIS ${hasCustomQris ? 'toko terpasang' : 'masih standar/opsional'}`
        : 'Tambahkan menu pertama dan unggah gambar QRIS toko bila menerima QRIS.',
      actionLabel: 'Kelola Menu',
      actionType: 'open_admin'
    },
    {
      id: 'security_cashiers',
      title: 'Keamanan PIN & Staf Kasir',
      done: hasSecuritySetup,
      statusText: hasSecuritySetup
        ? `PIN aman aktif • ${cashiersCount} staf kasir terdaftar`
        : 'Atur PIN Owner serta tambah akun staf kasir agar laporan aman.',
      actionLabel: 'Atur Keamanan',
      actionType: 'open_cashiers'
    }
  ];
}

export function renderSetupWizardChecklist() {
  const items = getSetupChecklistItems();
  const doneCount = items.filter(i => i.done).length;
  const total = items.length;
  const pct = Math.round((doneCount / total) * 100);

  const progressTextEl = document.getElementById('setupWizardProgressText');
  const progressBarEl = document.getElementById('setupWizardProgressBar');
  const listEl = document.getElementById('setupWizardChecklistItems');

  if (progressTextEl) {
    progressTextEl.textContent = `${doneCount} dari ${total} langkah siap`;
  }
  if (progressBarEl) {
    progressBarEl.style.width = `${pct}%`;
  }
  if (listEl) {
    listEl.innerHTML = items.map((item, idx) => `
      <div class="p-3 rounded-2xl border ${item.done ? 'bg-emerald-50/70 border-emerald-200' : 'bg-white border-stone-200'} flex items-center justify-between gap-2.5">
        <div class="flex items-start gap-2.5 min-w-0 flex-1">
          <div class="w-7 h-7 rounded-xl ${item.done ? 'bg-emerald-600 text-white' : 'bg-amber-100 text-amber-800'} flex items-center justify-center font-black text-xs shrink-0 mt-0.5">
            ${item.done ? '<span class="material-symbols-rounded text-base">check</span>' : (idx + 1)}
          </div>
          <div class="min-w-0 flex-1">
            <p class="text-xs font-black text-stone-900 leading-tight">${escapeHtml(item.title)}</p>
            <p class="text-[11px] text-stone-600 leading-snug mt-0.5 break-words">${escapeHtml(item.statusText)}</p>
          </div>
        </div>
        <button type="button" onclick="KasirApp.runSetupWizardStepAction('${item.actionType}')"
          class="px-2.5 py-1.5 rounded-xl ${item.done ? 'bg-white hover:bg-emerald-100 text-emerald-900 border border-emerald-200' : 'bg-emerald-700 hover:bg-emerald-800 text-white'} font-extrabold text-[11px] shrink-0 transition active:scale-95 cursor-pointer">
          ${escapeHtml(item.actionLabel)}
        </button>
      </div>
    `).join('');
  }
  syncSetupBannerUI(items);
  return { doneCount, total, items };
}

export function syncSetupBannerUI(precomputedItems = null) {
  const banner = document.getElementById('cloudModalSetupWizardBanner');
  const badge = document.getElementById('cloudSetupProgressBadge');
  const row = document.getElementById('cloudModalSetupWizardRow');
  const isCashier = state.userRole === 'cashier';

  if (row) {
    row.style.display = isCashier ? 'none' : '';
  }
  if (!banner) return;

  if (isCashier || !state.storeId) {
    banner.classList.add('hidden');
    return;
  }

  const items = precomputedItems || getSetupChecklistItems();
  const doneCount = items.filter(i => i.done).length;
  const completedAll = doneCount === items.length && isSetupWizardCompleted();

  if (badge) badge.textContent = `${doneCount}/${items.length}`;
  banner.classList.toggle('hidden', completedAll);
}

export function switchSetupWizardTab(tab = 'checklist') {
  playClick('tap');
  const isTech = tab === 'technician';
  if (isTech && state.userRole === 'cashier') {
    showToast('Mode Teknisi hanya tersedia untuk Mode Owner.', 'warning');
    return;
  }
  const checklistBtn = document.getElementById('setupTabChecklistBtn');
  const techBtn = document.getElementById('setupTabTechnicianBtn');
  const checklistTab = document.getElementById('setupWizardChecklistTab');
  const techTab = document.getElementById('setupWizardTechnicianTab');

  if (checklistBtn && techBtn) {
    checklistBtn.className = !isTech
      ? 'py-2 px-2 rounded-lg text-xs font-black bg-white text-emerald-900 shadow-2xs transition cursor-pointer'
      : 'py-2 px-2 rounded-lg text-xs font-bold text-stone-600 transition cursor-pointer';
    techBtn.className = isTech
      ? 'py-2 px-2 rounded-lg text-xs font-black bg-white text-emerald-900 shadow-2xs transition cursor-pointer'
      : 'py-2 px-2 rounded-lg text-xs font-bold text-stone-600 transition cursor-pointer';
  }
  if (checklistTab) checklistTab.classList.toggle('hidden', isTech);
  if (techTab) {
    techTab.classList.toggle('hidden', !isTech);
    techTab.classList.toggle('flex', isTech);
  }
}

export function openSetupWizardModal(defaultTab = 'checklist') {
  playClick('pop');
  renderSetupWizardChecklist();
  switchSetupWizardTab(defaultTab);
  const modal = document.getElementById('setupWizardModal');
  if (modal) modal.classList.remove('hidden');
}

export function closeSetupWizardModal() {
  const modal = document.getElementById('setupWizardModal');
  if (modal) modal.classList.add('hidden');
}

export function markSetupWizardComplete() {
  playClick('tap');
  localStorage.setItem(getSetupCompletedStorageKey(), '1');
  syncSetupBannerUI();
  closeSetupWizardModal();
  showToast('Setup awal toko ditandai selesai.', 'success', 2500);
}

export function runSetupWizardStepAction(actionType) {
  closeSetupWizardModal();
  if (actionType === 'open_printer_header') {
    window.KasirApp?.openPrinterConfigModal?.();
    setTimeout(() => {
      const inp = document.getElementById('printerStoreNameInput');
      inp?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      inp?.focus?.();
    }, 120);
    return;
  }
  if (actionType === 'open_printer_role' || actionType === 'open_printer_list') {
    window.KasirApp?.openPrinterConfigModal?.();
    return;
  }
  if (actionType === 'open_admin') {
    window.switchView?.('admin');
    return;
  }
  if (actionType === 'open_cashiers') {
    if (state.userRole === 'cashier') {
      window.KasirApp?.openRoleSwitchModal?.('owner');
    } else {
      window.KasirApp?.openCashierManageModal?.();
    }
  }
}

export function exportTechnicianSetupBundle() {
  if (state.userRole === 'cashier') {
    showToast('Ekspor konfigurasi hanya tersedia untuk Mode Owner.', 'warning');
    return false;
  }
  const includeProducts = Boolean(document.getElementById('setupExportIncludeProducts')?.checked);
  const env = getRuntimeEnvironment();
  const safePrinterConfig = { ...(state.printerConfig || {}) };
  delete safePrinterConfig.printStats;

  const bundle = {
    schema: 'aristotle-pos-setup-v1',
    exportedAt: new Date().toISOString(),
    sourcePlatform: env.platform,
    sourceVersion: env.appVersion || '',
    storeId: state.storeId || '',
    storeProfile: {
      name: state.storeProfile?.name || '',
      city: state.storeProfile?.city || '',
      acquirer: state.storeProfile?.acquirer || '',
      nmid: state.storeProfile?.nmid || ''
    },
    printerConfig: safePrinterConfig,
    taxConfig: { ...(state.taxConfig || {}) },
    notificationConfig: { ...(state.notificationConfig || {}) },
    qrisPayload: (state.qrisPayload && state.qrisPayload !== DEFAULT_QRIS_PAYLOAD) ? state.qrisPayload : '',
    products: includeProducts && Array.isArray(state.products) ? state.products : []
  };

  const jsonStr = JSON.stringify(bundle, null, 2);
  const blob = new Blob([jsonStr], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const cleanSlug = String(state.storeId || 'toko').replace(/[^a-zA-Z0-9_-]/g, '_');
  a.href = url;
  a.download = `setup-toko-${cleanSlug}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast('Paket setup toko berhasil diunduh (.json).', 'success', 3000);
  return true;
}

export async function handleTechnicianSetupImport(event) {
  if (state.userRole === 'cashier') {
    showToast('Impor konfigurasi hanya tersedia untuk Mode Owner.', 'warning');
    return false;
  }
  const file = event?.target?.files?.[0];
  if (event?.target) event.target.value = '';
  if (!file) return false;

  try {
    const raw = await file.text();
    return applyTechnicianSetupBundle(JSON.parse(raw));
  } catch (err) {
    showToast(`Gagal membaca file setup: ${err.message || 'Format JSON tidak valid'}`, 'error', 3500);
    return false;
  }
}

export function applyTechnicianSetupBundle(bundle) {
  if (state.userRole === 'cashier') {
    showToast('Impor konfigurasi hanya tersedia untuk Mode Owner.', 'warning');
    return false;
  }
  if (!bundle || bundle.schema !== 'aristotle-pos-setup-v1') {
    showToast('File bukan paket setup Aristotle POS yang valid.', 'warning', 3500);
    return false;
  }

  if (bundle.storeProfile && typeof bundle.storeProfile === 'object') {
    saveStoreProfile(bundle.storeProfile);
    try { syncSaveStoreProfile(state.storeProfile); } catch (_) {}
  }

  if (bundle.printerConfig && typeof bundle.printerConfig === 'object') {
    const incoming = { ...bundle.printerConfig };
    delete incoming.printStats;
    if (window.WindowsBridge && !['winspool', 'bluetooth'].includes(incoming.printMethod)) {
      incoming.printMethod = 'winspool';
    } else if (window.AndroidBridge && !['rawbt', 'browser'].includes(incoming.printMethod)) {
      incoming.printMethod = 'rawbt';
    }
    savePrinterConfig(incoming);
    try { syncSavePrinterConfig(state.printerConfig); } catch (_) {}
  }

  if (bundle.taxConfig && typeof bundle.taxConfig === 'object') {
    saveTaxConfig(bundle.taxConfig);
    try { syncSaveTaxConfig(state.taxConfig); } catch (_) {}
  }

  if (bundle.notificationConfig && typeof bundle.notificationConfig === 'object') {
    saveNotificationConfig(bundle.notificationConfig);
  }

  if (bundle.qrisPayload && typeof bundle.qrisPayload === 'string') {
    saveQrisPayload(bundle.qrisPayload);
    try { syncSaveQrisPayload(state.qrisPayload); } catch (_) {}
  }

  if (Array.isArray(bundle.products) && bundle.products.length > 0) {
    state.products = bundle.products;
    saveProducts();
    try {
      bundle.products.forEach(p => { if (p && p.id) syncSaveProduct(p); });
    } catch (_) {}
    window.renderPosCatalog?.();
    window.renderAdminProducts?.();
  }

  syncRuntimeEnvironmentUI();
  renderPrinterList();
  updatePrinterUIStatus(false);
  renderSetupWizardChecklist();
  showToast('Paket setup berhasil diterapkan ke perangkat ini.', 'success', 3500);
  return true;
}

export async function copyTechnicianHandoverSummary() {
  playClick('tap');
  const identity = getCurrentDeviceIdentitySnapshot();
  const live = getLivePrinterState();
  const items = getSetupChecklistItems();
  const doneCount = items.filter(i => i.done).length;
  const printers = getPrinterList();
  const printerLines = printers.length > 0
    ? printers.map(p => `- ${p.name}${p.hardwareName && p.hardwareName !== p.name ? ' (' + p.hardwareName + ')' : ''} [${p.transport}]`).join('\n')
    : '- Belum ada printer tersimpan';

  const summary = [
    'Serah Terima Setup Aristotle POS',
    `Toko: ${state.storeProfile?.name || state.storeId || '-'} (ID: ${state.storeId || '-'})`,
    `Peran Perangkat Ini: ${identity.roleMode === 'host' ? 'Kasir Utama' : 'HP Staf'}`,
    `Aplikasi: ${identity.appLabel} ${identity.appVersion ? 'v' + identity.appVersion : ''}`.trim(),
    `Status Printer Live: ${live.displayName} (${live.transportLabel})`,
    'Daftar Printer:',
    printerLines,
    `Kesiapan Setup: ${doneCount}/${items.length} langkah siap`,
    'Tautan Installer Resmi: https://github.com/miezlearning/aristotle-pos/releases/latest'
  ].join('\n');

  try {
    await navigator.clipboard.writeText(summary);
    showToast('Ringkasan serah terima disalin ke clipboard.', 'success', 2500);
    return true;
  } catch (_) {
    showToast('Tidak dapat menyalin ke clipboard di browser ini.', 'warning');
    return false;
  }
}
