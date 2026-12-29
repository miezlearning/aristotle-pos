/**
 * Kasir Mami - Main Application Entry Point & Module Orchestrator
 */

import { 
  initState, 
  state, 
  getSavedStoresList, 
  registerStoreOnDevice, 
  removeStoreFromDevice, 
  saveStoreAuth, 
  verifyStorePin, 
  verifyStorePinDetails,
  getOwnerPinLockoutStatus,
  updateOwnerPin,
  validatePinStrength,
  setUserRole,
  addCashierToStore,
  updateCashierInStore,
  removeCashierFromStore,
  verifyCashierPin,
  saveProducts
} from './state.js';
import { getStorageKeys, GLOBAL_STORAGE_KEYS, DEFAULT_PRODUCTS, DEFAULT_PRINTER_CONFIG } from './config.js';
import { showToast, playClick, escapeHtml, showConfirmDialog, triggerHaptic, initM3RippleSystem } from './utils.js';
import * as pos from './modules/pos.js';
import * as payment from './modules/payment.js';
import * as admin from './modules/admin.js';
import * as report from './modules/report.js';
import * as tour from './modules/tour.js';
import * as superadmin from './modules/superadmin.js';
import * as printer from './modules/printer.js';
import * as updater from './modules/updater.js';
import * as shift from './modules/shift.js';
import * as notification from './modules/notification.js';
import * as setupWizard from './modules/setupWizard.js';
import { saveNotificationConfig } from './state.js';
import { preloadProductPhotos } from './modules/photos.js';
import { initErrorTelemetry, sendTelemetryToDiscord } from './modules/telemetry.js';
import { openDiagnosticsModal, closeDiagnosticsModal, copyDiagnosticsText, sendDiagnosticsNow } from './modules/diagnostics.js';
import { 
  initAllCustomSelects, 
  enhanceSelectElement, 
  syncCustomSelect, 
  closeAllCustomSelects 
} from './customSelect.js';
import {
  initCustomTooltip,
  showTooltip,
  hideTooltip
} from './customTooltip.js';

// Activate Enterprise Crash Telemetry Watchdog
initErrorTelemetry();
import { 
  initFirebaseSync, 
  setRemoteUpdateCallback, 
  forceUploadAllToCloud,
  syncSaveStoreAuth,
  syncSaveStoreProfile,
  setupRealtimeListeners,
  unsubscribeAllListeners,
  authenticateStoreLogin,
  superAdminUpdateStorePin,
  syncStoreToRegistry,
  loginWithGoogleOwner,
  logoutGoogleOwner,
  fetchStoresByOwner,
  linkStoreToOwner,
  verifyAndClaimLicense,
  restoreStoreLicenseFromCloud,
  fetchHostPresenceDirect,
  fetchEffectiveMainHostDirect
} from './firebase.js';
import { 
  getStoreLicenseStatus, 
  setStoreLicenseLocal, 
  validateLicenseChecksumAlgorithm, 
  checkDemoTransactionLimit, 
  getOrCreateDeviceFingerprint,
  DEMO_MAX_TRANSACTIONS,
  TRIAL_TIER
} from './modules/license.js';

let pendingTargetView = null;

// ================= VIEW NAVIGATION =================
export function switchView(viewName) {
  playClick('switch');

  // Proteksi Akses Role Kasir (Cashier Focus Mode)
  if (state.userRole === 'cashier' && (viewName === 'admin' || viewName === 'report')) {
    showToast('Akses dibatasi. Halaman ini khusus untuk Pemilik Toko (Owner).', 'warning', 3500);
    openRoleSwitchModal('owner');
    return;
  }

  // Proteksi PIN untuk Menu & Laporan jika diaktifkan oleh pemilik toko
  if ((viewName === 'admin' || viewName === 'report') && state.auth?.requirePinForAdmin && !state.isUnlockedOwner) {
    pendingTargetView = viewName;
    openPinSecurityModal(viewName);
    return;
  }

  // Bersihkan pilihan toko & bottom sheet Super Admin saat keluar dari halaman tersebut
  if (viewName !== 'superadmin' && typeof superadmin.resetSuperAdminStoreDetail === 'function') {
    superadmin.resetSuperAdminStoreDetail();
  }

  const viewPos = document.getElementById('viewPos');
  const viewAdmin = document.getElementById('viewAdmin');
  const viewReport = document.getElementById('viewReport');
  const viewSuperAdmin = document.getElementById('viewSuperAdmin');

  const btnPosM = document.getElementById('btnNavPosMobile') || document.getElementById('btnNavPos');
  const btnReportM = document.getElementById('btnNavReportMobile') || document.getElementById('btnNavReport');
  const btnAdminM = document.getElementById('btnNavAdminMobile') || document.getElementById('btnNavAdmin');
  
  const views = [
    { name: 'pos', el: viewPos },
    { name: 'admin', el: viewAdmin },
    { name: 'report', el: viewReport },
    { name: 'superadmin', el: viewSuperAdmin }
  ];

  // Hide all screens & strip animation class
  views.forEach(v => {
    if (v.el) {
      v.el.classList.add('hidden');
      v.el.classList.remove('view-page-enter');
    }
  });

  // Activate target screen: murni CSS (GPU: opacity + translate, 0.24s).
  // Anime.js disingkirkan — blok di bawah ini satu-satunya pemakainya.
  const activeView = views.find(v => v.name === viewName);
  if (activeView && activeView.el) {
    const el = activeView.el;
    el.classList.remove('hidden');
    void el.offsetWidth; // paksa reflow agar animasi mengulang
    el.classList.add('view-page-enter');
    // Lepas kelas animasi setelah selesai. Tanpa ini, will-change/transform sisa
    // animasi menjebak keturunan position: fixed (mis. bottom sheet Super Admin)
    // di dalam kotak view, bukan viewport.
    if (el._viewEnterTimer) clearTimeout(el._viewEnterTimer);
    if (el._viewEnterHandler) el.removeEventListener('animationend', el._viewEnterHandler);
    const clearEnterClass = () => {
      el.classList.remove('view-page-enter');
      if (el._viewEnterTimer) {
        clearTimeout(el._viewEnterTimer);
        el._viewEnterTimer = null;
      }
      if (el._viewEnterHandler) {
        el.removeEventListener('animationend', el._viewEnterHandler);
        el._viewEnterHandler = null;
      }
    };
    el._viewEnterHandler = (ev) => {
      if (ev.target === el) clearEnterClass();
    };
    el.addEventListener('animationend', el._viewEnterHandler);
    el._viewEnterTimer = setTimeout(clearEnterClass, 400);
  }

  state.currentView = viewName;
  window.scrollTo({ top: 0, behavior: 'instant' });

  // Ingat halaman terakhir di tab ini — refresh kembali ke sini, sedangkan
  // buka baru / tutup tab kembali ke halaman utama. Superadmin via URL
  // sehingga tidak disimpan.
  try {
    if (viewName === 'pos' || viewName === 'admin' || viewName === 'report') {
      sessionStorage.setItem('aristotle_last_view', viewName);
    } else {
      sessionStorage.removeItem('aristotle_last_view');
    }
  } catch (_) {}

  // Reset Mobile Navigation Buttons
  const navInactiveClass = 'min-h-[48px] px-2 py-1.5 rounded-xl text-stone-700 hover:bg-stone-100 font-semibold text-xs sm:text-sm flex items-center justify-center gap-1.5 transition-colors active:scale-95 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700';
  const navActiveClass = 'min-h-[48px] px-2 py-1.5 rounded-xl text-emerald-900 bg-emerald-50 border border-emerald-200 font-bold text-xs sm:text-sm flex items-center justify-center gap-1.5 transition-colors active:scale-95 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700';

  [btnPosM, btnReportM, btnAdminM].forEach(b => {
    if (b) b.className = navInactiveClass;
  });

  const mobileNav = document.getElementById('mobileBottomNav') || document.querySelector('nav.lg\\:hidden') || document.querySelector('nav.md\\:hidden');
  const mainHeader = document.getElementById('mainAppHeader');
  const mobileFloating = document.getElementById('mobileFloatingCart');

  if (mobileFloating && viewName !== 'pos') {
    mobileFloating.classList.add('translate-y-28', 'opacity-0', 'pointer-events-none');
  }

  if (viewName === 'pos') {
    if (mainHeader) mainHeader.classList.remove('hidden');
    if (mobileNav) mobileNav.classList.remove('hidden');
    if (btnPosM) btnPosM.className = navActiveClass;
    pos.renderOrderQueueTabs();
    pos.renderProducts();
    pos.renderCart();
    if (state.storeId) {
      window.history.replaceState(null, '', `${window.location.pathname}?store=${encodeURIComponent(state.storeId)}`);
    }
  } else if (viewName === 'admin') {
    if (mainHeader) mainHeader.classList.remove('hidden');
    if (mobileNav) mobileNav.classList.remove('hidden');
    if (btnAdminM) btnAdminM.className = navActiveClass;
    admin.renderAdminTable();
    try { admin.renderAuditTrail(); } catch (_) {}
    if (state.storeId) {
      window.history.replaceState(null, '', `${window.location.pathname}?store=${encodeURIComponent(state.storeId)}`);
    }
  } else if (viewName === 'report') {
    if (mainHeader) mainHeader.classList.remove('hidden');
    if (mobileNav) mobileNav.classList.remove('hidden');
    if (btnReportM) btnReportM.className = navActiveClass;
    setTimeout(() => {
      report.updateReportToggleUI(report.currentReportViewMode);
    }, 15);
    report.renderFinancialReport();
    if (state.storeId) {
      window.history.replaceState(null, '', `${window.location.pathname}?store=${encodeURIComponent(state.storeId)}`);
    }
  } else if (viewName === 'superadmin') {
    if (mainHeader) mainHeader.classList.add('hidden'); // Sembunyikan header utama toko agar tidak double header dengan M3 Top Bar
    if (mobileNav) mobileNav.classList.add('hidden'); // Sembunyikan bottom bar kasir saat mode Super Admin
    window.history.replaceState(null, '', `${window.location.pathname}?view=superadmin`);
    superadmin.renderSuperAdminDashboard();
  }

  // Update M3 Navigation Rail active destination
  updateM3NavRailUI(viewName);
}

let searchRenderTimer = null;

export function handleSearchInput(e) {
  const clearBtn = document.getElementById('clearSearchBtn');
  const kbdHint = document.getElementById('searchKbdHint');
  const val = (e && e.target) ? e.target.value : (document.getElementById('searchInput')?.value || '');
  if (clearBtn) {
    if (val.trim().length > 0) {
      clearBtn.classList.remove('hidden');
      if (kbdHint) kbdHint.classList.add('hidden');
    } else {
      clearBtn.classList.add('hidden');
      if (kbdHint) kbdHint.classList.remove('hidden');
    }
  }
  // PERF: grid dibangun ulang per ketikan — tunda 120ms agar mengetik cepat
  // hanya me-render sekali. Indikator tombol di atas tetap instan.
  if (searchRenderTimer) clearTimeout(searchRenderTimer);
  searchRenderTimer = setTimeout(() => {
    searchRenderTimer = null;
    pos.renderProducts();
  }, 120);
}

export function clearSearch() {
  const searchInput = document.getElementById('searchInput');
  const clearBtn = document.getElementById('clearSearchBtn');
  const kbdHint = document.getElementById('searchKbdHint');
  if (searchInput) {
    searchInput.value = '';
    searchInput.focus();
  }
  if (clearBtn) {
    clearBtn.classList.add('hidden');
  }
  if (kbdHint) {
    kbdHint.classList.remove('hidden');
  }
  pos.renderProducts();
}

/**
 * Update active destination indicator on M3 Navigation Rail
 */
export function updateM3NavRailUI(viewName) {
  const pillPos = document.getElementById('railPillPos');
  const labelPos = document.getElementById('railLabelPos');
  const pillReport = document.getElementById('railPillReport');
  const labelReport = document.getElementById('railLabelReport');
  const pillAdmin = document.getElementById('railPillAdmin');
  const labelAdmin = document.getElementById('railLabelAdmin');

  if (!pillPos) return;

  // Reset all rail destinations to unselected
  [pillPos, pillReport, pillAdmin].forEach(p => {
    if (p) p.className = 'w-14 h-9 rounded-xl text-stone-700 group-hover:bg-stone-100 flex items-center justify-center transition-colors';
  });
  [labelPos, labelReport, labelAdmin].forEach(l => {
    if (l) l.className = 'text-xs font-medium text-stone-700 group-hover:text-stone-900 mt-1';
  });

  if (viewName === 'pos') {
    if (pillPos) pillPos.className = 'w-14 h-9 rounded-xl bg-emerald-700 text-white flex items-center justify-center transition-colors';
    if (labelPos) labelPos.className = 'text-xs font-bold text-emerald-800 mt-1';
  } else if (viewName === 'report') {
    if (pillReport) pillReport.className = 'w-14 h-9 rounded-xl bg-emerald-700 text-white flex items-center justify-center transition-colors';
    if (labelReport) labelReport.className = 'text-xs font-bold text-emerald-800 mt-1';
  } else if (viewName === 'admin') {
    if (pillAdmin) pillAdmin.className = 'w-14 h-9 rounded-xl bg-emerald-700 text-white flex items-center justify-center transition-colors';
    if (labelAdmin) labelAdmin.className = 'text-xs font-bold text-emerald-800 mt-1';
  }
}

// ================= CLOUD SYNC & MULTI-STORE MODAL =================
export function openCloudModal() {
  playClick('pop');
  if (!state.storeId) {
    openUniversalLoginModal('login');
    return;
  }

  const modal = document.getElementById('cloudModal');
  if (modal) {
    const storeDisplay = document.getElementById('cloudStoreIdDisplay');
    const storeNameDisplay = document.getElementById('cloudStoreNameDisplay');
    const storeIdShort = document.getElementById('cloudStoreIdShort');
    const modalStatusEl = document.getElementById('cloudModalStatusText');
    const modalStatusDot = document.getElementById('cloudModalStatusDot');
    
    if (storeDisplay) {
      storeDisplay.innerText = `${state.storeProfile?.name || 'Toko UMKM'} (${state.storeId})`;
    }
    if (storeNameDisplay) {
      storeNameDisplay.innerText = state.storeProfile?.name || state.storeId;
    }
    if (storeIdShort) {
      storeIdShort.innerText = state.storeId;
    }
    if (modalStatusDot) {
      modalStatusDot.className = 'inline-block align-middle w-2 h-2 rounded-full bg-emerald-500';
    }
    if (modalStatusEl) {
      modalStatusEl.innerText = 'Online';
    }
    updatePinButtonUI();
    updateCloudOwnerAccountUI();
    updateHeaderRoleBadgeUI();
    updateStoreLicenseUI();
    printer.refreshActiveHostIdentity(true);
    setupWizard.syncSetupBannerUI();
    modal.classList.remove('hidden');
  }
}

export function closeCloudModal() {
  playClick('pop');
  const modal = document.getElementById('cloudModal');
  if (modal) modal.classList.add('hidden');
}

export function updateStoreLicenseUI() {
  if (!state.storeId) return;
  const status = getStoreLicenseStatus(state.storeId);
  const licenseBox = document.getElementById('cloudModalLicenseBox');
  const iconContainer = document.getElementById('cloudModalLicenseIconContainer');
  const icon = document.getElementById('cloudModalLicenseIcon');
  const badge = document.getElementById('cloudModalLicenseBadge');
  const sub = document.getElementById('cloudModalLicenseSub');
  const btnActivate = document.getElementById('cloudModalActivateLicenseBtn');

  if (!licenseBox) return;

  const btnActivateHtml = (iconName, label) =>
    `<span class="material-symbols-rounded text-sm">${iconName}</span><span>${label}</span>`;

  if (status.isLicensed) {
    const isTrial = status.isTrial || status.tier === TRIAL_TIER;
    if (iconContainer) {
      iconContainer.className = isTrial
        ? 'w-7 h-7 rounded-lg bg-sky-100 text-sky-800 flex items-center justify-center shrink-0 border border-sky-200/70'
        : 'w-7 h-7 rounded-lg bg-emerald-100 text-emerald-800 flex items-center justify-center shrink-0 border border-emerald-200/70';
    }
    if (icon) icon.textContent = isTrial ? 'hourglass_top' : 'verified';
    if (badge) {
      badge.className = isTrial
        ? 'px-1.5 py-px rounded-md bg-sky-100 text-sky-950 text-[10px] font-black truncate max-w-[110px]'
        : 'px-1.5 py-px rounded-md bg-emerald-100 text-emerald-950 text-[10px] font-black truncate max-w-[110px]';
      badge.textContent = isTrial ? 'Trial' : (status.tier === 'PRO_LIFETIME' ? 'Pro Lifetime' : 'Lifetime');
    }
    if (sub) {
      if (isTrial) {
        const expLabel = status.expiresAt
          ? new Date(status.expiresAt).toLocaleDateString('id-ID', { day: 'numeric', month: 'short' })
          : '';
        const daysLeft = status.trialDaysLeft != null ? status.trialDaysLeft : 0;
        sub.textContent = `Sisa ${daysLeft} hari${expLabel ? ' • s/d ' + expLabel : ''}`;
      } else {
        sub.textContent = 'Aktif • verifikasi otomatis';
      }
    }
    if (btnActivate) {
      if (isTrial) {
        btnActivate.innerHTML = btnActivateHtml('workspace_premium', 'Upgrade');
        btnActivate.classList.remove('hidden');
        btnActivate.classList.add('flex');
      } else {
        btnActivate.classList.add('hidden');
        btnActivate.classList.remove('flex');
      }
    }
  } else {
    const currentTx = (state.transactions || []).length;
    const remaining = Math.max(0, DEMO_MAX_TRANSACTIONS - currentTx);
    if (iconContainer) iconContainer.className = 'w-7 h-7 rounded-lg bg-amber-100 text-amber-800 flex items-center justify-center shrink-0 border border-amber-200/70';
    if (icon) icon.textContent = 'science';
    if (badge) {
      badge.className = 'px-1.5 py-px rounded-md bg-amber-100 text-amber-950 text-[10px] font-black truncate max-w-[110px]';
      badge.textContent = 'Demo';
    }
    if (sub) {
      sub.textContent = status.expiredTrial
        ? `Trial berakhir • Sisa ${remaining}/${DEMO_MAX_TRANSACTIONS} tx`
        : `Sisa: ${remaining}/${DEMO_MAX_TRANSACTIONS} transaksi`;
    }
    if (btnActivate) {
      btnActivate.innerHTML = btnActivateHtml('vpn_key', 'Aktivasi');
      btnActivate.classList.remove('hidden');
      btnActivate.classList.add('flex');
    }
  }
}

export function copyStoreShareLink() {
  let baseUrl = window.location.origin + window.location.pathname;
  if (
    window.AndroidBridge ||
    !baseUrl ||
    baseUrl.startsWith('file:') ||
    baseUrl.startsWith('null') ||
    baseUrl.includes('/android_asset/') ||
    window.location.hostname === 'appassets.androidplatform.net'
  ) {
    baseUrl = 'https://miezlearning.github.io/aristotle-pos/';
  }
  let hostIp = '';
  if (window.AndroidBridge && typeof window.AndroidBridge.getLocalIpAddress === 'function') {
    try {
      const ip = window.AndroidBridge.getLocalIpAddress();
      if (ip && ip !== '127.0.0.1') hostIp = ip;
    } catch (_) {}
  }
  const hostParam = hostIp ? `&hostIp=${encodeURIComponent(hostIp)}` : '';
  const storeUrl = `${baseUrl}?store=${encodeURIComponent(state.storeId)}${hostParam}`;
  const storeName = state.storeProfile?.name || 'Kasir UMKM';

  const fallbackCopy = (text) => {
    try {
      const tempInput = document.createElement('textarea');
      tempInput.value = text;
      tempInput.setAttribute('readonly', '');
      tempInput.style.position = 'absolute';
      tempInput.style.left = '-9999px';
      document.body.appendChild(tempInput);
      tempInput.select();
      const successful = document.execCommand('copy');
      document.body.removeChild(tempInput);
      if (successful) {
        showToast(`Link Toko [${storeName}] berhasil disalin ke clipboard!`, 'success');
        return;
      }
    } catch (_) {}
    showToast(`Link Toko siap dibagikan: ${text}`, 'info', 6000);
  };

  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(storeUrl).then(() => {
      showToast(`Link Toko [${storeName}] berhasil disalin ke clipboard!`, 'success');
    }).catch(() => {
      fallbackCopy(storeUrl);
    });
  } else {
    fallbackCopy(storeUrl);
  }
}

