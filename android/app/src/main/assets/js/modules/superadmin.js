/**
 * Kasir Mami - Super Admin & Multi-UMKM Central Monitoring Module
 * Google Material Design 3 (M3) Architecture
 * Protected by Technical Passkey Gate & Session Validation
 */

import { formatRp, showToast, playClick, escapeHtml, showConfirmDialog, hashSha256 } from '../utils.js';
import { getSavedStoresList, registerStoreOnDevice, state } from '../state.js';
import { getStorageKeys, MASTER_DEV_HASH } from '../config.js';
import { 
  fetchAllStoresForSuperAdmin, 
  superAdminUpdateStorePin,
  superAdminCreateStore,
  superAdminUpdateStore,
  deleteStoreFromCloud,
  superAdminGenerateLicense,
  superAdminFetchAllLicenses,
  superAdminRevokeLicense,
  getSyncedNowMs
} from '../firebase.js';
import { generateOfficialLicenseKey, getTrialDaysLeft, getStoreLicenseStatus, TRIAL_TIER } from './license.js';

let superAdminStores = [];
let superAdminLicenses = [];
let searchQuery = '';
let activeStatusFilter = 'all'; // 'all' | 'active_today' | 'current_store'
let activeSortBy = 'revenue_desc'; // 'revenue_desc' | 'tx_desc' | 'name_asc' | 'id_asc'
let viewMode = 'grid'; // 'grid' (daftar + panel detail) | 'table'
let activeSuperAdminTab = 'stores'; // 'stores' | 'licenses'
let lastGeneratedLicense = null;
let isLoading = false;
let selectedStoreId = null;
let detailSheetOpen = false;

const SUPERADMIN_SESSION_KEY = 'superadmin_auth_session_v1';

// Kelas literal (bukan dirakit dinamis) agar terbaca scanner Tailwind saat build:css.
const FILTER_CHIP_ACTIVE = 'sa-filter-btn min-h-[44px] px-3 rounded-xl font-bold bg-emerald-700 text-white border border-emerald-700 text-xs transition whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 focus-visible:ring-offset-2';
const FILTER_CHIP_IDLE = 'sa-filter-btn min-h-[44px] px-3 rounded-xl font-bold bg-white hover:bg-stone-50 text-stone-700 border border-stone-200 text-xs transition whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700';
const TAB_ACTIVE_CLASS = 'flex-1 min-h-[44px] px-3 rounded-xl bg-white text-stone-900 font-extrabold text-xs sm:text-sm shadow-xs flex items-center justify-center gap-1.5 sm:gap-2 whitespace-nowrap transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700';
const TAB_IDLE_CLASS = 'flex-1 min-h-[44px] px-3 rounded-xl text-stone-600 hover:text-stone-900 font-bold text-xs sm:text-sm flex items-center justify-center gap-1.5 sm:gap-2 whitespace-nowrap transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700';
const VIEW_BTN_ACTIVE = 'h-11 w-11 rounded-xl bg-white text-emerald-700 shadow-xs transition flex items-center justify-center cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700';
const VIEW_BTN_IDLE = 'h-11 w-11 rounded-xl text-stone-500 hover:text-stone-900 transition flex items-center justify-center cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700';
const DETAIL_PANEL_IDLE_CLASS = 'hidden lg:flex lg:col-span-7 lg:sticky lg:top-4 flex-col bg-white rounded-2xl border border-stone-200 overflow-hidden shadow-xs';
const DETAIL_PANEL_SHEET_CLASS = 'flex flex-col fixed inset-x-0 bottom-0 z-[45] max-h-[88vh] overflow-y-auto bg-white rounded-t-3xl border-t border-stone-200 shadow-2xl lg:sticky lg:top-4 lg:inset-x-auto lg:bottom-auto lg:z-auto lg:col-span-7 lg:max-h-none lg:overflow-hidden lg:rounded-2xl lg:border lg:border-stone-200 lg:shadow-xs';

function isDesktopLayout() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return window.matchMedia('(min-width: 1024px)').matches;
}

function buildWaLink(phone, text = '') {
  let digits = String(phone || '').replace(/[^0-9]/g, '');
  if (!digits) return '';
  if (digits.startsWith('0')) digits = '62' + digits.slice(1);
  else if (digits.startsWith('8')) digits = '62' + digits;
  const base = `https://wa.me/${digits}`;
  return text ? `${base}?text=${encodeURIComponent(text)}` : base;
}

function legacyCopyText(text) {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
    ta.remove();
    return ok;
  } catch (_) {
    return false;
  }
}

function copyTextToClipboard(text) {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    return navigator.clipboard.writeText(text)
      .then(() => true)
      .catch(() => legacyCopyText(text));
  }
  return Promise.resolve(legacyCopyText(text));
}

function renderLicenseBadge(meta) {
  return `<span class="${meta.badgeClass}">${meta.dotHtml}<span>${escapeHtml(meta.label)}</span></span>`;
}

/**
 * Ringkas status paket toko dari registry cloud (key lisensi tidak pernah ikut dirender).
 */
function getStoreLicenseMeta(store) {
  const nowMs = getSyncedNowMs();
  const licensed = Boolean(store && store.licenseStatus === 'licensed');
  const tier = store?.licenseTier || 'LIFETIME_STANDARD';
  const expiresAt = store?.licenseExpiresAt || null;
  const expMs = expiresAt ? Date.parse(expiresAt) : NaN;
  const hasExpiry = Number.isFinite(expMs);
  const badgeBase = 'inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10.5px] font-black border whitespace-nowrap shrink-0';
  const dot = (cls) => `<span class="w-1.5 h-1.5 rounded-full ${cls}"></span>`;

  if (licensed && tier === TRIAL_TIER) {
    if (hasExpiry && nowMs >= expMs) {
      return {
        key: 'trial_expired',
        label: 'Trial habis',
        dotHtml: dot('bg-stone-400'),
        badgeClass: `${badgeBase} bg-stone-100 text-stone-700 border-stone-200`,
        desc: 'Masa trial 7 hari sudah berakhir. Toko kembali ke mode Demo (maks 25 transaksi dan 10 menu).',
        iconBoxClass: 'bg-stone-100 text-stone-600 border-stone-200'
      };
    }
    const daysLeft = hasExpiry ? getTrialDaysLeft(expiresAt, nowMs) : null;
    const expLabel = hasExpiry
      ? new Date(expMs).toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' })
      : '';
    return {
      key: 'trial',
      label: daysLeft != null ? `Trial ${daysLeft} hari` : 'Trial aktif',
      dotHtml: dot('bg-amber-500'),
      badgeClass: `${badgeBase} bg-amber-100 text-amber-900 border-amber-200`,
      desc: hasExpiry
        ? `Trial 7 hari aktif sampai ${expLabel}. Setelah itu toko otomatis kembali ke mode Demo.`
        : 'Trial 7 hari dihitung sejak kode pertama kali diaktivasi.',
      iconBoxClass: 'bg-amber-50 text-amber-800 border-amber-200/70'
    };
  }

  if (licensed && tier === 'PRO_LIFETIME') {
    return {
      key: 'pro',
      label: 'Pro Lifetime',
      dotHtml: dot('bg-emerald-600'),
      badgeClass: `${badgeBase} bg-emerald-100 text-emerald-900 border-emerald-200`,
      desc: 'Lisensi Pro Lifetime aktif. Multi-kasir tanpa batas transaksi.',
      iconBoxClass: 'bg-emerald-50 text-emerald-800 border-emerald-200/70'
    };
  }

  if (licensed) {
    return {
      key: 'lifetime',
      label: 'Lifetime',
      dotHtml: dot('bg-emerald-600'),
      badgeClass: `${badgeBase} bg-emerald-100 text-emerald-900 border-emerald-200`,
      desc: 'Lisensi Lifetime Standar aktif selamanya tanpa batas transaksi.',
      iconBoxClass: 'bg-emerald-50 text-emerald-800 border-emerald-200/70'
    };
  }

  return {
    key: 'demo',
    label: 'Demo',
    dotHtml: dot('bg-amber-500'),
    badgeClass: `${badgeBase} bg-amber-50 text-amber-800 border-amber-200/80`,
    desc: 'Mode Demo. Maksimal 25 transaksi dan 10 menu sampai lisensi diaktivasi.',
    iconBoxClass: 'bg-amber-50 text-amber-800 border-amber-200/70'
  };
}

/**
 * Cek apakah sesi Super Admin aktif di browser saat ini
 */
export function isSuperAdminAuthenticated() {
  return sessionStorage.getItem(SUPERADMIN_SESSION_KEY) === '1';
}

/**
 * Buka modal autentikasi Super Admin
 */
export function openSuperAdminAuthModal() {
  playClick('pop');
  const modal = document.getElementById('superAdminAuthModal');
  const input = document.getElementById('superAdminPasskeyInput');
  const eyeIcon = document.getElementById('superAdminPasskeyEyeIcon');
  if (modal) modal.classList.remove('hidden');
  if (input) {
    input.value = '';
    input.type = 'password';
    if (eyeIcon) eyeIcon.innerText = 'visibility';
    requestAnimationFrame(() => input.focus());
  }
}

/**
 * Toggle visibilitas passkey (Show / Hide Password)
 */
export function togglePasskeyVisibility(btnEl) {
  playClick('tap');
  const input = document.getElementById('superAdminPasskeyInput');
  const btn = btnEl || (typeof event !== 'undefined' && event?.currentTarget) || document.querySelector('#superAdminPasskeyInput ~ button');
  const eyeIcon = document.getElementById('superAdminPasskeyEyeIcon') || (btn ? btn.querySelector('.material-symbols-rounded') : null);
  if (!input) return;

  const isPass = input.type === 'password';
  input.type = isPass ? 'text' : 'password';

  if (eyeIcon) {
    eyeIcon.textContent = isPass ? 'visibility_off' : 'visibility';
  }

  if (btn) {
    const tipText = isPass ? 'Sembunyikan Passkey' : 'Lihat Passkey';
    btn.setAttribute('data-tooltip', tipText);
    btn.setAttribute('aria-label', tipText);
  }
}

/**
 * Tutup modal autentikasi Super Admin dan batalkan akses
 */
export function closeSuperAdminAuthModal() {
  playClick('pop');
  const modal = document.getElementById('superAdminAuthModal');
  if (modal) modal.classList.add('hidden');

  if (!isSuperAdminAuthenticated()) {
    const viewSuperAdmin = document.getElementById('viewSuperAdmin');
    if (viewSuperAdmin && !viewSuperAdmin.classList.contains('hidden')) {
      if (window.KasirApp && window.KasirApp.switchView) {
        window.KasirApp.switchView('pos');
      }
    }
  }
}

