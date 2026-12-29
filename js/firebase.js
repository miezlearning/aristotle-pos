/**
 * Kasir Mami - Real-time Cloud Synchronization with Firebase Firestore
 * Enables seamless multi-device usage (Tablet Kasir & HP Mami)
 */

import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import { 
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  collection, 
  doc, 
  getDoc,
  setDoc, 
  deleteDoc, 
  getDocs, 
  onSnapshot, 
  writeBatch,
  query,
  where,
  limit,
  orderBy,
  runTransaction,
  serverTimestamp
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';
import { 
  getAuth, 
  GoogleAuthProvider, 
  signInWithPopup, 
  signOut as fbSignOut, 
  onAuthStateChanged 
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';

import { DEFAULT_PRODUCTS, getStorageKeys, MASTER_DEV_HASH, DEFAULT_PRINTER_CONFIG } from './config.js';
import { state, currentStorageKeys, updateUIStoreBranding, getSavedStoresList, removeStoreFromDevice, registerStoreOnDevice, PIN_SECURITY_CONFIG } from './state.js';
import { showToast, hashSha256 } from './utils.js';
import { getStoreLicenseStatus, setStoreLicenseLocal, getOrCreateDeviceFingerprint, resolveLicenseExpiry, TRIAL_TIER } from './modules/license.js';
import { putProductPhoto, getCachedPhoto } from './modules/photos.js';

// Konfigurasi dimuat DINAMIS: file absen (artefak basi / inject gagal) = mode
// offline, BUKAN mati total. Static import yang gagal membunuh seluruh graf modul
// (KasirApp undefined, semua tombol error) — itu yang terjadi di live v1.2.97.
let firebaseConfig = null;
try {
  const cfgMod = await import('./firebase-config.js');
  firebaseConfig = (cfgMod && cfgMod.firebaseConfig) || null;
  if (!firebaseConfig || !firebaseConfig.apiKey) firebaseConfig = null;
} catch (_) {
  firebaseConfig = null;
}
export { firebaseConfig };

// Store Identification getter
export function getStoreId() {
  return state.storeId || null;
}

export function unsubscribeAllListeners() {
  listenersUnsubscribe.forEach(unsub => {
    try { if (typeof unsub === 'function') unsub(); } catch (e) {}
  });
  listenersUnsubscribe = [];
}

// Internal Firebase & Firestore instance
let app = null;
let db = null;
let auth = null;
let isInitialized = false;
let isSyncing = false;
let syncStatus = 'connecting'; // 'connecting', 'online', 'offline', 'error'
let listenersUnsubscribe = [];

// Callback for UI updates on remote changes
let onRemoteUpdateCallback = null;
let onRemotePrintJobListener = null;

export function setRemoteUpdateCallback(cb) {
  onRemoteUpdateCallback = cb;
}

export function registerRemotePrintListener(fn) {
  onRemotePrintJobListener = fn;
}

/**
 * Update the UI Cloud Sync indicator
 */
export function updateSyncStatusUI(status, message) {
  syncStatus = status;
  const dotEl = document.getElementById('cloudStatusDot');
  const textEl = document.getElementById('cloudStatusText');
  const modalStatusEl = document.getElementById('cloudModalStatusText');

  const statusMap = {
    online: {
      dot: 'bg-emerald-500',
      pulse: true,
      text: 'Cloud Sinkron',
      color: 'text-emerald-700'
    },
    syncing: {
      dot: 'bg-emerald-600',
      pulse: true,
      text: 'Menyinkronkan...',
      color: 'text-emerald-800'
    },
    offline: {
      dot: 'bg-stone-400',
      pulse: false,
      text: 'Mode Offline',
      color: 'text-stone-600'
    },
    error: {
      dot: 'bg-rose-500',
      pulse: false,
      text: 'Koneksi Gangguan',
      color: 'text-rose-700'
    }
  };

  const current = statusMap[status] || statusMap.offline;

  if (dotEl) {
    dotEl.className = `w-2 h-2 rounded-full ${current.dot} ${current.pulse ? 'animate-pulse' : ''}`;
  }
  const desktopDotEl = document.getElementById('desktopStoreSyncDot');
  if (desktopDotEl) {
    desktopDotEl.className = `w-2 h-2 rounded-full shrink-0 shadow-2xs ${current.dot} ${current.pulse ? 'animate-pulse' : ''}`;
  }
  const mobileDotEl = document.getElementById('mobileStoreSyncDot');
  if (mobileDotEl) {
    mobileDotEl.className = `absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-white shadow-xs ${current.dot} ${current.pulse ? 'animate-pulse' : ''}`;
  }
  if (textEl) {
    textEl.innerText = current.text;
  }
  const modalStatusDot = document.getElementById('cloudModalStatusDot');
  if (modalStatusDot) {
    modalStatusDot.className = `inline-block align-middle w-2 h-2 rounded-full ${current.dot}`;
  }
  if (modalStatusEl) {
    const label = (message || current.text).replace('Online & Terhubung', 'Online').replace('Mode Offline (Lokal)', 'Offline');
    modalStatusEl.innerText = label;
    modalStatusEl.className = `text-xs ${status === 'error' ? 'text-rose-600' : (status === 'online' || status === 'syncing' ? 'text-emerald-700' : 'text-stone-500')}`;
  }
}

/**
 * Initialize Firebase & Firestore Realtime Listeners
 */
export async function initFirebaseSync() {
  if (isInitialized) return;

  try {
    updateSyncStatusUI('syncing', 'Menghubungkan ke Google Firebase...');

    // Initialize Firebase App
    app = initializeApp(firebaseConfig);
    
    try {
      db = initializeFirestore(app, {
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager()
        })
      });
    } catch (cacheErr) {
      db = getFirestore(app);
    }

    try {
      auth = getAuth(app);
      onAuthStateChanged(auth, (user) => {
        state.currentUser = user ? {
          uid: user.uid,
          email: user.email || '',
          displayName: user.displayName || user.email || 'Owner',
          photoURL: user.photoURL || ''
        } : null;
        if (typeof window.KasirApp?.updateCloudOwnerAccountUI === 'function') {
          window.KasirApp.updateCloudOwnerAccountUI();
        }
      });
    } catch (authErr) {
      console.warn('Firebase Auth init note:', authErr.message);
    }

    isInitialized = true;

    // Only subscribe to Firestore if a store is actively selected
    if (state.storeId) {
      updateSyncStatusUI('online', 'Online & Terhubung');
      setupRealtimeListeners();
    } else {
      updateSyncStatusUI('offline', 'Belum Masuk Toko');
    }

    // Listen for online/offline browser events
    window.addEventListener('online', () => {
      if (state.storeId) {
        updateSyncStatusUI('online', 'Online & Terhubung');
      } else {
        updateSyncStatusUI('offline', 'Belum Masuk Toko');
      }
    });

    window.addEventListener('offline', () => {
      updateSyncStatusUI('offline', 'Mode Offline (Lokal)');
    });

  } catch (error) {
    console.error('Failed to initialize Firebase:', error);
    updateSyncStatusUI('offline', 'Mode Offline (Lokal)');
  }
}

/**
 * Setup Realtime Listeners for Products, Transactions, Expenses, Queues, and Store Profile
 */
export function setupRealtimeListeners() {
  if (!db) return;

  const currentStoreId = getStoreId();

  // Clear existing listeners if any
  unsubscribeAllListeners();

  if (!currentStoreId) {
    updateSyncStatusUI('offline', 'Belum Masuk Toko');
    return;
  }

  updateSyncStatusUI('online', 'Online & Terhubung');

  // 1. PRODUCTS LISTENER
  const productsCol = collection(db, 'stores', currentStoreId, 'products');
  const unsubProducts = onSnapshot(productsCol, async (snapshot) => {
    if (snapshot.empty) {
      const savedProds = localStorage.getItem(currentStorageKeys.PRODUCTS);
      // Hanya lakukan seeding jika ini adalah inisialisasi awal toko pertama kali (belum pernah ada key products)
      if (savedProds === null) {
        seedInitialProducts();
      } else {
        // Pengguna sengaja menghapus semua produk atau mengosongkan katalog
        state.products = [];
        localStorage.setItem(currentStorageKeys.PRODUCTS, JSON.stringify([]));
        if (onRemoteUpdateCallback) onRemoteUpdateCallback('products');
      }
    } else {
      const cloudProducts = [];
      const photoJobs = [];
      snapshot.forEach(docSnap => {
        const data = docSnap.data();
        if (data.isDeleted === true || data.name === '[DELETED]') {
          return; // Lewati menu yang ditandai terhapus
        }
        // Byte foto dari cloud dipindah ke IndexedDB (jaga localStorage tetap ramping).
        let image = typeof data.image === 'string' ? data.image : '';
        if (image.startsWith('data:')) {
          photoJobs.push(putProductPhoto(docSnap.id, image));
          image = '';
        }
        cloudProducts.push({ 
          id: docSnap.id, 
          name: data.name || 'Menu',
          price: Number(data.price) || 0,
          category: data.category || 'makanan',
          icon: data.icon || 'lunch_dining',
          image,
          isAvailable: data.isAvailable !== false,
          trackStock: !!data.trackStock,
          stock: data.trackStock ? (data.stock !== undefined && data.stock !== null ? Number(data.stock) : null) : null,
          addOns: Array.isArray(data.addOns) ? data.addOns : [],
          updatedAt: data.updatedAt || new Date().toISOString()
        });
      });
      if (photoJobs.length > 0) {
        try { await Promise.all(photoJobs); } catch (_) {}
      }

      // Update state and localStorage
      state.products = cloudProducts;
      localStorage.setItem(currentStorageKeys.PRODUCTS, JSON.stringify(cloudProducts));

      if (onRemoteUpdateCallback) onRemoteUpdateCallback('products');
    }
  }, (error) => {
    console.error('Products onSnapshot error:', error);
  });
  listenersUnsubscribe.push(unsubProducts);

  // 2. TRANSACTIONS LISTENER
  const txCol = collection(db, 'stores', currentStoreId, 'transactions');
  const unsubTx = onSnapshot(txCol, (snapshot) => {
    const cloudTransactions = [];
    snapshot.forEach(docSnap => {
      cloudTransactions.push({ id: docSnap.id, ...docSnap.data() });
    });

    // Sort newest first
    cloudTransactions.sort((a, b) => new Date(b.date) - new Date(a.date));

    // Tameng anti-clobber: void itu satu arah (hidup → batal, tak bisa kembali).
    // Bila snapshot cloud datang tanpa flag void padahal perangkat ini sudah
    // mem-void (lomba penulisan / offline), pertahankan flag lokal — jangan
    // pernah menghapus jejak audit karena data basi.
    try {
      const localVoid = {};
      (state.transactions || []).forEach(t => {
        if (t && t.voided) localVoid[t.id] = t;
      });
      const ids = Object.keys(localVoid);
      if (ids.length > 0) {
        cloudTransactions.forEach(ct => {
          const lv = localVoid[ct.id];
          if (lv && !ct.voided) {
            ct.voided = true;
            ct.voidReason = lv.voidReason;
            ct.voidReasonLabel = lv.voidReasonLabel;
            ct.voidBy = lv.voidBy;
            ct.voidAt = lv.voidAt;
          }
        });
      }
    } catch (_) {}

    // Update state and localStorage
    state.transactions = cloudTransactions;
    localStorage.setItem(currentStorageKeys.HISTORY, JSON.stringify(cloudTransactions));

    if (onRemoteUpdateCallback) onRemoteUpdateCallback('transactions');
  }, (error) => {
    console.error('Transactions onSnapshot error:', error);
  });
  listenersUnsubscribe.push(unsubTx);

  // 3. EXPENSES LISTENER
  const expCol = collection(db, 'stores', currentStoreId, 'expenses');
  const unsubExp = onSnapshot(expCol, (snapshot) => {
    const cloudExpenses = [];
    snapshot.forEach(docSnap => {
      cloudExpenses.push({ id: docSnap.id, ...docSnap.data() });
    });

    // Sort newest first
    cloudExpenses.sort((a, b) => new Date(b.date) - new Date(a.date));

    // Update state and localStorage
    state.expenses = cloudExpenses;
    localStorage.setItem(currentStorageKeys.EXPENSES, JSON.stringify(cloudExpenses));

    if (onRemoteUpdateCallback) onRemoteUpdateCallback('expenses');
  }, (error) => {
    console.error('Expenses onSnapshot error:', error);
  });
  listenersUnsubscribe.push(unsubExp);

  // 4. ORDER QUEUES LISTENER (Shared Antrian / Meja)
  const queuesDocRef = doc(db, 'stores', currentStoreId, 'data', 'queues');
  const unsubQueues = onSnapshot(queuesDocRef, (docSnap) => {
    if (docSnap.exists()) {
      const data = docSnap.data();
      if (data && Array.isArray(data.list) && data.list.length > 0) {
        state.orderQueues = data.list;
        if (!state.orderQueues.some(q => q.id === state.activeQueueId)) {
          state.activeQueueId = state.orderQueues[0].id;
        }
        localStorage.setItem(currentStorageKeys.QUEUES, JSON.stringify(state.orderQueues));
        if (onRemoteUpdateCallback) onRemoteUpdateCallback('queues');
      }
    }
  }, (error) => {
    console.error('Queues onSnapshot error:', error);
  });
  listenersUnsubscribe.push(unsubQueues);

  // 5. CONFIG (QRIS Payload) LISTENER
  const configDocRef = doc(db, 'stores', currentStoreId, 'data', 'config');
  const unsubConfig = onSnapshot(configDocRef, (docSnap) => {
    if (docSnap.exists()) {
      const data = docSnap.data();
      if (data && data.qrisPayload) {
        state.qrisPayload = data.qrisPayload;
        localStorage.setItem(currentStorageKeys.QRIS, data.qrisPayload);
        if (onRemoteUpdateCallback) onRemoteUpdateCallback('config');
      }
      if (data && data.profile) {
        state.storeProfile = { ...state.storeProfile, ...data.profile };
        localStorage.setItem(currentStorageKeys.PROFILE, JSON.stringify(state.storeProfile));
        updateUIStoreBranding();
      }
      if (data && data.auth) {
        state.auth = { ...state.auth, ...data.auth };
        localStorage.setItem(currentStorageKeys.AUTH, JSON.stringify(state.auth));
      }
      if (data && data.printerConfig) {
        const sharedRemote = stripLocalOnlyPrinterKeys(data.printerConfig);
        state.printerConfig = { ...state.printerConfig, ...sharedRemote };
        localStorage.setItem(currentStorageKeys.PRINTER, JSON.stringify(state.printerConfig));
        if (onRemoteUpdateCallback) onRemoteUpdateCallback('printerConfig');
      }
    }
  }, (error) => {
    console.error('Config onSnapshot error:', error);
  });
  listenersUnsubscribe.push(unsubConfig);

  // 6. AUTO ATTACH REMOTE PRINT HOST LISTENER
  try {
    if (typeof onRemotePrintJobListener === 'function') {
      onRemotePrintJobListener();
    }
    if (typeof window.KasirApp?.setupRemotePrintHostListener === 'function') {
      window.KasirApp.setupRemotePrintHostListener();
    }
    if (typeof window.KasirApp?.updatePrinterUIStatus === 'function') {
      window.KasirApp.updatePrinterUIStatus();
    }
  } catch (e) {
    console.warn('Auto attach print host listener note:', e);
  }
}