export function switchStore(newStoreId) {
  if (!newStoreId) return;
  const cleanId = newStoreId.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  if (cleanId) {
    const baseUrl = window.location.origin + window.location.pathname;
    window.location.href = `${baseUrl}?store=${encodeURIComponent(cleanId)}`;
  }
}

// ================= UNIVERSAL LOGIN & REGISTRATION =================
export function openUniversalLoginModal(defaultTab = 'login') {
  playClick('pop');
  if (state.storeId && state.userRole === 'cashier') {
    showToast('Akses dibatasi. Beralih ke Mode Owner untuk ganti atau buat toko baru.', 'warning');
    return;
  }
  const modal = document.getElementById('universalLoginModal');
  if (!modal) return;

  const closeBtn = document.getElementById('closeUniversalLoginBtn');
  if (closeBtn) closeBtn.classList.toggle('hidden', !state.storeId);
  switchAuthTab(defaultTab);
  renderSavedStoresList();
  loginRoleHostLocked = false;
  loginLockedHostName = '';
  selectLoginDeviceRole(selectedLoginDeviceRole || 'host', { force: true });
  const loginStoreVal = document.getElementById('loginStoreIdInput')?.value || '';
  if (loginStoreVal.trim()) {
    checkLoginStoreHostStatus(loginStoreVal);
  }
  modal.classList.remove('hidden');
}

export function closeUniversalLoginModal() {
  playClick('pop');
  if (!state.storeId) {
    showToast('Pilih atau daftarkan toko terlebih dahulu', 'warning', 3000);
    return;
  }
  const modal = document.getElementById('universalLoginModal');
  if (modal) modal.classList.add('hidden');
}

export function closeCreateStoreModal() {
  playClick('pop');
  const modal = document.getElementById('createStoreModal');
  if (modal) modal.classList.add('hidden');
}

export function saveNewStoreCreation(e) {
  if (e) e.preventDefault();
  closeCreateStoreModal();
  openUniversalLoginModal('register');
}

export function switchAuthTab(tab) {
  playClick('pop');
  const tabLogin = document.getElementById('authTabLogin');
  const tabRegister = document.getElementById('authTabRegister');
  const contentLogin = document.getElementById('authContentLogin');
  const contentRegister = document.getElementById('authContentRegister');

  if (tab === 'login') {
    if (tabLogin) tabLogin.className = 'flex-1 py-2 rounded-lg text-xs font-black transition bg-emerald-600 text-white shadow-sm';
    if (tabRegister) tabRegister.className = 'flex-1 py-2 rounded-lg text-xs font-bold transition text-emerald-300 hover:text-white';
    if (contentLogin) contentLogin.classList.remove('hidden');
    if (contentRegister) contentRegister.classList.add('hidden');
    renderSavedStoresList();
  } else {
    if (tabLogin) tabLogin.className = 'flex-1 py-2 rounded-lg text-xs font-bold transition text-emerald-300 hover:text-white';
    if (tabRegister) tabRegister.className = 'flex-1 py-2 rounded-lg text-xs font-black transition bg-emerald-600 text-white shadow-sm';
    if (contentLogin) contentLogin.classList.add('hidden');
    if (contentRegister) contentRegister.classList.remove('hidden');
  }
}

export function renderSavedStoresList() {
  const container = document.getElementById('savedStoresList');
  if (!container) return;

  const stores = getSavedStoresList();
  if (stores.length === 0) {
    container.innerHTML = `
      <div class="py-4 px-3 text-center flex flex-col items-center justify-center bg-stone-50 rounded-2xl border border-dashed border-stone-300">
        <p class="text-xs font-bold text-stone-700">Belum Ada Toko Terdaftar di HP Ini</p>
        <p class="text-[11px] text-stone-500 mt-1 max-w-xs leading-relaxed">
          Silakan daftarkan toko baru Anda dalam 10 detik atau coba akun demo kasir.
        </p>
        <div class="flex items-center gap-2 mt-3 w-full">
          <button type="button" onclick="KasirApp.switchAuthTab('register')"
            class="flex-1 py-2 px-2.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-xs shadow-xs transition active:scale-95">
            + Daftar Toko Baru
          </button>
          <button type="button" onclick="KasirApp.quickDemoStore()"
            class="py-2 px-2.5 rounded-xl bg-white hover:bg-stone-100 text-stone-700 font-bold text-xs border border-stone-300 transition active:scale-95">
            Coba Demo
          </button>
        </div>
      </div>
    `;
    return;
  }

  container.innerHTML = stores.map(s => {
    const isCurrent = state.isSessionActive && s.id === state.storeId;
    return `
      <div class="flex items-center justify-between p-2.5 rounded-xl border ${isCurrent ? 'bg-emerald-50 border-emerald-300' : 'bg-white border-stone-200 hover:border-emerald-200'} transition">
        <div class="flex items-center gap-2.5 cursor-pointer flex-1 min-w-0" onclick="KasirApp.selectStoreForLogin('${escapeHtml(s.id)}', '${escapeHtml(s.name)}')">
          <div class="w-8 h-8 rounded-lg ${isCurrent ? 'bg-emerald-700 text-white' : 'bg-stone-100 text-stone-700'} flex items-center justify-center font-black text-xs shrink-0">
            <span class="material-symbols-rounded text-lg">storefront</span>
          </div>
          <div class="min-w-0">
            <h5 class="text-xs font-black text-stone-900 truncate">${escapeHtml(s.name)}</h5>
            <p class="text-[10px] text-stone-500 truncate">${escapeHtml(s.id)} ${s.ownerName ? `• ${escapeHtml(s.ownerName)}` : ''}</p>
          </div>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          <button type="button" onclick="KasirApp.selectStoreForLogin('${escapeHtml(s.id)}', '${escapeHtml(s.name)}')"
            class="px-2.5 py-1 rounded-lg ${isCurrent ? 'bg-emerald-700 text-white' : 'bg-stone-100 hover:bg-emerald-100 text-stone-800'} font-bold text-[11px] transition">
            ${isCurrent ? 'Aktif' : 'Buka'}
          </button>
          <button type="button" onclick="KasirApp.deleteSavedStoreCard('${escapeHtml(s.id)}')" data-tooltip="Hapus dari daftar"
            class="p-1 text-stone-400 hover:text-rose-600 rounded-md transition">
            <span class="material-symbols-rounded text-base">delete</span>
          </button>
        </div>
      </div>
    `;
  }).join('');
}

/**
 * Buat toko demo lokal terisolasi untuk uji coba langsung tanpa registrasi
 */
export function quickDemoStore() {
  playClick('pop');
  const demoId = 'toko_demo';
  const demoProfile = {
    id: demoId,
    name: 'Toko Demo Aristotle',
    city: 'Indonesia',
    nmid: '',
    acquirer: 'Aristotle POS'
  };
  const demoAuth = {
    pin: '123456',
    ownerName: 'Pemilik Demo',
    phone: '',
    requirePinForAdmin: false
  };
  const demoKeys = getStorageKeys(demoId);
  try {
    localStorage.setItem(demoKeys.PROFILE, JSON.stringify(demoProfile));
    localStorage.setItem(demoKeys.AUTH, JSON.stringify(demoAuth));
    localStorage.setItem(demoKeys.PRODUCTS, JSON.stringify(DEFAULT_PRODUCTS));
    localStorage.setItem(demoKeys.PRINTER, JSON.stringify({
      ...DEFAULT_PRINTER_CONFIG,
      headerStoreName: 'Toko Demo Aristotle',
      cashierName: 'Kasir Demo'
    }));
    localStorage.setItem(GLOBAL_STORAGE_KEYS.ACTIVE_STORE_ID, demoId);
    setStoreLicenseLocal(demoId, {
      isLicensed: false,
      tier: 'DEMO',
      registeredAt: new Date().toISOString()
    });
    registerStoreOnDevice({
      id: demoId,
      name: demoProfile.name,
      ownerName: demoAuth.ownerName,
      phone: demoAuth.phone
    });
  } catch (_) {}

  // Toko demo = data lokal palsu: peran owner eksplisit agar semua
  // fitur bisa dicoba (default peran perangkat adalah kasir terkunci).
  setUserRole('owner', null);
  printer.markDeviceRoleConfirmed(demoId);
  printer.setDevicePrinterMode('host', { force: true, silent: true, fromSetup: true });
  applyRoleUIPermissions();
  quickSelectStore(demoId, { silent: true });
  showToast('Masuk ke Toko Demo. Silakan coba semua fitur kasir!', 'success', 3500);
}

let selectedLoginDeviceRole = 'host';
let loginRoleHostLocked = false;
let loginLockedHostName = '';
let loginHostLookupTimer = null;

export function selectLoginDeviceRole(mode = 'host', opts = {}) {
  if (mode === 'host' && loginRoleHostLocked && !opts.force) {
    showToast(
      `Kasir Utama aktif di ${loginLockedHostName || 'perangkat lain'}. Perangkat ini otomatis masuk sebagai Kasir Sekunder.`,
      'info',
      3500
    );
    return;
  }
  selectedLoginDeviceRole = mode === 'pelayan' ? 'pelayan' : 'host';
  const btnHost = document.getElementById('loginRoleBtnHost');
  const hostIcon = document.getElementById('loginRoleHostIcon');
  const hostLockBadge = document.getElementById('loginRoleHostLockBadge');
  const btnSec = document.getElementById('loginRoleBtnSecondary');
  const activeCls = 'p-2.5 rounded-xl border-2 border-emerald-700 bg-emerald-50 text-left transition cursor-pointer flex flex-col gap-0.5 min-h-[54px]';
  const idleCls = 'p-2.5 rounded-xl border border-stone-200 bg-white hover:bg-stone-50 text-left transition cursor-pointer flex flex-col gap-0.5 min-h-[54px]';
  const lockedCls = 'p-2.5 rounded-xl border border-stone-200 bg-stone-50 text-left transition opacity-55 cursor-not-allowed flex flex-col gap-0.5 min-h-[54px]';
  if (btnHost) {
    btnHost.className = loginRoleHostLocked ? lockedCls : (selectedLoginDeviceRole === 'host' ? activeCls : idleCls);
  }
  if (hostIcon) {
    hostIcon.textContent = loginRoleHostLocked ? 'lock' : 'print';
    hostIcon.className = loginRoleHostLocked ? 'material-symbols-rounded text-sm text-amber-700' : 'material-symbols-rounded text-sm text-emerald-700';
  }
  if (hostLockBadge) {
    hostLockBadge.classList.toggle('hidden', !loginRoleHostLocked);
  }
  if (btnSec) {
    btnSec.className = selectedLoginDeviceRole === 'pelayan' ? activeCls : idleCls;
  }
}

export function checkLoginStoreHostStatus(rawStoreId = '') {
  if (loginHostLookupTimer) clearTimeout(loginHostLookupTimer);
  const cleanId = String(rawStoreId || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
  const hintEl = document.getElementById('loginStoreHostHint');
  if (!cleanId) {
    loginRoleHostLocked = false;
    loginLockedHostName = '';
    selectLoginDeviceRole('host', { force: true });
    if (hintEl) hintEl.classList.add('hidden');
    return;
  }
  loginHostLookupTimer = setTimeout(async () => {
    if (!navigator.onLine) return;
    try {
      const host = await fetchEffectiveMainHostDirect(cleanId);
      const isOnline = Boolean(host && host.deviceId && host.updatedAt && (Date.now() - Number(host.updatedAt) < 90000) && !host.releasedAt);
      if (hintEl) {
        if (isOnline) {
          loginRoleHostLocked = true;
          loginLockedHostName = host.deviceName || host.appShortLabel || 'Perangkat lain';
          hintEl.textContent = `Kasir Utama aktif: ${loginLockedHostName} (${host.printerName || 'Standby'}). Perangkat ini otomatis masuk sebagai Kasir Sekunder. Perubahan Kasir Utama hanya bisa dilakukan dari perangkat Kasir Utama.`;
          hintEl.className = 'text-[10.5px] font-bold text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl px-2.5 py-1.5 leading-snug';
          selectLoginDeviceRole('pelayan', { force: true });
        } else {
          loginRoleHostLocked = false;
          loginLockedHostName = '';
          hintEl.textContent = 'Belum ada Kasir Utama aktif. Pilih Kasir Utama jika perangkat ini terhubung ke printer utama.';
          hintEl.className = 'text-[10.5px] font-semibold text-stone-600 bg-stone-50 border border-stone-200 rounded-xl px-2.5 py-1.5 leading-snug';
          selectLoginDeviceRole('host', { force: true });
        }
      }
    } catch (_) {}
  }, 300);
}

export function selectStoreForLogin(storeId, storeName) {
  playClick('tap');
  const storeInput = document.getElementById('loginStoreIdInput');
  const pinInput = document.getElementById('loginPinInput');
  if (storeInput) {
    storeInput.value = storeId;
  }
  checkLoginStoreHostStatus(storeId);
  if (pinInput) {
    pinInput.value = '';
    pinInput.focus();
  }
  showToast(`Ketik PIN / sandi toko [${storeName || storeId}] lalu klik Buka Kasir`, 'info', 3000);
}

export function quickSelectStore(storeId, options = {}) {
  if (!storeId) return;
  const cleanId = storeId.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  if (!cleanId) return;

  sessionStorage.removeItem('is_logged_out_state');
  localStorage.setItem('auth_store_session_' + cleanId, '1');
  localStorage.setItem(GLOBAL_STORAGE_KEYS.ACTIVE_STORE_ID, cleanId);
  window.history.replaceState(null, '', `${window.location.pathname}?store=${encodeURIComponent(cleanId)}`);

  state.storeId = cleanId;
  state.isSessionActive = true;
  state.currentCategory = 'all';

  const searchInput = document.getElementById('searchInput');
  if (searchInput) searchInput.value = '';

  initState();
  setupRealtimeListeners();
  try { printer.startDevicePresenceLifecycle(); } catch (_) {}
  pos.syncCategoryPillsUI();
  pos.renderOrderQueueTabs();
  pos.renderCart();
  pos.renderProducts();
  admin.renderAdminTable();
  report.renderFinancialReport();
  updatePinButtonUI();
  applyRoleUIPermissions();
  closeUniversalLoginModal();
  if (!options?.silent) {
    showToast(`Kasir [${state.storeProfile?.name || cleanId}] siap melayani`, 'success');
  }
  // Pulihkan entitlement lisensi dari cloud di latar (non-blokir; offline = percaya cache).
  syncLicenseAfterSession(cleanId);
}

export function deleteSavedStoreCard(storeId) {
  removeStoreFromDevice(storeId);
  if (state.storeId === storeId) {
    unsubscribeAllListeners();
    state.storeId = null;
    state.isSessionActive = false;
    state.currentCategory = 'all';
    state.activeQueueId = 'q_1';
    state.orderQueues = [{ id: 'q_1', name: 'Pesanan #1', cart: {} }];

    const searchInput = document.getElementById('searchInput');
    if (searchInput) searchInput.value = '';

    localStorage.removeItem(GLOBAL_STORAGE_KEYS.ACTIVE_STORE_ID);
    sessionStorage.setItem('is_logged_out_state', '1');
    window.history.replaceState(null, '', window.location.pathname);
    initState();
    pos.syncCategoryPillsUI();
    pos.renderOrderQueueTabs();
    pos.renderCart();
    pos.renderProducts();
  }
  renderSavedStoresList();
  showToast('Toko dihapus dari daftar perangkat.', 'info');
}

export async function handleStoreLoginSubmit(e) {
  if (e) e.preventDefault();
  const input = document.getElementById('loginStoreIdInput');
  const pinInput = document.getElementById('loginPinInput');
  const submitBtn = e?.target?.querySelector('button[type="submit"]');

  let rawValue = input ? input.value.trim() : '';
  let inputPin = pinInput ? pinInput.value.trim() : '';

  if (!rawValue) {
    showToast('Harap masukkan nama / ID toko', 'warning');
    if (input) input.focus();
    return;
  }

  // Jika user mem-paste URL lengkap (?store=nama_toko)
  if (rawValue.includes('?store=')) {
    try {
      const url = new URL(rawValue);
      const sp = url.searchParams.get('store');
      if (sp) rawValue = sp;
    } catch (err) {
      const match = rawValue.match(/\?store=([^&]+)/);
      if (match && match[1]) rawValue = match[1];
    }
  }

  const cleanId = rawValue.toLowerCase().replace(/[^a-z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
  if (!cleanId) {
    showToast('Harap masukkan nama / ID toko dengan benar', 'warning');
    return;
  }

  if (!inputPin) {
    showToast('Harap masukkan PIN toko.', 'warning', 3000);
    if (pinInput) pinInput.focus();
    return;
  }

  // Disable submit button temporarily during verification
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = `<span>Memverifikasi Akun & PIN...</span>`;
  }

  try {
    const authResult = await authenticateStoreLogin(cleanId, inputPin);

    if (!authResult.success) {
      playClick('error');
      showToast(authResult.message, 'error', 4500);
      if (pinInput) {
        pinInput.value = '';
        pinInput.focus();
      }
      return;
    }

    // Autentikasi Berhasil -> Daftarkan ke perangkat dan buka kasir
    try {
      localStorage.setItem('auth_store_session_' + cleanId, '1');
    } catch (e) {}

    registerStoreOnDevice({
      id: cleanId,
      name: authResult.storeName
    });

    // PIN toko terverifikasi = bukti kepemilikan → peran owner eksplisit
    // (default peran perangkat adalah kasir terkunci).
    const desiredRole = loginRoleHostLocked ? 'pelayan' : (selectedLoginDeviceRole || 'host');
    setUserRole('owner', null);
    printer.markDeviceRoleConfirmed(cleanId);
    applyRoleUIPermissions();
    quickSelectStore(cleanId, { silent: true });
    await printer.setDevicePrinterMode(desiredRole, { force: false, silent: true, fromSetup: true });
    const actualRole = printer.getDevicePrinterMode(cleanId);
    if (pinInput) pinInput.value = '';
    showToast(`Login Berhasil! ${authResult.storeName} (${actualRole === 'host' ? 'Kasir Utama' : 'Kasir Sekunder'}).`, 'success');
  } catch (err) {
    console.error('Login error:', err);
    showToast('Terjadi kesalahan saat memverifikasi: ' + err.message, 'error');
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerHTML = `<span>Buka Kasir Toko Ini</span>`;
    }
  }
}

let currentRegisterMode = 'licensed';

export function switchRegisterMode(mode) {
  playClick('pop');
  currentRegisterMode = mode === 'demo' ? 'demo' : 'licensed';

  const btnLicensed = document.getElementById('btnRegModeLicensed');
  const btnDemo = document.getElementById('btnRegModeDemo');
  const licenseGroup = document.getElementById('regLicenseGroup');
  const demoNotice = document.getElementById('regDemoNotice');
  const submitIcon = document.getElementById('btnSubmitRegisterStoreIcon');
  const submitText = document.getElementById('btnSubmitRegisterStoreText');

  if (currentRegisterMode === 'licensed') {
    if (btnLicensed) {
      btnLicensed.className = 'flex-1 py-1.5 rounded-lg text-xs font-black transition bg-emerald-700 text-white shadow-2xs flex items-center justify-center gap-1 cursor-pointer';
    }
    if (btnDemo) {
      btnDemo.className = 'flex-1 py-1.5 rounded-lg text-xs font-bold transition text-stone-600 hover:text-stone-900 flex items-center justify-center gap-1 cursor-pointer';
    }
    if (licenseGroup) licenseGroup.classList.remove('hidden');
    if (demoNotice) demoNotice.classList.add('hidden');
    if (submitIcon) submitIcon.textContent = 'verified';
    if (submitText) submitText.textContent = 'Daftar & Aktivasi Kode Lisensi';
  } else {
    if (btnLicensed) {
      btnLicensed.className = 'flex-1 py-1.5 rounded-lg text-xs font-bold transition text-stone-600 hover:text-stone-900 flex items-center justify-center gap-1 cursor-pointer';
    }
    if (btnDemo) {
      btnDemo.className = 'flex-1 py-1.5 rounded-lg text-xs font-black transition bg-amber-600 text-white shadow-2xs flex items-center justify-center gap-1 cursor-pointer';
    }
    if (licenseGroup) licenseGroup.classList.add('hidden');
    if (demoNotice) demoNotice.classList.remove('hidden');
    if (submitIcon) submitIcon.textContent = 'science';
    if (submitText) submitText.textContent = 'Mulai Coba Demo (25 Transaksi)';
  }
}

export async function handleStoreRegisterSubmit(e) {
  if (e) e.preventDefault();
  const nameInput = document.getElementById('regStoreName');
  const ownerInput = document.getElementById('regOwnerName');
  const phoneInput = document.getElementById('regPhone');
  const pinInput = document.getElementById('regPin');
  const licenseInput = document.getElementById('regLicenseKey');
  const submitBtn = document.getElementById('btnSubmitRegisterStore');

  const storeName = nameInput ? nameInput.value.trim() : '';
  const ownerName = ownerInput ? ownerInput.value.trim() : '';
  const phone = phoneInput ? phoneInput.value.trim() : '';
  const pin = pinInput ? pinInput.value.trim() : '123456';
  const licenseKey = licenseInput ? licenseInput.value.trim().toUpperCase() : '';

  if (!storeName || !ownerName || !phone) {
    showToast('Harap lengkapi semua kolom pendaftaran toko', 'warning');
    return;
  }

  const cleanId = storeName.toLowerCase().replace(/[^a-z0-9]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
  if (!cleanId) {
    showToast('Nama toko tidak valid', 'warning');
    return;
  }

  let claimTier = 'LIFETIME_STANDARD';
  let claimExpiresAt = null;
  let claimWasOffline = false;

  if (currentRegisterMode === 'licensed') {
    if (!licenseKey) {
      showToast('Harap masukkan Kode Lisensi Resmi, atau pilih mode Coba Demo jika ingin coba gratis.', 'warning', 4500);
      if (licenseInput) licenseInput.focus();
      return;
    }

    // 1. Validasi Kriptografis Algoritma Checksum Offline
    const algoCheck = await validateLicenseChecksumAlgorithm(licenseKey);
    if (!algoCheck.valid) {
      playClick('error');
      showToast(algoCheck.message || 'Kode lisensi tidak valid atau salah ketik!', 'danger', 4500);
      if (licenseInput) licenseInput.focus();
      return;
    }

    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.classList.add('opacity-75');
    }

    try {
      const fp = getOrCreateDeviceFingerprint();
      const claimResult = await verifyAndClaimLicense(licenseKey, cleanId, fp);
      if (!claimResult.success) {
        playClick('error');
        showToast(claimResult.message || 'Gagal memverifikasi lisensi ke server pusat', 'danger', 5000);
        return;
      }
      claimTier = claimResult.tier || 'LIFETIME_STANDARD';
      claimExpiresAt = claimResult.expiresAt || null;
      claimWasOffline = Boolean(claimResult.isOfflineValidated);
    } catch (verErr) {
      showToast('Koneksi verifikasi gagal: ' + verErr.message, 'error');
      return;
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.classList.remove('opacity-75');
      }
    }
  }

  const newKeys = getStorageKeys(cleanId);
  const newProfile = {
    id: cleanId,
    name: storeName,
    city: 'Indonesia',
    nmid: '',
    acquirer: 'Aristotle POS'
  };

  const newAuth = {
    pin: pin || '123456',
    ownerName,
    phone,
    requirePinForAdmin: false
  };

  try {
    localStorage.setItem(newKeys.PROFILE, JSON.stringify(newProfile));
    localStorage.setItem(newKeys.AUTH, JSON.stringify(newAuth));
    localStorage.setItem(GLOBAL_STORAGE_KEYS.ACTIVE_STORE_ID, cleanId);
    registerStoreOnDevice({
      id: cleanId,
      name: storeName,
      ownerName,
      phone
    });

    if (currentRegisterMode === 'licensed') {
      setStoreLicenseLocal(cleanId, {
        isLicensed: true,
        tier: claimTier,
        licenseKey: licenseKey,
        activatedAt: new Date().toISOString(),
        expiresAt: claimExpiresAt,
        pendingSync: claimWasOffline
      });
    } else {
      setStoreLicenseLocal(cleanId, {
        isLicensed: false,
        tier: 'DEMO',
        registeredAt: new Date().toISOString()
      });
    }

    // Berikan starter menu produk contoh untuk toko baru jika masih kosong
    if (!localStorage.getItem(newKeys.PRODUCTS)) {
      localStorage.setItem(newKeys.PRODUCTS, JSON.stringify(DEFAULT_PRODUCTS));
    }
    // Siapkan konfigurasi printer standar menggunakan identitas toko baru
    if (!localStorage.getItem(newKeys.PRINTER)) {
      localStorage.setItem(newKeys.PRINTER, JSON.stringify({
        ...DEFAULT_PRINTER_CONFIG,
        headerStoreName: storeName,
        headerPhone: phone,
        cashierName: ownerName || 'Kasir'
      }));
    }
  } catch (err) {}

  // Pembuat toko = owner & Kasir Utama pertama. Tetapkan eksplisit.
  setUserRole('owner', null);
  printer.markDeviceRoleConfirmed(cleanId);
  applyRoleUIPermissions();
  quickSelectStore(cleanId);
  printer.setDevicePrinterMode('host', { force: true, silent: true, fromSetup: true });
  syncSaveStoreProfile(newProfile);
  syncSaveStoreAuth(newAuth);
  syncStoreToRegistry({ 
    id: cleanId, 
    name: storeName, 
    ownerName, 
    phone, 
    pin: pin || '123456',
    isLicensed: currentRegisterMode === 'licensed',
    tier: currentRegisterMode === 'licensed' ? claimTier : 'DEMO'
  });

  if (currentRegisterMode === 'licensed') {
    if (claimTier === TRIAL_TIER) {
      const expLabel = claimExpiresAt
        ? new Date(claimExpiresAt).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' })
        : '';
      showToast(`Toko [${storeName}] aktif dengan Trial 7 Hari${expLabel ? ' sampai ' + expLabel : ''}.`, 'success', 6000);
    } else {
      showToast(`Toko [${storeName}] berhasil diaktifkan dengan Lisensi Resmi Sekali Beli!`, 'success', 5000);
    }
  } else {
    showToast(`Toko [${storeName}] dibuka dalam Mode Demo (Maksimal 25 Transaksi).`, 'info', 5000);
  }
}