/**
 * Verifikasi passkey Super Admin
 */
export async function handleSuperAdminAuthSubmit(e) {
  if (e) e.preventDefault();
  const input = document.getElementById('superAdminPasskeyInput');
  const enteredKey = input ? input.value.trim() : '';

  if (!enteredKey) {
    showToast('Masukkan passkey', 'warning');
    return;
  }

  const hash = await hashSha256(enteredKey);

  if (hash === MASTER_DEV_HASH) {
    sessionStorage.setItem(SUPERADMIN_SESSION_KEY, '1');
    const modal = document.getElementById('superAdminAuthModal');
    if (modal) modal.classList.add('hidden');

    showToast('Berhasil masuk', 'success', 2000);
    if (window.KasirApp && window.KasirApp.switchView) {
      window.KasirApp.switchView('superadmin');
    } else {
      renderSuperAdminDashboard();
    }
  } else {
    playClick('error');
    showToast('Passkey salah', 'error', 2500);
    if (input) {
      input.value = '';
      input.focus();
    }
  }
}

/**
 * Keluar dari sesi Super Admin
 */
export function logoutSuperAdmin() {
  sessionStorage.removeItem(SUPERADMIN_SESSION_KEY);
  showToast('Terkunci', 'info');
  if (window.KasirApp && window.KasirApp.switchView) {
    window.KasirApp.switchView('pos');
  }
}

function renderSuperAdminLoadingState() {
  const gridContainer = document.getElementById('superAdminStoreList');
  const tableBody = document.getElementById('superAdminStoreTableBody');
  const detailPanel = document.getElementById('saStoreDetailPanel');

  if (gridContainer) {
    gridContainer.innerHTML = Array.from({ length: 4 }).map(() => `
      <div class="bg-white rounded-2xl border border-stone-200 p-3 flex items-center gap-3 animate-pulse" aria-hidden="true">
        <div class="w-11 h-11 rounded-xl bg-stone-200 shrink-0"></div>
        <div class="flex-1 min-w-0 flex flex-col gap-2">
          <div class="h-3 w-2/3 rounded bg-stone-200"></div>
          <div class="h-2.5 w-1/2 rounded bg-stone-100"></div>
        </div>
        <div class="h-11 w-16 rounded-xl bg-stone-100 shrink-0"></div>
      </div>
    `).join('') + `
      <p role="status" class="text-center text-xs font-bold text-stone-500 py-2 flex items-center justify-center gap-1.5">
        <span class="material-symbols-rounded text-base animate-spin" aria-hidden="true">sync</span>
        <span>Memuat data toko mitra...</span>
      </p>
    `;
  }
  if (tableBody) {
    tableBody.innerHTML = `
      <tr>
        <td colspan="8" class="p-8 text-center text-xs font-bold text-stone-500">
          <span class="material-symbols-rounded text-base animate-spin align-middle mr-1" aria-hidden="true">sync</span>
          Memuat data toko...
        </td>
      </tr>
    `;
  }
  if (detailPanel) {
    detailPanel.innerHTML = `
      <div class="p-8 flex flex-col items-center justify-center gap-2 text-center min-h-[300px]">
        <span class="material-symbols-rounded text-2xl text-stone-300 animate-spin" aria-hidden="true">sync</span>
        <p class="text-xs font-bold text-stone-500">Menyiapkan panel kelola toko...</p>
      </div>
    `;
  }
}

/**
 * Muat data seluruh UMKM dan render dashboard monitoring
 */
export async function renderSuperAdminDashboard() {
  if (!isSuperAdminAuthenticated()) {
    openSuperAdminAuthModal();
    return;
  }

  const gridContainer = document.getElementById('superAdminStoreList');
  const refreshBtn = document.getElementById('saRefreshBtn');
  const syncMeta = document.getElementById('saSyncMeta');

  if (refreshBtn) {
    refreshBtn.disabled = true;
    const icon = refreshBtn.querySelector('.material-symbols-rounded');
    if (icon) icon.classList.add('animate-spin');
  }

  isLoading = true;
  const isFirstLoad = superAdminStores.length === 0;
  if (isFirstLoad) {
    renderSuperAdminLoadingState();
  } else if (gridContainer) {
    gridContainer.classList.add('opacity-60', 'pointer-events-none');
  }
  if (syncMeta) syncMeta.textContent = 'Menyegarkan data toko mitra...';

  let loadFailed = false;
  let loadTimedOut = false;
  let fetchTimeoutId = null;
  try {
    // Batasi waktu tunggu cloud agar daftar lokal tetap tampil saat jaringan lambat/macet
    const timeoutPromise = new Promise((_, reject) => {
      fetchTimeoutId = setTimeout(() => {
        loadTimedOut = true;
        reject(new Error('Waktu memuat data cloud habis'));
      }, 8000);
    });
    superAdminStores = await Promise.race([fetchAllStoresForSuperAdmin(), timeoutPromise]);
  } catch (err) {
    console.error('Super Admin fetch error:', err);
    loadFailed = true;
    superAdminStores = getSavedStoresList().map(s => {
      const localLicense = typeof getStoreLicenseStatus === 'function' ? getStoreLicenseStatus(s.id) : null;
      const hasLocalLicense = Boolean(localLicense && localLicense.isLicensed);
      return {
        id: s.id,
        name: s.name,
        ownerName: s.ownerName || 'Owner',
        phone: s.phone || '',
        city: s.city || '',
        pin: '123456',
        todayRevenue: 0,
        todayTxCount: 0,
        productCount: 0,
        licenseStatus: hasLocalLicense ? 'licensed' : 'demo',
        licenseTier: hasLocalLicense ? (localLicense.tier || 'LIFETIME_STANDARD') : null,
        licenseExpiresAt: hasLocalLicense ? (localLicense.expiresAt || null) : null,
        lastActive: s.lastOpened || null
      };
    });
  } finally {
    if (fetchTimeoutId) clearTimeout(fetchTimeoutId);
    isLoading = false;
    if (refreshBtn) {
      refreshBtn.disabled = false;
      const icon = refreshBtn.querySelector('.material-symbols-rounded');
      if (icon) icon.classList.remove('animate-spin');
    }
    if (gridContainer) gridContainer.classList.remove('opacity-60', 'pointer-events-none');
  }

  if (syncMeta) {
    const now = new Date();
    const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (loadTimedOut) syncMeta.textContent = 'Cloud lambat, menampilkan data perangkat';
    else if (loadFailed) syncMeta.textContent = 'Gagal memuat cloud, menampilkan data perangkat';
    else if (offline) syncMeta.textContent = `Mode offline, data lokal diperbarui ${timeStr}`;
    else syncMeta.textContent = `Diperbarui ${timeStr} • ${superAdminStores.length} toko mitra`;
  }

  updateMetricsAndList();
}

/**
 * Filter status toko (All, Active Today, Current Store)
 */
export function setSuperAdminStatusFilter(status) {
  playClick('tap');
  activeStatusFilter = status || 'all';

  // Update button active state
  const buttons = document.querySelectorAll('.sa-filter-btn');
  buttons.forEach(btn => {
    const isTarget = btn.getAttribute('data-sa-filter') === activeStatusFilter;
    btn.className = isTarget ? FILTER_CHIP_ACTIVE : FILTER_CHIP_IDLE;
    btn.setAttribute('aria-pressed', isTarget ? 'true' : 'false');
  });

  updateMetricsAndList();
}

/**
 * Pengurutan toko
 */
export function setSuperAdminSort(sortBy) {
  playClick('tap');
  activeSortBy = sortBy || 'revenue_desc';
  const select = document.getElementById('saSortSelect');
  if (select && select.value !== activeSortBy) {
    select.value = activeSortBy;
  }
  updateMetricsAndList();
}

/**
 * Mode Tampilan: Grid Card vs Compact Data Table
 */
export function setSuperAdminViewMode(mode) {
  playClick('tap');
  viewMode = mode === 'table' ? 'table' : 'grid';

  const gridBtn = document.getElementById('saViewModeGridBtn');
  const tableBtn = document.getElementById('saViewModeTableBtn');

  if (gridBtn) {
    gridBtn.className = viewMode === 'grid' ? VIEW_BTN_ACTIVE : VIEW_BTN_IDLE;
    gridBtn.setAttribute('aria-pressed', viewMode === 'grid' ? 'true' : 'false');
  }
  if (tableBtn) {
    tableBtn.className = viewMode === 'table' ? VIEW_BTN_ACTIVE : VIEW_BTN_IDLE;
    tableBtn.setAttribute('aria-pressed', viewMode === 'table' ? 'true' : 'false');
  }

  if (viewMode === 'table') detailSheetOpen = false;
  updateMetricsAndList();
}

/**
 * Pencarian Toko
 */
export function handleSuperAdminSearch(e) {
  searchQuery = (e?.target?.value || '').trim();
  const clearBtn = document.getElementById('saSearchClearBtn');
  if (clearBtn) {
    if (searchQuery) clearBtn.classList.remove('hidden');
    else clearBtn.classList.add('hidden');
  }
  updateMetricsAndList();
}

export function clearSuperAdminSearch() {
  playClick('tap');
  searchQuery = '';
  const input = document.getElementById('superAdminSearchInput');
  if (input) input.value = '';
  const clearBtn = document.getElementById('saSearchClearBtn');
  if (clearBtn) clearBtn.classList.add('hidden');
  updateMetricsAndList();
}

/**
 * Baris daftar toko: tombol pilih utama + tombol buka kasir langsung
 */