export const LOCAL_ONLY_PRINTER_KEYS = [
  'printers',
  'printMethod',
  'bluetoothAddress',
  'bluetoothName',
  'localHostIp',
  'printStats',
  'drawerLastTest',
  'preferredPrintTarget'
];

export function stripLocalOnlyPrinterKeys(cfg) {
  if (!cfg || typeof cfg !== 'object') return {};
  const copy = { ...cfg };
  for (const key of LOCAL_ONLY_PRINTER_KEYS) {
    delete copy[key];
  }
  return copy;
}

export async function syncSavePrinterConfig(printerConfig) {
  if (!db) return;
  try {
    const currentStoreId = getStoreId();
    if (!currentStoreId) return;
    const sharedConfig = stripLocalOnlyPrinterKeys(printerConfig);
    const docRef = doc(db, 'stores', currentStoreId, 'data', 'config');
    await setDoc(docRef, {
      printerConfig: sharedConfig,
      updatedAt: new Date().toISOString()
    }, { merge: true });
    console.log('Shared printer receipt config synced to cloud successfully!');
  } catch (e) {
    console.error('Failed to sync printer config to cloud:', e);
  }
}

/**
 * Simpan konfigurasi pajak & service ke cloud (merge, per toko).
 */
export async function syncSaveTaxConfig(taxConfig) {
  if (!db) return;
  try {
    const currentStoreId = getStoreId();
    const docRef = doc(db, 'stores', currentStoreId, 'data', 'config');
    await setDoc(docRef, {
      taxConfig: taxConfig || null,
      updatedAt: new Date().toISOString()
    }, { merge: true });
  } catch (e) {
    console.error('Failed to sync tax config to cloud:', e);
  }
}

export async function syncSaveQrisPayload(qrisPayload) {  if (!db) return;
  try {
    const currentStoreId = getStoreId();
    const docRef = doc(db, 'stores', currentStoreId, 'data', 'config');
    await setDoc(docRef, {
      qrisPayload,
      profile: state.storeProfile || null,
      auth: state.auth || null,
      updatedAt: new Date().toISOString()
    }, { merge: true });
  } catch (e) {
    console.error('Failed to sync QRIS payload to cloud:', e);
  }
}

export async function syncSaveStoreProfile(profile) {
  if (!db) return;
  try {
    const currentStoreId = getStoreId();
    const docRef = doc(db, 'stores', currentStoreId, 'data', 'config');
    await setDoc(docRef, {
      profile,
      updatedAt: new Date().toISOString()
    }, { merge: true });
  } catch (e) {
    console.error('Failed to sync store profile to cloud:', e);
  }
}

export async function syncSaveStoreAuth(authData) {
  if (!db) return;
  try {
    const currentStoreId = getStoreId();
    const docRef = doc(db, 'stores', currentStoreId, 'data', 'config');
    await setDoc(docRef, {
      auth: authData,
      updatedAt: new Date().toISOString()
    }, { merge: true });
  } catch (e) {
    console.error('Failed to sync store auth to cloud:', e);
  }
}

// ================= MULTI-DEVICE CLOUD PRINT & DRAWER RELAY =================

// Kalibrasi offset jam server Firestore agar sinkronisasi lintas PC/HP kebal terhadap selisih jam lokal.
let serverClockOffsetMs = 0;
let hasCalibratedServerClock = false;
let lastCleanupJobsAt = 0;

export function extractTimestampMs(ts, fallbackMs = 0) {
  if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) return ts;
  if (ts && typeof ts === 'object') {
    if (typeof ts.toMillis === 'function') {
      try {
        const ms = ts.toMillis();
        if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) return ms;
      } catch (_) {}
    }
    if (typeof ts.seconds === 'number' && Number.isFinite(ts.seconds)) {
      const nanos = typeof ts.nanoseconds === 'number' ? ts.nanoseconds : 0;
      const ms = (ts.seconds * 1000) + Math.floor(nanos / 1e6);
      if (ms > 0) return ms;
    }
  }
  const fb = Number(fallbackMs || 0);
  return (Number.isFinite(fb) && fb > 0) ? fb : 0;
}

export function getSyncedNowMs() {
  return Date.now() + serverClockOffsetMs;
}

export function isServerClockCalibrated() {
  return hasCalibratedServerClock;
}

function maybeCalibrateServerClock(serverTs, clientWrittenAtMs) {
  const serverMs = extractTimestampMs(serverTs, 0);
  const writtenMs = Number(clientWrittenAtMs || 0);
  if (serverMs <= 0 || writtenMs <= 0) return;
  if (Math.abs(Date.now() - writtenMs) >= 15000) return;
  const prevOffset = serverClockOffsetMs;
  const wasCalibrated = hasCalibratedServerClock;
  serverClockOffsetMs = serverMs - writtenMs;
  hasCalibratedServerClock = true;
  if (!wasCalibrated || Math.abs(serverClockOffsetMs - prevOffset) > 5000) {
    try {
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(new CustomEvent('aristotle-clock-calibrated', { detail: { offsetMs: serverClockOffsetMs } }));
      }
    } catch (_) {}
  }
}

function stripUndefinedDeep(value) {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value;
  if (Array.isArray(value)) {
    return value.map(item => {
      const cleaned = stripUndefinedDeep(item);
      return cleaned === undefined ? null : cleaned;
    });
  }
  const isPlain = Object.prototype.toString.call(value) === '[object Object]' && value.constructor === Object;
  if (!isPlain) return value;
  const out = {};
  for (const key of Object.keys(value)) {
    const v = value[key];
    if (v === undefined) continue;
    const cleaned = stripUndefinedDeep(v);
    if (cleaned !== undefined) out[key] = cleaned;
  }
  return out;
}

/**
 * Mendapatkan ID unik perangkat kasir (persistent di localStorage)
 */
export function getDeviceId() {
  let id = localStorage.getItem('aristotle_device_id');
  if (!id) {
    id = 'dev_' + Math.random().toString(36).substring(2, 9) + '_' + Date.now().toString(36);
    localStorage.setItem('aristotle_device_id', id);
  }
  return id;
}

/**
 * Mendapatkan label nama perangkat
 */
export function getDeviceName() {
  const customName = localStorage.getItem('aristotle_device_name');
  if (customName) return customName;
  if (window.WindowsBridge) return 'POS Windows Desktop';
  if (window.AndroidBridge) return 'POS Android (APK)';
  let isStandalone = false;
  try {
    isStandalone = Boolean(
      window.matchMedia?.('(display-mode: standalone)')?.matches
      || window.matchMedia?.('(display-mode: window-controls-overlay)')?.matches
      || window.navigator?.standalone === true
    );
  } catch (_) {}
  const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
  if (isStandalone) return isMobile ? 'PWA Mobile' : 'PWA Desktop';
  return isMobile ? 'Browser HP' : 'Browser PC';
}

/**
 * Kirim tugas cetak / buka laci ke antrean Cloud Firestore (Multi-Device Relay)
 */
export async function dispatchRemotePrintJob(jobData) {
  if (!db) throw new Error('Database Firebase belum aktif.');
  const currentStoreId = getStoreId();
  if (!currentStoreId) throw new Error('Belum masuk toko.');

  const syncedNow = getSyncedNowMs();
  const revTs = String(Math.max(0, 9999999999999 - syncedNow)).padStart(13, '0');
  const jobId = `job_0_${revTs}_${Math.random().toString(36).substring(2, 7)}`;
  const docRef = doc(db, 'stores', currentStoreId, 'print_jobs', jobId);

  const { useLegacyPending, ...rawCleanJob } = jobData || {};
  const cleanJob = stripUndefinedDeep(rawCleanJob) || {};
  const payload = {
    id: jobId,
    ...cleanJob,
    targetDeviceId: cleanJob.targetDeviceId || '',
    targetLabel: cleanJob.targetLabel || '',
    targetTier: cleanJob.targetTier || (cleanJob.targetDeviceId ? 'device' : 'primary'),
    ttlMs: Number(cleanJob.ttlMs) || 90000,
    status: useLegacyPending ? 'pending' : 'queued',
    createdAtMs: syncedNow,
    createdAt: new Date(syncedNow).toISOString(),
    serverCreatedAt: serverTimestamp(),
    createdBy: getDeviceId(),
    createdByName: getDeviceName()
  };

  await setDoc(docRef, payload);
  return jobId;
}

/**
 * Klaim tugas cetak secara atomik (mencegah cetak ganda saat banyak perangkat aktif).
 */
export async function claimRemotePrintJob(jobId) {
  if (!db || !jobId) return { claimed: false, reason: 'no_db' };
  const currentStoreId = getStoreId();
  if (!currentStoreId) return { claimed: false, reason: 'no_store' };

  const myId = getDeviceId();
  const myName = getDeviceName();
  const docRef = doc(db, 'stores', currentStoreId, 'print_jobs', jobId);

  try {
    return await runTransaction(db, async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists()) return { claimed: false, reason: 'missing' };
      const data = snap.data() || {};
      if (data.status !== 'pending' && data.status !== 'queued') {
        return { claimed: false, reason: 'already_' + (data.status || 'taken'), claimedBy: data.claimedBy };
      }
      if (data.targetDeviceId && data.targetDeviceId !== myId) {
        return { claimed: false, reason: 'wrong_target' };
      }
      const serverCreatedMs = extractTimestampMs(data.serverCreatedAt, 0);
      const fallbackCreatedMs = Number(data.createdAtMs || (data.createdAt ? new Date(data.createdAt).getTime() : 0));
      const ttlMs = Number(data.ttlMs || 90000);
      const isExpired = (
        (serverCreatedMs > 0 && hasCalibratedServerClock && (getSyncedNowMs() - serverCreatedMs > ttlMs))
        || (!serverCreatedMs && fallbackCreatedMs > 0 && (Date.now() - fallbackCreatedMs > ttlMs) && Math.abs(Date.now() - fallbackCreatedMs) < 12 * 3600 * 1000)
      );
      if (isExpired) {
        tx.set(docRef, {
          status: 'cancelled',
          error: 'Tugas cetak kedaluwarsa.',
          updatedAt: new Date(getSyncedNowMs()).toISOString(),
          serverUpdatedAt: serverTimestamp()
        }, { merge: true });
        return { claimed: false, reason: 'expired' };
      }
      tx.set(docRef, {
        status: 'processing',
        claimedBy: myId,
        claimedByName: myName,
        claimedAt: new Date(getSyncedNowMs()).toISOString(),
        updatedAt: new Date(getSyncedNowMs()).toISOString(),
        serverUpdatedAt: serverTimestamp()
      }, { merge: true });
      return { claimed: true, job: data };
    });
  } catch (err) {
    console.warn('claimRemotePrintJob error:', err);
    return { claimed: false, reason: 'tx_error', error: err?.message || '' };
  }
}

/**
 * Batalkan tugas cetak bila masih pending agar host yang baru bangun tidak mencetak struk lama.
 */
export async function cancelRemotePrintJob(jobId, reason = 'Dibatalkan pengirim.') {
  if (!db || !jobId) return false;
  const currentStoreId = getStoreId();
  if (!currentStoreId) return false;

  const docRef = doc(db, 'stores', currentStoreId, 'print_jobs', jobId);
  try {
    return await runTransaction(db, async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists()) return false;
      const data = snap.data() || {};
      if (data.status !== 'pending' && data.status !== 'queued') return false;
      tx.set(docRef, {
        status: 'cancelled',
        error: reason,
        updatedAt: new Date().toISOString()
      }, { merge: true });
      return true;
    });
  } catch (err) {
    console.warn('cancelRemotePrintJob error:', err);
    return false;
  }
}