export function openActivateLicenseModal() {
  playClick('pop');
  // Standar industri: lisensi = ranah Owner. Kasir tidak boleh melihat/menyentuh key.
  if (state.userRole === 'cashier') {
    showToast('Akses dibatasi. Kelola lisensi hanya untuk Mode Owner.', 'warning');
    return;
  }
  const modal = document.getElementById('activateLicenseModal');
  const input = document.getElementById('activateLicenseKeyInput');
  if (modal) {
    if (input) {
      input.value = '';
      setTimeout(() => input.focus(), 150);
    }
    renderInstalledLicenseBox();
    modal.classList.remove('hidden');
  }
}

/**
 * Tampilkan kode lisensi terpasang dalam keadaan TERSEMBUNYI (standar industri:
 * key hanya dibuka atas aksi eksplisit user, tidak pernah dipajang di dashboard).
 */
export function renderInstalledLicenseBox() {
  const box = document.getElementById('installedLicenseBox');
  const keyText = document.getElementById('installedLicenseKeyText');
  const eyeIcon = document.getElementById('installedLicenseEyeIcon');
  if (!box || !keyText) return;

  // Defense-in-depth: key tidak pernah dirender untuk peran kasir, apa pun jalurnya.
  if (state.userRole === 'cashier') {
    box.classList.add('hidden');
    box.classList.remove('flex');
    return;
  }

  const meta = document.getElementById('installedLicenseMeta');
  const status = state.storeId ? getStoreLicenseStatus(state.storeId) : null;
  if (status && status.isLicensed && status.licenseKey) {
    keyText.textContent = '••••-••••-••••-••••';
    keyText.dataset.revealed = '0';
    if (eyeIcon) eyeIcon.textContent = 'visibility';
    if (meta) {
      if (status.isTrial) {
        const expLabel = status.expiresAt
          ? new Date(status.expiresAt).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' })
          : '';
        meta.textContent = `Trial 7 Hari • Sisa ${status.trialDaysLeft != null ? status.trialDaysLeft : 0} hari${expLabel ? ' (s/d ' + expLabel + ')' : ''}`;
        meta.classList.remove('hidden');
      } else {
        meta.textContent = '';
        meta.classList.add('hidden');
      }
    }
    box.classList.remove('hidden');
    box.classList.add('flex');
  } else {
    if (meta) {
      meta.textContent = '';
      meta.classList.add('hidden');
    }
    box.classList.add('hidden');
    box.classList.remove('flex');
  }
}

/**
 * Reveal / sembunyikan kode lisensi terpasang (tap-to-reveal seperti password).
 */
export function toggleInstalledLicenseVisibility() {
  playClick('tap');
  if (state.userRole === 'cashier') {
    showToast('Akses dibatasi. Kelola lisensi hanya untuk Mode Owner.', 'warning');
    return;
  }
  const keyText = document.getElementById('installedLicenseKeyText');
  const eyeIcon = document.getElementById('installedLicenseEyeIcon');
  if (!keyText) return;

  const status = state.storeId ? getStoreLicenseStatus(state.storeId) : null;
  if (!status || !status.licenseKey) return;

  const isRevealed = keyText.dataset.revealed === '1';
  if (isRevealed) {
    keyText.textContent = '••••-••••-••••-••••';
    keyText.dataset.revealed = '0';
    if (eyeIcon) eyeIcon.textContent = 'visibility';
  } else {
    keyText.textContent = status.licenseKey;
    keyText.dataset.revealed = '1';
    if (eyeIcon) eyeIcon.textContent = 'visibility_off';
  }
}

/**
 * Salin kode lisensi terpasang ke clipboard (untuk pindah HP / lapor support resmi).
 */
export function copyInstalledLicenseKey() {
  playClick('tap');
  if (state.userRole === 'cashier') {
    showToast('Akses dibatasi. Kelola lisensi hanya untuk Mode Owner.', 'warning');
    return;
  }
  const status = state.storeId ? getStoreLicenseStatus(state.storeId) : null;
  const key = status && status.licenseKey ? status.licenseKey : '';
  if (!key) {
    showToast('Belum ada lisensi terpasang di toko ini.', 'warning');
    return;
  }
  const done = () => showToast('Kode lisensi disalin. Hanya bagikan ke support resmi.', 'success');
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(key).then(done).catch(() => {
      showToast('Gagal menyalin otomatis. Ketuk ikon mata untuk melihat kode.', 'warning');
    });
  } else {
    try {
      const ta = document.createElement('textarea');
      ta.value = key;
      ta.setAttribute('readonly', '');
      ta.style.position = 'absolute';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      done();
    } catch (_) {
      showToast('Gagal menyalin otomatis. Ketuk ikon mata untuk melihat kode.', 'warning');
    }
  }
}

export function closeActivateLicenseModal() {
  playClick('pop');
  const modal = document.getElementById('activateLicenseModal');
  if (modal) modal.classList.add('hidden');
}

export async function handleActivateLicenseSubmit(e) {
  if (e) e.preventDefault();
  if (state.userRole === 'cashier') {
    showToast('Akses dibatasi. Aktivasi lisensi hanya untuk Mode Owner.', 'warning');
    return;
  }
  if (!state.storeId) {
    showToast('Pilih atau buka toko terlebih dahulu', 'warning');
    return;
  }

  const input = document.getElementById('activateLicenseKeyInput');
  const submitBtn = document.getElementById('btnSubmitActivateLicense');
  const licenseKey = input ? input.value.trim().toUpperCase() : '';

  if (!licenseKey) {
    showToast('Harap masukkan Kode Lisensi Resmi', 'warning');
    if (input) input.focus();
    return;
  }

  const algoCheck = await validateLicenseChecksumAlgorithm(licenseKey);
  if (!algoCheck.valid) {
    playClick('error');
    showToast(algoCheck.message || 'Kode lisensi tidak valid atau salah ketik!', 'danger', 4500);
    if (input) input.focus();
    return;
  }

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = `
      <span class="material-symbols-rounded text-base animate-spin">sync</span>
      <span>Memverifikasi Lisensi...</span>
    `;
  }

  try {
    const fp = getOrCreateDeviceFingerprint();
    const claimRes = await verifyAndClaimLicense(licenseKey, state.storeId, fp);

    if (!claimRes.success) {
      playClick('error');
      showToast(claimRes.message || 'Gagal memverifikasi lisensi', 'danger', 5000);
      return;
    }

    playClick('success');
    setStoreLicenseLocal(state.storeId, {
      isLicensed: true,
      tier: claimRes.tier || 'LIFETIME_STANDARD',
      licenseKey: licenseKey,
      activatedAt: new Date().toISOString(),
      expiresAt: claimRes.expiresAt || null,
      pendingSync: Boolean(claimRes.isOfflineValidated)
    });

    closeActivateLicenseModal();
    updateStoreLicenseUI();
    if (claimRes.tier === TRIAL_TIER) {
      const expLabel = claimRes.expiresAt
        ? new Date(claimRes.expiresAt).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' })
        : '';
      showToast(`Trial 7 Hari aktif${expLabel ? ' sampai ' + expLabel : ''}. Semua fitur terbuka; setelahnya kembali ke Mode Demo.`, 'success', 6000);
    } else {
      showToast('🎉 Selamat! Lisensi Resmi Berhasil Diaktifkan Seumur Hidup. Transaksi kini tanpa batas!', 'success', 6000);
    }
  } catch (err) {
    console.error('Activation error:', err);
    showToast('Terjadi kesalahan aktivasi: ' + err.message, 'error');
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerHTML = `
        <span class="material-symbols-rounded text-base">verified</span>
        <span>Aktivasi Sekarang</span>
      `;
    }
  }
}

export function openQuotaLimitModal() {
  playClick('error');
  const modal = document.getElementById('quotaLimitModal');
  if (!modal) return;

  const status = state.storeId ? getStoreLicenseStatus(state.storeId) : null;
  const titleEl = document.getElementById('quotaLimitTitle');
  const descEl = document.getElementById('quotaLimitDesc');
  const waBtn = document.getElementById('quotaLimitWaBtn');
  if (status && status.expiredTrial) {
    if (titleEl) titleEl.textContent = 'Masa Trial 7 Hari Berakhir';
    if (descEl) {
      descEl.innerHTML = 'Masa trial 7 hari untuk toko ini sudah berakhir. Data dan laporan tetap tersimpan, namun transaksi baru dikunci hingga lisensi resmi diaktifkan.';
    }
    if (waBtn) {
      waBtn.href = `https://wa.me/6281345028895?text=${encodeURIComponent('Halo Admin Aristotle POS, masa trial 7 hari toko saya sudah berakhir. Saya ingin membeli lisensi resmi.')}`;
    }
  } else {
    if (titleEl) titleEl.textContent = 'Batas Kuota Demo Tercapai';
    if (descEl) {
      descEl.innerHTML = `Anda telah mencapai batas <strong class="text-stone-900">${DEMO_MAX_TRANSACTIONS} transaksi</strong> mode demo. Untuk melanjutkan transaksi tanpa batas dan mencetak struk resmi, silakan aktifkan lisensi resmi.`;
    }
    if (waBtn) {
      waBtn.href = `https://wa.me/6281345028895?text=${encodeURIComponent('Halo Admin Aristotle POS, kuota demo toko saya sudah habis (25/25). Saya ingin membeli lisensi resmi.')}`;
    }
  }
  modal.classList.remove('hidden');
}

export function closeQuotaLimitModal() {
  playClick('pop');
  const modal = document.getElementById('quotaLimitModal');
  if (modal) modal.classList.add('hidden');
}

// ================= PIN SECURITY & ROLE MANAGEMENT =================
// Perubahan pengaturan PIN wajib verifikasi ulang (re-auth), sesuai standar:
// staf yang tidak tahu PIN Owner tidak bisa mematikan proteksi.
let pendingSecurityAction = null; // 'enable_pin' | 'disable_pin' | null
let pinFailCount = 0;
let pinLockUntil = 0;

export function openPinSecurityModal(targetView) {
  playClick('pop');
  const modal = document.getElementById('pinSecurityModal');
  const input = document.getElementById('pinSecurityInput');
  const subtitle = document.getElementById('pinChallengeSubtitle');
  
  if (subtitle) {
    if (targetView === 'enable_pin') {
      subtitle.innerText = 'Masukkan PIN Owner untuk mengaktifkan kunci';
    } else if (targetView === 'disable_pin') {
      subtitle.innerText = 'Masukkan PIN Owner untuk mematikan kunci';
    } else {
      const viewLabel = targetView === 'admin' ? 'Kelola Menu & Harga' : 'Laporan Keuangan & Laba';
      subtitle.innerText = `Masukkan PIN Owner untuk membuka ${viewLabel}`;
    }
  }

  if (input) {
    input.value = '';
    input.disabled = false;
  }
  // Update tombol submit state (lockout info)
  updatePinSubmitState();
  if (modal) modal.classList.remove('hidden');
  if (input) {
    requestAnimationFrame(() => input.focus());
  }
}

function updatePinSubmitState() {
  const input = document.getElementById('pinSecurityInput');
  const remaining = Math.ceil((pinLockUntil - Date.now()) / 1000);
  if (remaining > 0 && input) {
    input.placeholder = `Tunggu ${remaining}d...`;
    input.disabled = true;
  }
}

export function closePinSecurityModal() {
  playClick('pop');
  pendingTargetView = null;
  pendingSecurityAction = null;
  const modal = document.getElementById('pinSecurityModal');
  if (modal) modal.classList.add('hidden');
}

export async function handlePinSecuritySubmit(e) {
  if (e) e.preventDefault();

  if (Date.now() < pinLockUntil) {
    const remaining = Math.ceil((pinLockUntil - Date.now()) / 1000);
    showToast(`Terlalu banyak salah. Coba lagi dalam ${remaining} detik.`, 'danger');
    return;
  }

  const input = document.getElementById('pinSecurityInput');
  const entered = input ? input.value.trim() : '';
  if (!entered) return;

  const isOk = await verifyStorePin(entered);
  if (isOk) {
    pinFailCount = 0;
    pinLockUntil = 0;

    // 1. Kasus perubahan pengaturan keamanan (wajib PIN)
    if (pendingSecurityAction === 'enable_pin') {
      state.auth.requirePinForAdmin = true;
      state.isUnlockedOwner = false; // langsung dikunci setelah diaktifkan
      saveStoreAuth(state.auth);
      syncSaveStoreAuth(state.auth);
      updatePinButtonUI();
      pendingSecurityAction = null;
      closePinSecurityModalSilent();
      showToast('Kunci PIN Owner aktif.', 'success');
      return;
    }
    if (pendingSecurityAction === 'disable_pin') {
      state.auth.requirePinForAdmin = false;
      state.isUnlockedOwner = true;
      saveStoreAuth(state.auth);
      syncSaveStoreAuth(state.auth);
      updatePinButtonUI();
      pendingSecurityAction = null;
      closePinSecurityModalSilent();
      showToast('Kunci PIN Owner dimatikan.', 'info');
      return;
    }

    // 2. Kasus buka menu terkunci (sesi saja, pengaturan tetap aktif)
    state.isUnlockedOwner = true;
    closePinSecurityModalSilent();
    showToast('Akses Owner terbuka untuk sesi ini.', 'success');
    if (pendingTargetView) {
      const v = pendingTargetView;
      pendingTargetView = null;
      switchView(v);
    }
  } else {
    pinFailCount += 1;
    if (pinFailCount >= 5) {
      pinLockUntil = Date.now() + 30000;
      pinFailCount = 0;
      showToast('PIN salah 5x. Terkunci 30 detik.', 'danger');
      updatePinSubmitState();
      setTimeout(() => {
        const inp = document.getElementById('pinSecurityInput');
        if (inp) {
          inp.disabled = false;
          inp.placeholder = '••••••';
        }
      }, 30000);
    } else {
      showToast(`PIN salah. (${pinFailCount}/5)`, 'danger');
    }
    if (input) {
      input.value = '';
      input.focus();
    }
  }
}

function closePinSecurityModalSilent() {
  const modal = document.getElementById('pinSecurityModal');
  if (modal) modal.classList.add('hidden');
  const input = document.getElementById('pinSecurityInput');
  if (input) input.value = '';
}