function buildStoreRowHtml(store, isSelected, isCurrent) {
  const meta = getStoreLicenseMeta(store);
  const badgeHtml = renderLicenseBadge(meta);
  const safeId = escapeHtml(store.id);
  const safeName = escapeHtml(store.name || store.id);
  const safeOwner = escapeHtml(store.ownerName || 'Owner');
  const initial = escapeHtml((store.name || store.id || 'T').trim().charAt(0).toUpperCase());
  const rowClass = isSelected
    ? 'bg-white rounded-2xl border border-emerald-600 ring-2 ring-emerald-600/20 overflow-hidden flex items-stretch transition'
    : (isCurrent
      ? 'bg-white rounded-2xl border border-emerald-200 hover:border-emerald-300 overflow-hidden flex items-stretch transition'
      : 'bg-white rounded-2xl border border-stone-200 hover:border-stone-300 overflow-hidden flex items-stretch transition');
  const avatarClass = isCurrent
    ? 'bg-emerald-700 text-white'
    : (isSelected
      ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
      : 'bg-stone-100 text-stone-700 border border-stone-200');

  return `
    <div role="listitem" class="${rowClass}">
      <button type="button" data-store-row-select="${safeId}" data-store-id="${safeId}"
        onclick="window.KasirApp.selectSuperAdminStore(this.dataset.storeId)" aria-pressed="${isSelected ? 'true' : 'false'}"
        class="flex-1 min-w-0 p-3 flex items-center gap-3 text-left hover:bg-stone-50/80 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-emerald-700">
        <span class="w-11 h-11 rounded-xl ${avatarClass} flex items-center justify-center font-black text-sm shrink-0" aria-hidden="true">${initial}</span>
        <span class="min-w-0 flex-1 block">
          <span class="flex items-center gap-1.5 min-w-0">
            <span class="font-extrabold text-sm text-stone-900 truncate">${safeName}</span>
            ${isCurrent ? '<span class="hidden sm:inline-block px-1.5 py-0.5 rounded-full bg-emerald-700 text-white text-[10px] font-black shrink-0">Dibuka</span>' : ''}
          </span>
          <span class="block text-[11px] text-stone-500 truncate mt-0.5">${safeOwner} • <span class="font-mono">${safeId}</span></span>
          <span class="flex items-center gap-1.5 flex-wrap mt-1.5">
            ${badgeHtml}
            <span class="text-[10.5px] text-stone-500 font-medium whitespace-nowrap">${store.todayTxCount || 0} struk hari ini</span>
          </span>
        </span>
      </button>
      <div class="flex flex-col items-end justify-between gap-1 p-2.5 pl-1 shrink-0">
        <span class="text-xs font-black text-stone-900 tabular-nums pr-1 pt-1 whitespace-nowrap">${formatRp(store.todayRevenue || 0)}</span>
        <button type="button" data-store-id="${safeId}" onclick="window.KasirApp.impersonateStore(this.dataset.storeId)"
          aria-label="${isCurrent ? 'Lanjut ke kasir' : 'Buka kasir'} ${safeName}"
          class="min-h-[44px] px-3 rounded-xl ${isCurrent ? 'bg-emerald-50 text-emerald-800 border border-emerald-200' : 'bg-emerald-700 hover:bg-emerald-800 text-white'} font-bold text-xs inline-flex items-center gap-1 transition active:scale-95 cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 focus-visible:ring-offset-2">
          <span class="material-symbols-rounded text-base" aria-hidden="true">${isCurrent ? 'point_of_sale' : 'login'}</span>
          <span>${isCurrent ? 'Kasir' : 'Buka'}</span>
        </button>
      </div>
    </div>
  `;
}

/**
 * Baris tabel toko (mode tabel)
 */
function buildStoreTableRowHtml(store, isCurrent) {
  const meta = getStoreLicenseMeta(store);
  const badgeHtml = renderLicenseBadge(meta);
  const safeId = escapeHtml(store.id);
  const safeName = escapeHtml(store.name || store.id);
  const safeOwner = escapeHtml(store.ownerName || 'Owner');
  const initial = escapeHtml((store.name || store.id || 'T').trim().charAt(0).toUpperCase());
  const waLink = store.phone ? buildWaLink(store.phone) : '';
  const pin = escapeHtml(store.pin || '123456');

  return `
    <tr class="hover:bg-stone-50 transition-colors ${isCurrent ? 'bg-emerald-50/40' : ''}">
      <td class="py-2.5 px-4">
        <div class="flex items-center gap-2.5 min-w-0">
          <div class="w-9 h-9 rounded-xl ${isCurrent ? 'bg-emerald-700 text-white' : 'bg-stone-100 text-stone-700 border border-stone-200'} flex items-center justify-center font-black text-xs shrink-0">${initial}</div>
          <div class="min-w-0">
            <div class="flex items-center gap-1.5">
              <span class="font-extrabold text-stone-900 text-xs truncate max-w-[180px]">${safeName}</span>
              ${isCurrent ? '<span class="px-1.5 py-0.5 rounded-full bg-emerald-700 text-white text-[9.5px] font-black shrink-0">Dibuka</span>' : ''}
            </div>
            <div class="text-[11px] text-stone-500 truncate mt-0.5">${safeOwner} • <span class="font-mono">${safeId}</span></div>
          </div>
        </div>
      </td>
      <td class="py-2.5 px-3">${badgeHtml}</td>
      <td class="py-2.5 px-3">
        <button type="button" data-store-id="${safeId}" onclick="window.KasirApp.openSuperAdminChangePin(this.dataset.storeId)" aria-label="Ubah PIN ${safeName}"
          class="min-h-[44px] px-2.5 rounded-xl bg-stone-50 hover:bg-stone-100 border border-stone-200 text-stone-700 font-mono font-bold text-xs inline-flex items-center gap-1.5 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700">
          <span class="material-symbols-rounded text-base text-stone-500" aria-hidden="true">key</span>
          <span>${pin}</span>
        </button>
      </td>
      <td class="py-2.5 px-3">
        ${waLink ? `
          <a href="${escapeHtml(waLink)}" target="_blank" rel="noopener noreferrer" aria-label="Chat WhatsApp ${safeName}"
            class="min-h-[44px] inline-flex items-center gap-1 text-emerald-700 hover:text-emerald-900 font-mono font-bold text-xs transition rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700">
            <span class="material-symbols-rounded text-base" aria-hidden="true">chat</span>
            <span>${escapeHtml(store.phone)}</span>
          </a>
        ` : '<span class="text-stone-400">-</span>'}
      </td>
      <td class="py-2.5 px-3 text-right">
        <span class="font-extrabold text-stone-900 text-xs tabular-nums whitespace-nowrap">${formatRp(store.todayRevenue || 0)}</span>
      </td>
      <td class="py-2.5 px-3 text-center font-bold text-stone-700 tabular-nums">${store.todayTxCount || 0}</td>
      <td class="py-2.5 px-3 text-center text-stone-600 tabular-nums">${store.productCount || 0}</td>
      <td class="py-2.5 px-4 text-right whitespace-nowrap">
        <div class="flex items-center justify-end gap-1.5">
          <button type="button" data-store-id="${safeId}" onclick="window.KasirApp.useStoreForLicense(this.dataset.storeId)" aria-label="Terbitkan lisensi untuk ${safeName}" data-tooltip="Terbitkan Lisensi"
            class="w-11 h-11 rounded-xl bg-stone-50 hover:bg-emerald-50 text-stone-600 hover:text-emerald-800 border border-stone-200 hover:border-emerald-200 inline-flex items-center justify-center transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700">
            <span class="material-symbols-rounded text-lg" aria-hidden="true">vpn_key</span>
          </button>
          <button type="button" data-store-id="${safeId}" onclick="window.KasirApp.openSuperAdminEditStoreModal(this.dataset.storeId)" aria-label="Edit toko ${safeName}" data-tooltip="Edit Toko"
            class="w-11 h-11 rounded-xl bg-stone-50 hover:bg-stone-100 text-stone-600 hover:text-stone-900 border border-stone-200 inline-flex items-center justify-center transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700">
            <span class="material-symbols-rounded text-lg" aria-hidden="true">edit</span>
          </button>
          <button type="button" data-store-id="${safeId}" onclick="window.KasirApp.openSuperAdminDeleteStoreModal(this.dataset.storeId)" aria-label="Hapus toko ${safeName}" data-tooltip="Hapus Toko"
            class="w-11 h-11 rounded-xl bg-stone-50 hover:bg-rose-50 text-stone-600 hover:text-rose-700 border border-stone-200 hover:border-rose-200 inline-flex items-center justify-center transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500">
            <span class="material-symbols-rounded text-lg" aria-hidden="true">delete</span>
          </button>
          <button type="button" data-store-id="${safeId}" onclick="window.KasirApp.impersonateStore(this.dataset.storeId)" aria-label="${isCurrent ? 'Lanjut ke kasir' : 'Buka kasir'} ${safeName}"
            class="min-h-[44px] px-3 rounded-xl ${isCurrent ? 'bg-emerald-50 text-emerald-800 border border-emerald-200' : 'bg-emerald-700 hover:bg-emerald-800 text-white'} font-bold text-xs inline-flex items-center gap-1 transition active:scale-95 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 focus-visible:ring-offset-2">
            <span class="material-symbols-rounded text-base" aria-hidden="true">${isCurrent ? 'point_of_sale' : 'login'}</span>
            <span>${isCurrent ? 'Kasir' : 'Buka'}</span>
          </button>
        </div>
      </td>
    </tr>
  `;
}

/**
 * Isi panel detail toko terpilih (desktop: panel kanan, mobile: bottom sheet)
 */