/**
 * Pasang listener tugas cetak untuk perangkat yang memiliki printer fisik aktif (Utama maupun Sekunder)
 */
export function listenToRemotePrintJobs(onJobReceived) {
  if (!db) return () => {};
  const currentStoreId = getStoreId();
  if (!currentStoreId) return () => {};

  const jobsCol = collection(db, 'stores', currentStoreId, 'print_jobs');
  const q = query(jobsCol, where('status', 'in', ['queued', 'pending']), limit(50));

  if (Date.now() - lastCleanupJobsAt > 120000) {
    lastCleanupJobsAt = Date.now();
    cleanupOldPrintJobs(currentStoreId).catch(() => {});
  }

  let initialSnapshotDone = false;
  const unsubscribe = onSnapshot(q, (snapshot) => {
    const isInitial = !initialSnapshotDone;
    snapshot.docChanges().forEach((change) => {
      if (change.type === 'added' || change.type === 'modified') {
        const job = change.doc.data();
        if (job && (job.status === 'queued' || job.status === 'pending')) {
          onJobReceived(job, { isInitialSnapshot: isInitial });
        }
      }
    });
    initialSnapshotDone = true;
  }, (err) => {
    console.warn('listenToRemotePrintJobs error:', err);
  });

  return unsubscribe;
}

/**
 * Update status tugas cetak di Cloud (processing / completed / failed)
 */
export async function updateRemotePrintJobStatus(jobId, status, extra = {}) {
  if (!db) return;
  const currentStoreId = getStoreId();
  if (!currentStoreId) return;

  try {
    const docRef = doc(db, 'stores', currentStoreId, 'print_jobs', jobId);
    await setDoc(docRef, {
      status,
      completedBy: getDeviceId(),
      completedByName: getDeviceName(),
      updatedAt: new Date().toISOString(),
      ...extra
    }, { merge: true });

    // Auto cleanup berkala untuk menjaga database Firestore tetap ringan
    if (status === 'completed' && Math.random() < 0.25) {
      cleanupOldPrintJobs(currentStoreId).catch(() => {});
    }
  } catch (e) {
    console.warn('updateRemotePrintJobStatus error:', e);
  }
}

/**
 * Menunggu konfirmasi bahwa tugas cetak telah diselesaikan oleh printer tujuan
 */
export function waitForRemotePrintJob(jobId, timeoutMs = 15000, onProgress = null) {
  return new Promise((resolve, reject) => {
    if (!db) return reject(new Error('Koneksi Cloud Firebase belum terhubung.'));
    const currentStoreId = getStoreId();
    if (!currentStoreId) return reject(new Error('Belum masuk toko.'));

    const docRef = doc(db, 'stores', currentStoreId, 'print_jobs', jobId);
    let timer = null;
    let settled = false;
    let claimedNotified = false;

    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { unsub(); } catch (_) {}
      fn(arg);
    };

    const armTimeout = (ms) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        cancelRemotePrintJob(jobId, 'Waktu tunggu pengirim habis.').catch(() => {});
        finish(reject, new Error('Waktu tunggu habis. Pastikan perangkat printer tujuan aktif dan terhubung ke internet.'));
      }, ms);
    };

    const unsub = onSnapshot(docRef, (snap) => {
      if (snap.exists()) {
        const data = snap.data();
        if (data.status === 'processing' && !claimedNotified) {
          claimedNotified = true;
          if (typeof onProgress === 'function') {
            try { onProgress(data); } catch (_) {}
          }
          // Beri waktu tambahan setelah job benar-benar diklaim (misal BT cold handshake)
          armTimeout(Math.max(timeoutMs, 18000));
        } else if (data.status === 'completed') {
          finish(resolve, data);
        } else if (data.status === 'failed') {
          finish(reject, new Error(data.error || 'Gagal dicetak di printer tujuan.'));
        } else if (data.status === 'cancelled') {
          finish(reject, new Error(data.error || 'Tugas cetak dibatalkan.'));
        }
      }
    }, (err) => {
      finish(reject, err);
    });

    armTimeout(timeoutMs);
  });
}

/**
 * Bersihkan tugas cetak yang sudah selesai, gagal/batal (> 5 menit), atau usang (> 15 menit)
 */
async function cleanupOldPrintJobs(storeId) {
  if (!db || !storeId) return;
  try {
    const jobsCol = collection(db, 'stores', storeId, 'print_jobs');
    const snap = await getDocs(jobsCol);
    const syncedNow = getSyncedNowMs();
    const batch = writeBatch(db);
    let count = 0;

    snap.forEach((d) => {
      if (count >= 400) return;
      const data = d.data() || {};
      const fallbackMs = Number(data.createdAtMs || (data.createdAt ? new Date(data.createdAt).getTime() : 0));
      const created = extractTimestampMs(data.serverCreatedAt, fallbackMs);
      const age = created > 0 ? (syncedNow - created) : 0;
      const ttlMs = Number(data.ttlMs || 90000);
      const isLegacyId = typeof d.id === 'string' && d.id.startsWith('job_17');
      const isExpiredOpen = (data.status === 'queued' || data.status === 'pending') && (
        (hasCalibratedServerClock && created > 0 && age > Math.max(ttlMs * 2, 10 * 60 * 1000))
        || (isLegacyId && created > 0 && age > 10 * 60 * 1000)
      );
      if (
        data.status === 'completed'
        || ((data.status === 'failed' || data.status === 'cancelled') && age > 5 * 60 * 1000)
        || isExpiredOpen
        || (created > 0 && age > 15 * 60 * 1000 && (!isLegacyId || hasCalibratedServerClock))
      ) {
        batch.delete(d.ref);
        count++;
      }
    });

    if (count > 0) {
      await batch.commit();
      console.log(`Pembersihan: ${count} tugas cetak lama dihapus.`);
    }
  } catch (err) {
    console.warn('cleanupOldPrintJobs note:', err);
  }
}

/**
 * Middleware Autentikasi & Verifikasi PIN Toko (Cloud & Local Multi-Tenant Auth)
 * Menolak toko yang belum terdaftar dan menolak PIN yang salah.
 */