export function togglePinProtectionSetting() {
  playClick('pop');
  if (state.userRole === 'cashier') {
    showToast('Akses dibatasi. Pengaturan keamanan hanya untuk Mode Owner.', 'warning');
    return;
  }
  // Jangan langsung toggle. Minta verifikasi PIN dulu.
  // Ini mencegah staf mematikan kunci seenaknya.
  if (!state.auth) return;
  if (state.auth.requirePinForAdmin) {
    pendingSecurityAction = 'disable_pin';
    pendingTargetView = null;
    openPinSecurityModal('disable_pin');
  } else {
    pendingSecurityAction = 'enable_pin';
    pendingTargetView = null;
    openPinSecurityModal('enable_pin');
  }
}

function updatePinButtonUI() {
  const btn = document.getElementById('btnTogglePinSetting');
  if (btn) {
    const isOn = Boolean(state.auth?.requirePinForAdmin);
    btn.setAttribute('role', 'switch');
    btn.setAttribute('aria-checked', isOn ? 'true' : 'false');
    btn.setAttribute('aria-label', 'Kunci Menu dan Laporan');
    btn.className = 'w-11 h-6 rounded-full p-1 transition shrink-0 flex cursor-pointer active:scale-95 ' + (isOn ? 'bg-emerald-600 justify-end' : 'bg-stone-300 justify-start');
    btn.innerHTML = '<span class="switch-knob w-4 h-4 rounded-full bg-white shadow"></span>';
  }
}

// ================= ROLE-BASED ACCESS CONTROL (RBAC) & CASHIER FOCUS MODE =================

/**
 * Sinkronisasi lisensi pasca-sesi: pulihkan entitlement dari cloud tanpa memblokir kasir.
 * Dipanggil saat login/ganti toko (via quickSelectStore) dan saat boot dengan sesi aktif.
 * Berjalan di latar: offline atau gagal baca = percaya cache lokal (fail-open).
 */
export function syncLicenseAfterSession(storeId) {
  if (!storeId) return Promise.resolve(null);
  try {
    return restoreStoreLicenseFromCloud(storeId).then((res) => {
      try { updateStoreLicenseUI(); } catch (_) {}
      if (!res) return res;
      if (res.changed === 'restored') {
        if (res.tier === TRIAL_TIER) {
          showToast('Lisensi Trial 7 Hari dipulihkan dari cloud.', 'success', 4500);
        } else {
          showToast('Lisensi Lifetime dipulihkan dari cloud. Transaksi tanpa batas aktif kembali.', 'success', 4500);
        }
      } else if (res.changed === 'pending-verified') {
        showToast('Aktivasi offline terverifikasi ke server. Lisensi resmi aktif.', 'success', 4500);
      } else if (res.changed === 'expired') {
        showToast(res.note || 'Masa trial 7 hari telah berakhir. Aplikasi kembali ke Mode Demo.', 'warning', 6500);
      } else if (res.changed === 'revoked') {
        showToast('Lisensi toko ini telah dibekukan. Aplikasi kembali ke Mode Demo.', 'danger', 6000);
      } else if (res.changed === 'rejected') {
        showToast(res.note || 'Lisensi tidak berlaku untuk toko ini. Aplikasi kembali ke Mode Demo.', 'danger', 6000);
      }
      return res;
    }).catch(() => null);
  } catch (_) {
    return Promise.resolve(null);
  }
}

/**
 * Terapkan hak akses tampilan secara otomatis (Cashier Focus Mode)
 */
export function applyRoleUIPermissions() {
  const isCashier = state.userRole === 'cashier';

  // 1. Sembunyikan/Tampilkan Navigasi Rail Desktop
  const railReport = document.getElementById('railNavReport');
  const railAdmin = document.getElementById('railNavAdmin');
  if (railReport) railReport.style.display = isCashier ? 'none' : '';
  if (railAdmin) railAdmin.style.display = isCashier ? 'none' : '';

  // 2. Sembunyikan/Tampilkan Navigasi Mobile (Bawah)
  const mobileReport = document.getElementById('btnNavReportMobile');
  const mobileAdmin = document.getElementById('btnNavAdminMobile');
  if (mobileReport) mobileReport.style.display = isCashier ? 'none' : '';
  if (mobileAdmin) mobileAdmin.style.display = isCashier ? 'none' : '';

  // 3. Tombol Nav Desktop Kompatibilitas
  const deskReport = document.getElementById('btnNavReportDesktop');
  const deskAdmin = document.getElementById('btnNavAdminDesktop');
  if (deskReport) deskReport.style.display = isCashier ? 'none' : '';
  if (deskAdmin) deskAdmin.style.display = isCashier ? 'none' : '';

  // 4. Perbarui Label & Badge di Header
  updateHeaderRoleBadgeUI();
  try { printer.syncHostIdentityOnChange(); } catch (_) {}
  try { setupWizard.syncSetupBannerUI(); } catch (_) {}

  // 5. Jika saat ini sedang di view 'admin' atau 'report' dan role adalah kasir, kembalikan ke 'pos'
  if (isCashier) {
    const viewAdmin = document.getElementById('viewAdmin');
    const viewReport = document.getElementById('viewReport');
    if ((viewAdmin && !viewAdmin.classList.contains('hidden')) || 
        (viewReport && !viewReport.classList.contains('hidden'))) {
      switchView('pos');
    }
  }
}

/**
 * Perbarui UI Indikator Peran Aktif di Header Kasir (Mobile & Desktop)
 */
export function updateHeaderRoleBadgeUI() {
  const isCashier = state.userRole === 'cashier';
  const cashierName = state.activeCashier?.name || 'Kasir';

  // 1. Desktop Header Role Badge (in Store Selector Chip)
  const desktopBadge = document.getElementById('desktopHeaderRoleBadge');
  if (desktopBadge) {
    if (isCashier) {
      desktopBadge.className = 'px-2 py-0.5 rounded-lg bg-amber-100 text-amber-900 text-xs font-black shrink-0 border border-amber-200/80';
      desktopBadge.textContent = `Kasir: ${cashierName}`;
    } else {
      desktopBadge.className = 'px-2 py-0.5 rounded-lg bg-emerald-100 text-emerald-900 text-xs font-black shrink-0 border border-emerald-200/80';
      desktopBadge.textContent = 'Owner';
    }
  }

  // 2. Mobile Header Role Badge (in Store Profile Capsule)
  const mobileBadge = document.getElementById('mobileHeaderRoleBadge');
  if (mobileBadge) {
    if (isCashier) {
      mobileBadge.className = 'px-1.5 py-0.5 rounded-md bg-amber-100 text-amber-900 text-[10px] font-black shrink-0 border border-amber-200/80 max-w-[80px] truncate';
      mobileBadge.textContent = cashierName;
    } else {
      mobileBadge.className = 'px-1.5 py-0.5 rounded-md bg-emerald-100 text-emerald-900 text-[10px] font-black shrink-0 border border-emerald-200/80';
      mobileBadge.textContent = 'Owner';
    }
  }

  // 3. Cloud Modal (Profil Toko) Active Role Card & Section Hierarchy
  const roleCard = document.getElementById('cloudModalRoleCard');
  const roleAvatar = document.getElementById('cloudModalRoleAvatar');
  const roleIcon = document.getElementById('cloudModalRoleIcon');
  const roleBadge = document.getElementById('cloudModalRoleBadge');
  const roleTitle = document.getElementById('cloudModalRoleTitle');
  const roleSub = document.getElementById('cloudModalRoleSubtitle');
  const roleCardBtn = document.getElementById('cloudModalRoleCardBtn');
  const roleCardBtnIcon = document.getElementById('cloudModalRoleCardBtnIcon');
  const roleCardBtnText = document.getElementById('cloudModalRoleCardBtnText');

  const roleListTitle = document.getElementById('cloudModalRoleListTitle');
  const roleListSub = document.getElementById('cloudModalRoleListSubtitle');
  const roleSwitchIcon = document.getElementById('cloudModalRoleSwitchIcon');
  const roleSwitchIconContainer = document.getElementById('cloudModalRoleSwitchIconContainer');

  // Hierarchy Sections & Rows (Strict Owner vs Cashier Separation)
  const quickActionsRow = document.getElementById('cloudModalQuickActionsRow');
  const securityTitle = document.getElementById('cloudModalSecuritySectionTitle');
  const cashierManageRow = document.getElementById('cloudModalCashierManageRow');
  const pinProtectionRow = document.getElementById('cloudModalPinProtectionRow');
  const changeOwnerPinRow = document.getElementById('cloudModalChangeOwnerPinRow');
  const storeManagementSection = document.getElementById('cloudModalStoreManagementSection');
  const logoutBtn = document.getElementById('cloudModalLogoutBtn');
  const superAdminBtn = document.getElementById('cloudModalSuperAdminBtn');

  if (roleCard && roleTitle) {
    if (isCashier) {
      roleCard.className = 'p-2.5 rounded-2xl bg-amber-50/90 border border-amber-200/90 flex items-center justify-between gap-2 shadow-2xs min-w-0';
      if (roleAvatar) roleAvatar.className = 'w-8 h-8 rounded-xl bg-amber-600 text-white flex items-center justify-center shrink-0 shadow-xs';
      if (roleIcon) roleIcon.textContent = 'badge';
      if (roleBadge) {
        roleBadge.className = 'px-1.5 py-px rounded-md bg-amber-200 text-amber-950 text-[10px] font-black truncate max-w-[90px]';
        roleBadge.textContent = 'Kasir';
      }
      roleTitle.textContent = `Kasir: ${cashierName}`;
      if (roleSub) roleSub.textContent = 'Akses kasir';
      if (roleCardBtn) {
        roleCardBtn.className = 'px-2.5 py-1.5 rounded-xl bg-amber-700 hover:bg-amber-800 active:scale-95 text-white font-extrabold text-[11px] transition shadow-xs shrink-0 cursor-pointer flex items-center gap-1';
        if (roleCardBtnIcon) roleCardBtnIcon.textContent = 'lock_open';
        if (roleCardBtnText) roleCardBtnText.textContent = 'Ke Owner';
      }

      if (roleListTitle) roleListTitle.textContent = 'Beralih ke Mode Owner';
      if (roleListSub) roleListSub.textContent = 'Verifikasi PIN Owner untuk akses penuh';
      if (roleSwitchIcon) roleSwitchIcon.textContent = 'lock_open';
      if (roleSwitchIconContainer) roleSwitchIconContainer.className = 'w-7 h-7 rounded-lg bg-amber-50 text-amber-800 border border-amber-200/70 flex items-center justify-center shrink-0';
      if (securityTitle) securityTitle.innerHTML = '<span class="material-symbols-rounded text-xs">verified_user</span><span>Akses & Hak Peran</span>';
    } else {
      roleCard.className = 'p-2.5 rounded-2xl bg-emerald-50/90 border border-emerald-200/90 flex items-center justify-between gap-2 shadow-2xs min-w-0';
      if (roleAvatar) roleAvatar.className = 'w-8 h-8 rounded-xl bg-emerald-700 text-white flex items-center justify-center shrink-0 shadow-xs';
      if (roleIcon) roleIcon.textContent = 'shield_person';
      if (roleBadge) {
        roleBadge.className = 'px-1.5 py-px rounded-md bg-emerald-200 text-emerald-950 text-[10px] font-black truncate max-w-[90px]';
        roleBadge.textContent = 'Owner';
      }
      roleTitle.textContent = 'Mode Pemilik';
      if (roleSub) roleSub.textContent = 'Akses penuh';
      if (roleCardBtn) {
        roleCardBtn.className = 'px-2.5 py-1.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 active:scale-95 text-white font-extrabold text-[11px] transition shadow-xs shrink-0 cursor-pointer flex items-center gap-1';
        if (roleCardBtnIcon) roleCardBtnIcon.textContent = 'sync_alt';
        if (roleCardBtnText) roleCardBtnText.textContent = 'Ganti';
      }

      if (roleListTitle) roleListTitle.textContent = 'Beralih Peran (Owner / Kasir)';
      if (roleListSub) roleListSub.textContent = 'Saat ini: Mode Owner (Akses Penuh)';
      if (roleSwitchIcon) roleSwitchIcon.textContent = 'sync_alt';
      if (roleSwitchIconContainer) roleSwitchIconContainer.className = 'w-8 h-8 rounded-xl bg-emerald-50 text-emerald-800 border border-emerald-200/70 flex items-center justify-center shrink-0';
      if (securityTitle) securityTitle.innerHTML = '<span class="material-symbols-rounded text-xs">shield</span><span>Keamanan & Akses Kasir</span>';
    }
  }

  // Terapkan pembatasan hirarki pada modal Profil Toko
  if (quickActionsRow) quickActionsRow.style.display = isCashier ? 'none' : '';
  if (cashierManageRow) cashierManageRow.style.display = isCashier ? 'none' : '';
  if (pinProtectionRow) pinProtectionRow.style.display = isCashier ? 'none' : '';
  if (changeOwnerPinRow) changeOwnerPinRow.style.display = isCashier ? 'none' : '';
  if (storeManagementSection) storeManagementSection.style.display = isCashier ? 'none' : '';
  if (logoutBtn) logoutBtn.style.display = isCashier ? 'none' : '';
  if (superAdminBtn) superAdminBtn.style.display = isCashier ? 'none' : '';

  // 4. Backward Compatibility for Standalone Buttons (if present)
  const desktopBtn = document.getElementById('desktopRoleSwitchBtn');
  const desktopIcon = document.getElementById('desktopRoleIcon');
  const desktopLabel = document.getElementById('desktopRoleLabel');

  if (desktopBtn && desktopIcon && desktopLabel) {
    if (isCashier) {
      desktopBtn.className = 'flex items-center gap-1.5 px-3 py-1.5 rounded-2xl bg-amber-50 text-amber-900 border border-amber-200/90 text-xs font-black shadow-2xs hover:bg-amber-100 transition active:scale-95 cursor-pointer select-none shrink-0';
      desktopIcon.textContent = 'badge';
      desktopIcon.className = 'material-symbols-rounded text-base text-amber-700';
      desktopLabel.textContent = `Kasir: ${cashierName}`;
    } else {
      desktopBtn.className = 'flex items-center gap-1.5 px-3 py-1.5 rounded-2xl bg-emerald-50 text-emerald-900 border border-emerald-200/90 text-xs font-black shadow-2xs hover:bg-emerald-100 transition active:scale-95 cursor-pointer select-none shrink-0';
      desktopIcon.textContent = 'shield_person';
      desktopIcon.className = 'material-symbols-rounded text-base text-emerald-700';
      desktopLabel.textContent = 'Mode Owner';
    }
  }

  const mobileBtn = document.getElementById('mobileRoleSwitchBtn');
  const mobileIcon = document.getElementById('mobileRoleIcon');
  const mobileLabel = document.getElementById('mobileRoleLabel');

  if (mobileBtn && mobileIcon && mobileLabel) {
    if (isCashier) {
      mobileBtn.className = 'flex items-center gap-1 px-2 py-1.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-[11px] font-black shadow-2xs active:scale-95 transition cursor-pointer shrink-0';
      mobileIcon.textContent = 'badge';
      mobileIcon.className = 'material-symbols-rounded text-sm text-amber-700';
      mobileLabel.textContent = cashierName;
    } else {
      mobileBtn.className = 'flex items-center gap-1 px-2 py-1.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-[11px] font-black shadow-2xs active:scale-95 transition cursor-pointer shrink-0';
      mobileIcon.textContent = 'shield_person';
      mobileIcon.className = 'material-symbols-rounded text-sm text-emerald-700';
      mobileLabel.textContent = 'Owner';
    }
  }
}

let activeRoleModalMode = 'switch'; // 'switch_to_owner' | 'lock_to_cashier'

let roleSwitchLockoutTimer = null;

function updateRoleSwitchLockoutUI(seconds) {
  const banner = document.getElementById('roleSwitchLockoutBanner');
  const text = document.getElementById('roleSwitchLockoutText');
  const input = document.getElementById('roleSwitchPinInput');
  const submitBtn = document.getElementById('roleSwitchSubmitBtn');

  if (roleSwitchLockoutTimer) {
    clearInterval(roleSwitchLockoutTimer);
    roleSwitchLockoutTimer = null;
  }

  if (seconds <= 0) {
    if (banner) banner.classList.add('hidden');
    if (input) {
      input.disabled = false;
      input.placeholder = '••••••';
    }
    if (submitBtn) submitBtn.disabled = false;
    return;
  }

  if (banner) banner.classList.remove('hidden');
  if (input) {
    input.disabled = true;
    input.value = '';
    input.placeholder = `Terkunci (${seconds}d)`;
  }
  if (submitBtn) submitBtn.disabled = true;

  let currentSec = seconds;
  if (text) text.textContent = `Akses diblokir sementara karena proteksi brute force. Coba lagi dalam ${currentSec} detik.`;

  roleSwitchLockoutTimer = setInterval(() => {
    currentSec--;
    if (currentSec <= 0) {
      clearInterval(roleSwitchLockoutTimer);
      roleSwitchLockoutTimer = null;
      if (banner) banner.classList.add('hidden');
      if (input) {
        input.disabled = false;
        input.placeholder = '••••••';
        input.focus();
      }
      if (submitBtn) submitBtn.disabled = false;
    } else {
      if (text) text.textContent = `Akses diblokir sementara karena proteksi brute force. Coba lagi dalam ${currentSec} detik.`;
      if (input) input.placeholder = `Terkunci (${currentSec}d)`;
    }
  }, 1000);
}

/**
 * Buka Modal Otorisasi / Alih Peran (Kasir <-> Owner)
 */
export function openRoleSwitchModal(preferredMode = null) {
  playClick('pop');
  const modal = document.getElementById('roleSwitchModal');
  if (!modal) return;

  const isCurrentCashier = state.userRole === 'cashier';
  const mode = preferredMode || (isCurrentCashier ? 'switch_to_owner' : 'lock_to_cashier');
  activeRoleModalMode = mode;

  const titleEl = document.getElementById('roleSwitchModalTitle');
  const subEl = document.getElementById('roleSwitchModalSub');
  const ownerSection = document.getElementById('roleSwitchOwnerSection');
  const cashierSection = document.getElementById('roleSwitchCashierSection');
  const pinInput = document.getElementById('roleSwitchPinInput');
  const submitBtn = document.getElementById('roleSwitchSubmitBtn');

  if (pinInput) {
    pinInput.value = '';
    pinInput.placeholder = '••••••';
  }

  if (mode === 'switch_to_owner') {
    if (titleEl) titleEl.textContent = 'Buka Akses Mode Owner';
    if (subEl) subEl.textContent = 'Masukkan PIN/Password Pemilik Toko untuk membuka seluruh menu & laporan keuangan.';
    if (ownerSection) ownerSection.classList.remove('hidden');
    if (cashierSection) cashierSection.classList.add('hidden');
    if (submitBtn) submitBtn.textContent = 'Buka Akses Owner';

    // Cek status lockout brute-force
    const lockout = getOwnerPinLockoutStatus();
    if (lockout.isLocked) {
      updateRoleSwitchLockoutUI(lockout.remainingSeconds);
    } else {
      updateRoleSwitchLockoutUI(0);
    }
  } else {
    updateRoleSwitchLockoutUI(0);
    if (titleEl) titleEl.textContent = 'Kunci ke Mode Kasir';
    if (subEl) subEl.textContent = 'Pilih staf kasir yang bertugas. Menu Laporan & Kelola Harga akan disembunyikan total.';
    if (ownerSection) ownerSection.classList.add('hidden');
    if (cashierSection) cashierSection.classList.remove('hidden');
    if (submitBtn) submitBtn.textContent = 'Kunci ke Mode Kasir';

    // Isi daftar kasir toko
    renderRoleSwitchCashierOptions();
  }

  modal.classList.remove('hidden');
  if (pinInput && (!getOwnerPinLockoutStatus().isLocked || mode !== 'switch_to_owner')) {
    requestAnimationFrame(() => pinInput.focus());
  }
}