function buildStoreDetailHtml(store, isCurrent) {
  const meta = getStoreLicenseMeta(store);
  const badgeHtml = renderLicenseBadge(meta);
  const safeId = escapeHtml(store.id);
  const safeName = escapeHtml(store.name || store.id);
  const safeOwner = escapeHtml(store.ownerName || 'Owner');
  const initial = escapeHtml((store.name || store.id || 'T').trim().charAt(0).toUpperCase());
  const pinValue = escapeHtml(store.pin || '123456');
  const waLink = store.phone
    ? buildWaLink(store.phone, `Halo ${store.ownerName || store.name || 'Mitra'}, kami dari tim Aristotle POS.`)
    : '';
  const tileClass = 'min-h-[60px] p-3 rounded-xl bg-stone-50 hover:bg-emerald-50/60 border border-stone-200 hover:border-emerald-200 text-left flex items-start gap-2.5 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700';
  const tileIconClass = 'w-9 h-9 rounded-xl bg-white border border-stone-200 text-emerald-700 flex items-center justify-center shrink-0';

  const primaryAction = isCurrent
    ? `<button type="button" onclick="window.KasirApp.switchView('pos')"
        class="min-h-[48px] px-4 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white font-extrabold text-sm flex items-center justify-center gap-2 shadow-xs transition active:scale-95 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 focus-visible:ring-offset-2">
        <span class="material-symbols-rounded text-lg" aria-hidden="true">point_of_sale</span>
        <span>Lanjut ke Kasir</span>
      </button>`
    : `<button type="button" data-store-id="${safeId}" onclick="window.KasirApp.impersonateStore(this.dataset.storeId)"
        class="min-h-[48px] px-4 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white font-extrabold text-sm flex items-center justify-center gap-2 shadow-xs transition active:scale-95 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 focus-visible:ring-offset-2">
        <span class="material-symbols-rounded text-lg" aria-hidden="true">login</span>
        <span>Buka Toko Ini</span>
      </button>`;

  const waBlock = waLink
    ? `<a href="${escapeHtml(waLink)}" target="_blank" rel="noopener noreferrer"
        class="min-h-[48px] px-4 rounded-xl bg-white hover:bg-stone-50 text-stone-800 border border-stone-200 font-bold text-sm flex items-center justify-center gap-2 transition active:scale-95 shrink-0 min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700">
        <span class="material-symbols-rounded text-lg text-emerald-700" aria-hidden="true">chat</span>
        <span class="truncate">WhatsApp ${escapeHtml(store.phone)}</span>
      </a>`
    : `<div class="min-h-[48px] px-4 rounded-xl bg-stone-50 text-stone-500 border border-stone-200 font-bold text-sm flex items-center justify-center gap-2 text-center">
        <span class="material-symbols-rounded text-lg" aria-hidden="true">chat</span>
        <span>Belum ada nomor WA</span>
      </div>`;

  return `
    <div class="p-4 sm:p-5 flex flex-col gap-4">
      <div class="flex items-start gap-3">
        <div class="w-12 h-12 rounded-2xl bg-emerald-700 text-white flex items-center justify-center font-black text-lg shrink-0" aria-hidden="true">${initial}</div>
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-1.5 flex-wrap">
            <h3 class="font-black text-stone-900 text-base sm:text-lg leading-tight break-words">${safeName}</h3>
            ${isCurrent ? '<span class="px-2 py-0.5 rounded-full bg-emerald-700 text-white text-[10px] font-black shrink-0">Dibuka</span>' : ''}
          </div>
          <p class="text-xs text-stone-500 mt-1 break-words">${safeOwner} • <span class="font-mono">${safeId}</span>${store.city ? ` • ${escapeHtml(store.city)}` : ''}</p>
          <div class="flex items-center gap-1.5 flex-wrap mt-2">${badgeHtml}</div>
        </div>
        <button type="button" data-sa-sheet-close onclick="window.KasirApp.closeSuperAdminStoreDetail()" aria-label="Tutup detail toko"
          class="lg:hidden w-11 h-11 rounded-full bg-stone-100 hover:bg-stone-200 text-stone-600 flex items-center justify-center transition shrink-0 cursor-pointer active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700">
          <span class="material-symbols-rounded text-lg" aria-hidden="true">close</span>
        </button>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
        ${primaryAction}
        ${waBlock}
      </div>

      <div class="grid grid-cols-2 gap-2">
        <button type="button" data-store-id="${safeId}" onclick="window.KasirApp.openSuperAdminChangePin(this.dataset.storeId)" class="${tileClass}">
          <span class="${tileIconClass}" aria-hidden="true"><span class="material-symbols-rounded text-lg">key</span></span>
          <span class="min-w-0 block">
            <span class="block text-xs font-extrabold text-stone-900">Ubah PIN</span>
            <span class="block text-[11px] text-stone-500 font-mono truncate mt-0.5">PIN: ${pinValue}</span>
          </span>
        </button>
        <button type="button" data-store-id="${safeId}" onclick="window.KasirApp.openSuperAdminEditStoreModal(this.dataset.storeId)" class="${tileClass}">
          <span class="${tileIconClass}" aria-hidden="true"><span class="material-symbols-rounded text-lg">edit</span></span>
          <span class="min-w-0 block">
            <span class="block text-xs font-extrabold text-stone-900">Edit Profil</span>
            <span class="block text-[11px] text-stone-500 truncate mt-0.5">Nama, pemilik, kontak</span>
          </span>
        </button>
        <button type="button" data-store-id="${safeId}" onclick="window.KasirApp.useStoreForLicense(this.dataset.storeId)" class="${tileClass}">
          <span class="${tileIconClass}" aria-hidden="true"><span class="material-symbols-rounded text-lg">vpn_key</span></span>
          <span class="min-w-0 block">
            <span class="block text-xs font-extrabold text-stone-900">Terbitkan Lisensi</span>
            <span class="block text-[11px] text-stone-500 truncate mt-0.5">Isi otomatis ke generator</span>
          </span>
        </button>
        <button type="button" data-store-id="${safeId}" onclick="window.KasirApp.copyStoreId(this.dataset.storeId)" class="${tileClass}">
          <span class="${tileIconClass}" aria-hidden="true"><span class="material-symbols-rounded text-lg">content_copy</span></span>
          <span class="min-w-0 block">
            <span class="block text-xs font-extrabold text-stone-900">Salin ID Toko</span>
            <span class="block text-[11px] text-stone-500 font-mono truncate mt-0.5">${safeId}</span>
          </span>
        </button>
      </div>

      <section aria-label="Penjualan hari ini">
        <h4 class="text-[11px] font-extrabold uppercase tracking-wider text-stone-500 mb-1.5">Penjualan Hari Ini</h4>
        <div class="grid grid-cols-3 bg-stone-50 rounded-2xl border border-stone-200 divide-x divide-stone-200 overflow-hidden">
          <div class="p-3 min-w-0">
            <p class="text-[10px] font-extrabold uppercase tracking-wider text-stone-500">Omzet</p>
            <p class="text-sm font-black text-emerald-700 tabular-nums mt-0.5 truncate">${formatRp(store.todayRevenue || 0)}</p>
          </div>
          <div class="p-3 min-w-0">
            <p class="text-[10px] font-extrabold uppercase tracking-wider text-stone-500">Struk</p>
            <p class="text-sm font-black text-stone-900 tabular-nums mt-0.5">${store.todayTxCount || 0}</p>
          </div>
          <div class="p-3 min-w-0">
            <p class="text-[10px] font-extrabold uppercase tracking-wider text-stone-500">Menu</p>
            <p class="text-sm font-black text-stone-900 tabular-nums mt-0.5">${store.productCount || 0}</p>
          </div>
        </div>
      </section>

      <section class="rounded-2xl border border-stone-200 p-3.5 flex flex-col gap-2" aria-label="Paket toko">
        <div class="flex items-center justify-between gap-2">
          <h4 class="text-xs font-extrabold text-stone-900 flex items-center gap-2 min-w-0">
            <span class="w-8 h-8 rounded-lg ${meta.iconBoxClass} border flex items-center justify-center shrink-0" aria-hidden="true"><span class="material-symbols-rounded text-base">workspace_premium</span></span>
            <span>Paket Toko</span>
          </h4>
          ${badgeHtml}
        </div>
        <p class="text-[11.5px] text-stone-600 leading-relaxed">${escapeHtml(meta.desc)}</p>
        <p class="text-[10.5px] text-stone-500 leading-relaxed">Kunci lisensi lengkap hanya tampil di tab Generator &amp; Lisensi.</p>
      </section>
    </div>

    <div class="p-4 sm:p-5 pt-0 sm:pt-0 mt-auto border-t border-stone-100 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
      <p class="text-[10.5px] text-stone-500 leading-relaxed pt-3 sm:pt-4">Menghapus toko akan menghapusnya dari direktori cloud dan perangkat ini.</p>
      <button type="button" data-store-id="${safeId}" onclick="window.KasirApp.openSuperAdminDeleteStoreModal(this.dataset.storeId)"
        class="min-h-[44px] px-4 rounded-xl bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-700 font-bold text-xs flex items-center justify-center gap-1.5 transition active:scale-95 cursor-pointer shrink-0 sm:mt-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500">
        <span class="material-symbols-rounded text-base" aria-hidden="true">delete</span>
        <span>Hapus Toko</span>
      </button>
    </div>
  `;
}

const EMPTY_DETAIL_HTML = `
  <div class="p-8 sm:p-10 flex flex-col items-center justify-center text-center gap-2 min-h-[320px]">
    <div class="w-14 h-14 rounded-2xl bg-stone-100 text-stone-500 border border-stone-200 flex items-center justify-center" aria-hidden="true">
      <span class="material-symbols-rounded text-2xl">storefront</span>
    </div>
    <p class="text-sm font-extrabold text-stone-800">Pilih toko untuk dikelola</p>
    <p class="text-xs text-stone-500 max-w-xs leading-relaxed">Klik salah satu toko di daftar untuk melihat ringkasan penjualan, mengubah PIN, membuka kasir, atau menerbitkan lisensi.</p>
  </div>
`;

function renderSuperAdminStoreDetail(selectedStore, isCurrent) {
  const panel = document.getElementById('saStoreDetailPanel');
  const backdrop = document.getElementById('saDetailBackdrop');
  if (!panel) return;

  const hideSheetChrome = () => {
    if (backdrop) backdrop.classList.add('hidden');
    document.body.classList.remove('overflow-hidden');
  };

  if (viewMode === 'table') {
    panel.className = 'hidden';
    panel.innerHTML = '';
    detailSheetOpen = false;
    hideSheetChrome();
    return;
  }

  if (!selectedStore) {
    panel.className = DETAIL_PANEL_IDLE_CLASS;
    panel.innerHTML = EMPTY_DETAIL_HTML;
    hideSheetChrome();
    detailSheetOpen = false;
    return;
  }

  const shouldShowSheet = detailSheetOpen && !isDesktopLayout();
  panel.className = shouldShowSheet ? DETAIL_PANEL_SHEET_CLASS : DETAIL_PANEL_IDLE_CLASS;
  panel.innerHTML = buildStoreDetailHtml(selectedStore, isCurrent);
  if (backdrop) backdrop.classList.toggle('hidden', !shouldShowSheet);
  document.body.classList.toggle('overflow-hidden', shouldShowSheet);
  if (!shouldShowSheet) detailSheetOpen = false;
}

/**
 * Pilih toko: desktop menampilkan panel detail di kanan, mobile membuka bottom sheet
 */
export function selectSuperAdminStore(storeId) {
  const store = superAdminStores.find(s => s.id === storeId);
  if (!store) return;
  playClick('tap');
  selectedStoreId = store.id;
  const desktop = isDesktopLayout();
  if (!desktop) detailSheetOpen = true;
  updateMetricsAndList();
  if (!desktop) {
    const panel = document.getElementById('saStoreDetailPanel');
    const closeBtn = panel ? panel.querySelector('[data-sa-sheet-close]') : null;
    if (closeBtn) requestAnimationFrame(() => closeBtn.focus());
  }
}