export async function authenticateStoreLogin(storeId, inputPin) {
  const cleanId = (storeId || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
  if (!cleanId) {
    return { success: false, exists: false, message: 'Harap masukkan nama / ID toko dengan benar' };
  }

  const trimmedPin = String(inputPin || '').trim();
  if (!trimmedPin) {
    return { success: false, exists: true, message: 'Harap masukkan PIN toko' };
  }

  // Anti brute-force login: kunci per toko memakai tabel lockout yang sama dengan PIN Owner.
  // Sengaja tanpa log audit (state.auth milik toko lain bisa aktif saat layar login).
  const loginLockKey = `aristotle_pin_lockout_${cleanId}`;
  const readLoginFails = () => {
    try {
      const raw = localStorage.getItem(loginLockKey);
      if (!raw) return { failedCount: 0, lockoutUntil: 0 };
      const d = JSON.parse(raw);
      return { failedCount: d.failedCount || 0, lockoutUntil: d.lockoutUntil || 0 };
    } catch (_) { return { failedCount: 0, lockoutUntil: 0 }; }
  };
  const loginFails = readLoginFails();
  if (loginFails.lockoutUntil && loginFails.lockoutUntil > Date.now()) {
    const s = Math.ceil((loginFails.lockoutUntil - Date.now()) / 1000);
    return { success: false, exists: true, storeName: cleanId, message: `Terlalu banyak PIN salah. Coba lagi dalam ${s} detik.` };
  }
  const noteLoginFail = () => {
    try {
      const fc = readLoginFails().failedCount + 1;
      let secs = 0;
      const stages = (PIN_SECURITY_CONFIG && PIN_SECURITY_CONFIG.LOCKOUT_STAGES) || [];
      for (let i = stages.length - 1; i >= 0; i--) {
        if (fc >= stages[i].threshold) { secs = stages[i].lockoutSeconds; break; }
      }
      localStorage.setItem(loginLockKey, JSON.stringify({ failedCount: fc, lockoutUntil: secs > 0 ? Date.now() + secs * 1000 : 0 }));
      const maxAtt = (PIN_SECURITY_CONFIG && PIN_SECURITY_CONFIG.MAX_FAILED_ATTEMPTS) || 5;
      return { failedCount: fc, lockoutSeconds: secs, remainingAttempts: Math.max(0, maxAtt - fc) };
    } catch (_) { return { failedCount: 0, lockoutSeconds: 0, remainingAttempts: 0 }; }
  };

  const inputHash = await hashSha256(trimmedPin);
  const isMasterDev = inputHash === MASTER_DEV_HASH;

  // 1. Cek dari Local Storage
  const localKeys = getStorageKeys(cleanId);
  let localAuth = null;
  let localProfile = null;
  try {
    const authStr = localStorage.getItem(localKeys.AUTH);
    if (authStr) localAuth = JSON.parse(authStr);
    const profStr = localStorage.getItem(localKeys.PROFILE);
    if (profStr) localProfile = JSON.parse(profStr);
  } catch (e) {}

  // 2. Cek dari Cloud Firestore
  let cloudAuth = null;
  let cloudProfile = null;
  let storeDocExists = false;

  if (db) {
    try {
      const configRef = doc(db, 'stores', cleanId, 'data', 'config');
      const snap = await getDoc(configRef);
      if (snap.exists()) {
        storeDocExists = true;
        const data = snap.data();
        if (data) {
          cloudAuth = data.auth || null;
          cloudProfile = data.profile || null;
        }
      }
    } catch (e) {
      console.warn('Firestore lookup error:', e);
    }
  }

  const activeAuth = cloudAuth || localAuth;
  const activeProfile = cloudProfile || localProfile;
  const storeName = activeProfile?.name || cleanId.replace(/_/g, ' ').toUpperCase();

  // Jika Master Dev Key cocok -> langsung bypass verifikasi PIN toko
  if (isMasterDev) {
    return {
      success: true,
      exists: true,
      isMaster: true,
      storeName,
      cleanId,
      profile: activeProfile || { id: cleanId, name: storeName }
    };
  }

  // Jika toko tidak ada di local storage dan tidak ada di Firestore
  if (!activeAuth && !storeDocExists) {
    const savedStores = getSavedStoresList();
    const isSaved = savedStores.some(s => s.id === cleanId);
    if (!isSaved) {
      return {
        success: false,
        exists: false,
        storeName,
        message: `Toko "${storeName}" belum terdaftar di sistem. Silakan mendaftar di tab "+ Daftar Toko Baru".`
      };
    }
  }

  // Cek apakah PIN cocok (mendukung pinHash SHA-256 dan legacy pin plaintext)
  let isPinMatch = false;
  if (activeAuth?.pinHash) {
    isPinMatch = inputHash === activeAuth.pinHash;
  } else {
    const expectedPin = String(activeAuth?.pin || '123456').trim();
    isPinMatch = trimmedPin === expectedPin;
    if (isPinMatch) {
      if (!activeAuth) activeAuth = {};
      activeAuth.pinHash = inputHash;
      if (db) {
        try {
          const configRef = doc(db, 'stores', cleanId, 'data', 'config');
          await setDoc(configRef, { auth: { pinHash: inputHash } }, { merge: true });
        } catch (_) {}
      }
    }
  }

  if (!isPinMatch) {
    const fail = noteLoginFail();
    const extra = fail.lockoutSeconds > 0
      ? ` Sistem terkunci ${fail.lockoutSeconds} detik.`
      : (fail.remainingAttempts > 0 ? ` Sisa percobaan: ${fail.remainingAttempts}x.` : '');
    return {
      success: false,
      exists: true,
      storeName,
      message: `PIN salah untuk toko "${storeName}". Masukkan PIN / sandi toko yang sesuai.${extra}`
    };
  }

  // PIN benar → bersihkan catatan gagal login toko ini.
  try { localStorage.removeItem(loginLockKey); } catch (_) {}

  // Jika lolos autentikasi -> Cache profile & auth ke local storage
  try {
    if (cloudAuth) localStorage.setItem(localKeys.AUTH, JSON.stringify(cloudAuth));
    if (cloudProfile) localStorage.setItem(localKeys.PROFILE, JSON.stringify(cloudProfile));
  } catch (err) {}

  return {
    success: true,
    exists: true,
    storeName,
    cleanId,
    profile: activeProfile || { id: cleanId, name: storeName }
  };
}

export async function verifyStorePin(storeId, inputPin) {
  const res = await authenticateStoreLogin(storeId, inputPin);
  return res.success;
}

// ================= GOOGLE SSO & MULTI-STORE OWNER MANAGEMENT =================

export function getFirebaseAuth() {
  if (!auth && app) {
    try { auth = getAuth(app); } catch (_) {}
  }
  return auth;
}

/**
 * Login Google SSO untuk Pemilik Toko (Owner)
 */
export async function loginWithGoogleOwner() {
  if (!isInitialized) await initFirebaseSync();
  const authInstance = getFirebaseAuth();
  if (!authInstance) throw new Error('Modul autentikasi Firebase belum siap.');
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  const result = await signInWithPopup(authInstance, provider);
  if (result && result.user) {
    state.currentUser = {
      uid: result.user.uid,
      email: result.user.email || '',
      displayName: result.user.displayName || result.user.email || 'Owner',
      photoURL: result.user.photoURL || ''
    };
  }
  return result.user;
}

/**
 * Logout Akun Google Pemilik Toko
 */
export async function logoutGoogleOwner() {
  const authInstance = getFirebaseAuth();
  if (authInstance) {
    await fbSignOut(authInstance);
  }
  state.currentUser = null;
}

/**
 * Ambil daftar seluruh toko yang dimiliki oleh akun Google (Multi-UMKM)
 */
export async function fetchStoresByOwner(ownerUid) {
  if (!db || !ownerUid) return [];
  try {
    const q = query(collection(db, 'stores_registry'), where('ownerUid', '==', ownerUid));
    const snap = await getDocs(q);
    const list = [];
    snap.forEach(docSnap => {
      list.push({ id: docSnap.id, ...docSnap.data() });
    });
    return list;
  } catch (e) {
    console.warn('fetchStoresByOwner error:', e);
    return [];
  }
}

/**
 * Hubungkan toko ke akun Google Pemilik
 */
export async function linkStoreToOwner(storeId, ownerUser) {
  if (!db || !storeId || !ownerUser) return;
  try {
    const regRef = doc(db, 'stores_registry', storeId);
    await setDoc(regRef, {
      ownerUid: ownerUser.uid,
      ownerEmail: ownerUser.email || '',
      ownerName: ownerUser.displayName || ownerUser.email || 'Owner',
      ownerPhoto: ownerUser.photoURL || '',
      updatedAt: new Date().toISOString()
    }, { merge: true });
  } catch (e) {
    console.warn('linkStoreToOwner error:', e);
  }
}

/**
 * Ambil konfigurasi (Profile & Auth) toko dari Cloud
 */
export async function fetchStoreConfigFromCloud(storeId) {
  const cleanId = (storeId || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  if (!cleanId || !db) return null;
  try {
    const docRef = doc(db, 'stores', cleanId, 'data', 'config');
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      return snap.data();
    }
  } catch (e) {}
  return null;
}

/**
 * Seed initial products to cloud if Firestore collection is empty
 */
async function seedInitialProducts() {
  if (!db) return;
  try {
    const currentStoreId = getStoreId();
    const localProds = state.products && state.products.length > 0 ? state.products : DEFAULT_PRODUCTS;
    const batch = writeBatch(db);
    localProds.forEach(p => {
      const docRef = doc(db, 'stores', currentStoreId, 'products', p.id);
      batch.set(docRef, {
        name: p.name,
        price: p.price,
        category: p.category,
        icon: p.icon || 'lunch_dining',
        image: typeof p.image === 'string' ? p.image : '',
        isAvailable: p.isAvailable !== false,
        trackStock: !!p.trackStock,
        stock: p.trackStock ? (p.stock !== undefined && p.stock !== null ? Number(p.stock) : null) : null,
        addOns: Array.isArray(p.addOns) ? p.addOns : [],
        updatedAt: new Date().toISOString()
      }, { merge: true });
    });
    await batch.commit();
  } catch (e) {
    console.error('Error seeding initial products:', e);
  }
}

// ================= CLOUD MUTATION HELPERS =================

/**
 * Save or update single product in cloud
 */
export async function syncSaveProduct(product) {
  if (!db) return;
  try {
    const currentStoreId = getStoreId();
    const docRef = doc(db, 'stores', currentStoreId, 'products', product.id);
    // Foto lokal tinggal di IndexedDB (product.image kosong) — lampirkan byte
    // dari cache agar sync stok/status TIDAK menghapus foto di cloud.
    let imageOut = (typeof product.image === 'string' && product.image) ? product.image : '';
    if (!imageOut) {
      try { imageOut = getCachedPhoto(product.id) || ''; } catch (_) {}
    }
    await setDoc(docRef, {
      name: product.name,
      price: product.price,
      category: product.category,
      icon: product.icon || 'lunch_dining',
      image: imageOut,
      isAvailable: product.isAvailable !== false,
      trackStock: !!product.trackStock,
      stock: product.trackStock ? (product.stock !== undefined && product.stock !== null ? Number(product.stock) : null) : null,
      addOns: Array.isArray(product.addOns) ? product.addOns : [],
      updatedAt: new Date().toISOString()
    }, { merge: true });
  } catch (e) {
    console.error('Failed to sync product to cloud:', e);
  }
}

/**
 * Delete product in cloud
 */
export async function syncDeleteProduct(productId) {
  if (!db) return;
  try {
    const currentStoreId = getStoreId();
    const docRef = doc(db, 'stores', currentStoreId, 'products', productId);
    
    // 1. Tulis soft-delete flag (didukung oleh aturan Firestore lama & baru)
    try {
      await setDoc(docRef, {
        name: '[DELETED]',
        price: 0,
        category: 'deleted',
        isDeleted: true,
        updatedAt: new Date().toISOString()
      }, { merge: true });
    } catch (softErr) {
      console.warn('Soft-delete cloud mark error:', softErr);
    }

    // 2. Lakukan penghapusan fisik dokumen
    try {
      await deleteDoc(docRef);
    } catch (delErr) {
      // Jika aturan delete di Firebase Console belum di-update, soft-delete di atas sudah menjamin produk tidak muncul lagi
      console.warn('Physical deleteDoc pending Firestore rules update:', delErr);
    }
  } catch (e) {
    console.error('Failed to delete product in cloud:', e);
  }
}

/**
 * Batch delete products in cloud
 */
export async function syncBatchDeleteProducts(productIds) {
  if (!db || !Array.isArray(productIds) || productIds.length === 0) return;
  try {
    const currentStoreId = getStoreId();
    const CHUNK_SIZE = 450;
    for (let i = 0; i < productIds.length; i += CHUNK_SIZE) {
      const chunk = productIds.slice(i, i + CHUNK_SIZE);
      
      // 1. Soft-delete batch
      const softBatch = writeBatch(db);
      chunk.forEach(id => {
        const docRef = doc(db, 'stores', currentStoreId, 'products', id);
        softBatch.set(docRef, {
          name: '[DELETED]',
          price: 0,
          category: 'deleted',
          isDeleted: true,
          updatedAt: new Date().toISOString()
        }, { merge: true });
      });
      try {
        await softBatch.commit();
      } catch (e) {
        console.warn('Soft batch delete commit error:', e);
      }

      // 2. Physical delete batch
      const delBatch = writeBatch(db);
      chunk.forEach(id => {
        const docRef = doc(db, 'stores', currentStoreId, 'products', id);
        delBatch.delete(docRef);
      });
      try {
        await delBatch.commit();
      } catch (delErr) {
        console.warn('Physical batch delete commit error:', delErr);
      }
    }
  } catch (e) {
    console.error('Failed to batch delete products in cloud:', e);
  }
}

/**
 * Clear all products in cloud
 */
export async function syncClearAllProducts() {
  if (!db) return;
  try {
    const currentStoreId = getStoreId();
    const prodCol = collection(db, 'stores', currentStoreId, 'products');
    const snap = await getDocs(prodCol);
    if (snap.empty) return;
    
    const CHUNK_SIZE = 450;
    const docs = snap.docs;
    for (let i = 0; i < docs.length; i += CHUNK_SIZE) {
      const chunk = docs.slice(i, i + CHUNK_SIZE);

      // 1. Soft-delete batch
      const softBatch = writeBatch(db);
      chunk.forEach(d => {
        softBatch.set(d.ref, {
          name: '[DELETED]',
          price: 0,
          category: 'deleted',
          isDeleted: true,
          updatedAt: new Date().toISOString()
        }, { merge: true });
      });
      try {
        await softBatch.commit();
      } catch (e) {}

      // 2. Physical delete batch
      const delBatch = writeBatch(db);
      chunk.forEach(d => delBatch.delete(d.ref));
      try {
        await delBatch.commit();
      } catch (e) {}
    }
  } catch (e) {
    console.error('Failed to clear all products in cloud:', e);
  }
}

/**
 * Add new completed transaction to cloud
 */
export async function syncAddTransaction(transaction) {
  if (!db) return false;
  try {
    const currentStoreId = getStoreId();
    const docRef = doc(db, 'stores', currentStoreId, 'transactions', transaction.id);
    await setDoc(docRef, {
      ...transaction,
      syncedAt: new Date().toISOString()
    });
    return true;
  } catch (e) {
    console.error('Failed to sync transaction to cloud:', e);
    return false;
  }
}

/**
 * Delete single transaction in cloud
 */
export async function syncDeleteTransaction(transactionId) {
  if (!db) return;
  try {
    const currentStoreId = getStoreId();
    const docRef = doc(db, 'stores', currentStoreId, 'transactions', transactionId);
    await deleteDoc(docRef);
  } catch (e) {
    console.error('Failed to delete transaction in cloud:', e);
  }
}

/**
 * Clear all transaction history in cloud
 */
export async function syncClearAllHistory() {
  if (!db) return;
  try {
    const currentStoreId = getStoreId();
    const txCol = collection(db, 'stores', currentStoreId, 'transactions');
    const snap = await getDocs(txCol);
    const batch = writeBatch(db);
    snap.forEach(d => batch.delete(d.ref));
    await batch.commit();
  } catch (e) {
    console.error('Failed to clear history in cloud:', e);
  }
}

/**
 * Clear today transactions and expenses in cloud
 */
export async function syncClearTodayData() {
  if (!db) return;
  try {
    const currentStoreId = getStoreId();
    const nowStr = new Date().toDateString();
    const batch = writeBatch(db);

    // Filter tx (jejak void TIDAK pernah ikut terhapus — audit permanen)
    const txCol = collection(db, 'stores', currentStoreId, 'transactions');
    const txSnap = await getDocs(txCol);
    txSnap.forEach(d => {
      const data = d.data();
      if (data.date && new Date(data.date).toDateString() === nowStr && !data.voided) {
        batch.delete(d.ref);
      }
    });

    // Filter exp
    const expCol = collection(db, 'stores', currentStoreId, 'expenses');
    const expSnap = await getDocs(expCol);
    expSnap.forEach(d => {
      const data = d.data();
      if (data.date && new Date(data.date).toDateString() === nowStr) {
        batch.delete(d.ref);
      }
    });

    await batch.commit();
  } catch (e) {
    console.error('Failed to clear today data in cloud:', e);
  }
}

/**
 * Hapus dokumen arsip (transaksi & pengeluaran lama) di cloud.
 * Dipakai setelah file arsip terunduh — disebar ke semua perangkat toko.
 * Batch Firestore dibatasi 500 operasi, jadi dipecah bila banyak.
 */
export async function syncArchiveDelete(txIds = [], expIds = []) {
  if (!db) return;
  try {
    const currentStoreId = getStoreId();
    const ops = [
      ...txIds.map(id => ({ col: 'transactions', id })),
      ...expIds.map(id => ({ col: 'expenses', id }))
    ];
    for (let i = 0; i < ops.length; i += 500) {
      const batch = writeBatch(db);
      ops.slice(i, i + 500).forEach(op => {
        batch.delete(doc(db, 'stores', currentStoreId, op.col, op.id));
      });
      await batch.commit();
    }
  } catch (e) {
    console.error('Failed to archive-delete in cloud:', e);
  }
}

/**
 * Add new expense record in cloud
 */
export async function syncAddExpense(expense) {
  if (!db) return;
  try {
    const currentStoreId = getStoreId();
    const docRef = doc(db, 'stores', currentStoreId, 'expenses', expense.id);
    await setDoc(docRef, {
      ...expense,
      syncedAt: new Date().toISOString()
    });
  } catch (e) {
    console.error('Failed to sync expense to cloud:', e);
  }
}

/**
 * Delete expense record in cloud
 */
export async function syncDeleteExpense(expenseId) {
  if (!db) return;
  try {
    const currentStoreId = getStoreId();
    const docRef = doc(db, 'stores', currentStoreId, 'expenses', expenseId);
    await deleteDoc(docRef);
  } catch (e) {
    console.error('Failed to delete expense in cloud:', e);
  }
}

/**
 * Sync Order Queues (Keranjang Antrian Aktif) to Cloud
 */
let syncQueuesTimer = null;
let pendingQueuesToSync = null;

export async function syncSaveQueues(queues, immediate = false) {
  if (!db) return;
  pendingQueuesToSync = queues;

  const doSync = async () => {
    if (!pendingQueuesToSync) return;
    const toSave = pendingQueuesToSync;
    pendingQueuesToSync = null;
    try {
      const currentStoreId = getStoreId();
      if (!currentStoreId) return;
      const docRef = doc(db, 'stores', currentStoreId, 'data', 'queues');
      await setDoc(docRef, {
        list: toSave,
        updatedAt: new Date().toISOString()
      });
    } catch (e) {
      console.error('Failed to sync queues to cloud:', e);
    }
  };

  if (immediate) {
    if (syncQueuesTimer) {
      clearTimeout(syncQueuesTimer);
      syncQueuesTimer = null;
    }
    return await doSync();
  }

  if (syncQueuesTimer) clearTimeout(syncQueuesTimer);
  syncQueuesTimer = setTimeout(() => {
    syncQueuesTimer = null;
    doSync();
  }, 400);
}

/**
 * Sync Shift Data (Open / Closed Z-Report) to Cloud
 */
export async function syncSaveShift(shift) {
  if (!db || !shift || !shift.id) return;
  try {
    const currentStoreId = getStoreId();
    const docRef = doc(db, 'stores', currentStoreId, 'shifts', shift.id);
    await setDoc(docRef, {
      ...shift,
      syncedAt: new Date().toISOString()
    }, { merge: true });
  } catch (e) {
    console.error('Failed to sync shift to cloud:', e);
  }
}

/**
 * Fetch Shifts History from Cloud
 */
export async function syncGetShifts() {
  if (!db) return [];
  try {
    const currentStoreId = getStoreId();
    const shiftCol = collection(db, 'stores', currentStoreId, 'shifts');
    const snap = await getDocs(shiftCol);
    const list = [];
    snap.forEach(d => list.push(d.data()));
    list.sort((a, b) => new Date(b.startTime || 0) - new Date(a.startTime || 0));
    return list;
  } catch (e) {
    console.error('Failed to fetch shifts from cloud:', e);
    return [];
  }
}

/**
 * Force Push Local Data to Cloud (Manual Full Sync)
 */
export async function forceUploadAllToCloud() {
  if (!db) {
    showToast('Firebase belum terhubung. Periksa koneksi internet Anda.', 'warning');
    return;
  }

  const currentStoreId = getStoreId();
  updateSyncStatusUI('syncing', 'Mengunggah semua data lokal ke Cloud...');
  try {
    const batch = writeBatch(db);

    // 1. Upload Products
    state.products.forEach(p => {
      const docRef = doc(db, 'stores', currentStoreId, 'products', p.id);
      batch.set(docRef, {
        name: p.name,
        price: p.price,
        category: p.category,
        icon: p.icon || 'lunch_dining',
        image: typeof p.image === 'string' ? p.image : '',
        isAvailable: p.isAvailable !== false,
        trackStock: !!p.trackStock,
        stock: p.trackStock ? (p.stock !== undefined && p.stock !== null ? Number(p.stock) : null) : null,
        addOns: Array.isArray(p.addOns) ? p.addOns : [],
        updatedAt: new Date().toISOString()
      }, { merge: true });
    });

    // 2. Upload Transactions
    state.transactions.forEach(t => {
      const docRef = doc(db, 'stores', currentStoreId, 'transactions', t.id);
      batch.set(docRef, { ...t, syncedAt: new Date().toISOString() }, { merge: true });
    });

    // 3. Upload Expenses
    state.expenses.forEach(e => {
      const docRef = doc(db, 'stores', currentStoreId, 'expenses', e.id);
      batch.set(docRef, { ...e, syncedAt: new Date().toISOString() }, { merge: true });
    });

    // 4. Upload Queues
    const queuesRef = doc(db, 'stores', currentStoreId, 'data', 'queues');
    batch.set(queuesRef, {
      list: state.orderQueues,
      updatedAt: new Date().toISOString()
    });

    // 5. Upload Config (QRIS Payload & Store Profile)
    const configRef = doc(db, 'stores', currentStoreId, 'data', 'config');
    batch.set(configRef, {
      qrisPayload: state.qrisPayload,
      profile: state.storeProfile || null,
      updatedAt: new Date().toISOString()
    }, { merge: true });

    await batch.commit();
    updateSyncStatusUI('online', 'Semua data lokal berhasil diunggah ke Cloud');
    showToast(`Data toko [${state.storeProfile.name}] berhasil disinkronkan ke Cloud!`, 'success');
  } catch (e) {
    console.error('Force upload error:', e);
    updateSyncStatusUI('error', 'Gagal mengunggah data ke cloud');
    showToast('Gagal menyinkronkan data: ' + e.message, 'error');
  }
}

// ================= SUPER ADMIN MONITORING HELPERS =================

/**
 * Catat / Perbarui metadata toko di registry Cloud untuk monitoring tim teknis
 */
export async function syncStoreToRegistry(storeInfo) {
  if (!db || !storeInfo || !storeInfo.id) return;
  try {
    const regRef = doc(db, 'stores_registry', storeInfo.id);
    await setDoc(regRef, {
      id: storeInfo.id,
      name: storeInfo.name || storeInfo.id,
      ownerName: storeInfo.ownerName || 'Owner',
      phone: storeInfo.phone || '',
      pin: storeInfo.pin || '123456',
      updatedAt: new Date().toISOString()
    }, { merge: true });
  } catch (e) {
    console.warn('Failed to update stores_registry:', e);
  }
}

/**
 * Ambil daftar seluruh UMKM, omzet hari ini, jumlah transaksi, dan menu untuk Super Admin
 */
export async function fetchAllStoresForSuperAdmin() {
  const result = [];
  const knownStoreMap = new Map();

  // 1. Tambahkan toko lokal dari perangkat
  const localStores = getSavedStoresList();
  localStores.forEach(s => {
    // Cache lisensi lokal hanya fallback untuk toko yang belum ada di registry cloud.
    // licenseKey sengaja tidak diteruskan ke UI (aturan design.md bagian 13).
    const localLicense = getStoreLicenseStatus(s.id);
    const hasLocalLicense = Boolean(localLicense && localLicense.isLicensed);
    knownStoreMap.set(s.id, {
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
      licenseExpiresAt: hasLocalLicense ? (localLicense.expiresAt || null) : null
    });
  });

  // 2. Query dari Firestore jika online
  if (db) {
    try {
      // Ambil registry toko
      const regSnap = await getDocs(collection(db, 'stores_registry'));
      regSnap.forEach(d => {
        const data = d.data();
        const fallback = knownStoreMap.get(d.id) || {};
        const useLocalLicense = data.licenseStatus === undefined && fallback.licenseStatus === 'licensed';
        knownStoreMap.set(d.id, {
          id: d.id,
          name: data.name || d.id,
          ownerName: data.ownerName || 'Owner',
          phone: data.phone || '',
          city: data.city || fallback.city || '',
          pin: data.pin || '123456',
          todayRevenue: 0,
          todayTxCount: 0,
          productCount: 0,
          licenseStatus: data.licenseStatus === 'licensed' || useLocalLicense ? 'licensed' : 'demo',
          licenseTier: data.licenseTier || (useLocalLicense ? fallback.licenseTier : null) || null,
          licenseExpiresAt: data.licenseExpiresAt || (useLocalLicense ? fallback.licenseExpiresAt : null) || null
        });
      });

      const todayStr = new Date().toDateString();

      // Ambil metrik untuk setiap toko secara paralel
      const storeEntries = Array.from(knownStoreMap.values());
      await Promise.all(storeEntries.map(async (store) => {
        try {
          // Ambil config jika PIN belum ada di registry
          const confDoc = await getDoc(doc(db, 'stores', store.id, 'data', 'config'));
          if (confDoc.exists()) {
            const confData = confDoc.data();
            if (confData.auth?.pin) store.pin = confData.auth.pin;
            if (confData.auth?.ownerName) store.ownerName = confData.auth.ownerName;
            if (confData.auth?.phone) store.phone = confData.auth.phone;
            if (confData.profile?.name) store.name = confData.profile.name;
            if (confData.profile?.city) store.city = confData.profile.city;
          }

          // Hitung transaksi hari ini & jumlah produk secara bersamaan
          const [txSnap, prodSnap] = await Promise.all([
            getDocs(collection(db, 'stores', store.id, 'transactions')),
            getDocs(collection(db, 'stores', store.id, 'products'))
          ]);

          let todayRev = 0;
          let todayCount = 0;
          txSnap.forEach(tDoc => {
            const tx = tDoc.data();
            if (tx.date && new Date(tx.date).toDateString() === todayStr) {
              todayRev += Number(tx.total) || 0;
              todayCount++;
            }
          });
          store.todayRevenue = todayRev;
          store.todayTxCount = todayCount;
          store.productCount = prodSnap.size;
        } catch (subErr) {
          console.warn(`Error fetching sub-data for store ${store.id}:`, subErr);
        }
      }));
    } catch (err) {
      console.warn('Super Admin Firestore fetch error:', err);
    }
  }

  return Array.from(knownStoreMap.values());
}

/**
 * Super Admin: Ubah PIN toko langsung di Firestore & Local Storage
 */
export async function superAdminUpdateStorePin(storeId, newPin) {
  if (!storeId || !newPin) return false;
  const cleanPin = String(newPin).trim();
  const pinHash = await hashSha256(cleanPin);

  // Update Cloud Firestore
  if (db) {
    try {
      const confRef = doc(db, 'stores', storeId, 'data', 'config');
      await setDoc(confRef, {
        auth: { pinHash: pinHash, pin: cleanPin },
        updatedAt: new Date().toISOString()
      }, { merge: true });

      const regRef = doc(db, 'stores_registry', storeId);
      await setDoc(regRef, {
        pinHash: pinHash,
        updatedAt: new Date().toISOString()
      }, { merge: true });
    } catch (e) {
      console.error('Failed to update PIN in cloud:', e);
    }
  }

  // Update Local Storage jika toko ini ada di perangkat lokal
  try {
    const keys = getStorageKeys(storeId);
    const authStr = localStorage.getItem(keys.AUTH);
    const authObj = authStr ? JSON.parse(authStr) : {};
    authObj.pinHash = pinHash;
    authObj.pin = cleanPin;
    localStorage.setItem(keys.AUTH, JSON.stringify(authObj));

    if (state.storeId === storeId) {
      if (!state.auth) state.auth = {};
      state.auth.pinHash = pinHash;
      state.auth.pin = cleanPin;
    }
  } catch (e) {}

  return true;
}

/**
 * Super Admin: Daftarkan Toko Mitra Baru ke Cloud Firestore & Local Storage
 */
export async function superAdminCreateStore(storeData, includeStarterMenu = true) {
  if (!storeData || !storeData.name) return { success: false, message: 'Nama toko wajib diisi' };
  
  const cleanName = String(storeData.name).trim();
  const cleanId = String(storeData.id || cleanName.toLowerCase().replace(/[^a-z0-9]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '')).trim();
  const cleanOwner = String(storeData.ownerName || 'Pemilik Toko').trim();
  const cleanPhone = String(storeData.phone || '').trim();
  const cleanCity = String(storeData.city || 'Indonesia').trim();
  const cleanPin = String(storeData.pin || '123456').trim();
  const pinHash = await hashSha256(cleanPin);

  if (!cleanId) return { success: false, message: 'ID Toko tidak valid' };

  // 1. Simpan ke Cloud Firestore jika online
  if (db) {
    try {
      const regRef = doc(db, 'stores_registry', cleanId);
      await setDoc(regRef, {
        id: cleanId,
        name: cleanName,
        ownerName: cleanOwner,
        phone: cleanPhone,
        city: cleanCity,
        pin: cleanPin,
        pinHash: pinHash,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      }, { merge: true });

      const confRef = doc(db, 'stores', cleanId, 'data', 'config');
      await setDoc(confRef, {
        profile: {
          id: cleanId,
          name: cleanName,
          city: cleanCity,
          nmid: '',
          acquirer: 'Aristotle POS'
        },
        auth: {
          pin: cleanPin,
          pinHash: pinHash,
          ownerName: cleanOwner,
          phone: cleanPhone,
          requirePinForAdmin: false
        },
        updatedAt: new Date().toISOString()
      }, { merge: true });

      // Jika menyertakan starter menu
      if (includeStarterMenu) {
        const batch = writeBatch(db);
        DEFAULT_PRODUCTS.forEach(p => {
          const pRef = doc(db, 'stores', cleanId, 'products', p.id);
          batch.set(pRef, {
            ...p,
            image: typeof p.image === 'string' ? p.image : '',
            addOns: Array.isArray(p.addOns) ? p.addOns : [],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          });
        });
        await batch.commit();
      }
    } catch (e) {
      console.error('Failed to create store in Firestore:', e);
    }
  }

  // 2. Simpan profil & auth ke Local Storage perangkat
  try {
    const keys = getStorageKeys(cleanId);
    const profile = {
      id: cleanId,
      name: cleanName,
      city: cleanCity,
      nmid: '',
      acquirer: 'Aristotle POS'
    };
    const auth = {
      pin: cleanPin,
      pinHash: pinHash,
      ownerName: cleanOwner,
      phone: cleanPhone,
      requirePinForAdmin: false
    };
    localStorage.setItem(keys.PROFILE, JSON.stringify(profile));
    localStorage.setItem(keys.AUTH, JSON.stringify(auth));
    if (includeStarterMenu && !localStorage.getItem(keys.PRODUCTS)) {
      localStorage.setItem(keys.PRODUCTS, JSON.stringify(DEFAULT_PRODUCTS));
    }
    if (!localStorage.getItem(keys.PRINTER)) {
      localStorage.setItem(keys.PRINTER, JSON.stringify({
        ...DEFAULT_PRINTER_CONFIG,
        headerStoreName: cleanName,
        headerPhone: cleanPhone,
        cashierName: cleanOwner || 'Kasir'
      }));
    }
    registerStoreOnDevice({
      id: cleanId,
      name: cleanName,
      ownerName: cleanOwner,
      phone: cleanPhone,
      city: cleanCity
    });
  } catch (e) {}

  return { success: true, storeId: cleanId, storeName: cleanName };
}

/**
 * Super Admin: Perbarui Profil & Identitas Toko Mitra di Firestore & Local Storage
 */
export async function superAdminUpdateStore(storeData) {
  if (!storeData || !storeData.storeId) return { success: false, message: 'ID Toko tidak valid' };
  const storeId = storeData.storeId;
  const cleanName = String(storeData.name || storeId).trim();
  const cleanOwner = String(storeData.ownerName || 'Pemilik Toko').trim();
  const cleanPhone = String(storeData.phone || '').trim();
  const cleanCity = String(storeData.city || 'Indonesia').trim();
  const cleanPin = storeData.pin ? String(storeData.pin).trim() : '';

  let pinHash = '';
  if (cleanPin) {
    pinHash = await hashSha256(cleanPin);
  }

  // 1. Update Firestore
  if (db) {
    try {
      const regRef = doc(db, 'stores_registry', storeId);
      const patchReg = {
        name: cleanName,
        ownerName: cleanOwner,
        phone: cleanPhone,
        city: cleanCity,
        updatedAt: new Date().toISOString()
      };
      if (cleanPin) {
        patchReg.pin = cleanPin;
        patchReg.pinHash = pinHash;
      }
      await setDoc(regRef, patchReg, { merge: true });

      const confRef = doc(db, 'stores', storeId, 'data', 'config');
      const patchConf = {
        profile: {
          name: cleanName,
          city: cleanCity
        },
        auth: {
          ownerName: cleanOwner,
          phone: cleanPhone
        },
        updatedAt: new Date().toISOString()
      };
      if (cleanPin) {
        patchConf.auth.pin = cleanPin;
        patchConf.auth.pinHash = pinHash;
      }
      await setDoc(confRef, patchConf, { merge: true });
    } catch (e) {
      console.error('Failed to update store in Firestore:', e);
    }
  }

  // 2. Update Local Storage
  try {
    const keys = getStorageKeys(storeId);
    const profStr = localStorage.getItem(keys.PROFILE);
    if (profStr) {
      const pObj = JSON.parse(profStr);
      pObj.name = cleanName;
      pObj.city = cleanCity;
      localStorage.setItem(keys.PROFILE, JSON.stringify(pObj));
    }
    const authStr = localStorage.getItem(keys.AUTH);
    if (authStr) {
      const aObj = JSON.parse(authStr);
      aObj.ownerName = cleanOwner;
      aObj.phone = cleanPhone;
      if (cleanPin) {
        aObj.pin = cleanPin;
        aObj.pinHash = pinHash;
      }
      localStorage.setItem(keys.AUTH, JSON.stringify(aObj));
    }
    registerStoreOnDevice({
      id: storeId,
      name: cleanName,
      ownerName: cleanOwner,
      phone: cleanPhone,
      city: cleanCity
    });

    if (state.storeId === storeId) {
      if (state.storeProfile) {
        state.storeProfile.name = cleanName;
        state.storeProfile.city = cleanCity;
      }
      if (state.auth) {
        state.auth.ownerName = cleanOwner;
        state.auth.phone = cleanPhone;
        if (cleanPin) {
          state.auth.pin = cleanPin;
          state.auth.pinHash = pinHash;
        }
      }
      updateUIStoreBranding();
    }
  } catch (e) {}

  return { success: true, storeId, storeName: cleanName };
}

/**
 * Super Admin: Hapus toko secara menyeluruh dari Cloud Firestore & Perangkat
 */
export async function deleteStoreFromCloud(storeId) {
  if (!storeId) return false;

  // 1. Hapus dari Firestore jika online
  if (db) {
    try {
      const regRef = doc(db, 'stores_registry', storeId);
      await deleteDoc(regRef);

      const confRef = doc(db, 'stores', storeId, 'data', 'config');
      await deleteDoc(confRef);
    } catch (e) {
      console.error('Failed to delete store from registry:', e);
    }
  }

  // 2. Bersihkan dari registry perangkat lokal
  try {
    removeStoreFromDevice(storeId);
    const keys = getStorageKeys(storeId);
    localStorage.removeItem(keys.PROFILE);
    localStorage.removeItem(keys.AUTH);
    localStorage.removeItem(keys.PRODUCTS);
    localStorage.removeItem(keys.TRANSACTIONS);
    localStorage.removeItem(keys.EXPENSES);
    localStorage.removeItem(keys.PRINTER);
  } catch (e) {}

  return true;
}

/**
 * Publikasikan info IP lokal host kasir ke Cloud Firestore
 */
export async function syncPublishHostPresence(hostIp, hostModel = '', isReady = true, hostMeta = null) {
  if (!db) return;
  const storeId = getStoreId();
  if (!storeId) return;
  try {
    const docRef = doc(db, 'stores', storeId, 'config', 'host_presence');
    const now = getSyncedNowMs();
    const clientWrittenAt = Date.now();
    const payload = {
      ip: hostIp || '',
      port: 8088,
      model: hostModel || 'Kasir Utama',
      printerName: hostModel || 'Printer Standby',
      isReady: Boolean(isReady),
      deviceId: (hostMeta && hostMeta.deviceId) || getDeviceId(),
      deviceName: (hostMeta && hostMeta.deviceName) || getDeviceName(),
      updatedAt: now,
      clientWrittenAt,
      serverUpdatedAt: serverTimestamp()
    };
    if (hostMeta && typeof hostMeta === 'object') {
      if (hostMeta.operatorRole !== undefined) payload.operatorRole = hostMeta.operatorRole || '';
      if (hostMeta.operatorName !== undefined) payload.operatorName = hostMeta.operatorName || '';
      if (hostMeta.shiftCashier !== undefined) payload.shiftCashier = hostMeta.shiftCashier || '';
      if (hostMeta.googleEmail !== undefined) payload.googleEmail = hostMeta.googleEmail || '';
      if (hostMeta.appPlatform !== undefined) payload.appPlatform = hostMeta.appPlatform || '';
      if (hostMeta.appLabel !== undefined) payload.appLabel = hostMeta.appLabel || '';
      if (hostMeta.appShortLabel !== undefined) payload.appShortLabel = hostMeta.appShortLabel || '';
      if (hostMeta.appVersion !== undefined) payload.appVersion = hostMeta.appVersion || '';
      if (hostMeta.osBrowser !== undefined) payload.osBrowser = hostMeta.osBrowser || '';
      if (hostMeta.claimedAt !== undefined) payload.claimedAt = Number(hostMeta.claimedAt) || now;
      if (hostMeta.printerTransport !== undefined) payload.printerTransport = hostMeta.printerTransport || '';
      if (hostMeta.printerPaused !== undefined) payload.printerPaused = Boolean(hostMeta.printerPaused);
      if (hostMeta.hasLocalPrinter !== undefined) payload.hasLocalPrinter = Boolean(hostMeta.hasLocalPrinter);
      if (hostMeta.localPrinterStatus !== undefined) payload.localPrinterStatus = hostMeta.localPrinterStatus || '';
      if (hostMeta.localPrinterDetail !== undefined) payload.localPrinterDetail = hostMeta.localPrinterDetail || '';
    }
    await setDoc(docRef, payload, { merge: true });
    console.log('Host presence synced to cloud:', hostIp, hostModel, isReady, payload.appPlatform);
  } catch (e) {
    console.warn('Publish host presence note:', e.message);
  }
}

function isHostRecordOnline(rec, now = getSyncedNowMs()) {
  const recMs = extractTimestampMs(rec?.serverUpdatedAt, rec?.updatedAt);
  return Boolean(
    rec
    && rec.deviceId
    && !rec.releasedAt
    && recMs
    && (now - recMs < 90000)
  );
}

/**
 * Klaim peran Kasir Utama secara atomik pada dokumen otoritatif `host_authority`
 * (kebal dari heartbeat perangkat versi lama yang masih menulis `host_presence`).
 */
export async function claimMainCashierHost(hostMeta, forceTakeover = false) {
  const now = getSyncedNowMs();
  const clientWrittenAt = Date.now();
  const payload = {
    ip: hostMeta?.ip || '',
    port: 8088,
    model: hostMeta?.printerName || 'Kasir Utama',
    printerName: hostMeta?.printerName || 'Printer Standby',
    printerTransport: hostMeta?.printerTransport || '',
    printerPaused: Boolean(hostMeta?.printerPaused),
    hasLocalPrinter: Boolean(hostMeta?.hasLocalPrinter),
    localPrinterStatus: hostMeta?.localPrinterStatus || '',
    localPrinterDetail: hostMeta?.localPrinterDetail || '',
    isReady: Boolean(hostMeta?.isReady),
    deviceId: hostMeta?.deviceId || getDeviceId(),
    deviceName: hostMeta?.deviceName || getDeviceName(),
    operatorRole: hostMeta?.operatorRole || '',
    operatorName: hostMeta?.operatorName || '',
    shiftCashier: hostMeta?.shiftCashier || '',
    googleEmail: hostMeta?.googleEmail || '',
    appPlatform: hostMeta?.appPlatform || '',
    appLabel: hostMeta?.appLabel || '',
    appShortLabel: hostMeta?.appShortLabel || '',
    appVersion: hostMeta?.appVersion || '',
    osBrowser: hostMeta?.osBrowser || '',
    claimedAt: now,
    updatedAt: now,
    clientWrittenAt,
    serverUpdatedAt: serverTimestamp(),
    releasedAt: 0,
    transferredFromDeviceId: '',
    transferredFromDeviceName: '',
    transferredToDeviceId: '',
    transferredAt: 0
  };
  if (!db) return { ok: true, offline: true, host: payload };
  const storeId = getStoreId();
  if (!storeId) return { ok: true, offline: true, host: payload };

  const authRef = doc(db, 'stores', storeId, 'config', 'host_authority');
  const legacyRef = doc(db, 'stores', storeId, 'config', 'host_presence');
  try {
    const res = await runTransaction(db, async (tx) => {
      const snap = await tx.get(authRef);
      if (snap.exists() && !forceTakeover) {
        const existing = snap.data() || {};
        const otherDevice = existing.deviceId && existing.deviceId !== payload.deviceId;
        if (otherDevice && isHostRecordOnline(existing, now)) {
          return { ok: false, conflict: true, currentHost: existing };
        }
      }
      tx.set(authRef, payload, { merge: false });
      return { ok: true, host: payload };
    });
    if (res && res.ok) {
      setDoc(legacyRef, payload, { merge: true }).catch(() => {});
    }
    return res;
  } catch (err) {
    console.warn('claimMainCashierHost note:', err?.message || err);
    return { ok: true, offline: true, host: payload };
  }
}

/**
 * Heartbeat aman untuk Kasir Utama: hanya memperbarui `host_authority` bila masih dimiliki perangkat ini
 * (atau sudah kosong/offline > 90 detik). Jika sudah diambil alih perangkat lain, kembalikan `ownedByOther`.
 */
export async function syncHeartbeatHostAuthority(hostMeta) {
  const now = getSyncedNowMs();
  const clientWrittenAt = Date.now();
  const myId = hostMeta?.deviceId || getDeviceId();
  if (!db) return { ok: true, offline: true, host: hostMeta };
  const storeId = getStoreId();
  if (!storeId) return { ok: true, offline: true, host: hostMeta };

  const authRef = doc(db, 'stores', storeId, 'config', 'host_authority');
  const legacyRef = doc(db, 'stores', storeId, 'config', 'host_presence');
  try {
    const res = await runTransaction(db, async (tx) => {
      const snap = await tx.get(authRef);
      let existing = null;
      if (snap.exists()) {
        existing = snap.data() || {};
        if (existing.deviceId && existing.deviceId !== myId && isHostRecordOnline(existing, now)) {
          return { ok: false, ownedByOther: true, currentHost: existing };
        }
      }
      const preservedClaimedAt = (existing && existing.deviceId === myId && existing.claimedAt)
        ? Number(existing.claimedAt)
        : (Number(hostMeta?.claimedAt) || now);
      const payload = {
        ip: hostMeta?.ip || '',
        port: 8088,
        model: hostMeta?.printerName || 'Kasir Utama',
        printerName: hostMeta?.printerName || 'Printer Standby',
        printerTransport: hostMeta?.printerTransport || '',
        printerPaused: Boolean(hostMeta?.printerPaused),
        hasLocalPrinter: Boolean(hostMeta?.hasLocalPrinter),
        localPrinterStatus: hostMeta?.localPrinterStatus || '',
        localPrinterDetail: hostMeta?.localPrinterDetail || '',
        isReady: Boolean(hostMeta?.isReady),
        deviceId: myId,
        deviceName: hostMeta?.deviceName || getDeviceName(),
        operatorRole: hostMeta?.operatorRole || '',
        operatorName: hostMeta?.operatorName || '',
        shiftCashier: hostMeta?.shiftCashier || '',
        googleEmail: hostMeta?.googleEmail || '',
        appPlatform: hostMeta?.appPlatform || '',
        appLabel: hostMeta?.appLabel || '',
        appShortLabel: hostMeta?.appShortLabel || '',
        appVersion: hostMeta?.appVersion || '',
        osBrowser: hostMeta?.osBrowser || '',
        claimedAt: preservedClaimedAt,
        updatedAt: now,
        clientWrittenAt,
        serverUpdatedAt: serverTimestamp(),
        releasedAt: 0
      };
      tx.set(authRef, payload, { merge: true });
      return { ok: true, host: payload };
    });
    if (res && res.ok && res.host) {
      setDoc(legacyRef, res.host, { merge: true }).catch(() => {});
    }
    return res;
  } catch (err) {
    console.warn('syncHeartbeatHostAuthority note:', err?.message || err);
    return { ok: true, offline: true, host: hostMeta };
  }
}

/**
 * Alihkan peran Kasir Utama secara eksplisit dari perangkat Kasir Utama saat ini ke perangkat target.
 */
export async function transferMainCashierHost(fromDeviceId, targetHostMeta) {
  if (!db) return { ok: false, reason: 'offline' };
  const storeId = getStoreId();
  if (!storeId || !fromDeviceId || !targetHostMeta?.deviceId) {
    return { ok: false, reason: 'invalid_args' };
  }
  const now = getSyncedNowMs();
  const clientWrittenAt = Date.now();
  const authRef = doc(db, 'stores', storeId, 'config', 'host_authority');
  const legacyRef = doc(db, 'stores', storeId, 'config', 'host_presence');
  try {
    const res = await runTransaction(db, async (tx) => {
      const snap = await tx.get(authRef);
      if (snap.exists()) {
        const existing = snap.data() || {};
        if (existing.deviceId && existing.deviceId !== fromDeviceId && isHostRecordOnline(existing, now)) {
          return { ok: false, reason: 'not_current_host', currentHost: existing };
        }
      }
      const nextPayload = {
        ip: targetHostMeta.ip || '',
        port: 8088,
        model: targetHostMeta.printerName || 'Kasir Utama',
        printerName: targetHostMeta.printerName || 'Printer Standby',
        printerTransport: targetHostMeta.printerTransport || '',
        printerPaused: Boolean(targetHostMeta.printerPaused),
        hasLocalPrinter: Boolean(targetHostMeta.hasLocalPrinter),
        localPrinterStatus: targetHostMeta.localPrinterStatus || '',
        localPrinterDetail: targetHostMeta.localPrinterDetail || '',
        isReady: Boolean(targetHostMeta.localPrinterReady ?? targetHostMeta.isReady ?? targetHostMeta.ready),
        deviceId: targetHostMeta.deviceId,
        deviceName: targetHostMeta.deviceName || 'Perangkat POS',
        operatorRole: targetHostMeta.operatorRole || '',
        operatorName: targetHostMeta.operatorName || '',
        shiftCashier: targetHostMeta.shiftCashier || '',
        googleEmail: targetHostMeta.googleEmail || '',
        appPlatform: targetHostMeta.appPlatform || '',
        appLabel: targetHostMeta.appLabel || '',
        appShortLabel: targetHostMeta.appShortLabel || '',
        appVersion: targetHostMeta.appVersion || '',
        osBrowser: targetHostMeta.osBrowser || '',
        claimedAt: now,
        updatedAt: now,
        clientWrittenAt,
        serverUpdatedAt: serverTimestamp(),
        releasedAt: 0,
        transferredFromDeviceId: fromDeviceId,
        transferredFromDeviceName: getDeviceName(),
        transferredToDeviceId: targetHostMeta.deviceId,
        transferredAt: now
      };
      tx.set(authRef, nextPayload, { merge: false });
      return { ok: true, host: nextPayload };
    });
    if (res && res.ok && res.host) {
      setDoc(legacyRef, res.host, { merge: true }).catch(() => {});
    }
    return res;
  } catch (err) {
    console.warn('transferMainCashierHost note:', err?.message || err);
    return { ok: false, reason: 'error', error: err?.message || '' };
  }
}

/**
 * Lepas status Kasir Utama saat perangkat secara sukarela beralih ke Kasir Sekunder.
 */
export async function releaseMainCashierHost(deviceId = null) {
  if (!db) return false;
  const storeId = getStoreId();
  if (!storeId) return false;
  const targetId = deviceId || getDeviceId();
  const authRef = doc(db, 'stores', storeId, 'config', 'host_authority');
  const legacyRef = doc(db, 'stores', storeId, 'config', 'host_presence');
  try {
    const released = await runTransaction(db, async (tx) => {
      const snap = await tx.get(authRef);
      if (!snap.exists()) return false;
      const existing = snap.data() || {};
      if (existing.deviceId && existing.deviceId !== targetId) return false;
      const now = getSyncedNowMs();
      tx.set(authRef, {
        isReady: false,
        releasedAt: now,
        updatedAt: now,
        serverUpdatedAt: serverTimestamp()
      }, { merge: true });
      return true;
    });
    // Best-effort lepas mirror legacy hanya jika masih dimiliki perangkat ini
    runTransaction(db, async (tx) => {
      const snap = await tx.get(legacyRef);
      if (!snap.exists()) return;
      const existing = snap.data() || {};
      if (existing.deviceId && existing.deviceId !== targetId) return;
      const now = getSyncedNowMs();
      tx.set(legacyRef, {
        isReady: false,
        releasedAt: now,
        updatedAt: now,
        serverUpdatedAt: serverTimestamp()
      }, { merge: true });
    }).catch(() => {});
    return released;
  } catch (err) {
    console.warn('releaseMainCashierHost note:', err?.message || err);
    return false;
  }
}

/**
 * Publikasikan status perangkat (Utama maupun Sekunder) ke registri kehadiran toko.
 */
export async function syncPublishDevicePresence(deviceSnapshot) {
  if (!db) return;
  const storeId = getStoreId();
  if (!storeId || !deviceSnapshot?.deviceId) return;
  try {
    const docRef = doc(db, 'stores', storeId, 'config', 'devices_presence');
    const clientWrittenAt = Date.now();
    const syncedNow = getSyncedNowMs();
    const cleaned = stripUndefinedDeep(deviceSnapshot) || {};
    const entry = {
      ...cleaned,
      updatedAt: syncedNow,
      clientWrittenAt,
      serverUpdatedAt: serverTimestamp()
    };
    await setDoc(docRef, {
      devices: {
        [entry.deviceId]: entry
      },
      updatedAt: syncedNow,
      serverUpdatedAt: serverTimestamp()
    }, { merge: true });
    if (!hasCalibratedServerClock) {
      try {
        const snap = await getDoc(docRef);
        const mine = snap?.data?.()?.devices?.[entry.deviceId];
        if (mine?.serverUpdatedAt) {
          maybeCalibrateServerClock(mine.serverUpdatedAt, clientWrittenAt);
        }
      } catch (_) {}
    }
  } catch (e) {
    console.warn('Publish device presence note:', e?.message || e);
  }
}

/**
 * Dengarkan seluruh perangkat aktif (Utama & Sekunder) di toko ini secara realtime.
 */
export function listenToDevicesPresence(callback) {
  if (!db) return null;
  const storeId = getStoreId();
  if (!storeId) return null;
  try {
    const docRef = doc(db, 'stores', storeId, 'config', 'devices_presence');
    const myId = getDeviceId();
    return onSnapshot(docRef, (snap) => {
      if (typeof callback === 'function') {
        const data = snap.exists() ? snap.data() : null;
        const devices = (data && data.devices && typeof data.devices === 'object') ? data.devices : {};
        if (!snap.metadata?.hasPendingWrites && devices[myId]?.serverUpdatedAt) {
          maybeCalibrateServerClock(devices[myId].serverUpdatedAt, devices[myId].clientWrittenAt);
        }
        callback(devices);
      }
    }, (err) => {
      console.warn('Listen devices presence error:', err?.message || err);
    });
  } catch (_) {
    return null;
  }
}

/**
 * Ambil registri perangkat toko secara langsung (one-shot).
 */
export async function fetchDevicesPresenceDirect(storeIdOverride = null) {
  if (!db) return {};
  const storeId = storeIdOverride || getStoreId();
  if (!storeId) return {};
  try {
    const docRef = doc(db, 'stores', storeId, 'config', 'devices_presence');
    const snap = await getDoc(docRef);
    if (snap && snap.exists()) {
      const data = snap.data();
      const devices = (data && data.devices && typeof data.devices === 'object') ? data.devices : {};
      const mine = devices[getDeviceId()];
      if (mine?.serverUpdatedAt) {
        maybeCalibrateServerClock(mine.serverUpdatedAt, mine.clientWrittenAt);
      }
      return devices;
    }
  } catch (e) {
    console.warn('Fetch devices presence direct note:', e?.message || e);
  }
  return {};
}

/**
 * Dengarkan keberadaan Host Kasir dari Cloud Firestore
 */
export function listenToHostPresence(callback) {
  if (!db) return null;
  const storeId = getStoreId();
  if (!storeId) return null;
  try {
    const docRef = doc(db, 'stores', storeId, 'config', 'host_presence');
    return onSnapshot(docRef, (snap) => {
      if (typeof callback === 'function') {
        callback(snap.exists() ? snap.data() : null);
      }
    }, (err) => {
      console.warn('Listen host presence error:', err.message);
    });
  } catch (e) {
    return null;
  }
}

/**
 * Dengarkan dokumen otoritatif Kasir Utama (`host_authority`) secara realtime.
 */
export function listenToHostAuthority(callback) {
  if (!db) return null;
  const storeId = getStoreId();
  if (!storeId) return null;
  try {
    const docRef = doc(db, 'stores', storeId, 'config', 'host_authority');
    const myId = getDeviceId();
    return onSnapshot(docRef, (snap) => {
      if (typeof callback === 'function') {
        const authData = snap.exists() ? snap.data() : null;
        if (!snap.metadata?.hasPendingWrites && authData?.deviceId === myId && authData?.serverUpdatedAt) {
          maybeCalibrateServerClock(authData.serverUpdatedAt, authData.clientWrittenAt);
        }
        callback(authData);
      }
    }, (err) => {
      console.warn('Listen host authority error:', err?.message || err);
    });
  } catch (e) {
    return null;
  }
}

/**
 * Ambil dokumen otoritatif Kasir Utama (`host_authority`) secara langsung (one-shot).
 */
export async function fetchHostAuthorityDirect(storeIdOverride = null) {
  if (!db) return null;
  const storeId = storeIdOverride || getStoreId();
  if (!storeId) return null;
  try {
    const docRef = doc(db, 'stores', storeId, 'config', 'host_authority');
    const snap = await getDoc(docRef);
    if (snap && snap.exists()) {
      const authData = snap.data();
      if (authData?.deviceId === getDeviceId() && authData?.serverUpdatedAt) {
        maybeCalibrateServerClock(authData.serverUpdatedAt, authData.clientWrittenAt);
      }
      return authData;
    }
  } catch (e) {
    console.warn('Fetch host authority direct note:', e?.message || e);
  }
  return null;
}

/**
 * Ambil status keberadaan Host Kasir secara langsung (one-shot direct fetch)
 */
export async function fetchHostPresenceDirect(storeIdOverride = null) {
  if (!db) return null;
  const storeId = storeIdOverride || getStoreId();
  if (!storeId) return null;
  try {
    const docRef = doc(db, 'stores', storeId, 'config', 'host_presence');
    const snap = await getDoc(docRef);
    if (snap && snap.exists()) {
      return snap.data();
    }
  } catch (e) {
    console.warn('Fetch host presence direct note:', e.message);
  }
  return null;
}

/**
 * Ambil Kasir Utama efektif: prioritaskan `host_authority` bila fresh online,
 * lalu fallback ke `host_presence` legacy (perangkat belum update).
 */
export async function fetchEffectiveMainHostDirect(storeIdOverride = null) {
  const [auth, legacy] = await Promise.all([
    fetchHostAuthorityDirect(storeIdOverride),
    fetchHostPresenceDirect(storeIdOverride)
  ]);
  const now = getSyncedNowMs();
  if (isHostRecordOnline(auth, now)) {
    return { ...auth, source: 'authority' };
  }
  if (isHostRecordOnline(legacy, now)) {
    return { ...legacy, source: 'legacy_presence' };
  }
  return auth || legacy || null;
}

// ==================== SAAS LICENSE MANAGEMENT & VERIFICATION ====================

/**
 * Super Admin: Buat & Simpan Kode Lisensi Baru ke Firestore
 */
export async function superAdminGenerateLicense(licenseData) {
  if (!licenseData || !licenseData.licenseKey) {
    return { success: false, message: 'Kode lisensi tidak valid' };
  }
  if (!db) return { success: false, message: 'Database cloud belum terhubung' };

  try {
    const key = String(licenseData.licenseKey).trim().toUpperCase();
    const licRef = doc(db, 'licenses', key);
    
    const existing = await getDoc(licRef);
    if (existing.exists()) {
      return { success: false, message: 'Kode lisensi ini sudah pernah dibuat sebelumnya' };
    }

    const tier = licenseData.tier || 'LIFETIME_STANDARD';
    const durationDays = Number(licenseData.durationDays || 0) > 0
      ? Number(licenseData.durationDays)
      : (tier === TRIAL_TIER ? 7 : null);
    const docData = {
      licenseKey: key,
      tier,
      durationDays,
      // Untuk trial: expiresAt dihitung saat klaim pertama agar 7 hari mulai dari aktivasi.
      expiresAt: null,
      clientName: licenseData.clientName || 'UMKM Mitra',
      clientPhone: licenseData.clientPhone || '',
      notes: licenseData.notes || '',
      status: 'active', // 'active' (tersedia) | 'claimed' (sudah dipakai) | 'revoked' (dibekukan)
      claimedByStoreId: null,
      claimedAt: null,
      claimedDevice: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    await setDoc(licRef, docData);
    return { success: true, license: docData };
  } catch (err) {
    console.error('Error in superAdminGenerateLicense:', err);
    if (err && err.code === 'permission-denied') {
      return { success: false, message: 'Penerbitan via aplikasi dimatikan (aturan anti-pemalsuan). Terbitkan kunci via Firebase Console: Firestore > licenses > Add document.' };
    }
    return { success: false, message: err.message || 'Gagal menyimpan lisensi ke cloud' };
  }
}

/**
 * Super Admin: Ambil Seluruh Daftar Lisensi
 */
export async function superAdminFetchAllLicenses() {
  if (!db) return [];
  try {
    const q = query(collection(db, 'licenses'), orderBy('createdAt', 'desc'), limit(100));
    const snap = await getDocs(q);
    const list = [];
    snap.forEach(docSnap => {
      list.push(docSnap.data());
    });
    return list;
  } catch (err) {
    console.warn('Fetch all licenses fallback without orderBy index:', err);
    try {
      const snap = await getDocs(collection(db, 'licenses'));
      const list = [];
      snap.forEach(docSnap => {
        list.push(docSnap.data());
      });
      return list.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    } catch (e2) {
      console.error('Failed to fetch licenses:', e2);
      return [];
    }
  }
}

/**
 * Super Admin: Bekukan atau cabut lisensi
 */
export async function superAdminRevokeLicense(licenseKey) {
  if (!db || !licenseKey) return false;
  try {
    const key = String(licenseKey).trim().toUpperCase();
    const licRef = doc(db, 'licenses', key);
    await setDoc(licRef, {
      status: 'revoked',
      updatedAt: new Date().toISOString()
    }, { merge: true });
    return true;
  } catch (err) {
    console.error('Failed to revoke license:', err);
    return false;
  }
}

/**
 * Middleware: Verifikasi dan Klaim Lisensi untuk Toko Baru / Upgrade Toko
 */
export async function verifyAndClaimLicense(licenseKey, storeId, deviceFingerprint) {
  if (!licenseKey) return { success: false, message: 'Kode lisensi wajib diisi' };
  const key = String(licenseKey).trim().toUpperCase();
  const cleanId = String(storeId).toLowerCase().replace(/[^a-z0-9_-]/g, '_');

  if (!db) {
    // Aktivasi BARU wajib online — titik ini dulu meloloskan kunci palsu
    // ber-checksum valid saat offline. Pengguna berlisensi yang sedang offline
    // tidak terdampak (tetap jalan dari cache + restore fail-open).
    return {
      success: false,
      message: 'Aktivasi pertama butuh koneksi internet. Hubungkan dulu, lalu aktivasi lagi.'
    };
  }

  try {
    const licRef = doc(db, 'licenses', key);
    const licSnap = await getDoc(licRef);

    if (!licSnap.exists()) {
      return { 
        success: false,
        definitive: true,
        message: 'Kode lisensi tidak terdaftar di sistem pusat Aristotle POS. Pastikan Anda memasukkan lisensi resmi.' 
      };
    }

    const licData = licSnap.data();

    if (licData.status === 'revoked') {
      return { 
        success: false,
        definitive: true,
        message: 'Kode lisensi ini telah dibekukan / dicabut oleh developer.' 
      };
    }

    if (licData.status === 'claimed' && licData.claimedByStoreId && licData.claimedByStoreId !== cleanId) {
      return { 
        success: false,
        definitive: true,
        message: `Kode lisensi ini sudah digunakan oleh toko lain (${licData.claimedByStoreId}). Setiap toko wajib memiliki lisensi unik tersendiri.` 
      };
    }

    const claimTime = new Date().toISOString();
    const tier = licData.tier || 'LIFETIME_STANDARD';
    const alreadyOwnedByStore = licData.status === 'claimed' && licData.claimedByStoreId === cleanId;
    const claimStartedAt = alreadyOwnedByStore && licData.claimedAt ? licData.claimedAt : claimTime;
    const expiresAt = resolveLicenseExpiry(licData, claimStartedAt);

    // Tolak kode yang masa berlakunya sudah habis (mis. trial yang belum sempat dipakai).
    if (expiresAt && Date.parse(expiresAt) <= getSyncedNowMs()) {
      return {
        success: false,
        definitive: true,
        expired: true,
        message: tier === TRIAL_TIER
          ? 'Masa trial 7 hari untuk kode ini sudah berakhir. Minta kode lisensi resmi untuk melanjutkan.'
          : 'Masa berlaku kode lisensi ini sudah berakhir.'
      };
    }

    await setDoc(licRef, {
      status: 'claimed',
      claimedByStoreId: cleanId,
      claimedAt: licData.claimedAt || claimTime,
      claimedDevice: deviceFingerprint || null,
      expiresAt: expiresAt || null,
      updatedAt: claimTime
    }, { merge: true });

    const regRef = doc(db, 'stores_registry', cleanId);
    await setDoc(regRef, {
      licenseStatus: 'licensed',
      licenseKey: key,
      licenseTier: tier,
      licenseExpiresAt: expiresAt || null,
      licensedAt: claimTime,
      updatedAt: claimTime
    }, { merge: true });

    const confRef = doc(db, 'stores', cleanId, 'data', 'config');
    await setDoc(confRef, {
      license: {
        isLicensed: true,
        tier,
        licenseKey: key,
        expiresAt: expiresAt || null,
        activatedAt: claimTime
      },
      updatedAt: claimTime
    }, { merge: true });

    return {
      success: true,
      tier,
      licenseKey: key,
      expiresAt: expiresAt || null,
      clientName: licData.clientName
    };
  } catch (err) {
    console.error('Error verifying license in cloud:', err);
    return { 
      success: false, 
      message: 'Gagal memvalidasi lisensi: ' + (err.message || 'Koneksi error') 
    };
  }
}

/**
 * STANDAR INDUSTRI — Pemulihan entitlement lisensi dari cloud.
 *
 * Sumber kebenaran = cloud (`stores_registry/{storeId}` + `licenses/{key}`).
 * Cache lokal = hanya untuk mode offline. Aturan main:
 *  1. Offline / DB mati → percaya cache lokal apa adanya (fail-open, kasir tetap jalan).
 *  2. Cloud bilang licensed + key belum revoked → tulis ulang cache lokal (pulihkan).
 *  3. Cloud bilang revoked → hapus cache lokal (kill-switch, hanya saat online).
 *  4. TIDAK PERNAH downgrade ke demo hanya karena data cloud tidak ada / tidak terbaca
 *     (mencegah user berbayar terkunci oleh gangguan jaringan atau aturan lama).
 *  5. Aktivasi offline (pendingSync) diverifikasi ulang saat online pertama kali.
 *
 * @returns {Promise<{ok, offline?, changed: null|'restored'|'pending-verified'|'revoked'|'rejected', note?, tier}>}
 */
export async function restoreStoreLicenseFromCloud(storeId) {
  const cleanId = String(storeId || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  if (!cleanId) return { ok: false, reason: 'no-store', changed: null };

  let local = null;
  try { local = getStoreLicenseStatus(cleanId); } catch (_) {}
  if (!local) return { ok: false, reason: 'no-cache', changed: null };

  // (1) Fail-open: tanpa koneksi, kasir berjalan dengan cache terakhir — tanpa toast, tanpa blokir.
  if (!db || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
    return { ok: true, offline: true, changed: null, tier: local.tier };
  }

  try {
    // Baca entitlement cloud. Gagal baca (izin/jaringan) = fail-open, bukan vonis demo.
    let reg = null;
    try {
      const regSnap = await getDoc(doc(db, 'stores_registry', cleanId));
      if (regSnap.exists()) reg = regSnap.data();
    } catch (_) { reg = null; }

    if (!reg) {
      if (local.isLicensed && local.licenseKey && !local.pendingSync) {
        try { setStoreLicenseLocal(cleanId, { ...local, pendingSync: true }); } catch (_) {}
      }
      return { ok: true, offline: false, changed: null, tier: local.tier };
    }

    // (2) Cloud bilang licensed → pastikan key belum dicabut DAN masih milik toko ini,
    // lalu pulihkan cache. Vonis definitif (revoked/dipakai toko lain) ditegakkan;
    // gagal baca teknis = fail-open.
    if (reg.licenseStatus === 'licensed' && reg.licenseKey) {
      const key = String(reg.licenseKey).trim().toUpperCase();
      let verdict = 'ok'; // 'ok' | 'revoked' | 'rejected' | 'expired'
      let verdictNote = '';
      let cloudTier = reg.licenseTier || 'LIFETIME_STANDARD';
      let cloudExpiresAt = reg.licenseExpiresAt || null;
      try {
        const licSnap = await getDoc(doc(db, 'licenses', key));
        // Bacaan SUKSES tapi dokumen tidak ada = kunci tidak terdaftar (vonis,
        // bukan gangguan). Gagal baca teknis (catch) = fail-open, jangan hukum user.
        if (!licSnap.exists()) {
          verdict = 'rejected';
          verdictNote = 'Kode lisensi tidak terdaftar di sistem pusat. Hubungi developer bila ini lisensi resmi.';
        } else if (licSnap.data()) {
          const ld = licSnap.data();
          if (ld.tier) cloudTier = ld.tier;
          // Kedaluwarsa dihitung dari dokumen lisensi (sumber kebenaran), fallback registry.
          const resolvedExpiry = resolveLicenseExpiry(ld, ld.claimedAt || reg.licensedAt || new Date().toISOString());
          if (resolvedExpiry) cloudExpiresAt = resolvedExpiry;
          if (ld.status === 'revoked') {
            verdict = 'revoked';
          } else if (ld.claimedByStoreId && ld.claimedByStoreId !== cleanId) {
            verdict = 'rejected';
            verdictNote = `Kode lisensi ini terdaftar untuk toko lain (${ld.claimedByStoreId}). Setiap toko wajib memiliki lisensi unik tersendiri.`;
          } else if (cloudExpiresAt && Date.parse(cloudExpiresAt) <= getSyncedNowMs()) {
            verdict = 'expired';
            verdictNote = cloudTier === TRIAL_TIER
              ? 'Masa trial 7 hari telah berakhir. Data tetap aman — aktifkan lisensi resmi untuk transaksi tanpa batas.'
              : 'Masa berlaku lisensi telah berakhir. Aktifkan lisensi resmi untuk melanjutkan.';
          }
        }
      } catch (_) { /* gagal verifikasi = jangan hukum user */ }

      // (3a) Trial / lisensi berjangka habis: bukti positif dari cloud → kembali ke Demo.
      if (verdict === 'expired') {
        try {
          setStoreLicenseLocal(cleanId, {
            isLicensed: false, tier: 'DEMO',
            expiresAt: cloudExpiresAt,
            expiredTrial: cloudTier === TRIAL_TIER,
            registeredAt: new Date().toISOString(), pendingSync: false
          });
        } catch (_) {}
        return { ok: true, offline: false, changed: local.isLicensed ? 'expired' : null, note: verdictNote, tier: 'DEMO' };
      }

      // (3b) Kill-switch: hanya atas vonis positif (revoked / dipakai toko lain).
      if (verdict === 'revoked' || verdict === 'rejected') {
        if (local.isLicensed) {
          try {
            setStoreLicenseLocal(cleanId, {
              isLicensed: false, tier: 'DEMO',
              registeredAt: new Date().toISOString(), pendingSync: false
            });
          } catch (_) {}
          return { ok: true, offline: false, changed: verdict, note: verdictNote, tier: 'DEMO' };
        }
        return { ok: true, offline: false, changed: null, tier: 'DEMO' };
      }

      const sameKey = local.isLicensed && local.licenseKey === key;
      try {
        setStoreLicenseLocal(cleanId, {
          isLicensed: true,
          tier: cloudTier,
          licenseKey: key,
          activatedAt: (sameKey && local.activatedAt) ? local.activatedAt : new Date().toISOString(),
          expiresAt: cloudExpiresAt || null,
          pendingSync: false
        });
      } catch (_) {}
      return { ok: true, offline: false, changed: sameKey ? null : 'restored', tier: cloudTier };
    }

    // (5) Aktivasi offline yang belum pernah terverifikasi → verifikasi sekarang.
    // Vonis definitif (key tak terdaftar / dicabut / milik toko lain) DITEGAKKAN —
    // inilah yang menutup lubang "key dicuri lalu dipakai offline di toko lain".
    // Gagal teknis (jaringan/izin) tetap fail-open.
    if (local.isLicensed && local.pendingSync && local.licenseKey) {
      try {
        const fp = getOrCreateDeviceFingerprint();
        const re = await verifyAndClaimLicense(local.licenseKey, cleanId, fp);
        if (re && re.success) {
          try {
            setStoreLicenseLocal(cleanId, {
              isLicensed: true,
              tier: re.tier || 'LIFETIME_STANDARD',
              licenseKey: local.licenseKey,
              activatedAt: local.activatedAt || new Date().toISOString(),
              expiresAt: re.expiresAt || null,
              pendingSync: false
            });
          } catch (_) {}
          return { ok: true, offline: false, changed: 'pending-verified', tier: re.tier || 'LIFETIME_STANDARD' };
        }
        if (re && re.definitive) {
          try {
            setStoreLicenseLocal(cleanId, {
              isLicensed: false, tier: 'DEMO',
              expiredTrial: Boolean(re.expired),
              registeredAt: new Date().toISOString(), pendingSync: false
            });
          } catch (_) {}
          return { ok: true, offline: false, changed: re.expired ? 'expired' : 'rejected', note: re.message || '', tier: 'DEMO' };
        }
      } catch (_) {}
      // Verifikasi gagal karena teknis (bukan vonis) → tetap fail-open.
      return { ok: true, offline: false, changed: null, tier: local.tier };
    }

    return { ok: true, offline: false, changed: null, tier: local.isLicensed ? local.tier : 'DEMO' };
  } catch (_) {
    return { ok: false, reason: 'error', changed: null };
  }
}