function renderRoleSwitchCashierOptions() {
  const selectEl = document.getElementById('roleSwitchCashierSelect');
  if (!selectEl) return;

  const cashiers = (state.auth?.cashiers || []).filter(c => c.active !== false);
  if (cashiers.length === 0) {
    selectEl.innerHTML = `
      <option value="default_cashier">Kasir Umum (Standar)</option>
    `;
  } else {
    selectEl.innerHTML = cashiers.map(c => `
      <option value="${c.id}">${escapeHtml(c.name)}</option>
    `).join('');
  }
  enhanceSelectElement(selectEl);
  syncCustomSelect(selectEl);
}

export function closeRoleSwitchModal() {
  playClick('pop');
  if (roleSwitchLockoutTimer) {
    clearInterval(roleSwitchLockoutTimer);
    roleSwitchLockoutTimer = null;
  }
  const modal = document.getElementById('roleSwitchModal');
  if (modal) modal.classList.add('hidden');
  closeAllCustomSelects();
  const pinInput = document.getElementById('roleSwitchPinInput');
  if (pinInput) pinInput.value = '';
}

/**
 * Handle submit pada modal ganti peran
 */
export async function handleRoleSwitchSubmit(e) {
  if (e) e.preventDefault();
  const pinInput = document.getElementById('roleSwitchPinInput');
  const pinValue = pinInput ? pinInput.value.trim() : '';

  if (activeRoleModalMode === 'switch_to_owner') {
    if (!pinValue) {
      showToast('Masukkan PIN / Password Owner', 'warning');
      if (pinInput) pinInput.focus();
      return;
    }

    const verifyRes = await verifyStorePinDetails(pinValue);
    if (verifyRes.success) {
      setUserRole('owner', null);
      applyRoleUIPermissions();
      closeRoleSwitchModal();
      if (verifyRes.previousFailures > 0) {
        showToast(`Mode Owner Terbuka. ⚠️ Terdeteksi ${verifyRes.previousFailures}x percobaan PIN salah sebelumnya saat kasir aktif.`, 'warning', 6000);
      } else {
        showToast('Mode Pemilik (Owner) Aktif. Seluruh menu & laporan terbuka.', 'success', 3500);
      }
    } else {
      showToast(verifyRes.message, 'danger', 5000);
      if (verifyRes.locked) {
        updateRoleSwitchLockoutUI(verifyRes.remainingSeconds);
      }
      if (pinInput) {
        pinInput.value = '';
        if (!verifyRes.locked) pinInput.focus();
      }
    }
  } else {
    // Kunci ke Mode Kasir
    const selectEl = document.getElementById('roleSwitchCashierSelect');
    const selectedId = selectEl ? selectEl.value : 'default_cashier';
    const cashiers = state.auth?.cashiers || [];
    const chosenCashier = cashiers.find(c => c.id === selectedId);

    // Jika kasir terpilih memiliki PIN khusus, verifikasi PIN
    if (chosenCashier && chosenCashier.pinHash) {
      if (!pinValue) {
        showToast(`Masukkan 6 digit PIN untuk ${chosenCashier.name}`, 'warning');
        if (pinInput) pinInput.focus();
        return;
      }
      const verifyRes = await verifyCashierPin(chosenCashier.id, pinValue);
      if (!verifyRes.success) {
        showToast(verifyRes.message, 'danger');
        if (pinInput) {
          pinInput.value = '';
          pinInput.focus();
        }
        return;
      }
    }

    const cashierObj = chosenCashier ? { id: chosenCashier.id, name: chosenCashier.name } : { id: 'default', name: 'Kasir' };
    setUserRole('cashier', cashierObj);
    applyRoleUIPermissions();
    closeRoleSwitchModal();
    showToast(`Mode Kasir Aktif (${cashierObj.name}). Menu & Laporan dikunci.`, 'info', 3500);
  }
}

/**
 * Helper toggle visibility password
 */
export function togglePasswordVisibility(inputId, btnEl) {
  playClick('tap');
  const input = document.getElementById(inputId);
  if (!input) return;

  const isPass = input.type === 'password';
  input.type = isPass ? 'text' : 'password';

  const icon = (btnEl && (btnEl.querySelector('.material-symbols-rounded') || btnEl.querySelector('.material-icons')))
    || document.getElementById(`${inputId}EyeIcon`);
  if (icon) {
    icon.textContent = isPass ? 'visibility_off' : 'visibility';
  }

  if (btnEl) {
    const tipText = isPass ? 'Sembunyikan' : 'Lihat';
    btnEl.setAttribute('data-tooltip', tipText);
    btnEl.setAttribute('aria-label', tipText);
  }
}

/**
 * Evaluasi kekuatan PIN/Sandi baru secara realtime
 */
export function evaluateNewOwnerPinStrength(pinVal) {
  const pin = (pinVal || '').trim();
  const badge = document.getElementById('ownerPinStrengthBadge');
  const bar1 = document.getElementById('ownerPinStrengthBar1');
  const bar2 = document.getElementById('ownerPinStrengthBar2');
  const bar3 = document.getElementById('ownerPinStrengthBar3');
  const ruleLen = document.getElementById('ruleOwnerPinLen');
  const ruleEntropy = document.getElementById('ruleOwnerPinEntropy');

  const setRule = (el, passed) => {
    if (!el) return;
    const icon = el.querySelector('.material-symbols-rounded');
    if (passed) {
      el.className = 'flex items-center gap-1 text-emerald-600 font-semibold';
      if (icon) icon.innerText = 'check_circle';
    } else {
      el.className = 'flex items-center gap-1 text-stone-400';
      if (icon) icon.innerText = 'radio_button_unchecked';
    }
  };

  const setBars = (b1, b2, b3) => {
    if (bar1) bar1.className = `h-full flex-1 transition-colors ${b1}`;
    if (bar2) bar2.className = `h-full flex-1 transition-colors ${b2}`;
    if (bar3) bar3.className = `h-full flex-1 transition-colors ${b3}`;
  };

  if (!pin) {
    if (badge) {
      badge.innerText = 'Belum diisi';
      badge.className = 'font-bold text-stone-400';
    }
    setBars('bg-stone-200', 'bg-stone-200', 'bg-stone-200');
    setRule(ruleLen, false);
    setRule(ruleEntropy, false);
    checkOwnerPinMatch();
    return;
  }

  const isLenOk = pin.length >= 6;
  setRule(ruleLen, isLenOk);

  const strength = validatePinStrength(pin);
  setRule(ruleEntropy, strength.isStrong);

  if (!isLenOk) {
    if (badge) {
      badge.innerText = 'Terlalu Pendek';
      badge.className = 'font-bold text-rose-500';
    }
    setBars('bg-rose-500', 'bg-stone-200', 'bg-stone-200');
  } else if (!strength.isStrong) {
    if (badge) {
      badge.innerText = 'Lemah (Pola Rentan)';
      badge.className = 'font-bold text-amber-500';
    }
    setBars('bg-amber-500', 'bg-amber-500', 'bg-stone-200');
  } else {
    const hasAlpha = /[a-zA-Z]/.test(pin);
    if (hasAlpha && pin.length >= 8) {
      if (badge) {
        badge.innerText = 'Sangat Kuat (Master Password)';
        badge.className = 'font-bold text-emerald-600';
      }
      setBars('bg-emerald-500', 'bg-emerald-500', 'bg-emerald-500');
    } else {
      if (badge) {
        badge.innerText = 'Kuat & Aman';
        badge.className = 'font-bold text-emerald-600';
      }
      setBars('bg-emerald-500', 'bg-emerald-500', 'bg-emerald-500');
    }
  }

  checkOwnerPinMatch();
}

/**
 * Cek kesesuaian konfirmasi PIN baru
 */
export function checkOwnerPinMatch() {
  const newPinInput = document.getElementById('ownerNewPinInput');
  const confirmPinInput = document.getElementById('ownerConfirmPinInput');
  const statusEl = document.getElementById('ownerPinMatchStatus');
  if (!newPinInput || !confirmPinInput || !statusEl) return;

  const newPin = newPinInput.value.trim();
  const confirmPin = confirmPinInput.value.trim();

  if (!confirmPin) {
    statusEl.innerText = '';
    return;
  }

  if (newPin === confirmPin) {
    statusEl.innerText = '✓ Cocok';
    statusEl.className = 'text-[10.5px] font-bold text-emerald-600';
  } else {
    statusEl.innerText = '✕ Belum cocok';
    statusEl.className = 'text-[10.5px] font-bold text-rose-500';
  }
}

/**
 * Buka modal Ubah PIN Owner
 */
export function openChangeOwnerPinModal() {
  playClick('pop');
  if (state.userRole === 'cashier') {
    showToast('Akses dibatasi. Beralih ke Mode Owner untuk mengubah PIN Pemilik.', 'warning');
    return;
  }
  const modal = document.getElementById('changeOwnerPinModal');
  if (!modal) return;

  const curr = document.getElementById('ownerCurrentPinInput');
  const nw = document.getElementById('ownerNewPinInput');
  const conf = document.getElementById('ownerConfirmPinInput');
  if (curr) curr.value = '';
  if (nw) nw.value = '';
  if (conf) conf.value = '';

  evaluateNewOwnerPinStrength('');
  modal.classList.remove('hidden');
  setTimeout(() => { if (curr) curr.focus(); }, 100);
}

/**
 * Tutup modal Ubah PIN Owner
 */
export function closeChangeOwnerPinModal() {
  playClick('pop');
  const modal = document.getElementById('changeOwnerPinModal');
  if (modal) modal.classList.add('hidden');
}

/**
 * Handle form submit Ubah PIN Owner
 */
export async function handleChangeOwnerPinSubmit(e) {
  if (e) e.preventDefault();
  const currentPin = (document.getElementById('ownerCurrentPinInput')?.value || '').trim();
  const newPin = (document.getElementById('ownerNewPinInput')?.value || '').trim();
  const confirmPin = (document.getElementById('ownerConfirmPinInput')?.value || '').trim();

  if (!currentPin) {
    showToast('PIN / Sandi lama wajib diisi.', 'warning');
    document.getElementById('ownerCurrentPinInput')?.focus();
    return;
  }

  if (newPin !== confirmPin) {
    showToast('Konfirmasi PIN baru tidak cocok.', 'warning');
    document.getElementById('ownerConfirmPinInput')?.focus();
    return;
  }

  const check = validatePinStrength(newPin);
  if (!check.isStrong) {
    showToast(check.message, 'warning', 5000);
    document.getElementById('ownerNewPinInput')?.focus();
    return;
  }

  const submitBtn = document.getElementById('btnSubmitChangeOwnerPin');
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerText = 'Menyimpan...';
  }

  try {
    await updateOwnerPin(currentPin, newPin);
    syncSaveStoreAuth(state.auth);
    closeChangeOwnerPinModal();
    showToast('PIN Pemilik berhasil diperbarui dengan proteksi Anti Brute-Force!', 'success', 4500);
  } catch (err) {
    showToast(err.message, 'danger', 5000);
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerText = 'Simpan PIN Baru';
    }
  }
}

/**
 * Alias backward compatibility
 */
export const promptChangeOwnerPin = openChangeOwnerPinModal;

// ================= CASHIER MANAGEMENT MODAL (ADMIN SETTINGS) =================

export function openCashierManageModal() {
  playClick('pop');
  if (state.userRole === 'cashier') {
    showToast('Akses dibatasi. Pengelolaan staf kasir hanya untuk Mode Owner.', 'warning');
    return;
  }
  const modal = document.getElementById('cashierManageModal');
  if (modal) {
    renderCashiersListInModal();
    modal.classList.remove('hidden');
  }
}

export function closeCashierManageModal() {
  playClick('pop');
  const modal = document.getElementById('cashierManageModal');
  if (modal) modal.classList.add('hidden');
}

export function renderCashiersListInModal() {
  const container = document.getElementById('cashiersListContainer');
  if (!container) return;

  const cashiers = state.auth?.cashiers || [];
  if (cashiers.length === 0) {
    container.innerHTML = `
      <div class="py-8 text-center text-stone-400 bg-stone-50 rounded-2xl border border-stone-200 p-4">
        <span class="material-symbols-rounded text-3xl text-stone-300 mb-1">badge</span>
        <p class="font-bold text-xs text-stone-600">Belum ada staf kasir khusus</p>
        <p class="text-[11px] text-stone-400 mt-0.5">Tambah nama staf dan buat 6 digit PIN kasir mereka di bawah.</p>
      </div>
    `;
    return;
  }

  container.innerHTML = cashiers.map((c, idx) => `
    <div class="flex items-center justify-between p-3 rounded-2xl bg-white border border-stone-200/90 shadow-2xs hover:border-stone-300 transition">
      <div class="flex items-center gap-2.5 min-w-0">
        <div class="w-9 h-9 rounded-xl ${c.active !== false ? 'bg-amber-100 text-amber-900 border border-amber-200' : 'bg-stone-100 text-stone-400 border border-stone-200'} flex items-center justify-center font-black text-xs shrink-0">
          ${idx + 1}
        </div>
        <div class="min-w-0">
          <div class="flex items-center gap-1.5">
            <h4 class="font-black text-xs text-stone-900 truncate">${escapeHtml(c.name)}</h4>
            <span class="px-1.5 py-0.5 rounded text-[9.5px] font-bold ${c.active !== false ? 'bg-emerald-50 text-emerald-800 border border-emerald-200' : 'bg-stone-100 text-stone-500 border border-stone-200'}">
              ${c.active !== false ? 'Aktif' : 'Nonaktif'}
            </span>
          </div>
          <p class="text-[10.5px] text-stone-500 font-mono mt-0.5">PIN: •••••• (6 Digit)</p>
        </div>
      </div>
      <div class="flex items-center gap-1 shrink-0">
        <button type="button" onclick="window.KasirApp.openChangeCashierPinModal('${c.id}', '${escapeHtml(c.name)}')"
          class="px-2.5 py-1.5 rounded-lg text-stone-600 hover:text-stone-900 hover:bg-stone-100 font-bold text-xs transition active:scale-95 cursor-pointer"
          data-tooltip="Ubah PIN">
          Ubah PIN
        </button>
        <button type="button" onclick="window.KasirApp.handleDeleteCashier('${c.id}', '${escapeHtml(c.name)}')"
          class="w-8 h-8 rounded-lg text-stone-400 hover:text-rose-600 hover:bg-rose-50 flex items-center justify-center transition active:scale-90 cursor-pointer"
          data-tooltip="Hapus Kasir">
          <span class="material-symbols-rounded text-lg">delete</span>
        </button>
      </div>
    </div>
  `).join('');
}

export async function handleAddCashierSubmit(e) {
  if (e) e.preventDefault();
  const nameInput = document.getElementById('newCashierName');
  const pinInput = document.getElementById('newCashierPin');

  const name = nameInput ? nameInput.value.trim() : '';
  const pin = pinInput ? pinInput.value.trim() : '';

  if (!name) {
    showToast('Nama kasir wajib diisi', 'warning');
    if (nameInput) nameInput.focus();
    return;
  }
  if (!/^\d{6}$/.test(pin)) {
    showToast('PIN harus tepat 6 digit angka', 'warning');
    if (pinInput) pinInput.focus();
    return;
  }

  const check = validatePinStrength(pin);
  if (!check.isStrong) {
    showToast(check.message, 'warning', 5000);
    if (pinInput) pinInput.focus();
    return;
  }

  try {
    await addCashierToStore(name, pin);
    syncSaveStoreAuth(state.auth);
    if (nameInput) nameInput.value = '';
    if (pinInput) pinInput.value = '';
    renderCashiersListInModal();
    showToast(`Kasir "${name}" berhasil ditambahkan!`, 'success');
  } catch (err) {
    showToast(err.message, 'danger');
  }
}

/**
 * Buka modal Ubah PIN Kasir
 */
export function openChangeCashierPinModal(cashierId, cashierName) {
  playClick('pop');
  const modal = document.getElementById('changeCashierPinModal');
  if (!modal) return;

  const hiddenId = document.getElementById('changeCashierIdHidden');
  const labelName = document.getElementById('changeCashierNameLabel');
  const avatarText = document.getElementById('changeCashierAvatarText');
  const pinInput = document.getElementById('newCashierPinInput');

  if (hiddenId) hiddenId.value = cashierId;
  if (labelName) labelName.innerText = cashierName || 'Kasir';
  if (avatarText) avatarText.innerText = (cashierName || 'K')[0].toUpperCase();
  if (pinInput) pinInput.value = '';

  modal.classList.remove('hidden');
  setTimeout(() => { if (pinInput) pinInput.focus(); }, 100);
}

/**
 * Tutup modal Ubah PIN Kasir
 */
export function closeChangeCashierPinModal() {
  playClick('pop');
  const modal = document.getElementById('changeCashierPinModal');
  if (modal) modal.classList.add('hidden');
}

/**
 * Handle form submit Ubah PIN Kasir
 */
export async function handleChangeCashierPinSubmit(e) {
  if (e) e.preventDefault();
  const hiddenId = document.getElementById('changeCashierIdHidden');
  const pinInput = document.getElementById('newCashierPinInput');
  const cashierId = hiddenId ? hiddenId.value : null;
  const newPin = pinInput ? pinInput.value.trim() : '';

  if (!cashierId) {
    showToast('Data kasir tidak valid.', 'danger');
    return;
  }

  if (!/^\d{6}$/.test(newPin)) {
    showToast('PIN kasir harus tepat 6 digit angka.', 'warning');
    if (pinInput) pinInput.focus();
    return;
  }

  const check = validatePinStrength(newPin);
  if (!check.isStrong) {
    showToast(check.message, 'warning', 5000);
    if (pinInput) pinInput.focus();
    return;
  }

  try {
    await updateCashierInStore(cashierId, { pin6Digit: newPin });
    syncSaveStoreAuth(state.auth);
    closeChangeCashierPinModal();
    renderCashiersListInModal();
    showToast('PIN staf kasir berhasil diperbarui!', 'success');
  } catch (err) {
    showToast(err.message, 'danger');
  }
}

export const promptChangeCashierPin = openChangeCashierPinModal;

export async function handleDeleteCashier(cashierId, cashierName) {
  playClick('pop');
  const ok = await showConfirmDialog({
    title: 'Hapus Akun Kasir',
    message: `Hapus akun kasir "${cashierName}" dari toko ini?`,
    confirmText: 'Ya, Hapus',
    confirmType: 'danger',
    icon: 'delete'
  });

  if (ok) {
    removeCashierFromStore(cashierId);
    syncSaveStoreAuth(state.auth);
    renderCashiersListInModal();
    showToast(`Kasir "${cashierName}" dihapus`, 'info');
  }
}

// ================= GOOGLE SSO OWNER & MULTI-STORE CLOUD MANAGEMENT =================

export async function handleGoogleSignInOwner() {
  playClick('tap');
  try {
    showToast('Menghubungkan ke Akun Google...', 'info', 2000);
    const user = await loginWithGoogleOwner();
    if (user) {
      if (state.storeId) {
        await linkStoreToOwner(state.storeId, user);
      }
      updateCloudOwnerAccountUI();
      showToast(`Masuk sebagai Owner (${user.displayName || user.email})!`, 'success', 3500);
    }
  } catch (err) {
    console.warn('Google sign-in error:', err);
    let msg = err.message || 'Coba lagi';
    if (msg.includes('blocked') || msg.includes('requests-from-this-android-client-application') || err.code === 'auth/configuration-not-found') {
      msg = 'Tautan Google Cloud opsional ini memerlukan aktivasi API Key Web di Google Cloud. Kasir & PIN 6-Digit tetap berfungsi normal tanpa akun Google.';
    }
    showToast(msg, 'warning', 6000);
  }
}

export async function handleGoogleSignOutOwner() {
  playClick('pop');
  const ok = await showConfirmDialog({
    title: 'Keluar Akun Google',
    message: 'Keluar dari akun Google Pemilik Toko?',
    confirmText: 'Keluar',
    confirmType: 'danger',
    icon: 'logout'
  });
  if (ok) {
    await logoutGoogleOwner();
    updateCloudOwnerAccountUI();
    showToast('Telah keluar dari akun Google', 'info');
  }
}