/**
 * Tutup bottom sheet detail toko (mobile)
 */
export function closeSuperAdminStoreDetail() {
  if (!detailSheetOpen && !selectedStoreId) return;
  playClick('pop');
  const lastId = selectedStoreId;
  const desktop = isDesktopLayout();
  detailSheetOpen = false;
  if (!desktop) selectedStoreId = null;
  updateMetricsAndList();
  if (lastId && !desktop) {
    requestAnimationFrame(() => {
      const rows = Array.from(document.querySelectorAll('[data-store-row-select]'));
      const target = rows.find(el => el.getAttribute('data-store-row-select') === lastId);
      if (target) target.focus();
    });
  }
}

/**
 * Bersihkan status pilih & bottom sheet saat keluar dari halaman Super Admin
 */
export function resetSuperAdminStoreDetail() {
  selectedStoreId = null;
  detailSheetOpen = false;
  if (typeof document === 'undefined') return;
  document.body.classList.remove('overflow-hidden');
  const backdrop = document.getElementById('saDetailBackdrop');
  if (backdrop) backdrop.classList.add('hidden');
  const panel = document.getElementById('saStoreDetailPanel');
  if (panel) {
    panel.className = DETAIL_PANEL_IDLE_CLASS;
    panel.innerHTML = '';
  }
}

/**
 * Isi otomatis formulir generator lisensi dari data toko
 */
export function useStoreForLicense(storeId) {
  const store = superAdminStores.find(s => s.id === storeId);
  if (!store) {
    showToast('Data toko tidak ditemukan', 'warning');
    return;
  }
  const nameInput = document.getElementById('saGenClientName');
  const phoneInput = document.getElementById('saGenClientPhone');
  if (nameInput) nameInput.value = store.name || store.id;
  if (phoneInput) phoneInput.value = store.phone || '';
  switchSuperAdminTab('licenses');
  requestAnimationFrame(() => {
    const form = document.getElementById('saLicenseGenForm');
    if (form) form.scrollIntoView({ behavior: 'smooth', block: 'start' });
    const tierSelect = document.getElementById('saGenTier');
    if (tierSelect) tierSelect.focus({ preventScroll: true });
  });
  showToast('Data toko sudah diisi ke generator lisensi', 'success', 2400);
}

/**
 * Salin ID toko ke clipboard
 */
export function copyStoreId(storeId) {
  if (!storeId) return;
  copyTextToClipboard(storeId).then(ok => {
    if (ok) {
      playClick('tap');
      showToast(`ID toko ${storeId} disalin`, 'success');
    } else {
      showToast('Gagal menyalin ID toko', 'warning');
    }
  });
}

/**
 * Update metrik agregat dan render daftar toko + panel detail
 */
export function updateMetricsAndList() {
  const gridContainer = document.getElementById('superAdminStoreList');
  const tableContainer = document.getElementById('superAdminStoreTableContainer');
  const tableBody = document.getElementById('superAdminStoreTableBody');
  const listPane = document.getElementById('saListPane');

  const statTotalStores = document.getElementById('saStatTotalStores');
  const statTotalRevenue = document.getElementById('saStatTotalRevenue');
  const statTotalTx = document.getElementById('saStatTotalTx');
  const statAvgTxValue = document.getElementById('saStatAvgTxValue');
  const saActiveStoresCount = document.getElementById('saActiveStoresCount');
  const filterAllCount = document.getElementById('saFilterAllCount');
  const filterActiveCount = document.getElementById('saFilterActiveCount');
  const tabStoresCount = document.getElementById('saTabStoresCount');

  const totalStores = superAdminStores.length;
  const totalRevenue = superAdminStores.reduce((acc, s) => acc + (s.todayRevenue || 0), 0);
  const totalTx = superAdminStores.reduce((acc, s) => acc + (s.todayTxCount || 0), 0);
  const activeStoresCount = superAdminStores.filter(s => (s.todayRevenue || 0) > 0 || (s.todayTxCount || 0) > 0).length;
  const avgTxValue = totalTx > 0 ? Math.round(totalRevenue / totalTx) : 0;

  if (statTotalStores) statTotalStores.innerText = totalStores;
  if (saActiveStoresCount) saActiveStoresCount.innerText = activeStoresCount;
  if (statTotalRevenue) statTotalRevenue.innerText = formatRp(totalRevenue);
  if (statTotalTx) statTotalTx.innerText = totalTx;
  if (statAvgTxValue) statAvgTxValue.innerText = formatRp(avgTxValue);
  if (filterAllCount) filterAllCount.innerText = totalStores;
  if (filterActiveCount) filterActiveCount.innerText = activeStoresCount;
  if (tabStoresCount) tabStoresCount.innerText = totalStores;

  // Filter gabungan (pencarian + filter status)
  const q = searchQuery.toLowerCase().trim();
  let filtered = superAdminStores.filter(s => {
    if (activeStatusFilter === 'active_today') {
      const hasRevenue = (s.todayRevenue || 0) > 0 || (s.todayTxCount || 0) > 0;
      if (!hasRevenue) return false;
    } else if (activeStatusFilter === 'current_store') {
      if (s.id !== state.storeId) return false;
    }

    if (!q) return true;
    return (
      (s.name && s.name.toLowerCase().includes(q)) ||
      (s.id && s.id.toLowerCase().includes(q)) ||
      (s.ownerName && s.ownerName.toLowerCase().includes(q)) ||
      (s.phone && s.phone.includes(q))
    );
  });

  // Sorting
  filtered.sort((a, b) => {
    if (activeSortBy === 'revenue_desc') {
      return (b.todayRevenue || 0) - (a.todayRevenue || 0);
    } else if (activeSortBy === 'tx_desc') {
      return (b.todayTxCount || 0) - (a.todayTxCount || 0);
    } else if (activeSortBy === 'name_asc') {
      return (a.name || a.id).localeCompare(b.name || b.id);
    } else if (activeSortBy === 'id_asc') {
      return (a.id || '').localeCompare(b.id || '');
    }
    return 0;
  });

  // Normalisasi pilihan toko (hanya dari hasil filter yang tampil)
  let selectedStore = selectedStoreId ? (filtered.find(s => s.id === selectedStoreId) || null) : null;
  if (selectedStoreId && !selectedStore) {
    selectedStoreId = null;
    detailSheetOpen = false;
  }

  // Desktop: otomatis pilih toko yang sedang dibuka atau toko pertama pada hasil filter
  if (isDesktopLayout() && !selectedStore && filtered.length > 0) {
    const currentActiveId = state.isSessionActive ? state.storeId : null;
    const preferred =
      (currentActiveId && filtered.find(s => s.id === currentActiveId)) ||
      filtered[0] ||
      null;
    if (preferred) {
      selectedStoreId = preferred.id;
      selectedStore = preferred;
    }
  }

  // Toggle tampilan daftar vs tabel
  const isTable = viewMode === 'table';
  if (listPane) {
    listPane.classList.toggle('lg:col-span-12', isTable);
    listPane.classList.toggle('lg:col-span-5', !isTable);
  }
  if (gridContainer) gridContainer.classList.toggle('hidden', isTable);
  if (tableContainer) tableContainer.classList.toggle('hidden', !isTable);

  const clearBtn = document.getElementById('saSearchClearBtn');
  if (clearBtn) clearBtn.classList.toggle('hidden', !searchQuery);

  // Tampilan kosong
  if (filtered.length === 0) {
    const emptyHtml = `
      <div class="p-8 text-center rounded-2xl bg-white border border-dashed border-stone-300 flex flex-col items-center gap-2">
        <div class="w-12 h-12 rounded-2xl bg-stone-100 text-stone-500 border border-stone-200 flex items-center justify-center" aria-hidden="true">
          <span class="material-symbols-rounded text-2xl">storefront</span>
        </div>
        <p class="text-sm font-extrabold text-stone-800">Tidak ada toko ditemukan</p>
        <p class="text-xs text-stone-500 max-w-xs leading-relaxed">${searchQuery ? `Tidak ada hasil untuk "${escapeHtml(searchQuery)}". Coba kata kunci lain atau ubah filter.` : 'Coba ubah filter atau tambah mitra baru.'}</p>
        <div class="flex items-center justify-center gap-2 flex-wrap mt-1">
          ${(searchQuery || activeStatusFilter !== 'all') ? `
            <button type="button" onclick="window.KasirApp.clearSuperAdminSearch(); window.KasirApp.setSuperAdminStatusFilter('all')"
              class="min-h-[44px] px-4 rounded-xl bg-stone-900 hover:bg-black text-white text-xs font-bold transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 focus-visible:ring-offset-2">
              Tampilkan semua toko
            </button>
          ` : ''}
          <button type="button" onclick="window.KasirApp.openSuperAdminAddStoreModal()"
            class="min-h-[44px] px-4 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-extrabold flex items-center justify-center gap-1.5 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 focus-visible:ring-offset-2">
            <span class="material-symbols-rounded text-base" aria-hidden="true">add_business</span>
            <span>Tambah Mitra</span>
          </button>
        </div>
      </div>
    `;
    if (gridContainer) gridContainer.innerHTML = emptyHtml;
    if (tableBody) {
      tableBody.innerHTML = `
        <tr>
          <td colspan="8" class="p-8 text-center text-xs text-stone-500">
            Tidak ada toko ditemukan.
          </td>
        </tr>
      `;
    }
  } else {
    if (gridContainer) {
      gridContainer.innerHTML = filtered.map(store => {
        const isCurrent = Boolean(state.isSessionActive && store.id === state.storeId);
        return buildStoreRowHtml(store, store.id === selectedStoreId, isCurrent);
      }).join('');
    }
    if (tableBody) {
      tableBody.innerHTML = filtered.map(store => {
        const isCurrent = Boolean(state.isSessionActive && store.id === state.storeId);
        return buildStoreTableRowHtml(store, isCurrent);
      }).join('');
    }
  }

  const selectedIsCurrent = Boolean(selectedStore && state.isSessionActive && selectedStore.id === state.storeId);
  renderSuperAdminStoreDetail(selectedStore, selectedIsCurrent);
}

/**
 * Modal Material Design 3 untuk Ganti PIN Toko
 */