export async function updateCloudOwnerAccountUI() {
  const user = state.currentUser;
  const container = document.getElementById('googleOwnerAccountContainer');
  const storesListEl = document.getElementById('googleOwnerStoresList');
  if (!container) return;

  if (user) {
    container.innerHTML = `
      <div class="p-3 rounded-2xl bg-emerald-50/70 border border-emerald-200/90 shadow-2xs flex items-center justify-between gap-3">
        <div class="flex items-center gap-2.5 min-w-0">
          <img src="${user.photoURL || 'icon-192.png'}" alt="${escapeHtml(user.displayName)}" class="w-8 h-8 rounded-full object-cover border border-emerald-300 shrink-0" onerror="this.src='icon-192.png'">
          <div class="min-w-0">
            <div class="flex items-center gap-1.5">
              <span class="font-extrabold text-xs text-stone-900 truncate">${escapeHtml(user.displayName || 'Owner')}</span>
              <span class="px-1.5 py-0.2 rounded text-[9.5px] font-extrabold bg-emerald-200 text-emerald-900">Tertaut</span>
            </div>
            <p class="text-[10.5px] text-stone-500 truncate">${escapeHtml(user.email || '')}</p>
          </div>
        </div>
        <button type="button" onclick="window.KasirApp.handleGoogleSignOutOwner()"
          class="px-2.5 py-1 rounded-lg text-stone-500 hover:text-rose-600 hover:bg-rose-50 text-[11px] font-bold transition shrink-0 cursor-pointer">
          Lepas
        </button>
      </div>
    `;

    // Fetch and display all stores owned by this Google account
    if (storesListEl) {
      storesListEl.innerHTML = `<p class="text-xs text-stone-400 py-2">Memuat daftar cabang UMKM Anda...</p>`;
      const stores = await fetchStoresByOwner(user.uid);
      if (stores.length === 0) {
        storesListEl.innerHTML = `
          <div class="text-center py-3 text-stone-400 text-xs">
            Belum ada cabang lain yang terhubung ke akun ini.
          </div>
        `;
      } else {
        storesListEl.innerHTML = stores.map(s => `
          <div class="flex items-center justify-between p-2.5 rounded-xl bg-stone-50 hover:bg-stone-100 transition border border-stone-200/80">
            <div class="min-w-0">
              <h5 class="font-bold text-xs text-stone-900 truncate">${escapeHtml(s.name || s.id)}</h5>
              <p class="text-[10px] text-stone-400 font-mono">ID: ${s.id}</p>
            </div>
            <button type="button" onclick="window.KasirApp.quickSelectStore('${s.id}')"
              class="px-3 py-1 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-xs transition active:scale-95 cursor-pointer shadow-2xs">
              Buka
            </button>
          </div>
        `).join('');
      }
    }
  } else {
    container.innerHTML = `
      <div class="flex items-center justify-between gap-2.5 p-2.5 rounded-xl bg-white border border-stone-200 shadow-2xs">
        <div class="flex items-center gap-2.5 min-w-0">
          <div class="w-8 h-8 rounded-lg bg-stone-50 border border-stone-200 flex items-center justify-center shrink-0">
            <svg class="w-4 h-4" viewBox="0 0 24 24">
              <path fill="#4285F4" d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17z"/>
              <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.1-6.72-4.93H1.25v3.15C3.26 21.36 7.33 24 12 24z"/>
              <path fill="#FBBC05" d="M5.28 14.27c-.25-.72-.38-1.49-.38-2.27s.13-1.55.38-2.27V6.58H1.25C.45 8.18 0 9.99 0 12s.45 3.82 1.25 5.42l4.03-3.15z"/>
              <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.33 0 3.26 2.64 1.25 6.58l4.03 3.15c.95-2.83 3.6-4.98 6.72-4.98z"/>
            </svg>
          </div>
          <div class="min-w-0">
            <p class="font-bold text-xs text-stone-800 leading-tight">Tautkan Akun Google</p>
            <p class="text-[10.5px] text-stone-400 truncate">Cadangkan kepemilikan multi-toko</p>
          </div>
        </div>
        <button type="button" onclick="window.KasirApp.handleGoogleSignInOwner()"
          class="px-3 py-1.5 rounded-lg bg-stone-900 hover:bg-stone-800 text-white font-extrabold text-xs transition active:scale-95 cursor-pointer shrink-0 shadow-2xs">
          Tautkan
        </button>
      </div>
    `;
    if (storesListEl) storesListEl.innerHTML = '';
  }
  try { printer.syncHostIdentityOnChange(); } catch (_) {}
}

export async function logoutStore() {
  playClick('pop');
  if (state.userRole === 'cashier') {
    showToast('Akses dibatasi. Beralih ke Mode Owner untuk keluar dari toko.', 'warning');
    return;
  }
  closeCloudModal();
  const storeName = state.storeProfile?.name || state.storeId || 'Toko';
  const ok = await showConfirmDialog({
    title: 'Keluar dari Toko',
    message: `Keluar dari toko "${storeName}"? Sesi kasir di perangkat ini akan ditutup dan Anda bisa memilih atau mendaftarkan toko lain.`,
    confirmText: 'Ya, Keluar Toko',
    confirmType: 'danger',
    icon: 'logout'
  });

  if (ok) {
    try {
      unsubscribeAllListeners();
      if (state.storeId) {
        localStorage.removeItem('auth_store_session_' + state.storeId);
      }
      localStorage.removeItem(GLOBAL_STORAGE_KEYS.ACTIVE_STORE_ID);
      sessionStorage.setItem('is_logged_out_state', '1');
    } catch (err) {}

    state.storeId = null;
    state.isSessionActive = false;
    state.currentCategory = 'all';
    state.activeQueueId = 'q_1';
    state.orderQueues = [{ id: 'q_1', name: 'Pesanan #1', cart: {} }];

    const searchInput = document.getElementById('searchInput');
    if (searchInput) searchInput.value = '';

    window.history.replaceState(null, '', window.location.pathname);
    initState();
    pos.syncCategoryPillsUI();
    pos.renderOrderQueueTabs();
    pos.renderCart();
    pos.renderProducts();
    admin.renderAdminTable();
    report.renderFinancialReport();
    updatePinButtonUI();
    openUniversalLoginModal('login');
    showToast(`Berhasil keluar dari ${storeName}. Silakan pilih atau daftarkan toko.`, 'info');
  }
}

export function forceSyncCloud() {
  forceUploadAllToCloud();
}

// ================= SERVICE WORKER REGISTRATION =================
function registerSW() {
  // Hanya daftarkan Service Worker jika didukung dan berjalan di protokol HTTP/HTTPS (bukan origin aset Android)
  const isAndroidAssetOrigin = window.location.hostname === 'appassets.androidplatform.net' || Boolean(window.AndroidBridge);
  if ('serviceWorker' in navigator && window.location.protocol.startsWith('http') && !isAndroidAssetOrigin) {
    navigator.serviceWorker.register('./sw.js').then(reg => {
      // Selalu cek pembaruan sw.js seketika saat halaman dibuka
      reg.update().catch(() => {});
      if (reg.waiting) {
        reg.waiting.postMessage({ type: 'SKIP_WAITING' });
      }

      // Pantau pembaruan di latar belakang
      reg.addEventListener('updatefound', () => {
        const newWorker = reg.installing;
        if (newWorker) {
          newWorker.addEventListener('statechange', () => {
            if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
              newWorker.postMessage({ type: 'SKIP_WAITING' });
            }
            if (newWorker.state === 'activated') {
              console.log('Aristotle POS: ServiceWorker aktif & siap melayani cache di latar belakang.');
            }
          });
        }
      });
    }).catch(err => {
      console.debug('Aristotle POS: ServiceWorker registration note:', err);
    });
  }
}

// ================= APP INITIALIZATION =================
let isAppInitialized = false;

function updateLoadingProgress(pct, statusText) {
  if (typeof window.updateSplashProgress === 'function') {
    window.updateSplashProgress(pct, statusText);
  }
}

function dismissSplashScreen() {
  const splash = document.getElementById('appSplashScreen');
  if (splash) {
    document.documentElement.classList.remove('fonts-loading');
    setTimeout(() => {
      splash.classList.add('opacity-0', 'pointer-events-none');
      setTimeout(() => {
        try {
          splash.remove();
        } catch (_) {
          splash.style.display = 'none';
        }
      }, 450);
    }, 250);
  }
}

export async function init() {
  // Cegah inisialisasi ganda dalam satu lifecycle halaman
  if (isAppInitialized) {
    console.warn('Aristotle POS: init() sudah berjalan, melewati inisialisasi duplikat.');
    return;
  }
  isAppInitialized = true;
  try {
    // 1. Initial skeleton & state loading (20%)
    updateLoadingProgress(20, 'Menyiapkan basis data & konfigurasi...');
    pos.renderProductSkeletons(8);
    initState();

    // Foto produk: pindah ke IndexedDB (bebaskan localStorage) sebelum render.
    // Dibatasi 1,5 detik agar boot tetap instan bila penyimpanan lambat.
    try {
      const moved = await Promise.race([
        preloadProductPhotos(state.products),
        new Promise(resolve => setTimeout(() => resolve(-1), 1500))
      ]);
      if (moved > 0) saveProducts();
    } catch (_) {}

    // Baca parameter pairing (store, role, hostIp, auth) jika ada di URL (misal dibuka dari scan QR / link WA)
    // Keamanan tautan (Opsi A): param role/auth/token TIDAK PERNAH memberi
    // sesi atau peran. URL dibersihkan (sisakan store+hostIp sebagai
    // petunjuk), selebihnya alur login PIN normal yang berlaku. hostIp
    // murni info routing printer lokal, bukan kredensial.
    const urlParams = new URLSearchParams(window.location.search);
    const hostIpParam = urlParams.get('hostIp');
    try {
      if (urlParams.has('auth') || urlParams.has('role') || urlParams.has('token')) {
        const cleanParams = new URLSearchParams(window.location.search);
        cleanParams.delete('auth');
        cleanParams.delete('role');
        cleanParams.delete('token');
        const qs = cleanParams.toString();
        window.history.replaceState(null, '', window.location.pathname + (qs ? `?${qs}` : ''));
      }
    } catch (_) {}
    if (hostIpParam) {
      localStorage.setItem('aristotle_local_host_ip', hostIpParam);
      if (!state.printerConfig) state.printerConfig = {};
      state.printerConfig.localHostIp = hostIpParam;
    }

    // 2. Render UI katalog, antrean, dan keranjang (45%)
    updateLoadingProgress(45, 'Menyiapkan menu & antrean pesanan...');
    pos.renderOrderQueueTabs();
    pos.renderProducts();
    pos.renderCart();

    // 3. Real Asset Readiness Check (70%) - Tunggu font ikon sistem benar-benar siap
    updateLoadingProgress(70, 'Memuat font aset & ikon sistem...');
    if (document.fonts) {
      try {
        await Promise.race([
          Promise.all([
            document.fonts.load('24px "Material Symbols Rounded"'),
            document.fonts.ready
          ]),
          new Promise(resolve => setTimeout(resolve, 600)) // Maksimal 600ms agar boot instan 0-1 detik
        ]);
      } catch (_) {}
    }
    document.documentElement.classList.remove('fonts-loading');

    // 4. Setup Service Worker for offline PWA & Multi-Device sync (90%)
    updateLoadingProgress(90, 'Menghubungkan layanan sinkronisasi...');
    registerSW();

    // Setup Firebase Realtime Cloud Sync (Smart Smooth Live Update)
    setRemoteUpdateCallback((type) => {
      const viewPos = document.getElementById('viewPos');
      const viewAdmin = document.getElementById('viewAdmin');
      const viewReport = document.getElementById('viewReport');

      if (type === 'products') {
        if (viewPos && !viewPos.classList.contains('hidden')) {
          pos.renderProducts();
          pos.renderCart();
        }
        if (viewAdmin && !viewAdmin.classList.contains('hidden')) {
          admin.renderAdminTable();
        }
      } else if (type === 'transactions' || type === 'expenses') {
        report.renderFinancialReport();
      } else if (type === 'queues') {
        if (viewPos && !viewPos.classList.contains('hidden')) {
          pos.renderOrderQueueTabs();
          pos.renderCart();
          pos.renderProducts();

          // Jika modal bayar sedang terbuka di perangkat ini tapi pesanan sudah dibayar/dikosongkan di perangkat lain:
          const payModal = document.getElementById('paymentModal');
          const currentCart = state.orderQueues.find(q => q.id === state.activeQueueId)?.cart || {};
          if (payModal && !payModal.classList.contains('hidden') && Object.keys(currentCart).length === 0) {
            payment.closePaymentModal();
            showToast('Pesanan ini telah diselesaikan atau dikosongkan dari perangkat lain.', 'info');
          }
        }
      }
    });

    initFirebaseSync();

    // Pulihkan lisensi dari cloud jika ada sesi toko aktif (non-blokir; offline = cache lokal).
    try {
      if (state.storeId && state.isSessionActive && sessionStorage.getItem('is_logged_out_state') !== '1') {
        syncLicenseAfterSession(state.storeId);
      }
    } catch (_) {}

    // 5. Setup Multi-Device Presence & Remote Print Worker Listener (Utama & Sekunder)
    try {
      printer.startDevicePresenceLifecycle();
      printer.updatePrinterUIStatus();
    } catch (e) {
      console.warn('Remote print listener init note:', e);
    }

    // Inisialisasi status Shift Kasir
    try {
      shift.initShift();
    } catch (e) {
      console.warn('Shift init note:', e);
    }

    // Inisialisasi Modul Notifikasi Multi-Device
    try {
      notification.initNotificationModule();
    } catch (e) {
      console.warn('Notification init note:', e);
    }

    // 6. Selesai (100%)
    updateLoadingProgress(100, 'Sistem kasir siap digunakan!');
    await new Promise(r => setTimeout(r, 200));

  } catch (err) {
    console.warn('Init non-critical error:', err);
  } finally {
    // 7. Dismiss Splash Screen smoothly (Guaranteed)
    dismissSplashScreen();
    initHeaderClock();
    applyRoleUIPermissions();

    // Setup global keyboard shortcut untuk kasir & kelola menu: Tekan '/' untuk cari menu, 'Escape' untuk bersihkan
    window.addEventListener('keydown', (e) => {
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const activeTag = document.activeElement ? document.activeElement.tagName.toLowerCase() : '';
        if (activeTag !== 'input' && activeTag !== 'textarea') {
          const searchInput = document.getElementById('searchInput');
          const adminSearch = document.getElementById('adminProductSearch');
          const posView = document.getElementById('viewPos');
          const adminView = document.getElementById('viewAdmin');

          if (adminView && !adminView.classList.contains('hidden') && adminSearch) {
            e.preventDefault();
            adminSearch.focus();
            adminSearch.select();
          } else if (posView && !posView.classList.contains('hidden') && searchInput) {
            e.preventDefault();
            searchInput.focus();
            searchInput.select();
          }
        }
      } else if (e.key === 'Escape') {
        const confirmModal = document.getElementById('customConfirmModal');
        if (confirmModal && !confirmModal.classList.contains('hidden')) return;
        const noteModal = document.getElementById('itemNoteModal');
        const qtyModal = document.getElementById('qtyEditModal');
        const renameQModal = document.getElementById('renameQueueModal');
        const printerModal = document.getElementById('printerConfigModal');
        const discModal = document.getElementById('discountSelectionModal');
        const payModal = document.getElementById('paymentModal');
        const searchInput = document.getElementById('searchInput');
        const adminSearch = document.getElementById('adminProductSearch');
        if (noteModal && !noteModal.classList.contains('hidden')) {
          pos.closeItemNoteModal();
        } else if (qtyModal && !qtyModal.classList.contains('hidden')) {
          pos.closeQtyEditor();
        } else if (renameQModal && !renameQModal.classList.contains('hidden')) {
          pos.closeRenameQueueModal();
        } else if (discModal && !discModal.classList.contains('hidden')) {
          payment.closeDiscountModal();
        } else if (payModal && !payModal.classList.contains('hidden')) {
          payment.closePaymentModal();
        } else if (printerModal && !printerModal.classList.contains('hidden')) {
          printer.closePrinterConfigModal();
        } else if (document.activeElement === searchInput) {
          clearSearch();
          searchInput.blur();
        } else if (document.activeElement === adminSearch) {
          window.KasirApp.clearAdminSearch?.();
          adminSearch.blur();
        }
      }
    });

    // Auto-reposition report segmented toggle slider on screen resize
    window.addEventListener('resize', () => {
      const viewReport = document.getElementById('viewReport');
      if (viewReport && !viewReport.classList.contains('hidden')) {
        report.updateReportToggleUI();
      }
    });

    // Inisialisasi Universal Material Design 3 Custom Selects
    initAllCustomSelects();
  }

  // 6. Cek Route Super Admin via URL Parameter (?view=superadmin atau ?admin=super atau ?superadmin=1 atau #superadmin)
  try {
    const params = new URLSearchParams(window.location.search);
    const isSuperAdminRoute = params.get('view') === 'superadmin' || 
                              params.get('admin') === 'super' || 
                              params.get('superadmin') === '1' ||
                              window.location.hash === '#superadmin';

    if (isSuperAdminRoute) {
      switchView('superadmin');
      showToast('Masuk ke Super Admin Monitoring Hub', 'info', 3000);
      return;
    }
  } catch (e) {}

  // If no store is active or logged out -> Auto open store selector
  if (!state.storeId || sessionStorage.getItem('is_logged_out_state') === '1') {
    setTimeout(() => {
      const saved = getSavedStoresList();
      // Jika belum ada toko sama sekali di HP ini, langsung sodorkan tab Pendaftaran Toko Baru
      if (saved.length === 0) {
        openUniversalLoginModal('register');
      } else {
        openUniversalLoginModal('login');
      }
      
      // Jika tautan mengandung ?store=... (termasuk ex-tautan pairing),
      // otomatis isikan nama toko & fokuskan kolom PIN. Tautan TIDAK PERNAH
      // memberi sesi — masuk tetap wajib PIN.
      try {
        const params = new URLSearchParams(window.location.search);
        const storeParam = params.get('store');
        if (storeParam && storeParam.trim()) {
          const sanitized = storeParam.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
          const storeInput = document.getElementById('loginStoreIdInput');
          const pinInput = document.getElementById('loginPinInput');
          if (storeInput) storeInput.value = sanitized;
          checkLoginStoreHostStatus(sanitized);
          if (pinInput) {
            pinInput.value = '';
            pinInput.focus();
          }
          showToast(`Masukkan PIN 6 digit untuk membuka kasir [${sanitized.replace(/_/g, ' ').toUpperCase()}]`, 'info', 4000);
          return;
        }
      } catch (e) {}

      if (sessionStorage.getItem('is_logged_out_state') === '1') {
        showToast('Sesi kasir ditutup. Silakan pilih atau daftarkan toko.', 'info');
      }
    }, 400);
  } else {
    // Kembali ke halaman terakhir di tab ini (bukan utama).
    // Dilewati bila peran/PIN tidak mengizinkan — agar boot tidak
    // memicu modal PIN atau halaman terlarang.
    try {
      const lastView = sessionStorage.getItem('aristotle_last_view');
      const restorable = lastView === 'admin' || lastView === 'report';
      const allowed = state.userRole !== 'cashier'
        && !(state.auth?.requirePinForAdmin && !state.isUnlockedOwner);
      if (restorable && allowed) {
        setTimeout(() => { try { switchView(lastView); } catch (_) {} }, 450);
      }
    } catch (_) {}
    // Welcome Toast Notification
    setTimeout(() => {
      showToast(`Kasir [${state.storeProfile?.name || 'Toko'}] siap melayani`, 'success', 2500);
    }, 700);
    // Jika perangkat ini belum pernah memilih peran Kasir Utama vs Kasir Sekunder untuk toko ini,
    // tanyakan sejak awal agar 2-3 perangkat tidak sama-sama mengaku Kasir Utama.
    if (!printer.hasConfirmedDeviceRole(state.storeId)) {
      setTimeout(() => {
        try { printer.openDeviceRolePickerModal({ required: false, autoBoot: true }); } catch (_) {}
      }, 900);
    }
  }

  // Cek Pembaruan Aplikasi Otomatis di Latar Belakang (2.5 detik setelah aplikasi terbuka)
  setTimeout(() => {
    updater.checkForAppUpdates(false);
  }, 2500);

  // Inisialisasi Material Design 3 Radial Ink Ripple & State Layer Touch System
  initM3RippleSystem();

  // Inisialisasi Aristotle POS Modern Custom Floating Tooltip
  initCustomTooltip();

  // Inisialisasi gestur Swipe Down to Refresh (Pull-to-Refresh)
  initPullToRefresh();

  // Inisialisasi Dismiss Modal saat Area Blur / Backdrop Diklik & Back Button Handler
  initModalBackdropDismiss();
}