export function openSuperAdminChangePin(storeId, storeName, currentPin) {
  if (!storeId) return;
  playClick('pop');
  const store = superAdminStores.find(s => s.id === storeId);
  const resolvedName = storeName || (store ? (store.name || store.id) : storeId);
  const resolvedPin = currentPin || (store ? store.pin : '') || '123456';
  const modal = document.getElementById('superAdminChangePinModal');
  const targetIdInput = document.getElementById('saPinTargetStoreId');
  const storeNameEl = document.getElementById('saPinModalStoreName');
  const storeIdEl = document.getElementById('saPinModalStoreId');
  const pinInput = document.getElementById('saNewPinInput');

  if (targetIdInput) targetIdInput.value = storeId;
  if (storeNameEl) storeNameEl.innerText = resolvedName;
  if (storeIdEl) storeIdEl.innerText = storeId;
  if (pinInput) {
    pinInput.value = resolvedPin;
    requestAnimationFrame(() => pinInput.focus());
  }

  if (modal) modal.classList.remove('hidden');
}

export function closeSuperAdminChangePinModal() {
  playClick('pop');
  const modal = document.getElementById('superAdminChangePinModal');
  if (modal) modal.classList.add('hidden');
}

export async function handleSuperAdminChangePinSubmit(e) {
  if (e) e.preventDefault();
  const targetIdInput = document.getElementById('saPinTargetStoreId');
  const pinInput = document.getElementById('saNewPinInput');
  const storeId = targetIdInput ? targetIdInput.value : '';
  const newPin = pinInput ? pinInput.value.trim() : '';

  if (!storeId || !newPin) {
    showToast('Masukkan PIN baru', 'warning');
    return;
  }

  const ok = await superAdminUpdateStorePin(storeId, newPin);
  if (ok) {
    closeSuperAdminChangePinModal();
    showToast(`PIN ${storeId} diubah ke ${newPin}`, 'success');
    renderSuperAdminDashboard();
  } else {
    showToast('Gagal mengubah PIN', 'error');
  }
}

// ==================== SUPER ADMIN CREATE (TAMBAH TOKO) ====================

export function openSuperAdminAddStoreModal() {
  playClick('pop');
  const modal = document.getElementById('superAdminAddStoreModal');
  const form = document.getElementById('superAdminAddStoreForm');
  if (form) form.reset();

  const nameInput = document.getElementById('saAddStoreName');
  const idInput = document.getElementById('saAddStoreId');
  const ownerInput = document.getElementById('saAddOwnerName');
  const phoneInput = document.getElementById('saAddPhone');
  const cityInput = document.getElementById('saAddCity');
  const pinInput = document.getElementById('saAddPin');
  const menuCheck = document.getElementById('saAddIncludeMenu');

  if (nameInput) nameInput.value = '';
  if (idInput) idInput.value = '';
  if (ownerInput) ownerInput.value = '';
  if (phoneInput) phoneInput.value = '';
  if (cityInput) cityInput.value = 'Indonesia';
  if (pinInput) pinInput.value = '123456';
  if (menuCheck) menuCheck.checked = true;

  if (modal) modal.classList.remove('hidden');
  if (nameInput) requestAnimationFrame(() => nameInput.focus());
}

export function closeSuperAdminAddStoreModal() {
  playClick('pop');
  const modal = document.getElementById('superAdminAddStoreModal');
  if (modal) modal.classList.add('hidden');
}

export function handleSuperAdminStoreNameInput(name) {
  const idInput = document.getElementById('saAddStoreId');
  if (!idInput) return;
  const slug = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
  idInput.value = slug;
}

export async function handleSuperAdminAddStoreSubmit(e) {
  if (e) e.preventDefault();
  const nameInput = document.getElementById('saAddStoreName');
  const idInput = document.getElementById('saAddStoreId');
  const ownerInput = document.getElementById('saAddOwnerName');
  const phoneInput = document.getElementById('saAddPhone');
  const cityInput = document.getElementById('saAddCity');
  const pinInput = document.getElementById('saAddPin');
  const menuCheck = document.getElementById('saAddIncludeMenu');
  const submitBtn = document.getElementById('saAddStoreSubmitBtn');

  const name = nameInput ? nameInput.value.trim() : '';
  const id = idInput ? idInput.value.trim() : '';
  const ownerName = ownerInput ? ownerInput.value.trim() : '';
  const phone = phoneInput ? phoneInput.value.trim() : '';
  const city = cityInput ? cityInput.value.trim() : 'Indonesia';
  const pin = pinInput ? pinInput.value.trim() : '123456';
  const includeMenu = menuCheck ? menuCheck.checked : true;

  if (!name || !id) {
    showToast('Nama toko dan ID toko wajib diisi', 'warning');
    return;
  }

  // Cek duplikasi ID di daftar toko
  const isDuplicate = superAdminStores.some(s => s.id.toLowerCase() === id.toLowerCase());
  if (isDuplicate) {
    showToast(`ID Toko [${id}] sudah digunakan oleh mitra lain!`, 'warning');
    if (idInput) idInput.focus();
    return;
  }

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = `<span>Mendaftarkan Toko...</span>`;
  }

  try {
    const res = await superAdminCreateStore({
      id,
      name,
      ownerName,
      phone,
      city,
      pin
    }, includeMenu);

    if (res.success) {
      closeSuperAdminAddStoreModal();
      showToast(`Mitra [${res.storeName}] berhasil ditambahkan!`, 'success', 3500);
      await renderSuperAdminDashboard();
    } else {
      showToast(res.message || 'Gagal mendaftarkan toko baru', 'error');
    }
  } catch (err) {
    console.error('Error creating store:', err);
    showToast('Terjadi kesalahan: ' + err.message, 'error');
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerHTML = `
        <span class="material-symbols-rounded text-base">save</span>
        <span>Simpan Mitra</span>
      `;
    }
  }
}

// ==================== SUPER ADMIN UPDATE (EDIT TOKO) ====================

export function openSuperAdminEditStoreModal(storeId) {
  playClick('pop');
  const store = superAdminStores.find(s => s.id === storeId);
  if (!store) {
    showToast('Data toko tidak ditemukan', 'warning');
    return;
  }

  const modal = document.getElementById('superAdminEditStoreModal');
  const targetIdInput = document.getElementById('saEditStoreTargetId');
  const idBadge = document.getElementById('saEditStoreIdBadge');
  const nameInput = document.getElementById('saEditStoreName');
  const ownerInput = document.getElementById('saEditOwnerName');
  const phoneInput = document.getElementById('saEditPhone');
  const cityInput = document.getElementById('saEditCity');
  const pinInput = document.getElementById('saEditPin');

  if (targetIdInput) targetIdInput.value = store.id;
  if (idBadge) idBadge.textContent = store.id;
  if (nameInput) nameInput.value = store.name || store.id;
  if (ownerInput) ownerInput.value = store.ownerName || '';
  if (phoneInput) phoneInput.value = store.phone || '';
  if (cityInput) cityInput.value = store.city || 'Indonesia';
  if (pinInput) pinInput.value = store.pin || '123456';

  if (modal) modal.classList.remove('hidden');
  if (nameInput) requestAnimationFrame(() => nameInput.focus());
}

export function closeSuperAdminEditStoreModal() {
  playClick('pop');
  const modal = document.getElementById('superAdminEditStoreModal');
  if (modal) modal.classList.add('hidden');
}

export async function handleSuperAdminEditStoreSubmit(e) {
  if (e) e.preventDefault();
  const targetIdInput = document.getElementById('saEditStoreTargetId');
  const nameInput = document.getElementById('saEditStoreName');
  const ownerInput = document.getElementById('saEditOwnerName');
  const phoneInput = document.getElementById('saEditPhone');
  const cityInput = document.getElementById('saEditCity');
  const pinInput = document.getElementById('saEditPin');
  const submitBtn = document.getElementById('saEditStoreSubmitBtn');

  const storeId = targetIdInput ? targetIdInput.value.trim() : '';
  const name = nameInput ? nameInput.value.trim() : '';
  const ownerName = ownerInput ? ownerInput.value.trim() : '';
  const phone = phoneInput ? phoneInput.value.trim() : '';
  const city = cityInput ? cityInput.value.trim() : 'Indonesia';
  const pin = pinInput ? pinInput.value.trim() : '';

  if (!storeId || !name) {
    showToast('Nama toko tidak boleh kosong', 'warning');
    return;
  }

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = `<span>Menyimpan Perubahan...</span>`;
  }

  try {
    const res = await superAdminUpdateStore({
      storeId,
      name,
      ownerName,
      phone,
      city,
      pin
    });

    if (res.success) {
      closeSuperAdminEditStoreModal();
      showToast(`Profil [${res.storeName}] berhasil diperbarui!`, 'success');
      await renderSuperAdminDashboard();
    } else {
      showToast(res.message || 'Gagal memperbarui data toko', 'error');
    }
  } catch (err) {
    console.error('Error updating store:', err);
    showToast('Terjadi kesalahan: ' + err.message, 'error');
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerHTML = `
        <span class="material-symbols-rounded text-base">check</span>
        <span>Simpan Perubahan</span>
      `;
    }
  }
}

// ==================== SUPER ADMIN DELETE (HAPUS TOKO) ====================

export function openSuperAdminDeleteStoreModal(storeId) {
  playClick('pop');
  const store = superAdminStores.find(s => s.id === storeId);
  if (!store) {
    showToast('Data toko tidak ditemukan', 'warning');
    return;
  }

  const modal = document.getElementById('superAdminDeleteStoreModal');
  const targetIdInput = document.getElementById('saDeleteTargetStoreId');
  const nameEl = document.getElementById('saDeleteStoreName');
  const idBadge = document.getElementById('saDeleteStoreIdBadge');
  const revEl = document.getElementById('saDeleteStoreRevenue');
  const confirmCheck = document.getElementById('saDeleteConfirmCheck');
  const confirmBtn = document.getElementById('saConfirmDeleteBtn');

  if (targetIdInput) targetIdInput.value = store.id;
  if (nameEl) nameEl.textContent = store.name || store.id;
  if (idBadge) idBadge.textContent = store.id;
  if (revEl) revEl.textContent = `${formatRp(store.todayRevenue || 0)} (${store.todayTxCount || 0} struk)`;
  if (confirmCheck) confirmCheck.checked = false;
  if (confirmBtn) confirmBtn.disabled = true;

  if (modal) modal.classList.remove('hidden');
}

export function closeSuperAdminDeleteStoreModal() {
  playClick('pop');
  const modal = document.getElementById('superAdminDeleteStoreModal');
  if (modal) modal.classList.add('hidden');
}

export function toggleSuperAdminDeleteConfirmCheck() {
  const check = document.getElementById('saDeleteConfirmCheck');
  const btn = document.getElementById('saConfirmDeleteBtn');
  if (btn && check) {
    btn.disabled = !check.checked;
  }
}