/**
 * Inisialisasi gestur Swipe Down to Refresh (Pull-to-Refresh)
 */
function initPullToRefresh() {
  const indicator = document.getElementById('pullToRefreshIndicator');
  const icon = document.getElementById('pullToRefreshIcon');
  if (!indicator || !icon) return;

  let startY = 0;
  let isPulling = false;
  let pullDistance = 0;
  const THRESHOLD = 80;

  // Geseran yang dimulai di dalam daftar yang bisa scroll sendiri (riwayat,
  // keranjang, drawer) BUKAN permintaan refresh — window.scrollY tetap 0 saat
  // list itu digeser, sehingga dulu selalu salah dikira tarik-refresh.
  function startedInsideScroller(target) {
    let el = (target instanceof Element) ? target : null;
    for (let i = 0; el && i < 6; i++) {
      try {
        if (el.scrollHeight > el.clientHeight + 8) {
          const oy = getComputedStyle(el).overflowY;
          if (oy === 'auto' || oy === 'scroll') return true;
        }
      } catch (_) {}
      el = el.parentElement;
    }
    return false;
  }

  window.addEventListener('touchstart', (e) => {
    // Arbitrasi gestur standar POS: susun-ulang tab antrian yang sedang
    // berjalan memiliki aliran gestur — pull-to-refresh wajib yield.
    if (pos.isQueueTabReordering()) return;
    if (window.scrollY <= 0 && e.touches.length === 1) {
      const hasOpenModal = document.querySelector('div[id$="Modal"]:not(.hidden)');
      if (!hasOpenModal && !startedInsideScroller(e.target)) {
        startY = e.touches[0].clientY;
        isPulling = true;
        pullDistance = 0;
      }
    }
  }, { passive: true });

  window.addEventListener('touchmove', (e) => {
    if (!isPulling) return;
    // Mode susun dimulai di tengah tarikan: batalkan indikasi refresh.
    if (pos.isQueueTabReordering()) {
      isPulling = false;
      pullDistance = 0;
      indicator.style.transform = '';
      indicator.style.opacity = '0';
      return;
    }
    const diff = e.touches[0].clientY - startY;

    if (diff > 0 && window.scrollY <= 0) {
      pullDistance = Math.min(100, diff * 0.45);
      indicator.style.transform = `translate(-50%, ${pullDistance}px) scale(${Math.min(1, 0.8 + pullDistance / 150)})`;
      indicator.style.opacity = String(Math.min(1, pullDistance / 35));
      icon.style.transform = `rotate(${diff * 3}deg)`;
    } else {
      isPulling = false;
      indicator.style.transform = '';
      indicator.style.opacity = '0';
    }
  }, { passive: true });

  window.addEventListener('touchend', () => {
    if (!isPulling) return;
    isPulling = false;

    // touchend bisa tiba tepat sesudah drop (pointerup lebih dulu):
    // abaikan refresh bila susun-ulang aktif / baru selesai <600ms.
    if (pos.isQueueTabReordering() || Date.now() - pos.lastQueueTabReorderEnd() < 600) {
      indicator.style.transform = '';
      indicator.style.opacity = '0';
      icon.style.transform = '';
      return;
    }

    if (pullDistance >= THRESHOLD) {
      indicator.style.transform = 'translate(-50%, 80px) scale(1)';
      indicator.style.opacity = '1';
      icon.classList.add('animate-spin');
      if (navigator.vibrate) navigator.vibrate(25);
      setTimeout(() => {
        window.location.reload();
      }, 350);
    } else {
      indicator.style.transform = '';
      indicator.style.opacity = '0';
      icon.style.transform = '';
    }
  }, { passive: true });
}

let brandSecretTapCount = 0;
let brandSecretTapResetTimer = null;

/**
 * Handle klik pada avatar brand / toko di Navigation Rail & Mobile Header.
 * - Klik normal (1x): Buka modal profil toko & cloud sync secara INSTAN (0ms delay).
 * - Multi-Tap Gesture (3x cepat dalam 1 detik): Buka otentikasi Super Admin.
 */
export function handleBrandLogoClick(e) {
  if (e && e.stopPropagation) e.stopPropagation();
  brandSecretTapCount++;

  // Bersihkan timer reset tap rahasia
  if (brandSecretTapResetTimer) {
    clearTimeout(brandSecretTapResetTimer);
  }
  brandSecretTapResetTimer = setTimeout(() => {
    brandSecretTapCount = 0;
  }, 1000);

  // Jika di-tap 3x cepat (dalam 1 detik): buka Super Admin
  if (brandSecretTapCount >= 3) {
    brandSecretTapCount = 0;
    if (brandSecretTapResetTimer) clearTimeout(brandSecretTapResetTimer);
    if (state.userRole === 'cashier') {
      showToast('Akses Super Admin dibatasi pada mode kasir.', 'warning');
      return;
    }
    playClick('pop');
    closeCloudModal();
    showToast('Membuka Autentikasi Super Admin...', 'info', 2000);
    openSuperAdmin();
    return;
  }

  // Buka modal profil toko SECARA INSTAN (0ms delay!)
  openCloudModal();
}

/**
 * Toggle Mode Layar Penuh (Kiosk POS) untuk Tablet & Desktop
 */