export async function confirmSuperAdminDeleteStore() {
  const targetIdInput = document.getElementById('saDeleteTargetStoreId');
  const storeId = targetIdInput ? targetIdInput.value.trim() : '';
  const confirmBtn = document.getElementById('saConfirmDeleteBtn');

  if (!storeId) return;

  if (confirmBtn) {
    confirmBtn.disabled = true;
    confirmBtn.innerHTML = `<span>Menghapus...</span>`;
  }

  try {
    const ok = await deleteStoreFromCloud(storeId);
    if (ok) {
      closeSuperAdminDeleteStoreModal();
      showToast(`Toko [${storeId}] berhasil dihapus dari sistem!`, 'success');

      // Jika toko yang dihapus sedang dibuka di perangkat ini, bersihkan state aktif
      if (state.storeId === storeId) {
        state.storeId = '';
        state.isSessionActive = false;
        localStorage.removeItem('kasir_active_store_id');
      }

      await renderSuperAdminDashboard();
    } else {
      showToast('Gagal menghapus toko dari sistem', 'error');
    }
  } catch (err) {
    console.error('Error deleting store:', err);
    showToast('Terjadi kesalahan: ' + err.message, 'error');
  } finally {
    if (confirmBtn) {
      confirmBtn.disabled = false;
      confirmBtn.innerHTML = `
        <span class="material-symbols-rounded text-base">delete</span>
        <span>Hapus Toko</span>
      `;
    }
  }
}

// ==================== SUPER ADMIN SAAS LICENSE MANAGEMENT ====================

/**
 * Switch Super Admin Tab ('stores' vs 'licenses')
 */
export function switchSuperAdminTab(tab = 'stores') {
  playClick('switch');
  activeSuperAdminTab = tab === 'licenses' ? 'licenses' : 'stores';
  const isLicenses = activeSuperAdminTab === 'licenses';

  const tabStoresBtn = document.getElementById('saTabStoresBtn');
  const tabLicensesBtn = document.getElementById('saTabLicensesBtn');
  const storesContent = document.getElementById('saStoresTabContent');
  const licensesContent = document.getElementById('saLicensesTabContent');

  if (tabStoresBtn) {
    tabStoresBtn.className = isLicenses ? TAB_IDLE_CLASS : TAB_ACTIVE_CLASS;
    tabStoresBtn.setAttribute('aria-selected', isLicenses ? 'false' : 'true');
  }
  if (tabLicensesBtn) {
    tabLicensesBtn.className = isLicenses ? TAB_ACTIVE_CLASS : TAB_IDLE_CLASS;
    tabLicensesBtn.setAttribute('aria-selected', isLicenses ? 'true' : 'false');
  }

  if (isLicenses) {
    // Tutup bottom sheet detail saat pindah ke tab lisensi
    detailSheetOpen = false;
    document.body.classList.remove('overflow-hidden');
    const backdrop = document.getElementById('saDetailBackdrop');
    if (backdrop) backdrop.classList.add('hidden');
    const panel = document.getElementById('saStoreDetailPanel');
    if (panel) panel.className = DETAIL_PANEL_IDLE_CLASS;

    if (storesContent) storesContent.classList.add('hidden');
    if (licensesContent) {
      licensesContent.classList.remove('hidden');
      licensesContent.classList.add('flex');
    }
    renderSuperAdminLicensesTable();
  } else {
    if (licensesContent) {
      licensesContent.classList.add('hidden');
      licensesContent.classList.remove('flex');
    }
    if (storesContent) storesContent.classList.remove('hidden');
  }
}

/**
 * Handle submit pada generator lisensi baru
 */
export async function handleGenerateLicenseSubmit(e) {
  if (e) e.preventDefault();
  playClick('pop');

  const nameInput = document.getElementById('saGenClientName');
  const phoneInput = document.getElementById('saGenClientPhone');
  const tierSelect = document.getElementById('saGenTier');
  const notesInput = document.getElementById('saGenNotes');
  const submitBtn = document.getElementById('saBtnGenerateLicense');

  const clientName = nameInput ? nameInput.value.trim() : '';
  const clientPhone = phoneInput ? phoneInput.value.trim() : '';
  const tierCode = tierSelect ? tierSelect.value : 'LT';
  const notes = notesInput ? notesInput.value.trim() : '';

  if (!clientName || !clientPhone) {
    showToast('Harap isi nama klien dan nomor WhatsApp', 'warning');
    return;
  }

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = `<span class="material-symbols-rounded text-lg animate-spin">sync</span><span>Membuat...</span>`;
  }

  try {
    // 1. Generate Cryptographic Key
    const licenseKey = await generateOfficialLicenseKey(tierCode);
    const tierName = tierCode === 'PR'
      ? 'PRO_LIFETIME'
      : (tierCode === 'TR' ? 'TRIAL_7D' : 'LIFETIME_STANDARD');
    const durationDays = tierCode === 'TR' ? 7 : null;

    // 2. Simpan ke Cloud Firestore
    const res = await superAdminGenerateLicense({
      licenseKey,
      tier: tierName,
      durationDays,
      clientName,
      clientPhone,
      notes
    });

    if (res.success) {
      lastGeneratedLicense = {
        licenseKey,
        tier: tierName,
        clientName,
        clientPhone
      };

      // Tampilkan box hasil
      const resultBox = document.getElementById('saGeneratedResultBox');
      const keyDisplay = document.getElementById('saGeneratedKeyDisplay');
      const clientDisplay = document.getElementById('saGeneratedClientDisplay');

      const tierLabel = tierCode === 'PR'
        ? 'Pro Lifetime'
        : (tierCode === 'TR' ? 'Trial 7 Hari (mulai saat aktivasi)' : 'Lifetime Sekali Beli');
      if (keyDisplay) keyDisplay.textContent = licenseKey;
      if (clientDisplay) clientDisplay.textContent = `Klien: ${clientName} (${clientPhone}) • Paket: ${tierLabel}`;
      if (resultBox) resultBox.classList.remove('hidden');

      showToast(`Lisensi [${licenseKey}] berhasil dibuat!`, 'success', 3500);

      // Reset form
      if (nameInput) nameInput.value = '';
      if (phoneInput) phoneInput.value = '';
      if (notesInput) notesInput.value = '';

      await renderSuperAdminLicensesTable();
    } else {
      showToast(res.message || 'Gagal menyimpan lisensi', 'error');
    }
  } catch (err) {
    console.error('Error generating license:', err);
    showToast('Terjadi kesalahan: ' + err.message, 'error');
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerHTML = `
        <span class="material-symbols-rounded text-base">vpn_key</span>
        <span>Terbitkan Lisensi</span>
      `;
    }
  }
}

/**
 * Salin kode lisensi hasil generate ke clipboard
 */
export function copyGeneratedLicenseCode() {
  if (!lastGeneratedLicense?.licenseKey) return;
  const code = lastGeneratedLicense.licenseKey;
  copyTextToClipboard(code).then(ok => {
    if (ok) {
      playClick('tap');
      showToast(`Kode lisensi ${code} berhasil disalin!`, 'success');
    } else {
      showToast('Gagal menyalin kode', 'warning');
    }
  });
}

/**
 * Kirim lisensi hasil generate langsung via WhatsApp ke klien
 */
export function shareGeneratedLicenseViaWA() {
  if (!lastGeneratedLicense?.licenseKey) return;
  const { licenseKey, clientName, clientPhone, tier } = lastGeneratedLicense;
  shareSpecificLicenseViaWA(licenseKey, clientName, clientPhone, tier);
}

/**
 * Share WhatsApp formatter serbaguna
 */
export function shareSpecificLicenseViaWA(key, name = 'Mitra', phone = '', tier = 'LIFETIME_STANDARD') {
  let cleanPhone = String(phone || '').replace(/[^0-9]/g, '');
  if (cleanPhone.startsWith('0')) {
    cleanPhone = '62' + cleanPhone.substring(1);
  } else if (cleanPhone.startsWith('8')) {
    cleanPhone = '62' + cleanPhone;
  }

  const isTrial = tier === 'TRIAL_7D';
  const tierText = tier === 'PRO_LIFETIME'
    ? 'Pro Lifetime (Multi-Kasir)'
    : (isTrial ? 'Trial 7 Hari' : 'Lifetime Standar');
  const statusLine = isTrial
    ? 'Status: Trial 7 Hari (dihitung sejak kode pertama kali diaktivasi)'
    : 'Status: Aktif Selamanya';
  const closing = isTrial
    ? 'Trial berlaku 7 hari sejak aktivasi pertama. Setelah itu aplikasi otomatis kembali ke Mode Demo (maks 25 transaksi). Data Anda tetap aman dan bisa di-upgrade ke lisensi resmi kapan saja.'
    : 'Terima kasih dan semoga usaha Anda semakin lancar dan berkah.';

  const text = `Halo ${name},\n\nBerikut adalah Kode Lisensi Resmi Aristotle POS untuk usaha Anda:\n\n*${key}*\nPaket: ${tierText}\n${statusLine}\n\n*Langkah Aktivasi di Aplikasi:*\n1. Buka aplikasi Aristotle POS\n2. Buka menu Profil Toko -> Aktivasi Lisensi (atau saat pendaftaran toko baru)\n3. Masukkan kode lisensi di atas\n4. Selesai! Kasir Anda langsung aktif tanpa batas transaksi.\n\n${closing}`;

  const encoded = encodeURIComponent(text);
  const waUrl = cleanPhone 
    ? `https://wa.me/${cleanPhone}?text=${encoded}`
    : `https://wa.me/?text=${encoded}`;

  window.open(waUrl, '_blank');
}

/**
 * Salin kode lisensi tertentu dari baris tabel
 */
export function copySpecificLicenseCode(key) {
  if (!key) return;
  copyTextToClipboard(key).then(ok => {
    if (ok) {
      playClick('tap');
      showToast(`Kode [${key}] disalin!`, 'success');
    } else {
      showToast('Gagal menyalin', 'warning');
    }
  });
}

/**
 * Kirim lisensi dari baris tabel via WhatsApp (data dicari berdasarkan kunci, bukan inline)
 */
export function shareLicenseRowViaWA(key) {
  if (!key) return;
  const lic = superAdminLicenses.find(l => l.licenseKey === key);
  if (!lic) {
    showToast('Data lisensi tidak ditemukan', 'warning');
    return;
  }
  playClick('tap');
  shareSpecificLicenseViaWA(
    lic.licenseKey,
    lic.clientName || 'Mitra',
    lic.clientPhone || '',
    lic.tier || 'LIFETIME_STANDARD'
  );
}

/**
 * Render tabel seluruh riwayat lisensi
 */
export async function renderSuperAdminLicensesTable() {
  const tableBody = document.getElementById('saLicensesTableBody');
  if (!tableBody) return;

  tableBody.innerHTML = `
    <tr>
      <td colspan="7" class="py-6 text-center text-stone-500">
        <span class="material-symbols-rounded text-xl animate-spin align-middle mr-1" aria-hidden="true">sync</span>
        <span class="text-xs font-bold">Memuat data lisensi...</span>
      </td>
    </tr>
  `;

  try {
    const licenses = await superAdminFetchAllLicenses();
    superAdminLicenses = licenses;

    if (licenses.length === 0) {
      tableBody.innerHTML = `
        <tr>
          <td colspan="7" class="py-8 text-center text-stone-500">
            <span class="material-symbols-rounded text-2xl mb-1 text-stone-400" aria-hidden="true">vpn_key</span>
            <p class="font-bold text-xs text-stone-700">Belum ada lisensi resmi yang diterbitkan</p>
            <p class="text-[11px] text-stone-500 mt-0.5">Gunakan formulir generator di atas untuk membuat kode lisensi pertama.</p>
          </td>
        </tr>
      `;
      return;
    }

    tableBody.innerHTML = licenses.map(lic => {
      const isTrial = lic.tier === 'TRIAL_7D';
      const expMs = lic.expiresAt ? Date.parse(lic.expiresAt) : NaN;
      const hasExpiry = Number.isFinite(expMs);
      const isExpired = hasExpiry && expMs <= getSyncedNowMs();
      const isRevoked = lic.status === 'revoked';
      const isClaimed = lic.status === 'claimed' && !isExpired;

      let statusBadge = `
        <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10.5px] font-extrabold bg-white text-emerald-900 border border-emerald-300 shadow-2xs">
          <span class="w-1.5 h-1.5 rounded-full bg-emerald-500" aria-hidden="true"></span>
          <span>Tersedia</span>
        </span>
      `;
      if (isRevoked) {
        statusBadge = `
          <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10.5px] font-extrabold bg-rose-50 text-rose-800 border border-rose-200/80 shadow-2xs">
            <span class="w-1.5 h-1.5 rounded-full bg-rose-500" aria-hidden="true"></span>
            <span>Dibekukan</span>
          </span>
        `;
      } else if (isExpired) {
        statusBadge = `
          <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10.5px] font-extrabold bg-stone-100 text-stone-700 border border-stone-200/80 shadow-2xs">
            <span class="w-1.5 h-1.5 rounded-full bg-stone-400" aria-hidden="true"></span>
            <span>${isTrial ? 'Trial Berakhir' : 'Kedaluwarsa'}</span>
          </span>
        `;
      } else if (isClaimed) {
        statusBadge = `
          <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10.5px] font-extrabold bg-emerald-700 text-white border border-emerald-700 shadow-2xs">
            <span class="w-1.5 h-1.5 rounded-full bg-emerald-200" aria-hidden="true"></span>
            <span>Aktif Terpakai</span>
          </span>
        `;
      }

      const tierBadge = lic.tier === 'PRO_LIFETIME'
        ? '<span class="px-2 py-0.5 rounded-full bg-stone-900 text-stone-100 text-[10px] font-black tracking-wide">PRO LIFETIME</span>'
        : (isTrial
          ? '<span class="px-2 py-0.5 rounded-full bg-amber-100 text-amber-900 text-[10px] font-black tracking-wide border border-amber-300">TRIAL 7 HARI</span>'
          : '<span class="px-2 py-0.5 rounded-full bg-stone-100 text-stone-700 text-[10px] font-bold tracking-wide border border-stone-200">STANDAR</span>');
      const expiryNote = isTrial
        ? `<div class="text-[10px] mt-1 font-semibold ${isExpired ? 'text-rose-600' : 'text-stone-500'}">${hasExpiry ? `${isExpired ? 'Berakhir' : 's/d'} ${new Date(expMs).toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' })}` : 'Mulai saat klaim'}</div>`
        : '';

      const dateStr = lic.createdAt ? new Date(lic.createdAt).toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' }) : '-';
      const safeKey = escapeHtml(lic.licenseKey);
      const safeName = escapeHtml(lic.clientName || '-');
      const safePhone = escapeHtml(lic.clientPhone || '');
      const claimedStore = lic.claimedByStoreId ? escapeHtml(lic.claimedByStoreId) : '<span class="text-stone-400 font-normal italic">Belum diklaim</span>';

      return `
        <tr class="hover:bg-stone-50/90 transition-colors border-b border-stone-100 last:border-0">
          <td class="py-3.5 px-4 font-mono font-black text-xs text-stone-900 select-all tracking-wider">
            <div class="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg bg-stone-100 text-stone-900 border border-stone-200/90 font-mono font-bold text-xs whitespace-nowrap">
              <span class="material-symbols-rounded text-xs text-stone-500" aria-hidden="true">vpn_key</span>
              <span>${safeKey}</span>
            </div>
          </td>
          <td class="py-3.5 px-4 font-bold text-xs text-stone-900">
            <div class="font-extrabold text-stone-900 text-xs sm:text-sm">${safeName}</div>
            <div class="text-[11px] font-medium text-stone-500 flex items-center gap-1 mt-0.5">
              <span class="material-symbols-rounded text-xs text-stone-400" aria-hidden="true">chat</span>
              <span>${safePhone || 'Tidak ada no WA'}</span>
            </div>
          </td>
          <td class="py-3.5 px-3 text-xs font-bold">
            ${tierBadge}
            ${expiryNote}
          </td>
          <td class="py-3.5 px-3">${statusBadge}</td>
          <td class="py-3.5 px-3 text-xs text-stone-600 font-medium">${dateStr}</td>
          <td class="py-3.5 px-3 text-xs font-mono font-bold text-stone-800">${claimedStore}</td>
          <td class="py-3.5 px-4 text-right whitespace-nowrap">
            <div class="flex items-center justify-end gap-1.5">
              <button type="button" data-license-key="${safeKey}" onclick="window.KasirApp.copySpecificLicenseCode(this.dataset.licenseKey)"
                aria-label="Salin kode lisensi ${safeKey}" data-tooltip="Salin Kode"
                class="w-11 h-11 rounded-xl bg-stone-100 hover:bg-stone-200 text-stone-700 inline-flex items-center justify-center transition active:scale-95 cursor-pointer shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700">
                <span class="material-symbols-rounded text-base" aria-hidden="true">content_copy</span>
              </button>
              <button type="button" data-license-key="${safeKey}" onclick="window.KasirApp.shareLicenseRowViaWA(this.dataset.licenseKey)"
                aria-label="Kirim lisensi via WhatsApp ke ${safeName}" data-tooltip="Kirim WhatsApp"
                class="w-11 h-11 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 inline-flex items-center justify-center transition active:scale-95 cursor-pointer shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700">
                <span class="material-symbols-rounded text-base" aria-hidden="true">chat</span>
              </button>
              ${!isRevoked ? `
                <button type="button" data-license-key="${safeKey}" onclick="window.KasirApp.revokeLicenseAction(this.dataset.licenseKey)"
                  aria-label="Bekukan lisensi ${safeKey}" data-tooltip="Bekukan Lisensi"
                  class="w-11 h-11 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 inline-flex items-center justify-center transition active:scale-95 cursor-pointer shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500">
                  <span class="material-symbols-rounded text-base" aria-hidden="true">block</span>
                </button>
              ` : ''}
            </div>
          </td>
        </tr>
      `;
    }).join('');
  } catch (err) {
    console.error('Error rendering licenses table:', err);
    tableBody.innerHTML = `
      <tr>
        <td colspan="7" class="py-6 text-center text-rose-600">
          Gagal memuat daftar lisensi: ${escapeHtml(err.message)}
        </td>
      </tr>
    `;
  }
}

/**
 * Aksi bekukan lisensi
 */
export async function revokeLicenseAction(licenseKey) {
  if (!licenseKey) return;
  const ok = await showConfirmDialog({
    title: 'Bekukan Lisensi?',
    message: `Apakah Anda yakin ingin membekukan lisensi [${licenseKey}]? Toko yang menggunakan lisensi ini akan ditahan dari akses resmi.`,
    confirmText: 'Ya, Bekukan Lisensi',
    confirmType: 'danger',
    icon: 'block'
  });

  if (ok) {
    const res = await superAdminRevokeLicense(licenseKey);
    if (res) {
      showToast(`Lisensi [${licenseKey}] telah dibekukan`, 'info');
      await renderSuperAdminLicensesTable();
    } else {
      showToast('Gagal membekukan lisensi', 'error');
    }
  }
}

// ==================== EVENT LISTENER: ESCAPE & RESIZE ====================

if (typeof document !== 'undefined') {
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;

    const closableModals = [
      ['superAdminChangePinModal', closeSuperAdminChangePinModal],
      ['superAdminAddStoreModal', closeSuperAdminAddStoreModal],
      ['superAdminEditStoreModal', closeSuperAdminEditStoreModal],
      ['superAdminDeleteStoreModal', closeSuperAdminDeleteStoreModal]
    ];
    for (const [id, closer] of closableModals) {
      const el = document.getElementById(id);
      if (el && !el.classList.contains('hidden')) {
        e.preventDefault();
        closer();
        return;
      }
    }

    if (!detailSheetOpen) return;
    const active = document.activeElement;
    const tag = active ? active.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    closeSuperAdminStoreDetail();
  });
}

if (typeof window !== 'undefined') {
  let superAdminResizeTimer = null;
  window.addEventListener('resize', () => {
    if (superAdminResizeTimer) clearTimeout(superAdminResizeTimer);
    superAdminResizeTimer = setTimeout(() => {
      superAdminResizeTimer = null;
      const view = document.getElementById('viewSuperAdmin');
      const storesContent = document.getElementById('saStoresTabContent');
      if (!view || view.classList.contains('hidden')) return;
      if (!storesContent || storesContent.classList.contains('hidden')) return;
      if (isDesktopLayout()) {
        if (detailSheetOpen || (!selectedStoreId && !isLoading)) {
          updateMetricsAndList();
        }
      } else if (!detailSheetOpen) {
        document.body.classList.remove('overflow-hidden');
      }
    }, 150);
  });
}