export function toggleFullscreen() {
  playClick('tap');
  if (!document.fullscreenElement) {
    if (document.documentElement.requestFullscreen) {
      document.documentElement.requestFullscreen().catch(() => {});
    }
  } else {
    if (document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
  }
}

// Fullscreen listener for icon updates
if (typeof document !== 'undefined') {
  document.addEventListener('fullscreenchange', () => {
    const icon = document.getElementById('headerFullscreenIcon');
    if (icon) {
      icon.textContent = document.fullscreenElement ? 'fullscreen_exit' : 'fullscreen';
    }
  });
}

/**
 * Inisialisasi Jam & Tanggal Realtime di Header Tablet/Desktop
 */
export function initHeaderClock() {
  const dateEl = document.getElementById('liveHeaderDate');
  const clockEl = document.getElementById('liveHeaderClock');
  if (!dateEl || !clockEl) return;

  function update() {
    const now = new Date();
    const days = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
    
    dateEl.textContent = `${days[now.getDay()]}, ${now.getDate()} ${months[now.getMonth()]}`;
    const hours = String(now.getHours()).padStart(2, '0');
    const mins = String(now.getMinutes()).padStart(2, '0');
    clockEl.textContent = `${hours}:${mins}`;
  }

  update();
  setInterval(update, 1000);
}

export function openSuperAdmin() {
  playClick('pop');
  if (state.userRole === 'cashier') {
    showToast('Akses dibatasi. Beralih ke Mode Owner terlebih dahulu.', 'warning');
    return;
  }
  if (!superadmin.isSuperAdminAuthenticated()) {
    superadmin.openSuperAdminAuthModal();
  } else {
    switchView('superadmin');
  }
}

export function impersonateStore(storeId) {
  quickSelectStore(storeId);
  switchView('pos');
  showToast(`Beralih ke kasir [${state.storeProfile?.name || storeId}]`, 'success');
}

export function openReleaseNotesModal() {
  playClick('pop');
  const modal = document.getElementById('releaseNotesModal');
  if (modal) modal.classList.remove('hidden');
}

export function closeReleaseNotesModal() {
  playClick('pop');
  const modal = document.getElementById('releaseNotesModal');
  if (modal) modal.classList.add('hidden');
}

// ================= MODAL BACKDROP DISMISS & ANDROID BACK BUTTON HANDLER =================

/**
 * Peta fungsi penutup resmi untuk masing-masing modal aplikasi
 */
const MODAL_CLOSE_DISPATCHER = {
  'paymentModal': () => payment.closePaymentModal(),
  'discountSelectionModal': () => payment.closeDiscountModal(),
  'receiptModal': () => payment.closeReceiptModal(),
  'itemNoteModal': () => pos.closeItemNoteModal(),
  'qtyEditModal': () => pos.closeQtyEditor(),
  'renameQueueModal': () => pos.closeRenameQueueModal(),
  'mobileCartDrawer': () => pos.toggleMobileCartDrawer(false),
  'startShiftModal': () => shift.closeStartShiftModal(),
  'closeShiftModal': () => shift.closeCloseShiftModal(),
  'productModal': () => admin.closeProductModal(),
  'bulkImportModal': () => admin.closeBulkImportModal(),
  'qrisConfigModal': () => admin.closeQrisModal(),
  'expenseModal': () => report.closeExpenseModal(),
  'm3CalOverlay': () => report.closeM3Cal(),
  'insightModal': () => report.closeInsightModal(),
  'printerConfigModal': () => printer.closePrinterConfigModal(),
  'deviceRolePickerModal': () => printer.closeDeviceRolePickerModal(),
  'renamePrinterModal': () => printer.closeRenamePrinterModal(),
  'setupWizardModal': () => setupWizard.closeSetupWizardModal(),
  'bluetoothTroubleshootModal': () => printer.closeBluetoothTroubleshootModal(),
  'hostQrPairingModal': () => printer.closeHostQrPairingModal(),
  'qrPairingScannerModal': () => printer.closeQrPairingScannerModal(),
  'cloudModal': () => closeCloudModal(),
  'createStoreModal': () => closeCreateStoreModal(),
  'releaseNotesModal': () => closeReleaseNotesModal(),
  'updateAppModal': () => updater.closeUpdateModal(),
  'pinSecurityModal': () => closePinSecurityModal(),
  'superAdminAuthModal': () => superadmin.closeSuperAdminAuthModal(),
  'superAdminChangePinModal': () => superadmin.closeSuperAdminChangePinModal(),
  'superAdminAddStoreModal': () => superadmin.closeSuperAdminAddStoreModal(),
  'superAdminEditStoreModal': () => superadmin.closeSuperAdminEditStoreModal(),
  'superAdminDeleteStoreModal': () => superadmin.closeSuperAdminDeleteStoreModal(),
  'universalLoginModal': () => closeUniversalLoginModal(),
  'roleSwitchModal': () => closeRoleSwitchModal(),
  'cashierManageModal': () => closeCashierManageModal(),
  'changeOwnerPinModal': () => closeChangeOwnerPinModal(),
  'changeCashierPinModal': () => closeChangeCashierPinModal(),
  'customConfirmModal': () => {
    const cancelBtn = document.getElementById('customConfirmCancelBtn');
    if (cancelBtn) cancelBtn.click();
    else document.getElementById('customConfirmModal')?.classList.add('hidden');
  },
  'deleteAllMenuModal': () => admin.closeDeleteAllModal()
};

/**
 * Tutup elemen modal dengan aman dan jalankan pembersihan resminya
 */
export function dismissModalElement(modal) {
  if (!modal || modal.classList.contains('hidden')) return false;

  // 1. Jangan tutup modal login jika belum ada toko yang aktif
  if (modal.id === 'universalLoginModal' && !state.storeId) {
    return false;
  }

  playClick('pop');

  // 2. Jalankan fungsi penutup resmi dari dispatcher jika ada
  if (modal.id && typeof MODAL_CLOSE_DISPATCHER[modal.id] === 'function') {
    try {
      MODAL_CLOSE_DISPATCHER[modal.id]();
      return true;
    } catch (e) {
      console.warn('Dispatcher close error:', e);
    }
  }

  // 3. Fallback: Cari tombol close dengan onclick
  const closeBtn = modal.querySelector('button[onclick*="close"], button[onclick*="Close"], button[onclick*="toggleMobileCartDrawer"]');
  if (closeBtn) {
    closeBtn.click();
    return true;
  }

  // 4. Fallback: Sembunyikan langsung
  modal.classList.add('hidden');
  return true;
}

/**
 * Handler Tombol Back Android & Web Browser Navigation (Standar Industri UX)
 * 1. Menutup modal paling atas jika ada modal yang sedang terbuka.
 * 2. Mengembalikan ke tab Kasir Utama jika sedang di sub-menu (Menu / Laporan).
 * 3. Mengembalikan false jika sudah di Kasir Utama agar Android memicu "Tekan sekali lagi untuk keluar".
 */
export function handleAppBackPress() {
  // A. Periksa apakah ada modal yang sedang aktif
  const openModals = Array.from(document.querySelectorAll('div[id$="Modal"]:not(.hidden), #mobileCartDrawer:not(.hidden)'));

  if (openModals.length > 0) {
    // Ambil modal paling atas (terakhir di render)
    const topModal = openModals[openModals.length - 1];
    
    // Jangan tutup login modal jika belum ada toko yang login
    if (topModal.id === 'universalLoginModal' && !state.storeId) {
      return false;
    }

    return dismissModalElement(topModal);
  }

  // A2. Tutup bottom sheet detail toko Super Admin jika sedang terbuka
  const saDetailBackdrop = document.getElementById('saDetailBackdrop');
  if (saDetailBackdrop && !saDetailBackdrop.classList.contains('hidden')) {
    superadmin.closeSuperAdminStoreDetail();
    return true;
  }

  // B. Jika tidak ada modal yang terbuka, periksa apakah berada di tab selain Kasir Utama (pos)
  const viewPos = document.getElementById('viewPos');
  const isPosVisible = viewPos && !viewPos.classList.contains('hidden');
  if (!isPosVisible) {
    switchView('pos');
    return true;
  }

  // C. Berada di Kasir Utama tanpa modal aktif:
  // Kembalikan false agar native Android MainActivity menampilkan toast debounce "Tekan sekali lagi untuk keluar"
  return false;
}

/**
 * Inisialisasi Event Listener untuk Dismiss Modal saat Area Blur / Backdrop Diklik
 */
function initModalBackdropDismiss() {
  document.addEventListener('click', (e) => {
    const target = e.target;
    if (!target || !(target instanceof HTMLElement)) return;

    // Cek jika target yang diklik adalah kontainer backdrop modal (fixed inset-0 dengan overlay gelap/blur)
    const isBackdropContainer = target.classList.contains('fixed') && 
                                target.classList.contains('inset-0') && 
                                !target.classList.contains('hidden') &&
                                (target.id.endsWith('Modal') || target.id === 'mobileCartDrawer');

    if (isBackdropContainer) {
      // Modal yang ditandai non-dismissable lewat atribut data-static-backdrop tidak dapat ditutup
      if (target.getAttribute('data-static-backdrop') === 'true') return;

      dismissModalElement(target);
    }
  });

  // Handler Browser History popstate (Khusus PWA / Mobile Web di Chrome Android)
  window.addEventListener('popstate', () => {
    const handled = handleAppBackPress();
    if (handled) {
      // Jaga riwayat history agar tidak keluar dari halaman web
      try {
        window.history.pushState({ appActive: true }, '');
      } catch (_) {}
    }
  });

  try {
    window.history.replaceState({ appActive: true }, '');
  } catch (_) {}
}

// Expose handleAppBackPress ke global window seketika
if (typeof window !== 'undefined') {
  window.handleAppBackPress = handleAppBackPress;
}

// ================= EXPORT GLOBAL NAMESPACE FOR HTML HANDLERS =================
const KasirApp = {
  // App & Multi-Store & Universal Auth
  init,
  switchView,
  openReleaseNotesModal,
  closeReleaseNotesModal,
  openCloudModal,
  closeCloudModal,
  copyStoreShareLink,
  logoutStore,
  quickDemoStore,
  selectStoreForLogin,
  deleteSavedStoreCard,
  openUniversalLoginModal,
  closeUniversalLoginModal,
  closeCreateStoreModal,
  saveNewStoreCreation,
  switchAuthTab,
  renderSavedStoresList,
  handleStoreLoginSubmit,
  handleStoreRegisterSubmit,
  switchRegisterMode,
  openActivateLicenseModal,
  closeActivateLicenseModal,
  handleActivateLicenseSubmit,
  renderInstalledLicenseBox,
  toggleInstalledLicenseVisibility,
  copyInstalledLicenseKey,
  syncLicenseAfterSession,
  openQuotaLimitModal,
  closeQuotaLimitModal,
  updateStoreLicenseUI,
  logoutStoreSession: logoutStore,
  quickSelectStore,
  openPinSecurityModal,
  closePinSecurityModal,
  handlePinSecuritySubmit,
  togglePinProtectionSetting,
  forceSyncCloud,
  showToast,

  // Super Admin Monitoring & Licenses
  openSuperAdmin,
  switchSuperAdminTab: superadmin.switchSuperAdminTab,
  handleGenerateLicenseSubmit: superadmin.handleGenerateLicenseSubmit,
  copyGeneratedLicenseCode: superadmin.copyGeneratedLicenseCode,
  shareGeneratedLicenseViaWA: superadmin.shareGeneratedLicenseViaWA,
  renderSuperAdminLicensesTable: superadmin.renderSuperAdminLicensesTable,
  copySpecificLicenseCode: superadmin.copySpecificLicenseCode,
  shareSpecificLicenseViaWA: superadmin.shareSpecificLicenseViaWA,
  revokeLicenseAction: superadmin.revokeLicenseAction,
  openSuperAdminChangePin: superadmin.openSuperAdminChangePin,
  closeSuperAdminChangePinModal: superadmin.closeSuperAdminChangePinModal,
  handleSuperAdminChangePinSubmit: superadmin.handleSuperAdminChangePinSubmit,
  togglePasskeyVisibility: superadmin.togglePasskeyVisibility,
  impersonateStore,
  openSuperAdminAuthModal: superadmin.openSuperAdminAuthModal,
  closeSuperAdminAuthModal: superadmin.closeSuperAdminAuthModal,
  handleSuperAdminAuthSubmit: superadmin.handleSuperAdminAuthSubmit,
  logoutSuperAdmin: superadmin.logoutSuperAdmin,
  renderSuperAdminDashboard: superadmin.renderSuperAdminDashboard,
  handleSuperAdminSearch: superadmin.handleSuperAdminSearch,
  setSuperAdminStatusFilter: superadmin.setSuperAdminStatusFilter,
  setSuperAdminSort: superadmin.setSuperAdminSort,
  setSuperAdminViewMode: superadmin.setSuperAdminViewMode,
  clearSuperAdminSearch: superadmin.clearSuperAdminSearch,
  openSuperAdminAddStoreModal: superadmin.openSuperAdminAddStoreModal,
  closeSuperAdminAddStoreModal: superadmin.closeSuperAdminAddStoreModal,
  handleSuperAdminStoreNameInput: superadmin.handleSuperAdminStoreNameInput,
  handleSuperAdminAddStoreSubmit: superadmin.handleSuperAdminAddStoreSubmit,
  openSuperAdminEditStoreModal: superadmin.openSuperAdminEditStoreModal,
  closeSuperAdminEditStoreModal: superadmin.closeSuperAdminEditStoreModal,
  handleSuperAdminEditStoreSubmit: superadmin.handleSuperAdminEditStoreSubmit,
  openSuperAdminDeleteStoreModal: superadmin.openSuperAdminDeleteStoreModal,
  closeSuperAdminDeleteStoreModal: superadmin.closeSuperAdminDeleteStoreModal,
  toggleSuperAdminDeleteConfirmCheck: superadmin.toggleSuperAdminDeleteConfirmCheck,
  confirmSuperAdminDeleteStore: superadmin.confirmSuperAdminDeleteStore,
  selectSuperAdminStore: superadmin.selectSuperAdminStore,
  closeSuperAdminStoreDetail: superadmin.closeSuperAdminStoreDetail,
  useStoreForLicense: superadmin.useStoreForLicense,
  copyStoreId: superadmin.copyStoreId,
  shareLicenseRowViaWA: superadmin.shareLicenseRowViaWA,

  // POS & Queue Modals
  renderOrderQueueTabs: pos.renderOrderQueueTabs,
  addNewOrderQueue: pos.addNewOrderQueue,
  switchOrderQueue: pos.switchOrderQueue,
  promptRenameQueue: pos.promptRenameQueue,
  openRenameQueueModal: pos.openRenameQueueModal,
  closeRenameQueueModal: pos.closeRenameQueueModal,
  setPresetQueueName: pos.setPresetQueueName,
  saveQueueRename: pos.saveQueueRename,
  deleteCurrentActiveQueue: pos.deleteCurrentActiveQueue,
  deleteOrderQueue: pos.deleteOrderQueue,
  scrollQueueTabs: pos.scrollQueueTabs,
  handleQueueWheel: pos.handleQueueWheel,
  setCategory: pos.setCategory,
  handleSearchInput,
  clearSearch,
  reportErrorToDiscord: sendTelemetryToDiscord,
  renderProducts: pos.renderProducts,
  updateProductCardDOM: pos.updateProductCardDOM,
  renderProductSkeletons: pos.renderProductSkeletons,
  addToCart: pos.addToCart,
  updateCartQty: pos.updateCartQty,
  openQtyEditor: pos.openQtyEditor,
  closeQtyEditor: pos.closeQtyEditor,
  changeQtyEditorDelta: pos.changeQtyEditorDelta,
  confirmQtyEditor: pos.confirmQtyEditor,
  removeCartLine: pos.removeCartLine,
  confirmClearCart: pos.confirmClearCart,
  renderCart: pos.renderCart,
  toggleMobileCartDrawer: pos.toggleMobileCartDrawer,
  openItemNoteModal: pos.openItemNoteModal,
  closeItemNoteModal: pos.closeItemNoteModal,
  setItemNoteScope: pos.setItemNoteScope,
  appendQuickNote: pos.appendQuickNote,
  clearItemNote: pos.clearItemNote,
  saveItemNote: pos.saveItemNote,
  updateItemNoteLivePrice: pos.updateItemNoteLivePrice,

  // Payment & QRIS
  openPaymentModal: payment.openPaymentModal,
  closePaymentModal: payment.closePaymentModal,
  setPaymentMethod: payment.setPaymentMethod,
  calculateSplitBill: payment.calculateSplitBill,
  resetSplitBill: payment.resetSplitBill,
  selectQuickCash: payment.selectQuickCash,
  handleAccumulateCashToggle: payment.handleAccumulateCashToggle,
  toggleCustomKeypad: payment.toggleCustomKeypad,
  handleManualCashInput: payment.handleManualCashInput,
  addKeypadDigit: payment.addKeypadDigit,
  backspaceKeypad: payment.backspaceKeypad,
  clearManualCash: payment.clearManualCash,
  completeTransaction: payment.completeTransaction,
  showReceipt: payment.showReceipt,
  closeReceiptModal: payment.closeReceiptModal,
  printCurrentReceipt: payment.printCurrentReceipt,
  printCurrentKitchenTicket: payment.printCurrentKitchenTicket,
  kickCurrentDrawer: payment.kickCurrentDrawer,
  toggleQrisPaymentMode: payment.toggleQrisPaymentMode,
  openDiscountModal: payment.openDiscountModal,
  closeDiscountModal: payment.closeDiscountModal,
  applyDiscount: payment.applyDiscount,
  removeDiscount: payment.removeDiscount,
  setDiscountModalType: payment.setDiscountModalType,
  setDiscountReason: payment.setDiscountReason,
  submitCustomDiscount: payment.submitCustomDiscount,
  toggleTaxEnabled: payment.toggleTaxEnabled,
  setTaxPct: payment.setTaxPct,
  setServicePct: payment.setServicePct,
  renderTaxCard: payment.renderTaxCard,
  getActiveDiscount: payment.getActiveDiscount,
  getFinalPayableTotal: payment.getFinalPayableTotal,

  // Shift Management & Rekap Tutup Kasir (Z-Report)
  openStartShiftModal: shift.openStartShiftModal,
  closeStartShiftModal: shift.closeStartShiftModal,
  submitStartShift: shift.submitStartShift,
  setQuickStartCash: shift.setQuickStartCash,
  openCloseShiftModal: shift.openCloseShiftModal,
  closeCloseShiftModal: shift.closeCloseShiftModal,
  handleActualCashInput: shift.handleActualCashInput,
  finalizeCloseShift: shift.finalizeCloseShift,
  printCurrentShiftZReport: shift.printCurrentShiftZReport,
  handleShiftHeaderClick: shift.handleShiftHeaderClick,
  getActiveShift: shift.getActiveShift,
  calculateShiftSummary: shift.calculateShiftSummary,

  // Thermal Printer & Cash Drawer
  printReceipt: printer.printReceipt,
  printKitchenTicket: printer.printKitchenTicket,
  printShiftZReport: printer.printShiftZReport,
  cancelActivePrint: printer.cancelActivePrint,
  kickCashDrawer: printer.kickCashDrawer,
  saveDrawerPulseMode: printer.saveDrawerPulseMode,
  testDrawerPulseSequence: printer.testDrawerPulseSequence,
  checkDrawerLinkStatus: printer.checkDrawerLinkStatus,
  isLocalPrinterReady: printer.isLocalPrinterReady,
  getRuntimeEnvironment: printer.getRuntimeEnvironment,
  getCurrentDeviceIdentitySnapshot: printer.getCurrentDeviceIdentitySnapshot,
  renderActiveHostIdentityUI: printer.renderActiveHostIdentityUI,
  refreshActiveHostIdentity: printer.refreshActiveHostIdentity,
  syncHostIdentityOnChange: printer.syncHostIdentityOnChange,
  pulseHostPresence: printer.pulseHostPresence,
  testPrintReceipt: printer.testPrintReceipt,
  testPrintKitchenTicket: printer.testPrintKitchenTicket,
  connectBluetoothPrinter: printer.connectBluetoothPrinter,
  openNativeBluetoothDevicePickerModal: printer.openNativeBluetoothDevicePickerModal,
  closeNativeBluetoothDevicePickerModal: printer.closeNativeBluetoothDevicePickerModal,
  selectNativeBluetoothPrinter: printer.selectNativeBluetoothPrinter,
  openAddPrinterPicker: printer.openAddPrinterPicker,
  cancelDesktopAddPrinter: printer.cancelDesktopAddPrinter,
  addWindowsUsbPrinter: printer.addWindowsUsbPrinter,
  selectWindowsSpoolPrinter: printer.selectWindowsSpoolPrinter,
  clearWindowsPrinterQueue: printer.clearWindowsPrinterQueue,
  renderPrinterList: printer.renderPrinterList,
  togglePrinterRole: printer.togglePrinterRole,
  togglePrinterEnabled: printer.togglePrinterEnabled,
  toggleAutoPrintSetting: printer.toggleAutoPrintSetting,
  deletePrinterEntry: printer.deletePrinterEntry,
  renamePrinterEntry: printer.renamePrinterEntry,
  openRenamePrinterModal: printer.openRenamePrinterModal,
  openRenameActivePrinterModal: printer.openRenameActivePrinterModal,
  closeRenamePrinterModal: printer.closeRenamePrinterModal,
  fillRenamePrinterPreset: printer.fillRenamePrinterPreset,
  saveRenamedPrinter: printer.saveRenamedPrinter,
  getLivePrinterState: printer.getLivePrinterState,
  syncLivePrinterStatusUI: printer.syncLivePrinterStatusUI,
  recheckLivePrinterStatus: printer.recheckLivePrinterStatus,
  testPrinterEntry: printer.testPrinterEntry,
  probePrinterEntry: printer.probePrinterEntry,
  openDeviceBluetoothSettings: printer.openDeviceBluetoothSettings,
  connectSerialPrinter: printer.connectSerialPrinter,
  connectWebUsbPrinter: printer.connectWebUsbPrinter,
  autoReconnectWebUsb: printer.autoReconnectWebUsb,
  autoReconnectSerial: printer.autoReconnectSerial,
  disconnectSerialPrinter: printer.disconnectSerialPrinter,
  disconnectBluetoothPrinter: printer.disconnectBluetoothPrinter,
  openPrinterConfigModal: printer.openPrinterConfigModal,
  closePrinterConfigModal: printer.closePrinterConfigModal,
  switchPrinterConfigTab: printer.switchPrinterConfigTab,
  probeNetworkPrinter: printer.probeNetworkPrinter,
  openBluetoothTroubleshootModal: printer.openBluetoothTroubleshootModal,
  closeBluetoothTroubleshootModal: printer.closeBluetoothTroubleshootModal,
  openUsbTroubleshootModal: printer.openUsbTroubleshootModal,
  closeUsbTroubleshootModal: printer.closeUsbTroubleshootModal,
  openUsbSilentPrintGuide: printer.openUsbSilentPrintGuide,
  copyKioskPrintingFlag: printer.copyKioskPrintingFlag,
  copyWindowsShortcutSetupCommand: printer.copyWindowsShortcutSetupCommand,
  handlePrinterMethodSelectChange: printer.handlePrinterMethodSelectChange,
  savePrinterSettings: printer.savePrinterSettings,
  updateLiveReceiptPreview: printer.updateLiveReceiptPreview,
  handleLogoUpload: printer.handleLogoUpload,
  removeLogoImage: printer.removeLogoImage,
  updatePrinterUIStatus: printer.updatePrinterUIStatus,
  testCloudRelayPrint: printer.testCloudRelayPrint,
  testLocalLanPing: printer.testLocalLanPing,
  autoDiscoverLocalPrinterHost: printer.autoDiscoverLocalPrinterHost,
  reconnectPrinterHost: printer.reconnectPrinterHost,
  handleLocalHostIpInput: printer.handleLocalHostIpInput,
  setupRemotePrintHostListener: printer.setupRemotePrintHostListener,
  setDevicePrinterRole: printer.setDevicePrinterMode,
  getDevicePrinterMode: printer.getDevicePrinterMode,
  openDeviceRolePickerModal: printer.openDeviceRolePickerModal,
  closeDeviceRolePickerModal: printer.closeDeviceRolePickerModal,
  confirmInitialDeviceRole: printer.confirmInitialDeviceRole,
  transferMainCashierRole: printer.transferMainCashierRole,
  selectLoginDeviceRole,
  checkLoginStoreHostStatus,
  setSelectedPrintTarget: printer.setSelectedPrintTarget,
  getSelectedPrintTarget: printer.getSelectedPrintTarget,
  getStorePrinterTopology: printer.getStorePrinterTopology,
  testSpecificNetworkPrinter: printer.testSpecificNetworkPrinter,
  renderMainPosPrinterStatusStrip: printer.renderMainPosPrinterStatusStrip,
  renderStorePrinterNetworkList: printer.renderStorePrinterNetworkList,
  renderReceiptPrintTargetBar: printer.renderReceiptPrintTargetBar,
  hasAnyPrintableTarget: printer.hasAnyPrintableTarget,
  openHostQrPairingModal: printer.openHostQrPairingModal,
  closeHostQrPairingModal: printer.closeHostQrPairingModal,
  openQrPairingScannerModal: printer.openQrPairingScannerModal,
  closeQrPairingScannerModal: printer.closeQrPairingScannerModal,
  handleQrScanFromFile: printer.handleQrScanFromFile,
  openAndroidPrintSettings: printer.openAndroidPrintSettings,

  // Panduan Setup 1 Kali & Utilitas Teknisi
  openSetupWizardModal: setupWizard.openSetupWizardModal,
  closeSetupWizardModal: setupWizard.closeSetupWizardModal,
  switchSetupWizardTab: setupWizard.switchSetupWizardTab,
  markSetupWizardComplete: setupWizard.markSetupWizardComplete,
  runSetupWizardStepAction: setupWizard.runSetupWizardStepAction,
  exportTechnicianSetupBundle: setupWizard.exportTechnicianSetupBundle,
  handleTechnicianSetupImport: setupWizard.handleTechnicianSetupImport,
  applyTechnicianSetupBundle: setupWizard.applyTechnicianSetupBundle,
  copyTechnicianHandoverSummary: setupWizard.copyTechnicianHandoverSummary,
  getSetupChecklistItems: setupWizard.getSetupChecklistItems,
  syncSetupBannerUI: setupWizard.syncSetupBannerUI,

  // Multi-Device System Notifications
  requestNotificationPermission: notification.requestNotificationPermission,
  showNotificationPermissionModal: notification.showNotificationPermissionModal,
  closeNotificationPermissionModal: notification.closeNotificationPermissionModal,
  updateNotificationUiState: notification.updateNotificationUiState,
  sendSystemNotification: notification.sendSystemNotification,
  updateNotificationSetting: (key, val) => {
    saveNotificationConfig({ [key]: val });
    // User eksplisit menyalakan ulang → hapus tunda agar tawaran izin bisa
    // muncul lagi secara wajar (tetap 1x/sesi & hormat status browser).
    if (key === 'enabled' && val === true) {
      try { notification.clearNotificationPromptSnooze(); } catch (_) {}
    }
    showToast('Pengaturan notifikasi diperbarui.', 'success', 2000);
  },

  // Admin & Backup & QRIS & Menu
  renderAdminTable: admin.renderAdminTable,
  openAddProductModal: admin.openAddProductModal,
  openEditProductModal: admin.openEditProductModal,
  closeProductModal: admin.closeProductModal,
  triggerProductImageUpload: admin.triggerProductImageUpload,
  handleProductImageFile: admin.handleProductImageFile,
  removeProductImage: admin.removeProductImage,
  addNewAddOnRow: admin.addNewAddOnRow,
  saveProduct: admin.saveProduct,
  deleteProduct: admin.deleteProduct,
  deleteSelectedProducts: admin.deleteSelectedProducts,
  openDeleteAllModal: admin.openDeleteAllModal,
  closeDeleteAllModal: admin.closeDeleteAllModal,
  toggleDeleteAllConfirmCheck: admin.toggleDeleteAllConfirmCheck,
  confirmDeleteAllProducts: admin.confirmDeleteAllProducts,
  handleAdminSearch: admin.handleAdminSearch,
  clearAdminSearch: admin.clearAdminSearch,
  setAdminCategoryFilter: admin.setAdminCategoryFilter,
  toggleSelectAdminProduct: admin.toggleSelectAdminProduct,
  toggleSelectAllAdminProducts: admin.toggleSelectAllAdminProducts,
  clearAdminSelection: admin.clearAdminSelection,
  toggleProductAvailability: admin.toggleProductAvailability,
  openQrisModal: admin.openQrisModal,
  closeQrisModal: admin.closeQrisModal,
  handleQrisImageUpload: admin.handleQrisImageUpload,
  saveQrisSettings: admin.saveQrisSettings,
  exportDataBackup: admin.exportDataBackup,
  importDataBackup: admin.importDataBackup,
  renderAuditTrail: admin.renderAuditTrail,

  // Diagnostik 1-Tap (Owner)
  openDiagnosticsModal,
  closeDiagnosticsModal,
  copyDiagnosticsText,
  sendDiagnosticsNow,

  // Bulk Menu Rapid Table & Smart Text Importer
  openBulkImportModal: admin.openBulkImportModal,
  closeBulkImportModal: admin.closeBulkImportModal,
  switchBulkMode: admin.switchBulkMode,
  addBulkRow: admin.addBulkRow,
  removeBulkRow: admin.removeBulkRow,
  clearEmptyBulkRows: admin.clearEmptyBulkRows,
  clearAllBulkRows: admin.clearAllBulkRows,
  updateBulkItem: admin.updateBulkItem,
  convertTextToTable: admin.convertTextToTable,
  loadUserSampleMenu: admin.loadUserSampleMenu,
  handleBulkTextInput: admin.handleBulkTextInput,
  renderBulkTable: admin.renderBulkTable,
  applyBulkMenuImport: admin.applyBulkMenuImport,

  // Report & Bookkeeping
  setReportPeriod: report.setReportPeriod,
  setReportMonth: report.setReportMonth,
  openDatePicker: report.openDatePicker,
  closeM3Cal: report.closeM3Cal,
  applyRangePreset: report.applyRangePreset,
  setInsightRange: report.setInsightRange,
  showDayTip: report.showDayTip,
  moveDayTip: report.moveDayTip,
  hideDayTip: report.hideDayTip,
  switchReportViewMode: report.switchReportViewMode,
  updateReportToggleUI: report.updateReportToggleUI,
  openInsightModal: report.openInsightModal,
  closeInsightModal: report.closeInsightModal,
  showInsightDayDetail: report.showInsightDayDetail,
  renderFinancialReport: report.renderFinancialReport,
  openExpenseModal: report.openExpenseModal,
  closeExpenseModal: report.closeExpenseModal,
  saveExpense: report.saveExpense,
  deleteExpense: report.deleteExpense,
  deleteTransaction: report.deleteTransaction,
  openVoidModal: report.openVoidModal,
  closeVoidModal: report.closeVoidModal,
  setVoidReason: report.setVoidReason,
  submitVoid: report.submitVoid,
  clearTodayData: report.clearTodayData,
  clearAllHistory: report.clearAllHistory,
  clearTransactionHistory: report.clearTransactionHistory,
  loadMoreJournal: report.loadMoreJournal,
  archiveOldTransactions: report.archiveOldTransactions,
  shareReportWhatsApp: report.shareReportWhatsApp,
  exportReportCSV: report.exportReportCSV,
  exportMonthlyCSV: report.exportMonthlyCSV,
  requestAiInsight: report.requestAiInsight,
  reprintTx: report.reprintTx,

  // Interactive Senior-Friendly Guide Tour
  openGuideTour: tour.openGuideTour,
  closeGuideTour: tour.closeGuideTour,
  nextTourStep: tour.nextTourStep,
  prevTourStep: tour.prevTourStep,
  goToTourStep: tour.goToTourStep,

  // In-App Auto-Updater
  checkForAppUpdates: updater.checkForAppUpdates,
  startAppUpdate: updater.startAppUpdate,
  installDownloadedUpdate: updater.installDownloadedUpdate,
  closeUpdateModal: updater.closeUpdateModal,
  onUpdateDownloadProgress: updater.onUpdateDownloadProgress,
  onUpdateDownloadError: updater.onUpdateDownloadError,

  // M3 Navigation Rail & Header Actions
  updateM3NavRailUI: updateM3NavRailUI,
  handleBrandLogoClick: handleBrandLogoClick,
  toggleFullscreen: toggleFullscreen,
  initHeaderClock: initHeaderClock,

  // Android Back & Backdrop Dismiss UX
  handleAppBackPress: handleAppBackPress,
  dismissModalElement: dismissModalElement,

  // Role & Cashier Focus Mode
  applyRoleUIPermissions: applyRoleUIPermissions,
  updateHeaderRoleBadgeUI: updateHeaderRoleBadgeUI,
  openRoleSwitchModal: openRoleSwitchModal,
  closeRoleSwitchModal: closeRoleSwitchModal,
  handleRoleSwitchSubmit: handleRoleSwitchSubmit,

  // Cashier Management (Admin)
  openCashierManageModal: openCashierManageModal,
  closeCashierManageModal: closeCashierManageModal,
  renderCashiersListInModal: renderCashiersListInModal,
  handleAddCashierSubmit: handleAddCashierSubmit,
  promptChangeCashierPin: promptChangeCashierPin,
  handleDeleteCashier: handleDeleteCashier,
  promptChangeOwnerPin: promptChangeOwnerPin,

  // Change Owner PIN Modal
  openChangeOwnerPinModal: openChangeOwnerPinModal,
  closeChangeOwnerPinModal: closeChangeOwnerPinModal,
  togglePasswordVisibility: togglePasswordVisibility,
  evaluateNewOwnerPinStrength: evaluateNewOwnerPinStrength,
  checkOwnerPinMatch: checkOwnerPinMatch,
  handleChangeOwnerPinSubmit: handleChangeOwnerPinSubmit,

  // Change Cashier PIN Modal
  openChangeCashierPinModal: openChangeCashierPinModal,
  closeChangeCashierPinModal: closeChangeCashierPinModal,
  handleChangeCashierPinSubmit: handleChangeCashierPinSubmit,

  // Google SSO & Multi-Store Owner Management
  handleGoogleSignInOwner: handleGoogleSignInOwner,
  handleGoogleSignOutOwner: handleGoogleSignOutOwner,
  updateCloudOwnerAccountUI: updateCloudOwnerAccountUI,

  // Universal Material Design 3 Custom Select
  initAllCustomSelects: initAllCustomSelects,
  enhanceSelectElement: enhanceSelectElement,
  syncCustomSelect: syncCustomSelect,
  closeAllCustomSelects: closeAllCustomSelects,

  // Modern Custom Floating Tooltip
  showTooltip: showTooltip,
  hideTooltip: hideTooltip
};

// Expose to window for inline onclick HTML handlers
window.KasirApp = KasirApp;
window.openPrinterConfigModal = printer.openPrinterConfigModal;
window.closePrinterConfigModal = printer.closePrinterConfigModal;

// Auto-bind window shortcuts for standard HTML event handlers
Object.keys(KasirApp).forEach(key => {
  if (typeof window[key] === 'undefined') {
    window[key] = KasirApp[key];
  }
});

// Auto-start on DOMContentLoaded
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
