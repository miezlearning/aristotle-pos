/**
 * Kasir Mami - Module Printer Thermal (58mm / VSC TM-58V) & Cash Drawer
 * Mendukung Browser Print Dialog, Web Bluetooth ESC/POS, dan Web Serial USB Direct
 */

import { state, savePrinterConfig } from '../state.js';
import { GLOBAL_STORAGE_KEYS } from '../config.js';
import { formatRp, formatDateShort, showToast, playClick, escapeHtml, showConfirmDialog } from '../utils.js';
import { syncCustomSelect } from '../customSelect.js';
import { renderQRToContainer } from '../qris.js';
import { getStoreLicenseStatus } from './license.js';
import { getCurrentAppVersion } from './updater.js';
import { 
  syncSavePrinterConfig,
  dispatchRemotePrintJob,
  claimRemotePrintJob,
  cancelRemotePrintJob,
  listenToRemotePrintJobs,
  updateRemotePrintJobStatus,
  waitForRemotePrintJob,
  getDeviceId,
  getDeviceName,
  registerRemotePrintListener,
  syncPublishHostPresence,
  syncHeartbeatHostAuthority,
  claimMainCashierHost,
  transferMainCashierHost,
  releaseMainCashierHost,
  syncPublishDevicePresence,
  listenToDevicesPresence,
  fetchDevicesPresenceDirect,
  listenToHostAuthority,
  fetchHostAuthorityDirect,
  listenToHostPresence,
  fetchHostPresenceDirect,
  fetchEffectiveMainHostDirect,
  extractTimestampMs,
  getSyncedNowMs,
  isServerClockCalibrated
} from '../firebase.js';

// State koneksi hardware di runtime
let bluetoothDevice = null;
let bluetoothCharacteristic = null;
let serialPort = null;
let serialWriter = null;
let usbDevice = null;
let usbEndpointOut = null;
let usbInterfaceNumber = null;

function isWebBluetoothLive() {
  if (bluetoothDevice && bluetoothDevice.gatt && !bluetoothDevice.gatt.connected) {
    bluetoothCharacteristic = null;
  }
  return Boolean(bluetoothCharacteristic && bluetoothDevice && bluetoothDevice.gatt && bluetoothDevice.gatt.connected);
}

function isWebUsbLive() {
  return Boolean(usbDevice && usbDevice.opened && usbEndpointOut !== null);
}

function isSerialLive() {
  return Boolean(serialWriter && serialPort && serialPort.writable);
}

let cachedLocalHwState = null;
let cachedLocalHwAt = 0;
const LOCAL_HW_CACHE_TTL_MS = 350;
function invalidateLocalHardwareCache() {
  cachedLocalHwState = null;
  cachedLocalHwAt = 0;
}

function clearWebUsbHandle() {
  try {
    if (usbDevice && typeof usbDevice.close === 'function') {
      usbDevice.close().catch(() => {});
    }
  } catch (_) {}
  usbDevice = null;
  usbEndpointOut = null;
  usbInterfaceNumber = null;
  invalidateLocalHardwareCache();
}

function clearSerialHandle() {
  if (serialWriter) {
    try { serialWriter.releaseLock(); } catch (_) {}
    serialWriter = null;
  }
  if (serialPort) {
    try {
      if (typeof serialPort.close === 'function') serialPort.close().catch(() => {});
    } catch (_) {}
    serialPort = null;
  }
}

// Cache runtime agar cetak Bluetooth langsung kilat tanpa delay/scan ulang
const bleCharLocatorCache = new Map();
const bleChunkSizeCache = new Map();
let logoRasterCache = { key: '', bytes: null };

// State sesi cetak aktif & pembatalan (Batal Cetak)
let currentPrintSessionId = 0;
let cancelledPrintSessionId = 0;
let activePrintBarTimer = null;
const pendingAutoPrintTimers = new Set();

function createPrintAbortError() {
  const err = new Error('Pencetakan dibatalkan oleh pengguna.');
  err.name = 'AbortError';
  return err;
}

function showActivePrintBar(label = 'Mencetak struk...') {
  try {
    const bar = document.getElementById('activePrintBar');
    const txt = document.getElementById('activePrintBarText');
    if (txt) txt.textContent = label;
    if (bar) {
      bar.classList.remove('hidden');
      bar.classList.add('flex');
    }
    if (activePrintBarTimer) clearTimeout(activePrintBarTimer);
    activePrintBarTimer = setTimeout(() => { hideActivePrintBar(); }, 25000);
  } catch (_) {}
}

function hideActivePrintBar() {
  try {
    if (activePrintBarTimer) {
      clearTimeout(activePrintBarTimer);
      activePrintBarTimer = null;
    }
    const bar = document.getElementById('activePrintBar');
    if (bar) {
      bar.classList.add('hidden');
      bar.classList.remove('flex');
    }
  } catch (_) {}
}

function beginPrintSession(label = 'Mencetak struk...') {
  const sessionId = ++currentPrintSessionId;
  showActivePrintBar(label);
  return sessionId;
}

function isPrintSessionCancelled(sessionId) {
  if (!sessionId) return false;
  return sessionId <= cancelledPrintSessionId;
}

function endPrintSession(sessionId) {
  if (!sessionId || sessionId === currentPrintSessionId) {
    hideActivePrintBar();
  }
}

export function scheduleAutoPrintTask(fn, delayMs = 0) {
  const sessionAnchor = currentPrintSessionId;
  const id = setTimeout(() => {
    pendingAutoPrintTimers.delete(id);
    if (cancelledPrintSessionId >= sessionAnchor && cancelledPrintSessionId > 0) return;
    fn();
  }, delayMs);
  pendingAutoPrintTimers.add(id);
  return id;
}

export function cancelActivePrint() {
  cancelledPrintSessionId = Math.max(cancelledPrintSessionId, currentPrintSessionId);
  currentPrintSessionId++;
  for (const tid of pendingAutoPrintTimers) {
    clearTimeout(tid);
  }
  pendingAutoPrintTimers.clear();
  if (typeof window !== 'undefined' && window.__nativePrintCallbacks) {
    for (const cbId of Object.keys(window.__nativePrintCallbacks)) {
      const cb = window.__nativePrintCallbacks[cbId];
      delete window.__nativePrintCallbacks[cbId];
      try { if (typeof cb === 'function') cb(false, 'Pencetakan dibatalkan oleh pengguna.'); } catch (_) {}
    }
  }
  try {
    if (window.AndroidBridge && typeof window.AndroidBridge.cancelActivePrint === 'function') {
      window.AndroidBridge.cancelActivePrint();
    }
    if (window.WindowsBridge && typeof window.WindowsBridge.cancelActivePrint === 'function') {
      window.WindowsBridge.cancelActivePrint();
    }
  } catch (_) {}
  isPrinterActionBusy = false;
  hideActivePrintBar();
  showToast('Pencetakan dibatalkan.', 'info', 2500);
  return true;
}

// Listener hasil print & drawer asinkron dari Native Android Bridge (Zero UI Freeze)
let lastNativeBluetoothError = '';
let lastNativeKickDrawerError = '';

if (typeof window !== 'undefined') {
  window.__onNativePrintResult = function(callbackId, success, errorMsg) {
    if (window.__nativePrintCallbacks && typeof window.__nativePrintCallbacks[callbackId] === 'function') {
      window.__nativePrintCallbacks[callbackId](success, errorMsg);
    }
  };

  // Pulihkan printer Bluetooth yang dipilih saat startup APK
  try {
    // 1. Cek dari preferensi Android Native jika tersedia
    if (window.AndroidBridge && typeof window.AndroidBridge.getPreferredPrinter === 'function') {
      const nativePref = window.AndroidBridge.getPreferredPrinter();
      if (nativePref) {
        if (!state.printerConfig) state.printerConfig = {};
        state.printerConfig.bluetoothAddress = nativePref;
      }
    }
    // 2. Cek dari localStorage (seluruh key kasir_*_printer_v1 atau aristotle_printer_config)
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && (k.endsWith('_printer_v1') || k === 'aristotle_printer_config')) {
        const val = localStorage.getItem(k);
        if (val) {
          const parsed = JSON.parse(val);
          if (parsed?.bluetoothAddress && window.AndroidBridge && typeof window.AndroidBridge.setPreferredPrinter === 'function') {
            const curPref = typeof window.AndroidBridge.getPreferredPrinter === 'function'
              ? String(window.AndroidBridge.getPreferredPrinter() || '').trim()
              : '';
            if (curPref.toLowerCase() !== String(parsed.bluetoothAddress).trim().toLowerCase()) {
              window.AndroidBridge.setPreferredPrinter(parsed.bluetoothAddress);
            }
            break;
          }
        }
      }
    }
  } catch (_) {}
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return window.btoa(binary);
}

function withTimeout(promise, ms, errMsg = 'Koneksi ke printer timeout.') {
  let tid = null;
  const timeoutPromise = new Promise((_, reject) => {
    tid = setTimeout(() => {
      const err = new Error(errMsg);
      err.name = 'TimeoutError';
      reject(err);
    }, ms);
  });
  return Promise.race([
    Promise.resolve(promise).finally(() => { if (tid) clearTimeout(tid); }),
    timeoutPromise
  ]);
}

function runNativeCallbackPrint(prefix, dispatchFn, onFallback = null) {
  return new Promise((resolve) => {
    const callbackId = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    window.__nativePrintCallbacks = window.__nativePrintCallbacks || {};
    const timer = setTimeout(() => {
      delete window.__nativePrintCallbacks[callbackId];
      lastNativeBluetoothError = 'Koneksi ke printer timeout (20 detik). Pastikan printer menyala & dekat perangkat.';
      try {
        if (prefix === 'win') {
          window.WindowsBridge?.cancelActivePrint?.();
        } else {
          window.AndroidBridge?.cancelActivePrint?.();
        }
      } catch (_) {}
      resolve(false);
    }, 20000);

    window.__nativePrintCallbacks[callbackId] = (success, errorMsg) => {
      clearTimeout(timer);
      delete window.__nativePrintCallbacks[callbackId];
      lastNativeBluetoothError = errorMsg || '';
      resolve(Boolean(success));
    };

    try {
      dispatchFn(callbackId);
    } catch (err) {
      clearTimeout(timer);
      delete window.__nativePrintCallbacks[callbackId];
      lastNativeBluetoothError = err.message || '';
      if (typeof onFallback === 'function') {
        resolve(Boolean(onFallback(err)));
      } else {
        resolve(false);
      }
    }
  });
}

/**
 * Kirim data raw ke printer Bluetooth Native (Android APK) secara asinkron tanpa memblokir UI
 */
export function sendNativeBluetoothDataAsync(bytes) {
  if (!window.AndroidBridge) return Promise.resolve(false);
  const b64 = bytesToBase64(bytes);

  if (typeof window.AndroidBridge.printBluetoothAsync === 'function') {
    return runNativeCallbackPrint(
      'p',
      (callbackId) => window.AndroidBridge.printBluetoothAsync(b64, callbackId),
      (err) => {
        console.warn('AndroidBridge printBluetoothAsync failed, fallback sync:', err);
        try { return Boolean(window.AndroidBridge.printBluetooth(b64)); } catch (_) { return false; }
      }
    );
  }
  if (typeof window.AndroidBridge.printBluetooth === 'function') {
    try {
      return Promise.resolve(Boolean(window.AndroidBridge.printBluetooth(b64)));
    } catch (e) {
      lastNativeBluetoothError = e.message || '';
      return Promise.resolve(false);
    }
  }
  return Promise.resolve(false);
}

export function sendNativeWindowsRawDataAsync(bytes, printerName = '') {
  if (!window.WindowsBridge || typeof window.WindowsBridge.printRawAsync !== 'function') {
    return Promise.resolve(false);
  }
  const b64 = bytesToBase64(bytes);
  return runNativeCallbackPrint(
    'win',
    (callbackId) => window.WindowsBridge.printRawAsync(b64, String(printerName || ''), callbackId)
  );
}

// ==================== PRINTER MANAGER MODULAR (N PRINTER + PERAN) ====================
// Satu HP menyimpan BANYAK printer Bluetooth, masing-masing dengan peran:
// 'receipt' (struk pelanggan), 'kitchen' (tiket dapur/bar), 'drawer' (laci
// menempel di printer ini). Migrasi otomatis dari 1 alamat lama.
// Web Bluetooth/USB tetap 1 perangkat (keterbatasan API browser) — daftar
// multi-printer berlaku penuh di jalur Native APK.
export const PRINTER_ROLES = [
  { id: 'receipt', label: 'Struk', icon: 'receipt_long' },
  { id: 'kitchen', label: 'Dapur', icon: 'restaurant' },
  { id: 'drawer', label: 'Laci', icon: 'payments' }
];

function genPrinterId() {
  return 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

export function getPrinterList() {
  const cfg = state.printerConfig || {};
  if (Array.isArray(cfg.printers) && cfg.printers.length > 0) return cfg.printers;
  // Migrasi: alamat tunggal lama menjadi 1 entri dengan semua peran.
  if (cfg.bluetoothAddress) {
    return [{
      id: genPrinterId(),
      name: cfg.bluetoothName || 'Printer Kasir',
      address: cfg.bluetoothAddress,
      transport: 'bluetooth',
      roles: ['receipt', 'kitchen', 'drawer'],
      enabled: true
    }];
  }
  return [];
}

export function savePrinterList(list) {
  if (!state.printerConfig) state.printerConfig = {};
  state.printerConfig.printers = Array.isArray(list) ? list : [];
  // Sinkronkan alamat tunggal lama = printer BT aktif pertama (kompat kode lama).
  const firstBt = state.printerConfig.printers.find(p => p && p.enabled && p.transport === 'bluetooth' && p.address);
  if (firstBt) {
    state.printerConfig.bluetoothAddress = firstBt.address;
    state.printerConfig.bluetoothName = firstBt.name || '';
  } else if (state.printerConfig.printers.length === 0) {
    state.printerConfig.bluetoothAddress = '';
    state.printerConfig.bluetoothName = '';
  }
  try { savePrinterConfig(state.printerConfig); } catch (_) {}
  invalidateLocalHardwareCache();
  // Hardware printer list bersifat LOKAL per perangkat (tidak ditimpa ke data/config cloud).
  // Publikasikan status ketersediaan printer ke registri kehadiran perangkat toko.
  try { pulseDevicePresence(true); } catch (_) {}
}

export function getPrintersByRole(role) {
  return getPrinterList().filter(p => p && p.enabled && Array.isArray(p.roles) && p.roles.includes(role));
}

function setActivePrinterAddress(address) {
  try {
    if (window.AndroidBridge && typeof window.AndroidBridge.setPreferredPrinter === 'function' && address) {
      const currentPref = typeof window.AndroidBridge.getPreferredPrinter === 'function'
        ? String(window.AndroidBridge.getPreferredPrinter() || '').trim()
        : '';
      if (currentPref.toLowerCase() !== String(address).trim().toLowerCase()) {
        window.AndroidBridge.setPreferredPrinter(address);
      }
    }
    if (window.WindowsBridge && typeof window.WindowsBridge.setPreferredPrinter === 'function') {
      const str = String(address || '').trim();
      if (str.startsWith('winspool:')) {
        window.WindowsBridge.setPreferredPrinter(str.slice(9));
      } else if (str.startsWith('usbdirect:')) {
        window.WindowsBridge.setPreferredPrinter(str);
      }
    }
  } catch (_) {}
}

// Kirim byte ke SATU entri printer (Android BT atau Windows Spooler).
async function sendBytesToPrinterEntry(entry, bytes) {
  if (!entry || !entry.address) return false;
  setActivePrinterAddress(entry.address);
  let ok = false;
  try {
    if (entry.transport === 'winspool' && window.WindowsBridge) {
      const rawAddr = String(entry.address || '').trim();
      const targetName = rawAddr.toLowerCase().startsWith('usbdirect:')
        ? rawAddr
        : (rawAddr.replace(/^winspool:/i, '').trim() || entry.hardwareName || entry.name || '');
      ok = await sendNativeWindowsRawDataAsync(bytes, targetName);
    } else if (window.AndroidBridge) {
      ok = await sendNativeBluetoothDataAsync(bytes);
    }
  } catch (_) {
    ok = false;
  }
  recordPrintResult(entry.address, ok);
  if (entry.transport === 'bluetooth' && window.AndroidBridge) {
    recentBtProbeMap.set(normPrinterAddr(entry.address), {
      ok: Boolean(ok),
      at: Date.now(),
      reason: ok ? '' : (lastNativeBluetoothError || '')
    });
    invalidateLocalHardwareCache();
    try {
      pulseDevicePresence(true);
      if (getDevicePrinterMode() === 'host') pulseHostPresence(true);
    } catch (_) {}
  }
  return ok;
}

// Kipas berurutan ke semua printer berperan (BT bergantian / Windows spooler).
async function fanOutBytesToEntries(entries, bytes, sessionId = null) {
  const androidTransports = ['bluetooth', 'usb', 'serial', 'webusb'];
  const targets = (entries || []).filter(t => t && t.address && (
    (t.transport === 'winspool' && window.WindowsBridge)
    || (androidTransports.includes(t.transport) && window.AndroidBridge)
  ));
  let okCount = 0;
  const failed = [];
  for (const t of targets) {
    if (isPrintSessionCancelled(sessionId)) {
      throw createPrintAbortError();
    }
    const ok = await sendBytesToPrinterEntry(t, bytes);
    if (ok) okCount++;
    else failed.push(t.name || t.address);
  }
  return { okCount, total: targets.length, failed };
}

async function fanOutKickToDrawer(pulseMode = null) {
  const targets = getPrintersByRole('drawer');
  if (targets.length === 0) return { okCount: 0, total: 0, failed: [] };
  let bytes = null;
  try {
    bytes = buildOpenDrawerBytes(pulseMode, { standalone: true });
  } catch (_) {
    return { okCount: 0, total: targets.length, failed: targets.map(t => t.name || t.address) };
  }
  return await fanOutBytesToEntries(targets, bytes);
}

function samePrinter(a, b) {
  return a && b && (a.address || '').toLowerCase() === (b.address || '').toLowerCase();
}

function normPrinterAddr(a) { return String(a || '').trim().toLowerCase(); }

function getPrinterStats() {
  const cfg = state.printerConfig || {};
  return (cfg.printStats && typeof cfg.printStats === 'object') ? cfg.printStats : {};
}

// Catat hasil cetak per alamat (kebenaran fisik per HP). Disimpan lokal saja —
// tanpa sync cloud tiap struk. Otomatis menyegarkan daftar + status laci bila terbuka.
export function recordPrintResult(address, ok) {
  try {
    const key = normPrinterAddr(address);
    if (!key) return;
    if (!state.printerConfig) state.printerConfig = {};
    const stats = getPrinterStats();
    stats[key] = { ok: Boolean(ok), at: new Date().toISOString() };
    state.printerConfig.printStats = stats;
    try { savePrinterConfig(state.printerConfig); } catch (_) {}
    if (document.getElementById('printerListContainer')
      && !document.getElementById('printerConfigModal')?.classList.contains('hidden')) {
      renderPrinterList();
      renderDrawerStatus();
    }
  } catch (_) {}
}

// Waktu cetak-baik terakhir di antara entri: "14:02" (hari ini) / "22/09 14:02".
function lastGoodPrintText(entries) {
  const stats = getPrinterStats();
  let best = null;
  (entries || []).forEach(e => {
    const s = stats[normPrinterAddr(e && e.address)];
    if (s && s.ok && s.at && (!best || s.at > best)) best = s.at;
  });
  if (!best) return null;
  return fmtPrintTime(best);
}

function fmtPrintTime(iso) {
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '-';
    const p = (n) => String(n).padStart(2, '0');
    const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
    return d.toDateString() === new Date().toDateString()
      ? hm
      : `${p(d.getDate())}/${p(d.getMonth() + 1)} ${hm}`;
  } catch (_) { return '-'; }
}

// ==================== PROBE SAMBUNGAN LIVE ====================
let probingPrinterId = null;
let probingNetworkDeviceId = null;
const recentBtProbeMap = new Map(); // addrLower -> { ok: boolean, at: number, reason?: string }
const BT_PROBE_OK_TTL_MS = 180000;
const BT_PROBE_FAIL_TTL_MS = 35000;

function getRecentBtProbe(address) {
  const key = normPrinterAddr(address);
  if (!key) return null;
  const entry = recentBtProbeMap.get(key);
  if (!entry) return null;
  const ttl = entry.ok ? BT_PROBE_OK_TTL_MS : BT_PROBE_FAIL_TTL_MS;
  if (Date.now() - entry.at > ttl) {
    recentBtProbeMap.delete(key);
    return null;
  }
  return entry;
}

function recordBtProbeOutcome(address, ok, reason = '') {
  const key = normPrinterAddr(address);
  if (!key) return;
  recentBtProbeMap.set(key, {
    ok: ok === true,
    at: Date.now(),
    reason: ok === true ? '' : String(reason || '').trim()
  });
}

export function sanitizeLocalPrinterListForPlatform() {
  const cfg = state.printerConfig || {};
  const rawList = Array.isArray(cfg.printers) ? cfg.printers : [];
  let changed = false;
  let cleaned = rawList.slice();
  const nextCfg = { ...cfg };

  if (window.AndroidBridge) {
    cleaned = cleaned.filter(p => {
      if (!p) return false;
      const tr = String(p.transport || '').toLowerCase();
      const addr = String(p.address || '').trim().toLowerCase();
      if (tr === 'winspool' || tr === 'browser') return false;
      if (addr.startsWith('winspool:') || addr.startsWith('usbdirect:') || addr === 'windows-usb-driver') return false;
      return true;
    });

    let btEnabled = false;
    try {
      btEnabled = typeof window.AndroidBridge.isBluetoothEnabled === 'function'
        ? Boolean(window.AndroidBridge.isBluetoothEnabled())
        : false;
    } catch (_) {}

    if (btEnabled) {
      let paired = [];
      try {
        if (typeof window.AndroidBridge.getPairedDevices === 'function') {
          const parsed = JSON.parse(window.AndroidBridge.getPairedDevices() || '[]');
          if (Array.isArray(parsed)) paired = parsed.filter(d => d && d.address);
        }
      } catch (_) {}

      if (paired.length >= 1) {
        const pairedSet = new Set(paired.map(d => String(d.address || '').trim().toLowerCase()).filter(Boolean));
        cleaned = cleaned.filter(p => {
          const tr = String(p.transport || '').toLowerCase();
          if (tr === 'bluetooth') {
            const mac = String(p.address || '').trim().toLowerCase();
            return Boolean(mac && pairedSet.has(mac));
          }
          return true;
        });
        const curMac = String(nextCfg.bluetoothAddress || '').trim().toLowerCase();
        if (curMac && !pairedSet.has(curMac)) {
          nextCfg.bluetoothAddress = '';
          nextCfg.bluetoothName = '';
          changed = true;
        }
      }
    }

    if (['winspool', 'serial', 'webusb'].includes(String(nextCfg.printMethod || '').toLowerCase())) {
      nextCfg.printMethod = 'rawbt';
      changed = true;
    }
  } else if (window.WindowsBridge) {
    const classicMacRe = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i;
    cleaned = cleaned.filter(p => {
      if (!p) return false;
      const tr = String(p.transport || '').toLowerCase();
      const addr = String(p.address || '').trim();
      if (tr === 'rawbt') return false;
      if (tr === 'bluetooth' && classicMacRe.test(addr)) return false;
      return true;
    });

    const hasOtherReceipt = cleaned.some(p => p && p.enabled && Array.isArray(p.roles) && p.roles.includes('receipt'));
    let assignedReceipt = hasOtherReceipt;
    cleaned = cleaned.map(p => {
      const tr = String(p.transport || '').toLowerCase();
      if (tr === 'winspool' && (!Array.isArray(p.roles) || p.roles.length === 0) && !assignedReceipt) {
        assignedReceipt = true;
        changed = true;
        return { ...p, roles: ['receipt', 'kitchen', 'drawer'] };
      }
      return p;
    });

    if (classicMacRe.test(String(nextCfg.bluetoothAddress || '').trim())) {
      nextCfg.bluetoothAddress = '';
      nextCfg.bluetoothName = '';
      changed = true;
    }
    if (String(nextCfg.printMethod || '').toLowerCase() === 'rawbt') {
      nextCfg.printMethod = 'winspool';
      changed = true;
    }
  }

  if (cleaned.length !== rawList.length) {
    changed = true;
  }

  if (changed) {
    state.printerConfig = { ...nextCfg, printers: cleaned };
    savePrinterList(cleaned);
  }
  return changed;
}

export function ensureAndroidBridgePrinterSeeded() {
  if (!window.AndroidBridge) return false;
  const currentList = getPrinterList();
  if (currentList.some(p => p && p.transport === 'bluetooth' && p.address)) {
    return false;
  }
  let paired = [];
  try {
    if (typeof window.AndroidBridge.getPairedDevices === 'function') {
      const parsed = JSON.parse(window.AndroidBridge.getPairedDevices() || '[]');
      if (Array.isArray(parsed)) paired = parsed.filter(d => d && d.address);
    }
  } catch (_) {}
  if (paired.length === 0) return false;

  let liveMac = '';
  let prefMac = '';
  let infoName = '';
  try {
    if (typeof window.AndroidBridge.getConnectedBluetoothAddress === 'function') {
      liveMac = String(window.AndroidBridge.getConnectedBluetoothAddress() || '').trim();
    }
    if (typeof window.AndroidBridge.getPreferredPrinter === 'function') {
      prefMac = String(window.AndroidBridge.getPreferredPrinter() || '').trim();
    }
    if (typeof window.AndroidBridge.getConnectedPrinterInfo === 'function') {
      infoName = String(window.AndroidBridge.getConnectedPrinterInfo() || '').trim();
    }
  } catch (_) {}
  const cfgMac = String(state.printerConfig?.bluetoothAddress || '').trim();
  const wantMac = (liveMac || prefMac || cfgMac).toLowerCase();

  let matched = wantMac ? paired.find(d => String(d.address || '').toLowerCase() === wantMac) : null;
  if (!matched && infoName && !/^usb/i.test(infoName)) {
    matched = paired.find(d => String(d.name || '').trim().toLowerCase() === infoName.toLowerCase());
  }
  if (!matched) {
    const thermalRe = /rpp|pos|mpt|vsc|eppos|kassen|panda|xprinter|printer|thermal|bt|58|80|zj|gprinter|bixolon|epson|star/i;
    matched = paired.find(d => thermalRe.test(String(d.name || '')));
  }
  if (!matched || !matched.address) return false;

  const displayName = String(matched.name || infoName || 'Printer Bluetooth').trim();
  addPrinterEntry({
    name: displayName,
    hardwareName: displayName,
    address: String(matched.address).trim(),
    transport: 'bluetooth'
  });
  invalidateLocalHardwareCache();
  return true;
}

if (typeof window !== 'undefined' && !window.__onNativeProbeResult) {
  window.__onNativeProbeResult = (id, ok, reason = '') => {
    try {
      const cb = (window.__nativeProbeCallbacks || {})[id];
      if (cb) {
        delete window.__nativeProbeCallbacks[id];
        cb(ok === true || ok === 'true', typeof reason === 'string' ? reason : '');
      }
    } catch (_) {}
  };
}

// Uji 1 alamat via native (tanpa kertas) beserta pesan error spesifik dari native.
function probeAddressWithDetail(address) {
  return new Promise((resolve) => {
    if (!window.AndroidBridge || typeof window.AndroidBridge.probeBluetoothPrinterAsync !== 'function') {
      resolve({ ok: null, reason: '' });
      return;
    }
    const cbId = 'probe_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    window.__nativeProbeCallbacks = window.__nativeProbeCallbacks || {};
    const timer = setTimeout(() => {
      try { delete window.__nativeProbeCallbacks[cbId]; } catch (_) {}
      resolve({ ok: null, reason: 'Printer tidak menjawab dalam 20 detik.' });
    }, 20000);
    window.__nativeProbeCallbacks[cbId] = (r, errReason = '') => {
      clearTimeout(timer);
      resolve({ ok: r === true, reason: r === true ? '' : String(errReason || '').trim() });
    };
    try {
      window.AndroidBridge.probeBluetoothPrinterAsync(String(address || ''), cbId);
    } catch (err) {
      clearTimeout(timer);
      try { delete window.__nativeProbeCallbacks[cbId]; } catch (_) {}
      resolve({ ok: false, reason: err?.message || 'Gagal menjalankan pengecekan Bluetooth.' });
    }
  });
}

// Uji 1 alamat via native (tanpa kertas). true/false, null bila tak menjawab.
async function probeAddressOnce(address) {
  const res = await probeAddressWithDetail(address);
  return res.ok;
}

function waitForWindowsStateRefresh(timeoutMs = 1500) {
  return new Promise((resolve) => {
    if (!window.WindowsBridge) {
      resolve(false);
      return;
    }
    let settled = false;
    const onUpdated = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      window.removeEventListener('aristotle-win-state-updated', onUpdated);
      resolve(true);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      window.removeEventListener('aristotle-win-state-updated', onUpdated);
      resolve(false);
    }, timeoutMs);
    window.addEventListener('aristotle-win-state-updated', onUpdated);
    try {
      if (typeof window.WindowsBridge.refreshPrintersNow === 'function') {
        window.WindowsBridge.refreshPrintersNow();
      } else if (typeof window.WindowsBridge.getInstalledPrinters === 'function') {
        window.WindowsBridge.getInstalledPrinters();
      }
    } catch (_) {}
  });
}

export async function probePrinterEntry(id) {
  const entry = getPrinterList().find(p => p.id === id);
  if (!entry || !entry.address) return;
  playClick('tap');
  if (entry.transport === 'winspool' && window.WindowsBridge) {
    probingPrinterId = id;
    renderPrinterList(true);
    await waitForWindowsStateRefresh(1500);
    probingPrinterId = null;
    const match = findWindowsSpoolPrinterInfo(entry);
    updatePrinterUIStatus(true);
    renderPrinterList(true);
    if (!match) {
      showToast(`${entry.name}: printer Windows tidak ditemukan.`, 'warning', 3500);
    } else if (match.isOnline !== false) {
      const portInfo = match.portName ? ` (Port ${match.portName})` : '';
      showToast(`${entry.name}: terhubung & siap cetak${portInfo}.`, 'success', 3500);
    } else {
      const portInfo = match.portName ? ` (Port ${match.portName})` : '';
      showToast(`${entry.name}: ${match.statusText || 'Offline / USB tidak terdeteksi'}${portInfo}.`, 'error', 4500);
    }
    return;
  }
  if (!window.AndroidBridge || typeof window.AndroidBridge.probeBluetoothPrinterAsync !== 'function') {
    if (entry.transport === 'browser') {
      showToast(`${entry.name || 'Printer USB'}: mode dialog browser tidak bisa membaca kabel USB. Klik Tes untuk uji cetak.`, 'info', 3500);
    } else if (entry.transport === 'rawbt') {
      showToast(`${entry.name || 'RawBT'}: status kabel/Bluetooth dicek di aplikasi RawBT.`, 'info', 3500);
    } else if (entry.transport === 'webusb') {
      await verifyLiveBrowserTransports();
      const ok = isWebUsbLive();
      showToast(ok ? `${entry.name}: WebUSB terhubung.` : `${entry.name}: kabel WebUSB terputus atau belum tersambung.`, ok ? 'success' : 'warning', 3000);
    } else if (entry.transport === 'serial') {
      await verifyLiveBrowserTransports();
      const ok = isSerialLive();
      showToast(ok ? `${entry.name}: port USB Serial terhubung.` : `${entry.name}: port USB Serial terputus atau belum tersambung.`, ok ? 'success' : 'warning', 3000);
    } else {
      let ok = isWebBluetoothLive();
      if (!ok && navigator.bluetooth && typeof navigator.bluetooth.getDevices === 'function') {
        try { ok = await autoReconnectBluetooth(); } catch (_) {}
      }
      showToast(ok ? `${entry.name}: Bluetooth terhubung.` : `${entry.name}: Bluetooth terputus atau belum tersambung.`, ok ? 'success' : 'warning', 3000);
    }
    invalidateLocalHardwareCache();
    updatePrinterUIStatus(true);
    renderPrinterList(true);
    try { pulseDevicePresence(true); } catch (_) {}
    return;
  }
  probingPrinterId = id;
  renderPrinterList(true);
  const probeRes = await probeAddressWithDetail(entry.address);
  const ok = probeRes.ok;
  const reason = probeRes.reason || '';
  probingPrinterId = null;
  recordBtProbeOutcome(entry.address, ok === true, reason);
  if (ok === true && window.AndroidBridge && typeof window.AndroidBridge.setPreferredPrinter === 'function') {
    try { window.AndroidBridge.setPreferredPrinter(entry.address); } catch (_) {}
  }
  invalidateLocalHardwareCache();
  updatePrinterUIStatus(true);
  renderPrinterList(true);
  try {
    pulseDevicePresence(true);
    if (getDevicePrinterMode() === 'host') pulseHostPresence(true);
  } catch (_) {}
  if (ok === null) {
    showToast(`${entry.name || 'Printer'} (Bluetooth): ${reason || 'tidak jawab (20 detik).'}`, 'warning', 3800);
  } else {
    showToast(
      ok
        ? `${entry.name || 'Printer'} (Bluetooth): terhubung & siap cetak.`
        : `${entry.name || 'Printer'} (Bluetooth): ${reason || 'tidak ketemu. Nyalakan printer, dekatkan HP.'}`,
      ok ? 'success' : 'error',
      4200
    );
  }
}

// ==================== AKHIR PRINTER MANAGER ====================

/**
 * Buka laci kasir native secara asinkron tanpa memblokir UI
 */
export function sendNativeKickDrawerAsync() {
  return new Promise((resolve) => {
    if (!window.AndroidBridge) return resolve(false);

    if (typeof window.AndroidBridge.kickDrawerAsync === 'function') {
      const callbackId = 'kd_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
      window.__nativePrintCallbacks = window.__nativePrintCallbacks || {};
      const timer = setTimeout(() => {
        delete window.__nativePrintCallbacks[callbackId];
        lastNativeKickDrawerError = 'Koneksi ke printer timeout (15 detik).';
        resolve(false);
      }, 15000);

      window.__nativePrintCallbacks[callbackId] = (success, errorMsg) => {
        clearTimeout(timer);
        delete window.__nativePrintCallbacks[callbackId];
        lastNativeKickDrawerError = errorMsg || '';
        resolve(Boolean(success));
      };

      try {
        window.AndroidBridge.kickDrawerAsync(callbackId);
      } catch (err) {
        clearTimeout(timer);
        delete window.__nativePrintCallbacks[callbackId];
        lastNativeKickDrawerError = err.message || '';
        try {
          const ok = window.AndroidBridge.kickDrawer();
          resolve(Boolean(ok));
        } catch (_) {
          resolve(false);
        }
      }
    } else if (typeof window.AndroidBridge.kickDrawer === 'function') {
      try {
        const ok = window.AndroidBridge.kickDrawer();
        resolve(Boolean(ok));
      } catch (e) {
        lastNativeKickDrawerError = e.message || '';
        resolve(false);
      }
    } else {
      resolve(false);
    }
  });
}

/**
 * Konversi Gambar Base64 menjadi Byte Array ESC/POS Raster (GS v 0)
 * Menggunakan algoritma Floyd-Steinberg Error Diffusion Dithering + Kontras Adaptif
 * Menghasilkan cetakan logo yang sangat tajam, halus, dan bertekstur pada printer thermal (58mm / 80mm)
 */
export async function convertImageToEscPosRaster(base64Data, maxWidth = null) {
  const paperWidth = state.printerConfig?.paperWidth || '58mm';
  const resolvedMaxWidth = maxWidth || (paperWidth === '80mm' ? 384 : 288);
  const cacheKey = base64Data ? `${resolvedMaxWidth}:${base64Data}` : '';
  if (cacheKey && logoRasterCache.key === cacheKey && logoRasterCache.bytes) {
    return logoRasterCache.bytes;
  }

  return new Promise((resolve) => {
    if (!base64Data) return resolve(new Uint8Array(0));
    const img = new Image();
    img.crossOrigin = 'Anonymous';
    img.onload = () => {
      let w = img.width;
      let h = img.height;
      if (w > resolvedMaxWidth) {
        h = Math.round((h * resolvedMaxWidth) / w);
        w = resolvedMaxWidth;
      }
      w = Math.floor(w / 8) * 8; // Wajib kelipatan 8 bit untuk format raster
      if (w <= 0 || h <= 0) return resolve(new Uint8Array(0));

      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
      }

      const imgData = ctx.getImageData(0, 0, w, h);
      const data = imgData.data;
      const bytesWidth = w / 8;

      // 1. Ekstraksi matriks Grayscale dengan Alpha Blending ke putih & Kurva Kontras
      const gray = new Float32Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const idx = (y * w + x) * 4;
          const alpha = data[idx + 3] / 255;
          // Komposisi warna dengan background putih (jika PNG transparan)
          const r = data[idx] * alpha + 255 * (1 - alpha);
          const g = data[idx + 1] * alpha + 255 * (1 - alpha);
          const b = data[idx + 2] * alpha + 255 * (1 - alpha);
          // Luminansi standar optik CIE: mata manusia peka pada hijau dan merah
          let lum = 0.299 * r + 0.587 * g + 0.114 * b;
          // Tingkatkan kontras sedikit (+20%) agar teks di dalam logo tajam pekat
          lum = ((lum - 128) * 1.2) + 128;
          gray[y * w + x] = Math.max(0, Math.min(255, lum));
        }
      }

      // 2. Terapkan Floyd-Steinberg Error Diffusion Dithering
      const bits = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const currentIdx = y * w + x;
          const oldVal = gray[currentIdx];
          let newVal;
          let err;
          // Ambang batas noise: bersihkan bintik kotor di background putih dan solidkan hitam pekat
          if (oldVal >= 250) {
            newVal = 255;
            err = 0;
          } else if (oldVal <= 15) {
            newVal = 0;
            err = 0;
          } else {
            newVal = oldVal < 128 ? 0 : 255;
            err = oldVal - newVal;
          }
          bits[currentIdx] = (newVal === 0) ? 1 : 0; // 1 = titik panas hitam thermal

          // Sebar sisa error kuantisasi ke tetangga (Floyd-Steinberg kernel: 7/16, 3/16, 5/16, 1/16)
          if (err !== 0) {
            if (x + 1 < w) {
              gray[currentIdx + 1] += (err * 7) / 16;
            }
            if (y + 1 < h) {
              if (x > 0) {
                gray[(y + 1) * w + (x - 1)] += (err * 3) / 16;
              }
              gray[(y + 1) * w + x] += (err * 5) / 16;
              if (x + 1 < w) {
                gray[(y + 1) * w + (x + 1)] += (err * 1) / 16;
              }
            }
          }
        }
      }

      // 3. Konversi susunan bit ke perintah byte array GS v 0 ESC/POS
      const rasterBytes = [];
      // Align Center: ESC a 1
      rasterBytes.push(0x1B, 0x61, 0x01);
      // Header GS v 0 m xL xH yL yH
      const xL = bytesWidth % 256;
      const xH = Math.floor(bytesWidth / 256);
      const yL = h % 256;
      const yH = Math.floor(h / 256);
      rasterBytes.push(0x1D, 0x76, 0x30, 0x00, xL, xH, yL, yH);

      for (let y = 0; y < h; y++) {
        for (let x = 0; x < bytesWidth; x++) {
          let byte = 0;
          for (let bit = 0; bit < 8; bit++) {
            const px = x * 8 + bit;
            if (bits[y * w + px] === 1) {
              byte |= (0x80 >> bit);
            }
          }
          rasterBytes.push(byte);
        }
      }

      // Reset Align: ESC a 0
      rasterBytes.push(0x1B, 0x61, 0x00);
      rasterBytes.push(0x0A); // Line feed pasca logo
      // Pulihkan mode text murni
      rasterBytes.push(0x1B, 0x40);
      rasterBytes.push(0x1B, 0x74, 0x00);
      const out = new Uint8Array(rasterBytes);
      if (cacheKey) {
        logoRasterCache = { key: cacheKey, bytes: out };
      }
      resolve(out);
    };
    img.onerror = () => resolve(new Uint8Array(0));
    img.src = base64Data;
  });
}

/**
 * Buat text struk 58mm persis sesuai struktur struk thermal modern
 * Pure ASCII Sanitized: Bebas anomali karakter (Rupiah bersih, tanpa 'Rpá')
 */
/**
 * Bersihkan karakter unicode yang bisa merusak printer thermal
 */
function cleanAscii(text) {
  return String(text || '')
    .replace(/[\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/g, ' ')
    .replace(/[^\x20-\x7E\n]/g, '')
    .trim();
}

/**
 * Helper untuk membuat garis pembatas berdasarkan style dan lebar kertas
 */
export function getDividerString(style, width = 32) {
  const w = width || 32;
  switch (style) {
    case 'dotted':
      return '.'.repeat(w);
    case 'double':
      return '='.repeat(w);
    case 'star':
      return '*'.repeat(w);
    case 'solid':
      return '_'.repeat(w);
    case 'dashed':
    default:
      return '-'.repeat(w);
  }
}

export function generateReceiptPlainText(tx, customConfig = null) {
  const cfg = customConfig || state.printerConfig || {};
  const width = cfg.paperWidth === '80mm' ? 48 : 32;
  const dividerStyle = cfg.dividerStyle || 'dashed';
  const itemStyle = cfg.itemPriceStyle || 'compact';
  const divider = getDividerString(dividerStyle, width);

  const padCenter = (text) => {
    const str = cleanAscii(text);
    if (str.length >= width) return str.substring(0, width);
    const leftPad = Math.floor((width - str.length) / 2);
    const rightPad = width - str.length - leftPad;
    return ' '.repeat(leftPad) + str + ' '.repeat(rightPad);
  };

  const padBetween = (left, right) => {
    const lStr = cleanAscii(left);
    const rStr = cleanAscii(right);
    const space = width - lStr.length - rStr.length;
    if (space < 1) {
      return lStr.substring(0, Math.max(1, width - rStr.length - 1)) + ' ' + rStr;
    }
    return lStr + ' '.repeat(space) + rStr;
  };

  const storeName = cfg.headerStoreName || state.storeProfile?.name || 'Toko Utama';
  const tagline = cfg.headerTagline || '';
  const address = cfg.headerAddress || state.storeProfile?.city || '';
  const phone = cfg.headerPhone || state.auth?.phone || '';
  const cashier = cfg.cashierName || state.auth?.ownerName || 'Kasir';
  
  const d = tx.date ? new Date(tx.date) : new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const txDate = `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`;
  const rawOrder = String(tx.orderName || '01').replace(/^NO ANTRIAN:?\s*/i, '');
  const method = tx.method || 'TUNAI';

  let lines = [];
  // 1. Header Toko (Center)
  lines.push(padCenter(storeName));
  if (tagline) lines.push(padCenter(tagline));
  if (address) lines.push(padCenter(address));
  if (phone) lines.push(padCenter(phone));
  lines.push(padCenter(`No. Kwitansi   #${tx.id ? tx.id.replace('TX-', '') : '001'}`));

  // 2. Waktu Pesan & Kasir
  lines.push(padBetween('Waktu Pesan', txDate));
  lines.push(padBetween('Kasir', cleanAscii(cashier)));
  lines.push(divider);

  // 3. Daftar Item (Contoh: 2x Kopi Susu   30.000)
  if (Array.isArray(tx.items)) {
    tx.items.forEach(item => {
      const itemName = cleanAscii(item.name || 'Item');
      const prefix = `${item.qty}x `;
      const addOns = Array.isArray(item.addOns) ? item.addOns : [];
      const addOnTotal = addOns.reduce((sum, ao) => sum + (Number(ao.price) || 0), 0);
      const basePrice = (typeof item.basePrice === 'number') ? item.basePrice : Math.max(0, (Number(item.price) || 0) - addOnTotal);
      const hasPricedAddons = addOns.some(ao => Number(ao.price) > 0);

      if (hasPricedAddons) {
        const baseSubtotal = basePrice * item.qty;
        const basePriceStr = formatRp(baseSubtotal).replace('Rp ', '');
        
        if (itemStyle === 'detailed' && item.qty > 1) {
          lines.push(`${prefix}${itemName}`);
          const unitPriceStr = `@ ${formatRp(basePrice).replace('Rp ', '')}`;
          lines.push(padBetween(`   ${unitPriceStr}`, basePriceStr, width));
        } else {
          if ((prefix.length + itemName.length + basePriceStr.length + 1) <= width) {
            lines.push(padBetween(`${prefix}${itemName}`, basePriceStr, width));
          } else {
            lines.push(cleanAscii(`${prefix}${itemName}`));
            lines.push(' '.repeat(Math.max(0, width - basePriceStr.length)) + basePriceStr);
          }
        }

        addOns.forEach(ao => {
          const aoUnit = Number(ao.price) || 0;
          if (aoUnit > 0) {
            const aoSubtotal = aoUnit * item.qty;
            const aoPriceStr = formatRp(aoSubtotal).replace('Rp ', '');
            const aoLabel = cleanAscii(`   + ${ao.name}${item.qty > 1 ? ` (${item.qty}x)` : ''}`);
            if ((aoLabel.length + aoPriceStr.length + 1) <= width) {
              lines.push(padBetween(aoLabel, aoPriceStr, width));
            } else {
              lines.push(aoLabel);
              lines.push(' '.repeat(Math.max(0, width - aoPriceStr.length)) + aoPriceStr);
            }
          } else {
            lines.push(`   + ${cleanAscii(ao.name)}`);
          }
        });
      } else {
        const lineTotal = item.subtotal || (item.qty * item.price);
        const priceStr = formatRp(lineTotal).replace('Rp ', '');

        if (itemStyle === 'detailed' && item.qty > 1) {
          lines.push(`${prefix}${itemName}`);
          const unitPriceStr = `@ ${formatRp(item.price).replace('Rp ', '')}`;
          lines.push(padBetween(`   ${unitPriceStr}`, priceStr, width));
        } else {
          if ((prefix.length + itemName.length + priceStr.length + 1) <= width) {
            lines.push(padBetween(`${prefix}${itemName}`, priceStr, width));
          } else {
            lines.push(cleanAscii(`${prefix}${itemName}`));
            lines.push(' '.repeat(Math.max(0, width - priceStr.length)) + priceStr);
          }
        }

        if (addOns.length > 0) {
          addOns.forEach(ao => {
            lines.push(`   + ${cleanAscii(ao.name)}`);
          });
        }
      }

      if (item.note) {
        lines.push(`   * ${cleanAscii(item.note)}`);
      }
    });
  }

  lines.push(divider);

  // 4. Ringkasan Pembayaran
  const rawSubtotal = tx.subtotal || tx.total;
  lines.push(padBetween('Subtotal', formatRp(rawSubtotal)));
  if (tx.discount && tx.discount.amount > 0) {
    const discReason = tx.discount.reason ? `, ${{ rutin: 'Pelanggan', promo: 'Promo', rusak: 'Rusak', acara: 'Acara' }[tx.discount.reason] || tx.discount.reason}` : '';
    const discLabel = tx.discount.type === 'percent' ? `Diskon (${tx.discount.value}%${discReason})` : `Diskon${discReason}`;
    lines.push(padBetween(discLabel, `-${formatRp(tx.discount.amount)}`));
  }
  if (tx.tax && tx.tax.serviceAmt > 0) {
    lines.push(padBetween(`Service (${tx.tax.servicePct}%)`, `+${formatRp(tx.tax.serviceAmt)}`));
  }
  if (tx.tax && tx.tax.taxAmt > 0) {
    lines.push(padBetween(`${tx.tax.label || 'PBJT'} (${tx.tax.taxPct}%)`, `+${formatRp(tx.tax.taxAmt)}`));
  }
  lines.push(padBetween('TOTAL', formatRp(tx.total)));

  if (method === 'TUNAI') {
    lines.push(padBetween('Cash', formatRp(tx.cashGiven || tx.total)));
    const change = (tx.cashGiven || tx.total) - tx.total;
    if (change > 0) {
      lines.push(padBetween('Kembalian', formatRp(change)));
    }
  } else {
    lines.push(padBetween('Metode', 'QRIS (LUNAS)'));
  }

  // 5. Info Sosmed & Ucapan Terima Kasih (Center)
  lines.push(divider);
  if (cfg.footerSocial) {
    lines.push(padCenter(cfg.footerSocial));
  }
  lines.push(padCenter(cfg.footerNote || 'Terimakasih telah berkunjung.'));

  // Watermark Khusus Akun Demo
  const licStatusText = getStoreLicenseStatus(state.storeId);
  if (!licStatusText.isLicensed) {
    lines.push(padCenter('** AKUN DEMO PERCOBAAN **'));
    lines.push(padCenter('Aristotle POS - Maksimal 25 Tx'));
  }

  // 6. NO ANTRIAN (WAJIB ADA - Sesuai Permintaan & Foto)
  if (cfg.showQueueBottom !== false) {
    lines.push(divider);
    lines.push(padCenter(`NO ANTRIAN ${rawOrder.toUpperCase()}`));
    lines.push(divider);
  }

  // Feed baris kosong di akhir (hanya 1 baris agar tidak boros kertas)
  const feeds = Math.max(0, Math.min(2, Number(cfg.feedLines !== undefined ? cfg.feedLines : 1)));
  for (let i = 0; i < feeds; i++) {
    lines.push('');
  }

  return lines.join('\n');
}

function getEscPosFeedLines(cfg = null) {
  const c = cfg || state.printerConfig || {};
  const extra = Math.max(1, Math.min(3, Number(c.feedLines !== undefined ? c.feedLines : 1)));
  // +3 baris dasar agar tulisan terakhir (NO ANTRIAN / Ttd) selalu melewati pisau sobek RPP02N/Putian POS
  return extra + 3;
}

/**
 * Konversi teks & perintah menjadi byte array ESC/POS terstruktur & rapi
 * Menggunakan perintah format native ESC/POS: Center, Bold, Double-Size Queue Number
 */
export async function buildEscPosBytes(tx, kickDrawer = false) {
  const cfg = state.printerConfig || {};
  const commands = [];

  const addBytes = (...bytes) => {
    for (let b of bytes) commands.push(b);
  };

  const addText = (text) => {
    const clean = String(text || '')
      .replace(/[\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/g, ' ')
      .replace(/[^\x20-\x7E\n]/g, '');
    for (let i = 0; i < clean.length; i++) {
      commands.push(clean.charCodeAt(i));
    }
  };

  const padBetween = (left, right, width = 32) => {
    const lStr = String(left || '').trim();
    const rStr = String(right || '').trim();
    const space = width - lStr.length - rStr.length;
    if (space < 1) {
      return lStr.substring(0, Math.max(1, width - rStr.length - 1)) + ' ' + rStr;
    }
    return lStr + ' '.repeat(space) + rStr;
  };

  // 1. Inisialisasi printer (ESC @) & Code Page PC437
  addBytes(0x1B, 0x40);
  addBytes(0x1B, 0x74, 0x00);

  if (!tx) {
    if (kickDrawer) {
      const drawerBytes = buildOpenDrawerBytes();
      for (let b of drawerBytes) commands.push(b);
    }
    return new Uint8Array(commands);
  }

  // 3. Sisipkan Logo Toko jika ada (cached raster agar instan)
  if (cfg.logoBase64 && cfg.showLogo !== false) {
    try {
      // Resolusi optimal thermal: 288 dot (36 byte) untuk 58mm atau 384 dot (48 byte) untuk 80mm
      const targetLogoWidth = (cfg.paperWidth === '80mm') ? 384 : 288;
      const logoRasterBytes = await convertImageToEscPosRaster(cfg.logoBase64, targetLogoWidth);
      for (let b of logoRasterBytes) commands.push(b);
      commands.push(0x1B, 0x40);
      commands.push(0x1B, 0x74, 0x00);
    } catch (e) {
      console.warn('Gagal render logo ESC/POS:', e);
    }
  }

  const storeName = cfg.headerStoreName || state.storeProfile?.name || 'Aristotle POS';
  const tagline = cfg.headerTagline || '';
  const address = cfg.headerAddress || state.storeProfile?.city || '';
  const phone = cfg.headerPhone || state.auth?.phone || '';
  const cashier = cfg.cashierName || state.auth?.ownerName || 'Kasir';
  const social = cfg.footerSocial || '';
  const note = cfg.footerNote || 'Terima kasih telah berkunjung.';

  const d = tx.date ? new Date(tx.date) : new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const txDate = `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`;
  const rawOrder = String(tx.orderName || '01').replace(/^NO ANTRIAN:?\s*/i, '');
  const method = tx.method || 'TUNAI';

  const width = cfg.paperWidth === '80mm' ? 48 : 32;
  const divider = getDividerString(cfg.dividerStyle || 'dashed', width) + '\n';
  const sectionSpacing = cfg.sectionSpacing !== undefined ? Number(cfg.sectionSpacing) : 1;
  const itemStyle = cfg.itemPriceStyle || 'compact';

  // Sesuaikan kerapatan baris (Line Pitch) native printer ESC/POS
  if (sectionSpacing === 0) {
    addBytes(0x1B, 0x33, 24); // ESC 3 24: Kerapatan sangat rapat (hemat kertas)
  } else if (sectionSpacing === 2) {
    addBytes(0x1B, 0x33, 34); // ESC 3 34: Kerapatan longgar & lapang
  } else {
    addBytes(0x1B, 0x32);     // ESC 2: Standar 1/6 inch
  }

  // 4. Header Toko (Align Center, Nama Toko Double-Height + Tebal Elegan)
  addBytes(0x1B, 0x61, 0x01); // Align Center
  addBytes(0x1D, 0x21, 0x01); // Double-Height ON (GS ! 1) - Teks tinggi, gagah & terbaca jelas
  addBytes(0x1B, 0x45, 0x01); // Bold ON
  addText(storeName + '\n');
  addBytes(0x1D, 0x21, 0x00); // Normal Font Size
  addBytes(0x1B, 0x45, 0x00); // Bold OFF

  if (tagline) addText(tagline + '\n');
  if (address) addText(address + '\n');
  if (phone) addText(phone + '\n');
  addText(`No. Kwitansi   #${tx.id ? tx.id.replace('TX-', '') : '001'}\n`);

  // 5. Waktu & Kasir (Align Left)
  addBytes(0x1B, 0x61, 0x00); // Align Left
  addText(padBetween('Waktu Pesan', txDate, width) + '\n');
  addText(padBetween('Kasir', cashier, width) + '\n');
  addText(divider);

  // 6. Daftar Item (Contoh: 2x Kopi Susu   30.000)
  if (Array.isArray(tx.items)) {
    tx.items.forEach(item => {
      const itemName = cleanAscii(item.name || 'Item');
      const prefix = `${item.qty}x `;
      const addOns = Array.isArray(item.addOns) ? item.addOns : [];
      const addOnTotal = addOns.reduce((sum, ao) => sum + (Number(ao.price) || 0), 0);
      const basePrice = (typeof item.basePrice === 'number') ? item.basePrice : Math.max(0, (Number(item.price) || 0) - addOnTotal);
      const hasPricedAddons = addOns.some(ao => Number(ao.price) > 0);

      if (hasPricedAddons) {
        const baseSubtotal = basePrice * item.qty;
        const basePriceStr = formatRp(baseSubtotal).replace('Rp ', '');

        if (itemStyle === 'detailed' && item.qty > 1) {
          addText(`${prefix}${itemName}\n`);
          const unitPriceStr = `@ ${formatRp(basePrice).replace('Rp ', '')}`;
          addText(padBetween(`   ${unitPriceStr}`, basePriceStr, width) + '\n');
        } else {
          if ((prefix.length + itemName.length + basePriceStr.length + 1) <= width) {
            addText(padBetween(`${prefix}${itemName}`, basePriceStr, width) + '\n');
          } else {
            addText(`${prefix}${itemName}\n`);
            addText(' '.repeat(Math.max(0, width - basePriceStr.length)) + basePriceStr + '\n');
          }
        }

        addOns.forEach(ao => {
          const aoUnit = Number(ao.price) || 0;
          if (aoUnit > 0) {
            const aoSubtotal = aoUnit * item.qty;
            const aoPriceStr = formatRp(aoSubtotal).replace('Rp ', '');
            const aoLabel = cleanAscii(`   + ${ao.name}${item.qty > 1 ? ` (${item.qty}x)` : ''}`);
            if ((aoLabel.length + aoPriceStr.length + 1) <= width) {
              addText(padBetween(aoLabel, aoPriceStr, width) + '\n');
            } else {
              addText(aoLabel + '\n');
              addText(' '.repeat(Math.max(0, width - aoPriceStr.length)) + aoPriceStr + '\n');
            }
          } else {
            addText(`   + ${cleanAscii(ao.name)}\n`);
          }
        });
      } else {
        const lineTotal = item.subtotal || (item.qty * item.price);
        const priceStr = formatRp(lineTotal).replace('Rp ', '');

        if (itemStyle === 'detailed' && item.qty > 1) {
          addText(`${prefix}${itemName}\n`);
          const unitPriceStr = `@ ${formatRp(item.price).replace('Rp ', '')}`;
          addText(padBetween(`   ${unitPriceStr}`, priceStr, width) + '\n');
        } else {
          if ((prefix.length + itemName.length + priceStr.length + 1) <= width) {
            addText(padBetween(`${prefix}${itemName}`, priceStr, width) + '\n');
          } else {
            addText(`${prefix}${itemName}\n`);
            addText(' '.repeat(Math.max(0, width - priceStr.length)) + priceStr + '\n');
          }
        }

        if (addOns.length > 0) {
          addOns.forEach(ao => {
            addText(`   + ${cleanAscii(ao.name)}\n`);
          });
        }
      }

      if (item.note) {
        addText(`   * ${cleanAscii(item.note)}\n`);
      }
    });
  }

  addText(divider);

  // 7. Subtotal & TOTAL (Bold)
  const rawSubtotal = tx.subtotal || tx.total;
  addText(padBetween('Subtotal', formatRp(rawSubtotal), width) + '\n');
  if (tx.discount && tx.discount.amount > 0) {
    const discReason = tx.discount.reason ? `, ${{ rutin: 'Pelanggan', promo: 'Promo', rusak: 'Rusak', acara: 'Acara' }[tx.discount.reason] || tx.discount.reason}` : '';
    const discLabel = tx.discount.type === 'percent' ? `Diskon (${tx.discount.value}%${discReason})` : `Diskon${discReason}`;
    addText(padBetween(discLabel, `-${formatRp(tx.discount.amount)}`, width) + '\n');
  }
  if (tx.tax && tx.tax.serviceAmt > 0) {
    addText(padBetween(`Service (${tx.tax.servicePct}%)`, `+${formatRp(tx.tax.serviceAmt)}`, width) + '\n');
  }
  if (tx.tax && tx.tax.taxAmt > 0) {
    addText(padBetween(`${tx.tax.label || 'PBJT'} (${tx.tax.taxPct}%)`, `+${formatRp(tx.tax.taxAmt)}`, width) + '\n');
  }
  addBytes(0x1B, 0x45, 0x01); // Bold ON
  addText(padBetween('TOTAL', formatRp(tx.total), width) + '\n');
  addBytes(0x1B, 0x45, 0x00); // Bold OFF

  // 8. Cash / QRIS & Kembalian
  if (method === 'TUNAI') {
    addText(padBetween('Cash', formatRp(tx.cashGiven || tx.total), width) + '\n');
    const change = (tx.cashGiven || tx.total) - tx.total;
    if (change > 0) {
      addText(padBetween('Kembalian', formatRp(change), width) + '\n');
    }
  } else {
    addText(padBetween('Metode', 'QRIS (LUNAS)', width) + '\n');
  }

  // 9. Info Sosmed & Ucapan Terima Kasih (Align Center)
  addBytes(0x1B, 0x61, 0x00); // Align Left
  addText(divider);
  addBytes(0x1B, 0x61, 0x01); // Align Center
  if (social) {
    addText(social + '\n');
  }
  if (note) {
    addText(note + '\n');
  }

  // Watermark Khusus Akun Demo di Cetakan Thermal ESC/POS
  const licStatusEsc = getStoreLicenseStatus(state.storeId);
  if (!licStatusEsc.isLicensed) {
    addBytes(0x1B, 0x61, 0x01); // Align Center
    addText('** AKUN DEMO PERCOBAAN **\n');
    addText('Aristotle POS - Maksimal 25 Tx\n');
  }

  // 10. NO ANTRIAN BESAR (Double Width & Double Height + Bold - Persis Foto)
  if (cfg.showQueueBottom !== false) {
    addBytes(0x1B, 0x61, 0x00); // Align Left
    addText(divider);
    addBytes(0x1B, 0x61, 0x01); // Align Center
    addBytes(0x1B, 0x45, 0x01); // Bold ON
    addBytes(0x1D, 0x21, 0x11); // Double Width & Height ON
    addText(`NO ANTRIAN ${rawOrder.toUpperCase()}\n`);
    addBytes(0x1D, 0x21, 0x00); // Normal Size
    addBytes(0x1B, 0x45, 0x00); // Bold OFF
    addBytes(0x1B, 0x61, 0x00); // Align Left
  }

  // Feed baris & potong (80mm) LANGSUNG setelah NO ANTRIAN tanpa jeda pulsa laci di tengah
  appendEscPosFeedAndDrawer(commands, cfg, kickDrawer, (cfg.paperWidth || '58mm') === '80mm');

  return new Uint8Array(commands);
}

function appendEscPosFeedAndDrawer(commands, cfg, kickDrawer = false, cut80mm = false) {
  const feedCount = getEscPosFeedLines(cfg);
  commands.push(0x1B, 0x64, feedCount);
  if (cut80mm) {
    commands.push(0x1D, 0x56, 0x42, 0x00);
  }
  if (kickDrawer) {
    const drawerBytes = buildOpenDrawerBytes();
    for (let b of drawerBytes) commands.push(b);
  }
}

/**
 * Mode sinyal pembuka laci (disimpan di printerConfig.drawerPulseMode).
 * Mendukung 'auto', 'pin2', 'pin5', 'panjang', dan 'kompatibel' (DLE DC4 / BEL).
 */
const VALID_DRAWER_PULSE_MODES = ['auto', 'pin2', 'pin5', 'panjang', 'kompatibel'];

export function getDrawerPulseMode() {
  try {
    const sel = document.getElementById('printerDrawerPulseSelect');
    const modal = document.getElementById('printerConfigModal');
    if (sel && modal && !modal.classList.contains('hidden') && VALID_DRAWER_PULSE_MODES.includes(sel.value)) {
      return sel.value;
    }
  } catch (_) {}
  const saved = state.printerConfig?.drawerPulseMode;
  return VALID_DRAWER_PULSE_MODES.includes(saved) ? saved : 'auto';
}

export function saveDrawerPulseMode(mode) {
  const clean = VALID_DRAWER_PULSE_MODES.includes(mode) ? mode : 'auto';
  savePrinterConfig({ drawerPulseMode: clean });
  try { syncSavePrinterConfig(state.printerConfig); } catch (_) {}
  const sel = document.getElementById('printerDrawerPulseSelect');
  if (sel) {
    sel.value = clean;
    try { syncCustomSelect(sel); } catch (_) {}
  }
  const labels = {
    auto: 'Otomatis',
    pin2: 'Pin 2',
    pin5: 'Pin 5',
    panjang: 'Sinyal kuat',
    kompatibel: 'Kompatibel (DLE DC4 / BEL)'
  };
  showToast(`Sinyal pembuka laci disimpan: ${labels[clean] || clean}.`, 'info', 2000);
  return clean;
}

/**
 * Perintah ESC/POS murni untuk membuka laci kasir (Cash Drawer Kick).
 * Jika options.standalone = true, diawali ESC @ agar parser printer bersih tanpa feed kertas.
 */
export function buildOpenDrawerBytes(mode = null, options = null) {
  const m = VALID_DRAWER_PULSE_MODES.includes(mode) ? mode : getDrawerPulseMode();
  const ESC_INIT = [0x1B, 0x40];
  const PIN2 = [0x1B, 0x70, 0x00, 0x32, 0x7D];       // ESC p pin2: on 100ms, off 250ms
  const PIN5 = [0x1B, 0x70, 0x01, 0x32, 0x7D];       // ESC p pin5: on 100ms, off 250ms
  const PIN2_LONG = [0x1B, 0x70, 0x00, 0x64, 0xFA];  // ESC p pin2: on 200ms, off 500ms (laci berat)
  const PIN5_LONG = [0x1B, 0x70, 0x01, 0x64, 0xFA];  // ESC p pin5: on 200ms, off 500ms (laci berat)
  const ALT_COMPAT = [
    0x1B, 0x70, 0x30, 0x32, 0xFA,                    // ESC p ASCII '0'
    0x1B, 0x70, 0x31, 0x32, 0xFA,                    // ESC p ASCII '1'
    0x10, 0x14, 0x01, 0x00, 0x04,                    // DLE DC4 real-time pin2 (400ms)
    0x10, 0x14, 0x01, 0x01, 0x04,                    // DLE DC4 real-time pin5 (400ms)
    0x07                                             // BEL
  ];
  let payload;
  if (m === 'pin2') payload = [...PIN2];
  else if (m === 'pin5') payload = [...PIN5];
  else if (m === 'panjang') payload = [...PIN2_LONG, ...PIN5_LONG];
  else if (m === 'kompatibel') payload = [...PIN2_LONG, ...PIN5_LONG, ...ALT_COMPAT];
  else payload = [...PIN2, ...PIN5];
  if (options?.standalone) {
    return new Uint8Array([...ESC_INIT, ...payload]);
  }
  return new Uint8Array(payload);
}

/**
 * Status laci yang jujur (ditulis polos, tanpa bunga):
 * - Printer: hasil cek koneksi saat ini + peran/jeda/jaringan.
 * - Laci: kabel laci tidak punya sensor, jadi yang dilaporkan adalah HASIL
 *   TES FISIK terakhir (jawaban pengguna), bukan tebakan aplikasi.
 */
function fmtDrawerTime(iso) {
  try {
    const d = iso ? new Date(iso) : new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  } catch (_) {
    return '-';
  }
}

export function renderDrawerStatus() {
  try {
    const printerEl = document.getElementById('drawerPrinterState');
    if (printerEl) {
      const localList = getPrinterList();
      const drawerTargets = getPrintersByRole('drawer');
      const pool = drawerTargets.filter(p => p && p.enabled && p.address);
      const names = pool.map(p => p.name || 'Printer').filter(Boolean).slice(0, 2).join(', ');
      const topo = getStorePrinterTopology();
      const remoteDrawerNodes = [];
      if (topo.primary && !topo.primary.isSelf && topo.primary.online && topo.primary.canPrint && nodeSupportsRole(topo.primary, 'drawer')) {
        remoteDrawerNodes.push(topo.primary);
      }
      if (Array.isArray(topo.activeSecondaries)) {
        for (const n of topo.activeSecondaries) {
          if (n && !n.isSelf && nodeSupportsRole(n, 'drawer')) remoteDrawerNodes.push(n);
        }
      }
      const remoteNames = remoteDrawerNodes.map(n => n.printerName || n.deviceName || 'Printer').filter(Boolean).slice(0, 2).join(', ');

      if (localList.length > 0 && isLocalPrinterPaused()) {
        printerEl.innerText = 'Dijeda di perangkat ini';
        printerEl.className = 'text-amber-800';
      } else if (localList.length > 0 && drawerTargets.length === 0) {
        if (remoteDrawerNodes.length > 0) {
          printerEl.innerText = `Terhubung lewat jaringan${remoteNames ? ` (${remoteNames})` : ''}`;
          printerEl.className = 'text-emerald-700';
        } else {
          printerEl.innerText = 'Fungsi Laci nonaktif di printer lokal';
          printerEl.className = 'text-amber-800';
        }
      } else if (pool.length > 0 && isLocalPrinterReady('drawer')) {
        printerEl.innerText = `Terhubung${names ? ` (${names})` : ''}`;
        printerEl.className = 'text-emerald-700';
      } else if (remoteDrawerNodes.length > 0) {
        printerEl.innerText = `Terhubung lewat jaringan${remoteNames ? ` (${remoteNames})` : ''}`;
        printerEl.className = 'text-emerald-700';
      } else if (pool.length === 0) {
        if (localList.length === 0 && isLocalPrinterReady('drawer')) {
          printerEl.innerText = 'Terhubung';
          printerEl.className = 'text-emerald-700';
        } else {
          printerEl.innerText = 'Belum ada printer';
          printerEl.className = 'text-stone-500';
        }
      } else {
        const lastGood = lastGoodPrintText(pool);
        printerEl.innerText = lastGood
          ? `Putus. Terakhir bisa ${lastGood}.`
          : 'Putus. Belum pernah sambung.';
        printerEl.className = 'text-red-600';
      }
    }
    const drawerEl = document.getElementById('drawerLastTestState');
    if (drawerEl) {
      const rec = state.printerConfig?.drawerLastTest;
      if (!rec || !rec.at) {
        drawerEl.innerText = 'Belum pernah dites. Tekan Tes Buka Laci.';
        drawerEl.className = 'text-stone-500';
      } else if (rec.opened) {
        drawerEl.innerText = `Terakhir dites terbuka (${fmtDrawerTime(rec.at)})`;
        drawerEl.className = 'text-emerald-700';
      } else {
        drawerEl.innerText = `Terakhir dites macet (${fmtDrawerTime(rec.at)})`;
        drawerEl.className = 'text-red-600';
      }
    }
  } catch (_) {}
}

export async function checkDrawerLinkStatus() {
  playClick('tap');
  const drawerTargets = getPrintersByRole('drawer');
  const pool = (drawerTargets.length > 0 ? drawerTargets : getPrinterList())
    .filter(p => p && p.enabled && p.address);
  if (pool.length === 0) {
    renderDrawerStatus();
    showToast('Belum ada printer.', 'warning');
    return;
  }
  // Tanpa bridge native Android: cek ulang status Windows/Browser secara jujur.
  if (!window.AndroidBridge || typeof window.AndroidBridge.probeBluetoothPrinterAsync !== 'function') {
    if (window.WindowsBridge) {
      await waitForWindowsStateRefresh(1500);
      updatePrinterUIStatus(true);
    } else {
      await verifyLiveBrowserTransports();
    }
    renderDrawerStatus();
    const ok = isLocalPrinterReady();
    showToast(
      ok ? 'Printer terhubung.' : 'Printer tidak terhubung. Cek Bluetooth/USB dan daya printer.',
      ok ? 'success' : 'warning',
      2500
    );
    return;
  }
  // Probe live berurutan — tanpa kirim byte (tanpa buang kertas).
  showToast(`Cek ${pool.length} printer...`, 'info', 2000);
  const results = [];
  for (const p of pool) {
    probingPrinterId = p.id;
    renderPrinterList();
    const ok = await probeAddressOnce(p.address);
    results.push({ name: p.name || 'Printer', ok: ok === true });
  }
  probingPrinterId = null;
  renderPrinterList();
  renderDrawerStatus();
  const okN = results.filter(r => r.ok).length;
  showToast(
    okN === results.length
      ? 'Semua terhubung.'
      : `Terhubung ${okN} dari ${results.length}: ${results.filter(r => !r.ok).map(r => r.name).join(', ')}.`,
    okN === results.length ? 'success' : 'warning',
    4000
  );
}

/**
 * Buat Byte Array ESC/POS Khusus Tiket Dapur / Kitchen Checkpoint
 * Format tanpa harga, nomor antrian/meja ekstra besar, dan ada kotak checklist [  ]
 */
export function buildKitchenTicketEscPosBytes(tx, kickDrawer = false) {
  const cfg = state.printerConfig || {};
  const commands = [];

  const addBytes = (...bytes) => {
    for (let b of bytes) commands.push(b);
  };

  const addText = (text) => {
    const clean = String(text || '')
      .replace(/[\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/g, ' ')
      .replace(/[^\x20-\x7E\n]/g, '');
    for (let i = 0; i < clean.length; i++) {
      commands.push(clean.charCodeAt(i));
    }
  };

  const padBetween = (left, right, width = 32) => {
    const lStr = String(left || '').trim();
    const rStr = String(right || '').trim();
    const space = width - lStr.length - rStr.length;
    if (space < 1) {
      return lStr.substring(0, Math.max(1, width - rStr.length - 1)) + ' ' + rStr;
    }
    return lStr + ' '.repeat(space) + rStr;
  };

  // 1. Inisialisasi printer (ESC @ dan PC437)
  addBytes(0x1B, 0x40);
  addBytes(0x1B, 0x74, 0x00);

  const kitchenSpacing = cfg.sectionSpacing !== undefined ? Number(cfg.sectionSpacing) : 1;
  if (kitchenSpacing === 0) {
    addBytes(0x1B, 0x33, 24);
  } else if (kitchenSpacing === 2) {
    addBytes(0x1B, 0x33, 34);
  } else {
    addBytes(0x1B, 0x32);
  }

  if (!tx) {
    if (kickDrawer) {
      const drawerBytes = buildOpenDrawerBytes();
      for (let b of drawerBytes) commands.push(b);
    }
    return new Uint8Array(commands);
  }

  const d = tx.date ? new Date(tx.date) : new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const txTime = `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`;
  const rawOrder = String(tx.orderName || '01').replace(/^NO ANTRIAN:?\s*/i, '');
  const width = cfg.paperWidth === '80mm' ? 48 : 32;
  const divider = '-'.repeat(width) + '\n';
  const doubleDivider = '='.repeat(width) + '\n';

  // 2. Header: TIKET DAPUR / BAR
  addBytes(0x1B, 0x61, 0x01); // Align Center
  addText(doubleDivider);
  addBytes(0x1B, 0x45, 0x01); // Bold ON
  addText('*** TIKET DAPUR / BAR ***\n');
  addBytes(0x1B, 0x45, 0x00); // Bold OFF
  addText(doubleDivider);

  // 3. MEJA / NO ANTRIAN (Sangat Besar: Double Width & Double Height)
  addBytes(0x1B, 0x61, 0x01); // Align Center
  addBytes(0x1B, 0x45, 0x01); // Bold ON
  addBytes(0x1D, 0x21, 0x11); // Double Width & Height ON
  addText(`${rawOrder.toUpperCase()}\n`);
  addBytes(0x1D, 0x21, 0x00); // Normal Size
  addBytes(0x1B, 0x45, 0x00); // Bold OFF
  addText(`Waktu: ${txTime}\n`);
  addText(`No. Kwitansi: #${tx.id ? tx.id.replace('TX-', '') : '001'}\n`);

  // 4. Header Kolom Checklist
  addBytes(0x1B, 0x61, 0x00); // Align Left
  addText(divider);
  addText(padBetween('STATUS / MENU', 'PORSI', width) + '\n');
  addText(divider);

  // 5. Daftar Item dengan Kotak Checklist [  ]
  let totalQty = 0;
  if (Array.isArray(tx.items)) {
    tx.items.forEach(item => {
      const qty = item.qty || 1;
      totalQty += qty;
      const itemName = cleanAscii(item.name || 'Item');
      const qtyStr = `x${qty}`;
      const prefix = '[  ] ';

      addBytes(0x1B, 0x45, 0x01); // Bold ON
      if ((prefix.length + itemName.length + qtyStr.length + 1) <= width) {
        addText(padBetween(`${prefix}${itemName}`, qtyStr, width) + '\n');
      } else {
        addText(`${prefix}${itemName}\n`);
        addText(' '.repeat(Math.max(0, width - qtyStr.length)) + qtyStr + '\n');
      }
      addBytes(0x1B, 0x45, 0x00); // Bold OFF

      if (Array.isArray(item.addOns) && item.addOns.length > 0) {
        item.addOns.forEach(ao => {
          addText(`     + ${cleanAscii(ao.name)}\n`);
        });
      }
      if (item.note) {
        addText(`     * Ket: ${cleanAscii(item.note)}\n`);
      }
    });
  }

  // 6. Ringkasan Total Porsi
  addText(divider);
  addBytes(0x1B, 0x45, 0x01); // Bold ON
  addText(padBetween(`Total: ${tx.items ? tx.items.length : 0} Item`, `${totalQty} Porsi`, width) + '\n');
  addBytes(0x1B, 0x45, 0x00); // Bold OFF
  addText(divider);

  // 7. Checkpoint Selesai (Pas 25 karakter, tidak akan terpotong / turun baris)
  addBytes(0x1B, 0x61, 0x01); // Align Center
  addText('[  ] SELESAI --> SERAHKAN\n');
  addText(doubleDivider);

  // 8. Feed baris langsung setelah selesai, baru kick drawer jika diminta
  appendEscPosFeedAndDrawer(commands, cfg, kickDrawer, false);

  return new Uint8Array(commands);
}

/**
 * Tampilkan modal bantuan / panduan izin Bluetooth HP
 */
export function openBluetoothTroubleshootModal(details = {}) {
  const modal = document.getElementById('bluetoothTroubleshootModal');
  if (!modal) return;

  const titleEl = document.getElementById('btTroubleTitle');
  const msgEl = document.getElementById('btTroubleMsg');
  const listEl = document.getElementById('btTroubleList');

  if (titleEl) titleEl.innerText = details.title || 'Panduan Izin Bluetooth';
  if (msgEl) msgEl.innerText = details.message || 'Periksa langkah berikut bila printer belum muncul saat dipindai:';
  
  if (listEl) {
    const steps = details.steps || [
      'Nyalakan Bluetooth di menu pengaturan HP.',
      'Nyalakan Lokasi (GPS) agar sistem Android mengizinkan pemindaian Bluetooth.',
      'Di pengaturan aplikasi Chrome HP, aktifkan izin Perangkat di Sekitar.',
      'Pastikan halaman dibuka melalui tautan HTTPS.'
    ];
    listEl.innerHTML = steps.map((s, idx) => `
      <li class="flex items-start gap-2.5 text-xs text-stone-700">
        <span class="w-5 h-5 rounded-full bg-blue-100 text-blue-800 font-black text-[11px] flex items-center justify-center shrink-0 mt-0.5">${idx + 1}</span>
        <span>${s}</span>
      </li>
    `).join('');
  }

  modal.classList.remove('hidden');
}

export function closeBluetoothTroubleshootModal() {
  const modal = document.getElementById('bluetoothTroubleshootModal');
  if (modal) modal.classList.add('hidden');
}

// ==================== BLUETOOTH PRINTER PICKER (NATIVE ANDROID APK) ====================

/**
 * Tampilkan modal pemilihan perangkat printer Bluetooth (Native Android APK)
 */
export function openNativeBluetoothDevicePickerModal(devices = []) {
  let modal = document.getElementById('nativeBtPickerModal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'nativeBtPickerModal';
    modal.className = 'fixed inset-0 z-[9999] bg-black/60 flex items-center justify-center p-4';
    document.body.appendChild(modal);
  }

  const selectedAddr = state.printerConfig?.bluetoothAddress || '';
  const existingAddrs = new Set(getPrinterList().map(p => (p.address || '').toLowerCase()));
  const addMode = btPickerAddMode;

  const listHtml = (devices && devices.length > 0) ? devices.map(d => {
    const isSelected = !addMode && selectedAddr && (selectedAddr.toLowerCase() === (d.address || '').toLowerCase());
    const alreadyAdded = addMode && existingAddrs.has((d.address || '').toLowerCase());
    const rowClick = alreadyAdded
      ? `onclick="KasirApp.showToast('Printer ini sudah ada di daftar.', 'info')"`
      : `onclick="KasirApp.selectNativeBluetoothPrinter('${escapeHtml(d.address)}', '${escapeHtml(d.name || 'Printer')}')"`;
    return `
      <div ${rowClick}
        class="flex items-center justify-between p-3.5 rounded-2xl border ${isSelected ? 'border-emerald-500 bg-emerald-50/80 shadow-xs ring-2 ring-emerald-500/20' : 'border-stone-200 bg-white hover:bg-stone-50'} cursor-pointer active:scale-[0.98] transition">
        <div class="flex items-center gap-3">
          <div class="w-10 h-10 rounded-xl ${isSelected ? 'bg-emerald-700 text-white' : 'bg-stone-100 text-stone-700'} flex items-center justify-center">
            <span class="material-symbols-rounded text-xl">print</span>
          </div>
          <div>
            <div class="font-extrabold text-stone-900 text-sm flex items-center gap-1.5">
              <span>${escapeHtml(d.name || 'Printer Bluetooth')}</span>
              ${isSelected ? '<span class="text-[10px] font-black px-2 py-0.5 rounded-full bg-emerald-200 text-emerald-900">Aktif</span>' : ''}
              ${alreadyAdded ? '<span class="text-[10px] font-black px-2 py-0.5 rounded-full bg-stone-200 text-stone-600">Sudah ada</span>' : ''}
            </div>
            <div class="text-xs text-stone-500 font-mono mt-0.5">${escapeHtml(d.address)}</div>
          </div>
        </div>
        <span class="material-symbols-rounded ${isSelected ? 'text-emerald-600 font-bold' : 'text-stone-400'}">
          ${isSelected ? 'check_circle' : (addMode && !alreadyAdded ? 'add_circle' : 'chevron_right')}
        </span>
      </div>
    `;
  }).join('') : `
    <div class="text-center py-6 text-stone-500 text-sm">
      Tidak ada perangkat yang ditemukan.
    </div>
  `;

  modal.innerHTML = `
    <div class="bg-white w-full max-w-md rounded-3xl shadow-2xl border border-stone-200 overflow-hidden flex flex-col max-h-[85vh]">
      <div class="p-4 bg-amber-500 text-white flex items-center justify-between">
        <div class="flex items-center gap-2">
          <span class="material-symbols-rounded text-2xl">bluetooth</span>
          <div>
            <h3 class="font-black text-base leading-tight">${addMode ? 'Tambah Printer' : 'Pilih Printer Bluetooth'}</h3>
            <p class="text-xs text-amber-100">Perangkat yang sudah di-pair di HP</p>
          </div>
        </div>
        <button type="button" onclick="KasirApp.closeNativeBluetoothDevicePickerModal()"
          class="w-8 h-8 rounded-full bg-white/20 hover:bg-white/30 text-white flex items-center justify-center transition">
          <span class="material-symbols-rounded text-lg">close</span>
        </button>
      </div>

      <div class="p-4 overflow-y-auto flex flex-col gap-2.5 flex-1">
        <p class="text-xs text-stone-600 mb-1">
          ${addMode ? 'Ketuk printer untuk tambah ke daftar:' : 'Ketuk printer untuk sambung:'}
        </p>
        ${listHtml}
      </div>

      <div class="p-4 bg-stone-50 border-t border-stone-200 flex flex-col gap-2">
        <button type="button" onclick="KasirApp.openDeviceBluetoothSettings()"
          class="w-full py-2.5 px-4 rounded-xl bg-white hover:bg-stone-100 border border-stone-300 text-stone-800 font-bold text-xs flex items-center justify-center gap-1.5 shadow-2xs transition">
          <span class="material-symbols-rounded text-base text-blue-600">settings_bluetooth</span>
          <span>Buka Pengaturan Bluetooth HP (Pair Baru)</span>
        </button>
        <button type="button" onclick="KasirApp.closeNativeBluetoothDevicePickerModal()"
          class="w-full py-2.5 rounded-xl bg-stone-200 hover:bg-stone-300 text-stone-800 font-bold text-xs transition">
          Tutup
        </button>
      </div>
    </div>
  `;

  modal.classList.remove('hidden');
}

export function closeNativeBluetoothDevicePickerModal() {
  btPickerAddMode = false;
  const modal = document.getElementById('nativeBtPickerModal');
  if (modal) modal.classList.add('hidden');
}

let btPickerAddMode = false;
let showDesktopAddChooser = false;
let isRecheckingLivePrinter = false;
let lastRenderedPrinterListHtml = '';

export function openAddPrinterPicker() {
  playClick('tap');
  if (window.AndroidBridge) {
    btPickerAddMode = true;
    return connectBluetoothPrinter();
  }
  showDesktopAddChooser = !showDesktopAddChooser;
  renderPrinterList();
  return true;
}

export function cancelDesktopAddPrinter() {
  showDesktopAddChooser = false;
  renderPrinterList();
}

export function getWindowsInstalledPrinters() {
  if (!window.WindowsBridge || typeof window.WindowsBridge.getInstalledPrinters !== 'function') return [];
  try {
    const parsed = JSON.parse(window.WindowsBridge.getInstalledPrinters() || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function findWindowsSpoolPrinterInfo(entryOrName) {
  const installed = getWindowsInstalledPrinters();
  if (installed.length === 0) return null;
  const candidates = [];
  if (typeof entryOrName === 'string') {
    candidates.push(entryOrName);
  } else if (entryOrName && typeof entryOrName === 'object') {
    if (entryOrName.address) candidates.push(String(entryOrName.address).replace(/^winspool:/i, ''));
    if (entryOrName.hardwareName) candidates.push(entryOrName.hardwareName);
    if (entryOrName.name) candidates.push(entryOrName.name);
  }
  const normalized = candidates.map(c => String(c || '').trim().toLowerCase()).filter(Boolean);
  const direct = installed.find(p => {
    const pName = String(p?.name || '').trim().toLowerCase();
    const pAddr = String(p?.address || '').replace(/^winspool:/i, '').trim().toLowerCase();
    return normalized.includes(pName) || normalized.includes(pAddr);
  });
  if (direct) return direct;
  if (normalized.some(c => c.startsWith('usbdirect:'))) {
    return installed.find(p => String(p?.address || '').toLowerCase().startsWith('usbdirect:') && p?.isOnline) || null;
  }
  return null;
}

export function clearWindowsPrinterQueue(addressOrName = '') {
  playClick('tap');
  if (!window.WindowsBridge || typeof window.WindowsBridge.clearPrinterQueue !== 'function') {
    showToast('Pembersih antrean otomatis hanya tersedia di Aplikasi Windows (.exe / .msi).', 'info', 3500);
    return false;
  }
  const cleanName = String(addressOrName || '').replace(/^winspool:/i, '').trim();
  try {
    window.WindowsBridge.clearPrinterQueue(cleanName);
    showToast('Membersihkan antrean cetak Windows yang tertahan...', 'info', 2500);
    setTimeout(() => {
      try {
        updatePrinterUIStatus(true);
        renderPrinterList(true);
      } catch (_) {}
    }, 350);
    return true;
  } catch (e) {
    showToast('Gagal membersihkan antrean cetak: ' + (e?.message || 'Error'), 'error', 3500);
    return false;
  }
}

export function ensureWindowsBridgePrinterSeeded() {
  if (!window.WindowsBridge) return false;
  const installed = getWindowsInstalledPrinters();
  if (installed.length === 0) return false;
  const currentList = getPrinterList();
  const hasWinspool = currentList.some(p => p && p.transport === 'winspool');
  if (!hasWinspool) {
    const preferredName = (typeof window.WindowsBridge.getConnectedPrinterInfo === 'function'
      ? window.WindowsBridge.getConnectedPrinterInfo()
      : '') || installed[0]?.name || '';
    if (preferredName) {
      const matched = installed.find(p => p && (p.name === preferredName || p.address === preferredName)) || installed[0];
      const addr = matched?.address || `winspool:${preferredName}`;
      addPrinterEntry({
        name: matched?.name || preferredName,
        hardwareName: matched?.name || preferredName,
        address: addr,
        transport: 'winspool'
      });
      syncDesktopMethodState('winspool');
      return true;
    }
  }
  return false;
}

export function selectWindowsSpoolPrinter(printerName) {
  const clean = String(printerName || '').trim();
  if (!clean) return false;
  playClick('tap');
  showDesktopAddChooser = false;
  const installed = getWindowsInstalledPrinters();
  const match = installed.find(p => p && (p.name === clean || p.address === clean));
  const targetAddr = match?.address || `winspool:${clean}`;
  const displayName = match?.name || clean;
  if (window.WindowsBridge && typeof window.WindowsBridge.setPreferredPrinter === 'function') {
    window.WindowsBridge.setPreferredPrinter(targetAddr.startsWith('usbdirect:') ? targetAddr : displayName);
  }
  addPrinterEntry({
    name: displayName,
    hardwareName: displayName,
    address: targetAddr,
    transport: 'winspool'
  });
  syncDesktopMethodState('winspool');
  invalidateLocalHardwareCache();
  renderPrinterList(true);
  showToast(`Printer kasir Windows aktif: ${displayName}`, 'success', 3000);
  return true;
}

export function syncDesktopMethodState(method) {
  if (window.AndroidBridge || !method) return;
  const sel = document.getElementById('printerMethodSelect');
  if (sel) {
    sel.value = method;
    try { syncCustomSelect(sel); } catch (_) {}
  }
  if (!state.printerConfig) state.printerConfig = {};
  if (state.printerConfig.printMethod !== method) {
    state.printerConfig.printMethod = method;
    try { savePrinterConfig(state.printerConfig); } catch (_) {}
  }
  updatePrinterUIStatus(true);
}

function syncDesktopMethodFromPrinterList() {
  if (window.AndroidBridge || isMobileBrowser()) return;
  const receiptTargets = getPrintersByRole('receipt');
  const preferred =
    (window.WindowsBridge ? receiptTargets.find(p => p.transport === 'winspool') : null) ||
    receiptTargets.find(p => p.transport === 'webusb') ||
    receiptTargets.find(p => p.transport === 'serial') ||
    receiptTargets.find(p => p.transport === 'bluetooth') ||
    receiptTargets.find(p => p.transport === 'browser');
  if (preferred && ['winspool', 'webusb', 'serial', 'bluetooth', 'browser'].includes(preferred.transport)) {
    syncDesktopMethodState(preferred.transport);
  }
}

export function addWindowsUsbPrinter() {
  playClick('tap');
  showDesktopAddChooser = false;
  const added = addPrinterEntry({
    name: 'USB Driver Windows (RPP02N)',
    hardwareName: 'Driver Windows (RPP02N)',
    address: 'windows-usb-driver',
    transport: 'browser'
  });
  syncDesktopMethodState('browser');
  renderPrinterList();
  if (added) {
    showToast('Printer Driver Windows ditambahkan ke daftar.', 'info', 3500);
  }
  return added;
}

export function selectNativeBluetoothPrinter(address, name) {
  if (btPickerAddMode) {
    btPickerAddMode = false;
    addPrinterEntry({ name: name || 'Printer', hardwareName: name || 'Bluetooth', address, transport: 'bluetooth' });
    closeNativeBluetoothDevicePickerModal();
    return;
  }
  setActivePrinterAddress(address);
  if (!state.printerConfig) state.printerConfig = {};
  state.printerConfig.bluetoothAddress = address;
  state.printerConfig.bluetoothName = name;
  savePrinterConfig(state.printerConfig);
  syncSavePrinterConfig(state.printerConfig);
  // Sinkronkan ke daftar bila masih kosong (migrasi berjalan).
  if (!Array.isArray(state.printerConfig.printers) || state.printerConfig.printers.length === 0) {
    savePrinterList([{
      id: genPrinterId(), name: name || 'Printer Kasir', address,
      transport: 'bluetooth', roles: ['receipt', 'kitchen', 'drawer'], enabled: true
    }]);
  }

  updatePrinterStatusBadge('bluetooth', name);
  closeNativeBluetoothDevicePickerModal();
  showToast(`Printer kasir: ${name}`, 'success', 3000);
}

// ==================== CRUD DAFTAR PRINTER ====================

export function addPrinterEntry({ name, address, transport = 'bluetooth', hardwareName = '' }) {
  const norm = String(address || '').trim();
  if (!norm) {
    showToast('Alamat printer tidak valid.', 'warning');
    return false;
  }
  const list = getPrinterList();
  if (list.some(p => (p.address || '').toLowerCase() === norm.toLowerCase())) {
    showToast('Printer ini sudah ada di daftar.', 'info');
    return false;
  }
  const hasReceipt = list.some(p => p.enabled && Array.isArray(p.roles) && p.roles.includes('receipt'));
  const cleanName = String(name || 'Printer').trim().slice(0, 32) || 'Printer';
  const cleanHw = String(hardwareName || name || '').trim().slice(0, 40);
  list.push({
    id: genPrinterId(),
    name: cleanName,
    hardwareName: cleanHw,
    address: norm,
    transport,
    roles: list.length === 0 ? ['receipt', 'kitchen', 'drawer'] : (hasReceipt ? ['kitchen'] : ['receipt', 'kitchen']),
    enabled: true
  });
  savePrinterList(list);
  renderPrinterList();
  updatePrinterUIStatus(true);
  showToast(`Printer ditambahkan: ${cleanName}`, 'success');
  return true;
}

export function renamePrinterEntry(id, newName) {
  const clean = String(newName || '').trim().slice(0, 32);
  if (!clean) {
    showToast('Nama printer tidak boleh kosong.', 'warning');
    return false;
  }
  const list = getPrinterList();
  const idx = list.findIndex(p => p && p.id === id);
  if (idx < 0) return false;
  const entry = list[idx];
  if (!entry.hardwareName) {
    entry.hardwareName = entry.name || entry.address || 'Printer';
  }
  entry.name = clean;
  if (state.printerConfig && entry.address && state.printerConfig.bluetoothAddress === entry.address) {
    state.printerConfig.bluetoothName = clean;
  }
  savePrinterList(list);
  renderPrinterList();
  updatePrinterUIStatus(true);
  if (getDevicePrinterMode() === 'host') {
    pulseHostPresence(true);
  }
  showToast(`Nama printer diperbarui: ${clean}`, 'success', 2500);
  return true;
}

export function openRenamePrinterModal(id) {
  const entry = getPrinterList().find(p => p && p.id === id);
  if (!entry) return false;
  playClick('tap');
  const modal = document.getElementById('renamePrinterModal');
  const idEl = document.getElementById('renamePrinterEntryId');
  const inputEl = document.getElementById('renamePrinterInput');
  const metaEl = document.getElementById('renamePrinterHardwareMeta');
  if (idEl) idEl.value = entry.id;
  if (inputEl) {
    inputEl.value = entry.name || '';
    setTimeout(() => { inputEl.focus(); inputEl.select?.(); }, 80);
  }
  if (metaEl) {
    const hw = entry.hardwareName || entry.name || entry.address || 'Printer';
    const trLabel = entry.transport === 'winspool'
      ? 'USB Windows'
      : (entry.transport === 'browser' ? 'Driver Windows' : (entry.transport === 'webusb' ? 'WebUSB' : (entry.transport === 'serial' ? 'USB Serial COM' : 'Bluetooth')));
    metaEl.textContent = `Perangkat: ${hw} • ${trLabel}`;
  }
  if (modal) modal.classList.remove('hidden');
  return true;
}

export function openRenameActivePrinterModal() {
  const live = getLivePrinterState();
  if (live.entryId) {
    return openRenamePrinterModal(live.entryId);
  }
  const firstEnabled = getPrinterList().find(p => p && p.enabled) || getPrinterList()[0];
  if (firstEnabled) {
    return openRenamePrinterModal(firstEnabled.id);
  }
  showToast('Tambahkan printer terlebih dahulu sebelum mengubah nama.', 'info');
  return false;
}

export function closeRenamePrinterModal() {
  const modal = document.getElementById('renamePrinterModal');
  if (modal) modal.classList.add('hidden');
}

export function fillRenamePrinterPreset(label) {
  playClick('tap');
  const inputEl = document.getElementById('renamePrinterInput');
  if (inputEl) {
    inputEl.value = String(label || '').slice(0, 32);
    inputEl.focus();
  }
}

export function saveRenamedPrinter(event) {
  if (event && typeof event.preventDefault === 'function') event.preventDefault();
  const id = document.getElementById('renamePrinterEntryId')?.value;
  const newName = document.getElementById('renamePrinterInput')?.value;
  if (!id) return false;
  const ok = renamePrinterEntry(id, newName);
  if (ok) closeRenamePrinterModal();
  return ok;
}

export function togglePrinterRole(id, role) {
  const list = getPrinterList();
  const entry = list.find(p => p.id === id);
  if (!entry) return;
  entry.roles = Array.isArray(entry.roles) ? entry.roles : [];
  if (entry.roles.includes(role)) {
    entry.roles = entry.roles.filter(r => r !== role);
  } else {
    // Peran laci eksklusif: 1 laci = 1 printer (fisik menempel).
    if (role === 'drawer') {
      list.forEach(p => { if (p && p.id !== id && Array.isArray(p.roles)) p.roles = p.roles.filter(r => r !== 'drawer'); });
    }
    entry.roles.push(role);
  }
  playClick('tap');
  savePrinterList(list);
  invalidateLocalHardwareCache();
  if (isLocalPrinterPaused() && window.AndroidBridge && typeof window.AndroidBridge.disconnectBluetooth === 'function') {
    try { window.AndroidBridge.disconnectBluetooth(); } catch (_) {}
  }
  syncDesktopMethodFromPrinterList();
  pulseDevicePresence(true);
  if (getDevicePrinterMode() === 'host') pulseHostPresence(true);
  updatePrinterUIStatus(true);
  renderPrinterList(true);
  renderAutoPrintRoleHints();
}

export function togglePrinterEnabled(id) {
  const list = getPrinterList();
  const entry = list.find(p => p.id === id);
  if (!entry) return;
  entry.enabled = !entry.enabled;
  playClick('tap');
  savePrinterList(list);
  invalidateLocalHardwareCache();
  if (isLocalPrinterPaused() && window.AndroidBridge && typeof window.AndroidBridge.disconnectBluetooth === 'function') {
    try { window.AndroidBridge.disconnectBluetooth(); } catch (_) {}
  }
  syncDesktopMethodFromPrinterList();
  pulseDevicePresence(true);
  if (getDevicePrinterMode() === 'host') pulseHostPresence(true);
  updatePrinterUIStatus(true);
  renderPrinterList(true);
  renderAutoPrintRoleHints();
  showToast(
    entry.enabled
      ? `Printer "${entry.name || 'Printer'}" diaktifkan kembali.`
      : `Printer "${entry.name || 'Printer'}" dijeda. Perangkat tetap terhubung ke jaringan printer toko.`,
    'info',
    3500
  );
}

export async function deletePrinterEntry(id) {
  const list = getPrinterList();
  const entry = list.find(p => p.id === id);
  if (!entry) return;
  const ok = await showConfirmDialog({
    title: 'Hapus Printer?',
    message: `Hapus "${entry.name || 'Printer'}" (${entry.address || '-'}) dari daftar?`,
    confirmText: 'Hapus',
    confirmType: 'danger',
    icon: 'delete'
  });
  if (!ok) return;
  savePrinterList(list.filter(p => p.id !== id));
  invalidateLocalHardwareCache();
  syncDesktopMethodFromPrinterList();
  pulseDevicePresence(true);
  if (getDevicePrinterMode() === 'host') pulseHostPresence(true);
  updatePrinterUIStatus(true);
  renderPrinterList(true);
  renderAutoPrintRoleHints();
  showToast('Printer dihapus dari daftar.', 'info');
}

function buildPrinterSelfTestBytes(entry) {
  const out = [0x1B, 0x40];
  const enc = new TextEncoder();
  const roleLabels = PRINTER_ROLES.filter(r => (entry.roles || []).includes(r.id)).map(r => r.label).join(', ') || '-';
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  const lines = [
    '*** TES PRINTER ***',
    String(entry.name || 'Printer'),
    String(entry.address || ''),
    'Peran: ' + roleLabels,
    `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`,
    ''
  ];
  lines.forEach(ln => { [...enc.encode(ln + '\n')].forEach(b => out.push(b)); });
  out.push(0x1B, 0x64, 0x03);
  return out;
}

export async function testPrinterEntry(id) {
  const entry = getPrinterList().find(p => p.id === id);
  if (!entry) return;
  if (entry.transport === 'browser') {
    playClick('tap');
    const roles = Array.isArray(entry.roles) ? entry.roles : [];
    if (roles.includes('kitchen') && !roles.includes('receipt')) {
      return await testPrintKitchenTicket();
    }
    return await testPrintReceipt();
  }
  playClick('tap');
  if (isPrinterActionBusy) {
    showToast('Sedang memproses uji coba sebelumnya. Ketuk Batal pada bilah cetak bila macet.', 'info', 2000);
    return;
  }
  isPrinterActionBusy = true;
  try {
    if (entry.transport === 'winspool' && window.WindowsBridge) {
      showToast(`Tes ke ${entry.name || 'Printer USB'}...`, 'info', 1500);
      const ok = await sendBytesToPrinterEntry(entry, buildPrinterSelfTestBytes(entry));
      showToast(ok ? `Tes berhasil: ${entry.name}` : `Tes gagal: ${lastNativeBluetoothError || entry.name + ' tidak merespons.'}`, ok ? 'success' : 'error', 3500);
      return;
    }
    if (entry.transport === 'webusb') {
      showToast(`Tes ke ${entry.name || 'WebUSB'}...`, 'info', 1500);
      try {
        await sendWebUsbData(buildPrinterSelfTestBytes(entry));
        recordPrintResult(entry.address, true);
        showToast(`Tes berhasil: ${entry.name}`, 'success', 3000);
      } catch (e) {
        recordPrintResult(entry.address, false);
        showToast(`Tes gagal: ${e.message || 'Printer WebUSB tidak terhubung.'}`, 'error', 3500);
      }
      return;
    }
    if (entry.transport === 'serial') {
      showToast(`Tes ke ${entry.name || 'USB Serial'}...`, 'info', 1500);
      try {
        await sendSerialData(buildPrinterSelfTestBytes(entry));
        recordPrintResult(entry.address, true);
        showToast(`Tes berhasil: ${entry.name}`, 'success', 3000);
      } catch (e) {
        recordPrintResult(entry.address, false);
        showToast(`Tes gagal: ${e.message || 'Port USB tidak terhubung.'}`, 'error', 3500);
      }
      return;
    }
    if (!window.AndroidBridge) {
      showToast(`Tes ke ${entry.name || 'Bluetooth'}...`, 'info', 1500);
      try {
        await sendBluetoothData(buildPrinterSelfTestBytes(entry));
        recordPrintResult(entry.address, true);
        showToast(`Tes berhasil: ${entry.name}`, 'success', 3000);
      } catch (e) {
        recordPrintResult(entry.address, false);
        showToast(`Tes gagal: ${e.message || 'Bluetooth tidak terhubung.'}`, 'error', 3500);
      }
      return;
    }
    showToast(`Tes ke ${entry.name || 'printer'}...`, 'info', 1500);
    const ok = await sendBytesToPrinterEntry(entry, buildPrinterSelfTestBytes(entry));
    showToast(ok ? `Tes berhasil: ${entry.name}` : `Tes gagal: ${lastNativeBluetoothError || (entry.name + ' tidak jawab.')}`, ok ? 'success' : 'error', 3500);
  } finally {
    isPrinterActionBusy = false;
  }
}

export function renderPrinterList(force = false) {
  const box = document.getElementById('printerListContainer');
  if (!box) return;
  const list = getPrinterList();
  const countEl = document.getElementById('printerListCount');
  if (countEl) countEl.innerText = list.length > 0 ? `${list.length} tersambung` : 'Belum tersambung';

  const commitPrinterListHtml = (nextHtml) => {
    if (!force && nextHtml === lastRenderedPrinterListHtml && box.innerHTML.trim() !== '') {
      return;
    }
    lastRenderedPrinterListHtml = nextHtml;
    box.innerHTML = nextHtml;
  };

  const windowsPrinters = (showDesktopAddChooser && window.WindowsBridge) ? getWindowsInstalledPrinters() : [];
  const winChooserButtons = windowsPrinters.map(p => {
    const safeName = escapeHtml(p.name || 'Printer');
    const jsSafeName = String(p.name || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const isWinOnline = p.isOnline !== false;
    const portTag = p.portName ? ` • ${escapeHtml(p.portName)}` : '';
    const statusPill = isWinOnline
      ? `<span class="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-800 border border-emerald-200 text-[11px] font-semibold shrink-0">Online${portTag}</span>`
      : `<span class="px-2 py-0.5 rounded-full bg-rose-50 text-rose-800 border border-rose-200 text-[11px] font-semibold shrink-0">Offline${portTag}</span>`;
    const hint = isWinOnline
      ? (p.isThermalCandidate ? 'Siap cetak langsung tanpa dialog.' : (p.isDefault ? 'Printer default Windows.' : 'Siap digunakan.'))
      : `${escapeHtml(p.statusText || 'Offline / kabel USB belum tersambung')}.`;
    return `
      <button type="button" onclick="KasirApp.selectWindowsSpoolPrinter('${jsSafeName}')"
        class="w-full text-left p-3 rounded-xl bg-white hover:bg-stone-100 border border-stone-200 flex items-center gap-3 transition-colors cursor-pointer">
        <span class="material-symbols-rounded text-lg ${isWinOnline ? 'text-stone-600' : 'text-rose-700'} shrink-0" aria-hidden="true">print</span>
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-2 min-w-0">
            <p class="text-xs font-bold text-stone-900 truncate flex-1">${safeName}</p>
            ${statusPill}
          </div>
          <p class="text-xs ${isWinOnline ? 'text-stone-600' : 'text-rose-700 font-medium'}">${hint}</p>
        </div>
      </button>`;
  }).join('');

  const desktopChooserHtml = (showDesktopAddChooser && !window.AndroidBridge) ? (
    window.WindowsBridge ? `
    <div class="p-3.5 rounded-xl bg-stone-50 border border-stone-200 flex flex-col gap-2">
      <div class="flex items-center justify-between gap-2">
        <span class="text-xs font-bold text-stone-900">Pilih printer di PC ini</span>
        <button type="button" onclick="KasirApp.cancelDesktopAddPrinter()" class="text-xs font-semibold text-stone-600 hover:text-stone-900 cursor-pointer">Tutup</button>
      </div>
      ${winChooserButtons || '<p class="text-xs text-stone-600 py-1">Belum ada printer terpasang di Windows.</p>'}
      <button type="button" onclick="KasirApp.connectBluetoothPrinter(true)"
        class="w-full text-left p-3 rounded-xl bg-white hover:bg-stone-100 border border-stone-200 flex items-center gap-3 transition-colors cursor-pointer">
        <span class="material-symbols-rounded text-lg text-stone-600 shrink-0" aria-hidden="true">bluetooth</span>
        <div class="min-w-0 flex-1">
          <p class="text-xs font-bold text-stone-900">Bluetooth</p>
          <p class="text-xs text-stone-600">Sambungkan printer nirkabel Bluetooth.</p>
        </div>
      </button>
    </div>` : (isMobileBrowser() ? `
    <div class="p-3.5 rounded-xl bg-stone-50 border border-stone-200 flex flex-col gap-2">
      <div class="flex items-center justify-between gap-2">
        <span class="text-xs font-bold text-stone-900">Pilih jenis sambungan printer</span>
        <button type="button" onclick="KasirApp.cancelDesktopAddPrinter()" class="text-xs font-semibold text-stone-600 hover:text-stone-900 cursor-pointer">Tutup</button>
      </div>
      <button type="button" onclick="KasirApp.connectBluetoothPrinter(true)"
        class="w-full text-left p-3 rounded-xl bg-white hover:bg-stone-100 border border-stone-200 flex items-center gap-3 transition-colors cursor-pointer">
        <span class="material-symbols-rounded text-lg text-stone-600 shrink-0" aria-hidden="true">bluetooth</span>
        <div class="min-w-0 flex-1">
          <p class="text-xs font-bold text-stone-900">Bluetooth</p>
          <p class="text-xs text-stone-600">Sambungkan printer Bluetooth dari browser HP.</p>
        </div>
      </button>
      <button type="button" onclick="window.open('https://github.com/miezlearning/aristotle-pos/releases/latest', '_blank', 'noopener,noreferrer')"
        class="w-full text-left p-3 rounded-xl bg-white hover:bg-stone-100 border border-stone-200 flex items-center gap-3 transition-colors cursor-pointer">
        <span class="material-symbols-rounded text-lg text-stone-600 shrink-0" aria-hidden="true">android</span>
        <div class="min-w-0 flex-1">
          <p class="text-xs font-bold text-stone-900">Gunakan Aplikasi Android (APK)</p>
          <p class="text-xs text-stone-600">Untuk kabel USB OTG dan semua printer Bluetooth.</p>
        </div>
      </button>
    </div>` : `
    <div class="p-3.5 rounded-xl bg-stone-50 border border-stone-200 flex flex-col gap-2">
      <div class="flex items-center justify-between gap-2">
        <span class="text-xs font-bold text-stone-900">Pilih jenis sambungan printer</span>
        <button type="button" onclick="KasirApp.cancelDesktopAddPrinter()" class="text-xs font-semibold text-stone-600 hover:text-stone-900 cursor-pointer">Tutup</button>
      </div>
      <button type="button" onclick="KasirApp.connectSerialPrinter(true)"
        class="w-full text-left p-3 rounded-xl bg-white hover:bg-stone-100 border border-stone-200 flex items-center gap-3 transition-colors cursor-pointer">
        <span class="material-symbols-rounded text-lg text-stone-600 shrink-0" aria-hidden="true">cable</span>
        <div class="min-w-0 flex-1">
          <p class="text-xs font-bold text-stone-900">Kabel USB (Port COM)</p>
          <p class="text-xs text-stone-600">Cetak langsung jika printer terbaca sebagai port COM.</p>
        </div>
      </button>
      <button type="button" onclick="KasirApp.connectWebUsbPrinter(true, true)"
        class="w-full text-left p-3 rounded-xl bg-white hover:bg-stone-100 border border-stone-200 flex items-center gap-3 transition-colors cursor-pointer">
        <span class="material-symbols-rounded text-lg text-stone-600 shrink-0" aria-hidden="true">usb</span>
        <div class="min-w-0 flex-1">
          <p class="text-xs font-bold text-stone-900">Kabel USB Langsung</p>
          <p class="text-xs text-stone-600">Sambungkan printer USB langsung tanpa driver Windows.</p>
        </div>
      </button>
      <button type="button" onclick="KasirApp.addWindowsUsbPrinter()"
        class="w-full text-left p-3 rounded-xl bg-white hover:bg-stone-100 border border-stone-200 flex items-center gap-3 transition-colors cursor-pointer">
        <span class="material-symbols-rounded text-lg text-stone-600 shrink-0" aria-hidden="true">print</span>
        <div class="min-w-0 flex-1">
          <p class="text-xs font-bold text-stone-900">Printer Driver Windows</p>
          <p class="text-xs text-stone-600">Pakai printer yang sudah terpasang di Windows.</p>
        </div>
      </button>
      <button type="button" onclick="KasirApp.connectBluetoothPrinter(true)"
        class="w-full text-left p-3 rounded-xl bg-white hover:bg-stone-100 border border-stone-200 flex items-center gap-3 transition-colors cursor-pointer">
        <span class="material-symbols-rounded text-lg text-stone-600 shrink-0" aria-hidden="true">bluetooth</span>
        <div class="min-w-0 flex-1">
          <p class="text-xs font-bold text-stone-900">Bluetooth</p>
          <p class="text-xs text-stone-600">Cetak nirkabel setelah printer dipasangkan.</p>
        </div>
      </button>
    </div>`)
  ) : '';

  const showDesktopSilentBanner = (!window.AndroidBridge && !window.WindowsBridge && !isMobileBrowser() && list.some(p => p && p.enabled && p.transport === 'browser'));
  const desktopSilentBannerHtml = showDesktopSilentBanner ? `
    <div class="p-3 rounded-xl bg-stone-50 border border-stone-200 flex flex-col gap-2">
      <div class="flex items-start gap-2.5">
        <span class="material-symbols-rounded text-base text-stone-600 shrink-0 mt-0.5" aria-hidden="true">info</span>
        <div class="min-w-0 flex-1">
          <p class="text-xs font-bold text-stone-900">Ingin cetak USB langsung tanpa jendela cetak Windows?</p>
          <p class="text-xs text-stone-600 leading-relaxed">Coba sambungan Port COM atau atur shortcut kasir otomatis.</p>
        </div>
      </div>
      <div class="flex items-center gap-2 flex-wrap pl-6">
        <button type="button" onclick="KasirApp.connectSerialPrinter(true)"
          class="min-h-[34px] px-3 rounded-lg bg-white hover:bg-stone-100 text-stone-800 border border-stone-300 text-xs font-semibold transition-colors cursor-pointer">
          Coba Port COM
        </button>
        <button type="button" onclick="KasirApp.openUsbSilentPrintGuide()"
          class="min-h-[34px] px-3 rounded-lg bg-stone-900 hover:bg-black text-white text-xs font-semibold transition-colors cursor-pointer">
          Panduan Cetak Langsung
        </button>
      </div>
    </div>` : '';

  if (list.length === 0) {
    const isHostRole = getDevicePrinterMode() === 'host';
    const emptyTitle = isHostRole
      ? 'Belum ada printer di perangkat ini'
      : 'Tidak ada printer terpasang di perangkat ini';
    const emptyHint = isHostRole
      ? (window.AndroidBridge
        ? 'Ketuk + Tambah di atas untuk memilih printer Bluetooth atau USB OTG.'
        : 'Ketuk + Tambah di atas untuk menyambungkan printer USB atau Bluetooth.')
      : 'Cetakan dari perangkat ini otomatis dikirim ke Printer Utama. Ketuk + Tambah jika ingin menambah printer cadangan.';
    commitPrinterListHtml(desktopChooserHtml + desktopSilentBannerHtml + `
      <div class="text-center py-5 px-4 rounded-xl bg-stone-50 border border-dashed border-stone-300">
        <p class="text-xs font-bold text-stone-800">${emptyTitle}</p>
        <p class="text-xs text-stone-600 mt-1 leading-relaxed">${emptyHint}</p>
      </div>`);
    return;
  }
  const stats = getPrinterStats();
  commitPrinterListHtml(desktopChooserHtml + desktopSilentBannerHtml + list.map(entry => {
    const roles = Array.isArray(entry.roles) ? entry.roles : [];
    const transportBadge = entry.transport === 'winspool'
      ? 'USB Windows'
      : (entry.transport === 'browser'
        ? 'Driver Windows'
        : (entry.transport === 'webusb' ? 'USB Langsung' : (entry.transport === 'serial' ? 'USB Port COM' : 'Bluetooth')));
    const iconName = (entry.transport === 'browser' || entry.transport === 'webusb') ? 'usb' : (entry.transport === 'serial' ? 'cable' : 'print');
    let statusText = 'Standby';
    let statusTone = 'text-stone-600';
    let extraControlsHtml = '';
    if (probingPrinterId === entry.id) {
      statusText = 'Mengecek sambungan...';
      statusTone = 'text-stone-700';
    } else if (entry.transport === 'winspool' && window.WindowsBridge) {
      const winInfo = findWindowsSpoolPrinterInfo(entry);
      const isWinOnline = winInfo ? (winInfo.isOnline === true) : (typeof window.WindowsBridge.isPrinterReady === 'function' && window.WindowsBridge.isPrinterReady());
      const qCount = Number(winInfo?.queuedJobs || 0);
      const queueTag = qCount > 0 ? ` • ${qCount} antrean tertahan` : '';
      if (isWinOnline) {
        statusText = `${winInfo?.statusText || 'Siap dipakai'}${queueTag}`;
        statusTone = 'text-emerald-800';
      } else {
        statusText = `${winInfo?.statusText || 'Kabel USB tercabut'}${queueTag}`;
        statusTone = 'text-rose-700';
      }
      if (!isWinOnline || qCount > 0) {
        const jsSafeAddr = String(entry.address || entry.hardwareName || entry.name || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
        extraControlsHtml = `
          <div class="flex items-center gap-2 flex-wrap pt-2 border-t border-stone-200/80">
            <button type="button" onclick="KasirApp.clearWindowsPrinterQueue('${jsSafeAddr}')"
              class="min-h-[34px] px-3 rounded-lg bg-white hover:bg-stone-100 text-stone-800 border border-stone-300 text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors">
              <span class="material-symbols-rounded text-sm text-stone-600" aria-hidden="true">cleaning_services</span>Bersihkan Antrean
            </button>
            <button type="button" onclick="window.WindowsBridge?.openPrintersSettings?.()"
              class="min-h-[34px] px-3 rounded-lg bg-white hover:bg-stone-100 text-stone-800 border border-stone-300 text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors">
              <span class="material-symbols-rounded text-sm text-stone-600" aria-hidden="true">settings</span>Pengaturan Windows
            </button>
          </div>`;
      }
    } else if (entry.transport === 'browser') {
      statusText = 'Lewat jendela cetak browser';
      statusTone = 'text-stone-600';
    } else if (entry.transport === 'rawbt') {
      statusText = 'Status dicek di aplikasi RawBT';
      statusTone = 'text-stone-600';
    } else if (entry.transport === 'webusb') {
      const liveUsb = isWebUsbLive() && (
        !String(entry.address || '').startsWith('webusb:') ||
        String(entry.address || '').toLowerCase() === `webusb:${usbDevice.vendorId}:${usbDevice.productId}`.toLowerCase()
      );
      statusText = liveUsb ? 'Siap dipakai' : 'Kabel USB belum tersambung';
      statusTone = liveUsb ? 'text-emerald-800' : 'text-rose-700';
    } else if (entry.transport === 'serial') {
      statusText = isSerialLive() ? 'Siap dipakai' : 'Port COM belum tersambung';
      statusTone = isSerialLive() ? 'text-emerald-800' : 'text-rose-700';
    } else if (entry.transport === 'bluetooth') {
      if (window.AndroidBridge) {
        const btOn = typeof window.AndroidBridge.isBluetoothEnabled === 'function' ? window.AndroidBridge.isBluetoothEnabled() : true;
        const btLive = typeof window.AndroidBridge.isBluetoothPrinterConnected === 'function'
          ? window.AndroidBridge.isBluetoothPrinterConnected()
          : (typeof window.AndroidBridge.isPrinterReady === 'function' && window.AndroidBridge.isPrinterReady() && !(typeof window.AndroidBridge.isUsbPrinterConnected === 'function' && window.AndroidBridge.isUsbPrinterConnected()));
        const liveMac = typeof window.AndroidBridge.getConnectedBluetoothAddress === 'function'
          ? String(window.AndroidBridge.getConnectedBluetoothAddress() || '').trim().toLowerCase()
          : '';
        const entryMac = String(entry.address || '').trim().toLowerCase();
        const isThisBt = btLive && (!liveMac || !entryMac || liveMac === entryMac);
        const recentProbe = getRecentBtProbe(entryMac);
        if (!btOn) {
          statusText = 'Bluetooth HP mati';
          statusTone = 'text-rose-700';
        } else if (isThisBt || recentProbe?.ok) {
          statusText = 'Siap dipakai';
          statusTone = 'text-emerald-800';
        } else if (recentProbe && !recentProbe.ok) {
          statusText = recentProbe.reason || 'Tidak merespons';
          statusTone = 'text-rose-700';
        } else {
          statusText = 'Standby • ketuk Cek Sambungan untuk uji';
          statusTone = 'text-stone-600';
        }
      } else {
        const liveBle = isWebBluetoothLive() && (
          !bluetoothDevice?.id || !entry.address || entry.address === 'web-bluetooth' || entry.address === bluetoothDevice.id
        );
        statusText = liveBle ? 'Siap dipakai' : 'Belum tersambung sesi ini';
        statusTone = liveBle ? 'text-emerald-800' : 'text-stone-600';
      }
    } else {
      const st = stats[normPrinterAddr(entry.address)];
      if (st && st.at) {
        statusText = st.ok ? `Berhasil cetak • ${fmtPrintTime(st.at)}` : `Cetak gagal • ${fmtPrintTime(st.at)}`;
        statusTone = st.ok ? 'text-emerald-800' : 'text-rose-700';
      } else {
        statusText = 'Belum pernah cetak';
        statusTone = 'text-stone-600';
      }
    }
    const rawAddr = String(entry.address || '').trim();
    const shortAddr = (rawAddr && rawAddr !== 'windows-usb-driver' && rawAddr !== 'web-bluetooth' && !rawAddr.startsWith('winspool:'))
      ? (rawAddr.startsWith('usbdirect:') ? `Port ${rawAddr.slice(10)}` : rawAddr)
      : '';
    const sublineText = [transportBadge, shortAddr].filter(Boolean).join(' • ');
    const chips = PRINTER_ROLES.map(r => {
      const on = roles.includes(r.id);
      return `
        <button type="button" onclick="KasirApp.togglePrinterRole('${entry.id}', '${r.id}')"
          aria-pressed="${on ? 'true' : 'false'}"
          title="${on ? 'Nonaktifkan' : 'Aktifkan'} peran ${r.label}"
          class="min-h-[36px] px-2.5 rounded-lg text-xs font-semibold border flex items-center gap-1 transition-colors active:scale-95 cursor-pointer ${on ? 'bg-emerald-700 text-white border-emerald-700' : 'bg-white text-stone-700 border-stone-300 hover:bg-stone-100'}">
          <span class="material-symbols-rounded text-sm" aria-hidden="true">${r.icon}</span>${r.label}
        </button>`;
    }).join('');
    return `
      <div class="p-3.5 rounded-xl border border-stone-200 bg-stone-50/70 ${entry.enabled ? '' : 'opacity-75'} flex flex-col gap-2.5">
        <div class="flex items-center gap-3 min-w-0">
          <div class="w-9 h-9 rounded-lg bg-white border border-stone-200 text-stone-600 flex items-center justify-center shrink-0">
            <span class="material-symbols-rounded text-lg" aria-hidden="true">${iconName}</span>
          </div>
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 min-w-0">
              <p class="font-bold text-stone-900 text-xs truncate">${escapeHtml(entry.name || 'Printer')}</p>
              <button type="button" onclick="KasirApp.openRenamePrinterModal('${entry.id}')"
                title="Ubah nama printer" aria-label="Ubah nama printer"
                class="w-7 h-7 rounded-lg hover:bg-stone-200/70 text-stone-600 hover:text-stone-900 flex items-center justify-center transition-colors shrink-0 cursor-pointer">
                <span class="material-symbols-rounded text-sm" aria-hidden="true">edit</span>
              </button>
            </div>
            <p class="text-xs text-stone-600 truncate">${escapeHtml(sublineText)}</p>
            <p class="text-xs font-medium mt-0.5 ${statusTone}">${escapeHtml(statusText)}</p>
          </div>
          <button type="button" onclick="KasirApp.togglePrinterEnabled('${entry.id}')"
            title="${entry.enabled ? 'Jeda printer ini' : 'Aktifkan kembali'}"
            class="min-h-[36px] px-3 rounded-lg text-xs font-semibold border transition-colors active:scale-95 cursor-pointer shrink-0 ${entry.enabled ? 'bg-white text-emerald-800 border-emerald-300 hover:bg-emerald-50' : 'bg-white text-stone-700 border-stone-300 hover:bg-stone-100'}">
            ${entry.enabled ? 'Aktif' : 'Dijeda'}
          </button>
        </div>
        <div class="pt-2.5 border-t border-stone-200/80 flex items-center justify-between gap-2 flex-wrap">
          <span class="text-xs font-medium text-stone-600">Fungsi printer:</span>
          <div class="flex items-center gap-1.5 flex-wrap">
            ${chips}
          </div>
          ${roles.length === 0 && entry.enabled ? '<p class="w-full text-xs text-amber-800 font-medium">Semua fungsi nonaktif. Printer ini tidak akan mencetak.</p>' : ''}
        </div>
        <div class="pt-2.5 border-t border-stone-200/80 flex items-center gap-2 flex-wrap">
          <button type="button" onclick="KasirApp.probePrinterEntry('${entry.id}')"
            class="min-h-[36px] px-3 rounded-lg text-xs font-semibold bg-white hover:bg-stone-100 text-stone-800 border border-stone-300 flex items-center gap-1.5 transition-colors active:scale-95 cursor-pointer">
            <span class="material-symbols-rounded text-sm text-stone-600" aria-hidden="true">sync</span>Cek Sambungan
          </button>
          <button type="button" onclick="KasirApp.testPrinterEntry('${entry.id}')"
            class="min-h-[36px] px-3 rounded-lg text-xs font-semibold bg-white hover:bg-stone-100 text-stone-800 border border-stone-300 flex items-center gap-1.5 transition-colors active:scale-95 cursor-pointer">
            <span class="material-symbols-rounded text-sm text-stone-600" aria-hidden="true">print</span>Tes Cetak
          </button>
          <button type="button" onclick="KasirApp.deletePrinterEntry('${entry.id}')"
            title="Hapus printer ini"
            class="ml-auto min-h-[36px] px-2.5 rounded-lg text-xs font-semibold bg-white hover:bg-rose-50 text-stone-600 hover:text-rose-700 border border-stone-300 hover:border-rose-200 flex items-center gap-1 transition-colors active:scale-95 cursor-pointer">
            <span class="material-symbols-rounded text-sm" aria-hidden="true">delete</span>Hapus
          </button>
        </div>
        ${extraControlsHtml}
      </div>`;
  }).join(''));
  try { renderAutoPrintRoleHints(); } catch (_) {}
}

export function openDeviceBluetoothSettings() {
  if (window.AndroidBridge && typeof window.AndroidBridge.openBluetoothSettings === 'function') {
    window.AndroidBridge.openBluetoothSettings();
  } else {
    showToast('Buka Pengaturan HP > Bluetooth untuk menyandingkan printer baru.', 'info', 4000);
  }
}

export function openNativeBluetoothPairingHelpModal() {
  openBluetoothTroubleshootModal({
    title: 'Belum Ada Printer Bluetooth Tersimpan',
    message: 'Pasangkan printer di pengaturan Bluetooth HP terlebih dahulu.',
    steps: [
      'Nyalakan printer kasir sampai lampu indikator aktif.',
      'Buka pengaturan Bluetooth HP lalu pindai nama printer Anda (misalnya RPP02N, VSC, atau POS-58).',
      'Masukkan PIN pasangan jika diminta, biasanya 0000 atau 1234.',
      'Kembali ke aplikasi kasir lalu ketuk Sambung Bluetooth lagi.'
    ]
  });
}

async function resolveWritableBleCharacteristic(server, device) {
  const devKey = device?.id || device?.name || 'default';
  const cachedLoc = bleCharLocatorCache.get(devKey);
  if (cachedLoc && server) {
    try {
      const srv = await withTimeout(server.getPrimaryService(cachedLoc.serviceUuid), 6000, 'Timeout membaca layanan BLE printer.');
      const chr = await withTimeout(srv.getCharacteristic(cachedLoc.charUuid), 6000, 'Timeout membaca karakteristik BLE printer.');
      if (chr && (chr.properties?.writeWithoutResponse || chr.properties?.write)) {
        return chr;
      }
    } catch (_) {
      bleCharLocatorCache.delete(devKey);
    }
  }

  const services = await withTimeout(server.getPrimaryServices(), 6000, 'Timeout memindai layanan BLE printer.');
  let primaryChar = null;
  let primaryServiceUuid = null;
  let fallbackChar = null;
  let fallbackServiceUuid = null;

  await Promise.all(services.map(async (service) => {
    try {
      const characteristics = await withTimeout(service.getCharacteristics(), 6000, 'Timeout membaca port BLE printer.');
      for (const char of characteristics) {
        if (char.properties.writeWithoutResponse && !primaryChar) {
          primaryChar = char;
          primaryServiceUuid = service.uuid;
        } else if (char.properties.write && !fallbackChar) {
          fallbackChar = char;
          fallbackServiceUuid = service.uuid;
        }
      }
    } catch (_) {}
  }));

  const resolved = primaryChar || fallbackChar;
  const resolvedServiceUuid = primaryChar ? primaryServiceUuid : fallbackServiceUuid;
  if (resolved && resolvedServiceUuid && resolved.uuid) {
    bleCharLocatorCache.set(devKey, { serviceUuid: resolvedServiceUuid, charUuid: resolved.uuid });
  }
  return resolved;
}

export async function autoReconnectBluetooth() {
  if (typeof navigator === 'undefined' || !navigator.bluetooth || typeof navigator.bluetooth.getDevices !== 'function') {
    return false;
  }
  try {
    const devices = await withTimeout(navigator.bluetooth.getDevices(), 4000, 'Timeout membaca perangkat BLE.');
    if (!devices || devices.length === 0) return false;
    for (const dev of devices) {
      try {
        if (!dev?.gatt) continue;
        const server = dev.gatt.connected
          ? dev.gatt
          : await withTimeout(dev.gatt.connect(), 6000, 'Timeout menyambung ulang Bluetooth BLE.');
        const chr = await resolveWritableBleCharacteristic(server, dev);
        if (chr) {
          bluetoothDevice = dev;
          bluetoothCharacteristic = chr;
          attachBluetoothDisconnectHook(dev);
          updatePrinterStatusBadge('bluetooth', dev.name || 'Bluetooth Printer');
          updatePrinterUIStatus(true);
          return true;
        }
      } catch (_) {
        try { dev?.gatt?.disconnect?.(); } catch (_) {}
      }
    }
  } catch (_) {}
  return false;
}

/**
 * Koneksi ke Printer Thermal via Web Bluetooth API atau Native Android Bridge
 */
export async function connectBluetoothPrinter(addToList = false) {
  // 0. Jalur Utama APK Android Native
  if (window.AndroidBridge && typeof window.AndroidBridge.getPairedDevices === 'function') {
    try {
      showToast('Memeriksa printer Bluetooth HP...', 'info', 1200);
      const devicesJson = window.AndroidBridge.getPairedDevices();
      const devices = JSON.parse(devicesJson || '[]');
      if (!devices || devices.length === 0) {
        openNativeBluetoothPairingHelpModal();
        return false;
      }
      openNativeBluetoothDevicePickerModal(devices);
      return true;
    } catch (e) {
      console.warn('Gagal memuat perangkat Bluetooth native:', e);
      showToast('Gagal memuat daftar perangkat Bluetooth HP', 'error');
      return false;
    }
  }

  // 1. Cek dukungan Web Bluetooth browser
  if (!navigator.bluetooth) {
    const isSecure = window.location.protocol === 'https:' || window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
    if (!isSecure) {
      openBluetoothTroubleshootModal({
        title: 'Wajib Dibuka via HTTPS',
        message: 'Google Chrome di HP mematikan fitur Bluetooth jika web dibuka lewat HTTP biasa (seperti IP 192.168.x.x).',
        steps: [
          'Buka kasir menggunakan tautan resmi HTTPS (Firebase / domain Anda).',
          'Atau di laptop, gunakan koneksi USB Serial yang tidak memerlukan HTTPS.'
        ]
      });
    } else {
      showToast('Browser ini belum mendukung Web Bluetooth. Gunakan Google Chrome versi terbaru.', 'error');
    }
    return false;
  }

  // Langsung buka dialog requestDevice murni tanpa dicegat getAvailability()
  try {
    showToast('Membuka jendela printer Bluetooth...', 'info');
    
    // Panggil langsung dengan acceptAllDevices agar popup Chrome Android seketika muncul
    bluetoothDevice = await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: [
        '000018f0-0000-1000-8000-00805f9b34fb',
        '0000ffe0-0000-1000-8000-00805f9b34fb',
        '0000ff00-0000-1000-8000-00805f9b34fb',
        '0000fee7-0000-1000-8000-00805f9b34fb',
        'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
        '49535343-fe7d-4ae5-8fa9-9fafd205e455'
      ]
    });

    if (!bluetoothDevice) return false;

    showToast(`Menghubungkan ke ${bluetoothDevice.name || 'Printer'}...`, 'info');
    const server = await withTimeout(
      bluetoothDevice.gatt.connect(),
      8000,
      'Koneksi GATT printer timeout (8 detik). Pastikan printer menyala & belum tersambung ke HP lain.'
    );
    bluetoothCharacteristic = await resolveWritableBleCharacteristic(server, bluetoothDevice);
    attachBluetoothDisconnectHook(bluetoothDevice);

    if (!bluetoothCharacteristic) {
      throw new Error('Printer tidak menyediakan port tulis BLE. Di Windows Laptop, silakan gunakan kabel USB.');
    }

    updatePrinterStatusBadge('bluetooth', bluetoothDevice.name || 'Bluetooth Printer');
    if (addToList || btPickerAddMode) {
      btPickerAddMode = false;
      showDesktopAddChooser = false;
      addPrinterEntry({
        name: bluetoothDevice.name || 'Bluetooth Printer',
        hardwareName: bluetoothDevice.name || 'Bluetooth BLE',
        address: bluetoothDevice.id || 'web-bluetooth',
        transport: 'bluetooth'
      });
    }
    syncDesktopMethodState('bluetooth');
    invalidateLocalHardwareCache();
    updatePrinterUIStatus(false);
    showToast(`Terhubung ke printer: ${bluetoothDevice.name || 'Printer Thermal'}`, 'success');
    return true;
  } catch (err) {
    btPickerAddMode = false;
    if (err.name === 'NotFoundError' || err.message?.includes('User cancelled') || err.message?.includes('cancelled')) {
      try {
        if (navigator.bluetooth && typeof navigator.bluetooth.getAvailability === 'function') {
          const avail = await navigator.bluetooth.getAvailability();
          if (!avail && !isMobileBrowser()) {
            showToast('Bluetooth laptop/PC tidak aktif atau tidak tersedia.', 'warning', 4000);
          }
        }
      } catch (_) {}
      return false; // Pengguna membatalkan dialog
    }
    
    console.warn('Bluetooth Connection Warning:', err);
    
    // Jika ada error izin Android atau adapter
    if (err.message?.includes('adapter') || err.message?.includes('Location') || err.name === 'SecurityError') {
      openBluetoothTroubleshootModal({
        title: 'Izin Bluetooth dan Lokasi Diperlukan',
        message: 'Sistem Android membutuhkan izin lokasi dan perangkat sekitar agar browser bisa memindai printer.',
        steps: [
          'Nyalakan Lokasi (GPS) pada bilah cepat HP.',
          'Buka pengaturan aplikasi Chrome lalu izinkan Perangkat di Sekitar.',
          'Pastikan printer menyala dan dekat dengan HP.'
        ]
      });
    } else {
      showToast(`Bluetooth: ${err.message || 'Gagal terhubung'}`, 'warning');
    }
    return false;
  }
}

/**
 * Kirim data raw ke printer Bluetooth (No-Delay Streaming: tanpa setTimeout antar chunk)
 */
async function sendBluetoothData(bytes, sessionId = null) {
  if (isPrintSessionCancelled(sessionId)) throw createPrintAbortError();
  if (bluetoothDevice && bluetoothDevice.gatt && !bluetoothDevice.gatt.connected) {
    try {
      const server = await withTimeout(
        bluetoothDevice.gatt.connect(),
        8000,
        'Sambung ulang Bluetooth BLE timeout (8 detik).'
      );
      if (isPrintSessionCancelled(sessionId)) throw createPrintAbortError();
      bluetoothCharacteristic = await resolveWritableBleCharacteristic(server, bluetoothDevice);
    } catch (connErr) {
      if (connErr?.name === 'AbortError') throw connErr;
      try { bluetoothDevice?.gatt?.disconnect?.(); } catch (_) {}
      bluetoothCharacteristic = null;
    }
  }

  if (isPrintSessionCancelled(sessionId)) throw createPrintAbortError();

  if (!bluetoothCharacteristic) {
    const reconnected = await autoReconnectBluetooth();
    if (isPrintSessionCancelled(sessionId)) throw createPrintAbortError();
    if (!reconnected || !bluetoothCharacteristic) {
      const ok = await connectBluetoothPrinter();
      if (!ok || !bluetoothCharacteristic) {
        throw new Error('Bluetooth printer tidak terhubung.');
      }
    }
  }

  const devKey = bluetoothDevice?.id || bluetoothDevice?.name || 'default';
  try {
    const canWriteNoResp = Boolean(
      bluetoothCharacteristic.properties?.writeWithoutResponse
      && typeof bluetoothCharacteristic.writeValueWithoutResponse === 'function'
    );
    const probeSizes = canWriteNoResp ? [180, 120, 64, 20] : [120, 64, 20];
    let chunkSize = bleChunkSizeCache.get(devKey) || probeSizes[0];
    const writeChunk = async (chunk) => {
      if (isPrintSessionCancelled(sessionId)) throw createPrintAbortError();
      if (canWriteNoResp) {
        await withTimeout(
          bluetoothCharacteristic.writeValueWithoutResponse(chunk),
          4000,
          'Kirim data Bluetooth timeout (printer tidak merespons).'
        );
      } else {
        await withTimeout(
          bluetoothCharacteristic.writeValue(chunk),
          4000,
          'Kirim data Bluetooth timeout (printer tidak merespons).'
        );
      }
    };

    for (let i = 0; i < bytes.length;) {
      if (isPrintSessionCancelled(sessionId)) throw createPrintAbortError();
      const chunk = bytes.slice(i, i + chunkSize);
      try {
        await writeChunk(chunk);
        if (!bleChunkSizeCache.has(devKey)) {
          bleChunkSizeCache.set(devKey, chunkSize);
        }
        i += chunk.length;
      } catch (chunkErr) {
        if (chunkErr?.name === 'AbortError') throw chunkErr;
        if (chunkErr?.name === 'TimeoutError') throw chunkErr;
        const smallerIdx = probeSizes.findIndex(s => s < chunkSize);
        if (smallerIdx !== -1) {
          chunkSize = probeSizes[smallerIdx];
          bleChunkSizeCache.set(devKey, chunkSize);
          continue;
        }
        throw chunkErr;
      }
    }
    return true;
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    console.error('Kirim Bluetooth gagal:', e);
    if (e?.name === 'TimeoutError') {
      try { bluetoothDevice?.gatt?.disconnect?.(); } catch (_) {}
    }
    bluetoothCharacteristic = null;
    bleChunkSizeCache.delete(devKey);
    updatePrinterUIStatus(true);
    throw e;
  }
}

function findWebUsbOutEndpoint(device) {
  if (!device || !device.configuration || !Array.isArray(device.configuration.interfaces)) return null;
  let fallback = null;
  for (const iface of device.configuration.interfaces) {
    for (const alt of iface.alternates || []) {
      for (const ep of alt.endpoints || []) {
        if (ep.direction === 'out' && ep.type === 'bulk') {
          if (alt.interfaceClass === 7) {
            return { interfaceNumber: iface.interfaceNumber, alternateSetting: alt.alternateSetting, endpointNumber: ep.endpointNumber };
          }
          if (!fallback) {
            fallback = { interfaceNumber: iface.interfaceNumber, alternateSetting: alt.alternateSetting, endpointNumber: ep.endpointNumber };
          }
        }
      }
    }
  }
  return fallback;
}

async function openAndClaimWebUsbDevice(device) {
  if (!device) return false;
  if (!device.opened) {
    await device.open();
  }
  if (!device.configuration) {
    await device.selectConfiguration(1);
  }
  const ep = findWebUsbOutEndpoint(device);
  if (!ep) {
    throw new Error('Perangkat USB ini tidak memiliki endpoint printer (Bulk OUT).');
  }
  await device.claimInterface(ep.interfaceNumber);
  if (ep.alternateSetting > 0 && typeof device.selectAlternateInterface === 'function') {
    try { await device.selectAlternateInterface(ep.interfaceNumber, ep.alternateSetting); } catch (_) {}
  }
  usbDevice = device;
  usbInterfaceNumber = ep.interfaceNumber;
  usbEndpointOut = ep.endpointNumber;
  return true;
}

export async function autoReconnectWebUsb() {
  if (typeof navigator === 'undefined' || !navigator.usb) return false;
  try {
    const devices = await navigator.usb.getDevices();
    if (devices && devices.length > 0) {
      for (const dev of devices) {
        try {
          await openAndClaimWebUsbDevice(dev);
          updatePrinterStatusBadge('usb', dev.productName || 'WebUSB Printer');
          updatePrinterUIStatus(true);
          return true;
        } catch (_) {}
      }
    }
  } catch (_) {}
  return false;
}

export async function connectWebUsbPrinter(addToList = false, showSilentGuideOnDriverLock = false) {
  if (window.AndroidBridge) {
    return connectSerialPrinter(addToList);
  }
  if (window.WindowsBridge) {
    ensureWindowsBridgePrinterSeeded();
    showDesktopAddChooser = true;
    renderPrinterList();
    showToast('Pilih printer USB Windows Anda dari daftar Printer Saya.', 'info', 3000);
    return true;
  }
  if (!navigator.usb) {
    showToast('Browser tidak mendukung WebUSB. Gunakan Chrome/Edge via HTTPS atau pilih Driver Windows.', 'warning', 4000);
    return false;
  }
  try {
    const selected = await navigator.usb.requestDevice({ filters: [] });
    if (!selected) return false;
    const usbLabel = (selected.productName || selected.manufacturerName || 'Printer USB').trim();
    try {
      await openAndClaimWebUsbDevice(selected);
    } catch (claimErr) {
      const msg = (claimErr?.message || '').toLowerCase();
      const lockedByWindowsDriver = claimErr?.name === 'SecurityError' || claimErr?.name === 'NetworkError' || msg.includes('access denied') || msg.includes('claim') || msg.includes('protected');
      if (lockedByWindowsDriver && !isMobileBrowser()) {
        showDesktopAddChooser = false;
        const hasWinEntry = getPrinterList().some(p => p && p.transport === 'browser');
        if (!hasWinEntry) {
          addPrinterEntry({
            name: `${usbLabel} (Driver Win)`.slice(0, 32),
            address: 'windows-usb-driver',
            transport: 'browser'
          });
        }
        syncDesktopMethodState('browser');
        renderPrinterList();
        showToast(`${usbLabel} memakai Driver Windows. Buka panduan PC bila ingin cetak langsung tanpa dialog.`, 'info', 4500);
        if (showSilentGuideOnDriverLock) {
          openUsbTroubleshootModal('windows_silent_usb', { label: usbLabel });
        }
        return true;
      }
      throw claimErr;
    }

    showDesktopAddChooser = false;
    const addr = `webusb:${selected.vendorId}:${selected.productId}`;
    const hasEntry = getPrinterList().some(p => p && p.address === addr);
    if (addToList || !hasEntry) {
      addPrinterEntry({
        name: usbLabel.slice(0, 32),
        hardwareName: usbLabel,
        address: addr,
        transport: 'webusb'
      });
    } else {
      renderPrinterList();
    }
    syncDesktopMethodState('webusb');
    invalidateLocalHardwareCache();
    updatePrinterStatusBadge('usb', usbLabel);
    updatePrinterUIStatus(false);
    showToast(`Printer USB terhubung langsung tanpa dialog (WebUSB): ${usbLabel}`, 'success', 3500);
    return true;
  } catch (err) {
    if (err.name === 'NotFoundError' || err.message?.includes('No device selected')) {
      return false;
    }
    console.warn('WebUSB connection warning:', err);
    showToast(`USB: ${err.message || 'Gagal menyambungkan USB'}`, 'warning', 4000);
    return false;
  }
}

async function sendWebUsbData(bytes, sessionId = null) {
  if (isPrintSessionCancelled(sessionId)) throw createPrintAbortError();
  if (!usbDevice || !usbDevice.opened || usbEndpointOut === null) {
    const reconnected = await autoReconnectWebUsb();
    if (isPrintSessionCancelled(sessionId)) throw createPrintAbortError();
    if (!reconnected) {
      const ok = await connectWebUsbPrinter(true, false);
      if (isPrintSessionCancelled(sessionId)) throw createPrintAbortError();
      if (!ok || !usbDevice || usbEndpointOut === null) {
        throw new Error('Printer WebUSB tidak terhubung.');
      }
    }
  }
  const CHUNK_SIZE = 64;
  try {
    for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
      if (isPrintSessionCancelled(sessionId)) throw createPrintAbortError();
      const chunk = bytes.slice(i, i + CHUNK_SIZE);
      const res = await usbDevice.transferOut(usbEndpointOut, chunk);
      if (res && res.status !== 'ok') {
        throw new Error(`Transfer USB gagal (${res.status})`);
      }
      if (res && typeof res.bytesWritten === 'number' && chunk.length > 0 && res.bytesWritten === 0) {
        throw new Error('Printer USB tidak menerima data (0 byte terkirim).');
      }
      if ((i / CHUNK_SIZE) % 4 === 3 && i + CHUNK_SIZE < bytes.length) {
        await new Promise(r => setTimeout(r, 2));
      }
    }
    return true;
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    clearWebUsbHandle();
    updatePrinterUIStatus(true);
    throw err;
  }
}

/**
 * Coba sambungkan otomatis ke port Serial yang sudah pernah diizinkan sebelumnya
 */
export async function autoReconnectSerial() {
  if (!navigator.serial) return false;
  try {
    const ports = await navigator.serial.getPorts();
    if (ports && ports.length > 0) {
      serialPort = ports[0];
      if (!serialPort.readable || !serialPort.writable) {
        await serialPort.open({ baudRate: 9600 });
      }
      attachSerialDisconnectHook(serialPort);
      serialWriter = serialPort.writable.getWriter();
      updatePrinterStatusBadge('serial', 'USB Serial Printer');
      updatePrinterUIStatus(true);
      console.log('Auto-reconnected to authorized serial/COM port');
      return true;
    }
  } catch (err) {
    console.warn('Auto reconnect serial note:', err);
  }
  return false;
}

// Inisialisasi auto-reconnect saat script dimuat
if (typeof navigator !== 'undefined') {
  if (navigator.serial) {
    setTimeout(() => { autoReconnectSerial().catch(() => {}); }, 400);
  }
  if (navigator.usb) {
    setTimeout(() => { autoReconnectWebUsb().catch(() => {}); }, 200);
  }
  if (navigator.bluetooth && typeof navigator.bluetooth.getDevices === 'function') {
    setTimeout(() => { autoReconnectBluetooth().catch(() => {}); }, 250);
  }
  if (typeof window !== 'undefined' && window.WindowsBridge) {
    setTimeout(() => {
      try {
        ensureWindowsBridgePrinterSeeded();
        updatePrinterUIStatus(true);
      } catch (_) {}
    }, 100);
  }
  if (typeof window !== 'undefined' && window.AndroidBridge) {
    setTimeout(() => {
      try {
        ensureAndroidBridgePrinterSeeded();
        updatePrinterUIStatus(true);
      } catch (_) {}
    }, 150);
  }
}

// ==================== USB SERIAL PRINTER TROUBLESHOOT MODAL ====================

/**
 * Tampilkan modal panduan & diagnostik koneksi USB
 * @param {'mobile' | 'mobile_no_usb' | 'port_locked' | 'unsupported_browser' | 'windows_silent_usb'} mode
 */
export function openUsbTroubleshootModal(mode = 'mobile', extra = {}) {
  playClick('pop');
  const modal = document.getElementById('usbTroubleshootModal');
  if (!modal) return;

  const iconBox = document.getElementById('usbTroubleIconBox');
  const icon = document.getElementById('usbTroubleIcon');
  const title = document.getElementById('usbTroubleTitle');
  const subtitle = document.getElementById('usbTroubleSubtitle');
  const msg = document.getElementById('usbTroubleMsg');
  const list = document.getElementById('usbTroubleList');
  const statusBox = document.getElementById('usbTroubleStatusBox');
  const statusText = document.getElementById('usbTroubleStatusText');
  const primaryBtn = document.getElementById('usbTroublePrimaryBtn');
  const primaryBtnIcon = document.getElementById('usbTroublePrimaryBtnIcon');
  const primaryBtnText = document.getElementById('usbTroublePrimaryBtnText');

  if (statusBox) {
    statusBox.className = 'hidden p-3.5 rounded-2xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-900 font-medium flex items-center gap-2.5';
    const statusIcon = document.getElementById('usbTroubleStatusIcon');
    if (statusIcon) statusIcon.textContent = 'check_circle';
  }

  const hasBluetoothPrinter = !!(state.printerConfig?.bluetoothAddress || (window.AndroidBridge && typeof window.AndroidBridge.getPreferredPrinter === 'function' && window.AndroidBridge.getPreferredPrinter()));
  const printerName = state.printerConfig?.bluetoothName || state.printerConfig?.bluetoothAddress || 'Printer Kasir';

  if (mode === 'windows_silent_usb') {
    const usbLabel = escapeHtml(extra?.label || 'Printer USB');
    if (iconBox) iconBox.className = 'w-11 h-11 rounded-2xl bg-emerald-50 text-emerald-700 border border-emerald-200 flex items-center justify-center shrink-0';
    if (icon) icon.textContent = 'bolt';
    if (title) title.textContent = 'Cetak USB Tanpa Dialog di Windows';
    if (subtitle) subtitle.textContent = 'Berlaku untuk semua PC dan laptop Windows';
    if (msg) {
      msg.innerHTML = `${usbLabel} memakai driver bawaan Windows sehingga browser menampilkan jendela cetak. Pilih salah satu cara berikut agar bisa mencetak langsung:`;
    }
    if (list) {
      list.innerHTML = `
        <li class="flex items-start gap-2.5 text-xs text-stone-700">
          <span class="w-5 h-5 rounded-full bg-emerald-100 text-emerald-900 font-black text-[11px] flex items-center justify-center shrink-0 mt-0.5">1</span>
          <span>Ketuk tombol Salin Setup Shortcut PC di bawah, buka aplikasi PowerShell di Windows, tempel perintah yang tersalin, lalu tekan Enter. Setelah ikon Aristotle POS muncul di Desktop, tetapkan printer Anda sebagai Default Printer Windows berukuran kertas 58mm.</span>
        </li>
        <li class="flex items-start gap-2.5 text-xs text-stone-700">
          <span class="w-5 h-5 rounded-full bg-emerald-100 text-emerald-900 font-black text-[11px] flex items-center justify-center shrink-0 mt-0.5">2</span>
          <span>Jika kabel USB printer terbaca sebagai port COM, ketuk Coba Port COM di bawah untuk mencetak langsung tanpa membuat shortcut.</span>
        </li>
        <li class="flex items-start gap-2.5 text-xs text-stone-700">
          <span class="w-5 h-5 rounded-full bg-stone-200 text-stone-800 font-black text-[11px] flex items-center justify-center shrink-0 mt-0.5">3</span>
          <span>Jika sudah ada shortcut kasir di Desktop, ketuk Salin --kiosk-printing lalu tempel di paling akhir baris Target pada Properties shortcut.</span>
        </li>
      `;
    }
    if (statusBox && statusText) {
      const statusIcon = document.getElementById('usbTroubleStatusIcon');
      if (statusIcon) statusIcon.textContent = 'bolt';
      statusBox.className = 'p-3 rounded-2xl bg-sky-50 border border-sky-200 text-xs text-sky-950 font-medium flex items-start gap-2.5';
      statusText.innerHTML = `
        <div class="flex flex-col gap-2 w-full">
          <div class="font-bold text-[11px] leading-snug">Pilihan setup untuk PC dan laptop Windows:</div>
          <div class="flex items-center gap-2 flex-wrap">
            <button type="button" onclick="window.open('https://github.com/miezlearning/aristotle-pos/releases/latest', '_blank', 'noopener,noreferrer')"
              class="px-3 py-1.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-[11px] font-black transition cursor-pointer">
              Unduh Aplikasi Windows (.exe)
            </button>
            <button type="button" onclick="KasirApp.copyWindowsShortcutSetupCommand()"
              class="px-3 py-1.5 rounded-xl bg-sky-700 hover:bg-sky-800 text-white text-[11px] font-black transition cursor-pointer">
              Salin Setup Shortcut PC
            </button>
            <button type="button" onclick="KasirApp.copyKioskPrintingFlag()"
              class="px-3 py-1.5 rounded-xl bg-white hover:bg-stone-100 text-stone-800 border border-stone-300 text-[11px] font-black transition cursor-pointer">
              Salin --kiosk-printing
            </button>
            <button type="button" onclick="KasirApp.closeUsbTroubleshootModal(); KasirApp.connectSerialPrinter(true);"
              class="px-3 py-1.5 rounded-xl bg-white hover:bg-emerald-50 text-emerald-900 border border-emerald-300 text-[11px] font-black transition cursor-pointer">
              Coba Port COM
            </button>
          </div>
        </div>
      `;
    }
    if (primaryBtn) {
      primaryBtn.className = 'flex-1 py-2.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white font-black text-xs shadow-md transition active:scale-95 flex items-center justify-center gap-1.5';
      primaryBtn.onclick = () => { copyWindowsShortcutSetupCommand(); };
      if (primaryBtnIcon) primaryBtnIcon.textContent = 'content_copy';
      if (primaryBtnText) primaryBtnText.textContent = 'Salin Setup Shortcut PC';
    }
    modal.classList.remove('hidden');
    return;
  }

  if (mode === 'mobile_no_usb' || mode === 'mobile') {
    if (iconBox) iconBox.className = 'w-11 h-11 rounded-2xl bg-amber-50 text-amber-700 border border-amber-200 flex items-center justify-center shrink-0';
    if (icon) icon.textContent = 'usb';
    if (title) title.textContent = 'Printer USB Belum Terdeteksi';
    if (subtitle) subtitle.textContent = 'Panduan sambung kabel USB di HP Android';
    if (msg) msg.textContent = 'Printer kabel melalui USB Hub atau OTG belum terbaca oleh HP ini.';
    
    if (list) {
      list.innerHTML = `
        <li class="flex items-start gap-2.5 text-xs text-stone-700">
          <span class="w-5 h-5 rounded-full bg-amber-100 text-amber-900 font-black text-[11px] flex items-center justify-center shrink-0 mt-0.5">1</span>
          <span>Pastikan kabel USB dari printer terpasang rapat ke USB Hub.</span>
        </li>
        <li class="flex items-start gap-2.5 text-xs text-stone-700">
          <span class="w-5 h-5 rounded-full bg-amber-100 text-amber-900 font-black text-[11px] flex items-center justify-center shrink-0 mt-0.5">2</span>
          <span>Pastikan USB Hub terhubung ke HP dan sakelar printer dalam keadaan menyala.</span>
        </li>
        <li class="flex items-start gap-2.5 text-xs text-stone-700">
          <span class="w-5 h-5 rounded-full bg-amber-100 text-amber-900 font-black text-[11px] flex items-center justify-center shrink-0 mt-0.5">3</span>
          <span>Untuk HP Oppo, Vivo, atau Realme, aktifkan fitur Koneksi OTG di pengaturan HP.</span>
        </li>
        <li class="flex items-start gap-2.5 text-xs text-stone-700">
          <span class="w-5 h-5 rounded-full bg-amber-100 text-amber-900 font-black text-[11px] flex items-center justify-center shrink-0 mt-0.5">4</span>
          <span>Jika muncul jendela izin USB di layar HP, ketuk OK atau Selalu Izinkan.</span>
        </li>
      `;
    }

    if (statusBox && statusText) {
      if (hasBluetoothPrinter) {
        statusText.innerHTML = `Anda juga dapat menyalakan Bluetooth HP untuk mencetak ke ${escapeHtml(printerName)}.`;
        statusBox.classList.remove('hidden');
      } else {
        statusBox.classList.add('hidden');
      }
    }

    if (primaryBtn) {
      primaryBtn.className = 'flex-1 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-black text-xs shadow-md transition active:scale-95 flex items-center justify-center gap-1.5';
      primaryBtn.onclick = () => {
        closeUsbTroubleshootModal();
        connectSerialPrinter();
      };
      if (primaryBtnIcon) primaryBtnIcon.textContent = 'refresh';
      if (primaryBtnText) primaryBtnText.textContent = 'Pindai USB Hub Lagi';
    }
  } else if (mode === 'port_locked') {
    if (iconBox) iconBox.className = 'w-11 h-11 rounded-2xl bg-rose-50 text-rose-700 border border-rose-200 flex items-center justify-center shrink-0';
    if (icon) icon.textContent = 'lock';
    if (title) title.textContent = 'Port Printer Sedang Dipakai';
    if (subtitle) title.textContent = 'Kabel USB dikunci oleh program lain';
    if (msg) msg.textContent = 'Di Windows, satu port kabel printer hanya dapat dipakai satu program dalam waktu bersamaan.';

    if (list) {
      list.innerHTML = `
        <li class="flex items-start gap-2.5 text-xs text-stone-700">
          <span class="w-5 h-5 rounded-full bg-rose-100 text-rose-900 font-black text-[11px] flex items-center justify-center shrink-0 mt-0.5">1</span>
          <span>Tutup aplikasi kasir atau program bawaan printer lain yang masih berjalan.</span>
        </li>
        <li class="flex items-start gap-2.5 text-xs text-stone-700">
          <span class="w-5 h-5 rounded-full bg-rose-100 text-rose-900 font-black text-[11px] flex items-center justify-center shrink-0 mt-0.5">2</span>
          <span>Cabut kabel USB printer dari komputer selama beberapa detik, lalu pasang kembali.</span>
        </li>
        <li class="flex items-start gap-2.5 text-xs text-stone-700">
          <span class="w-5 h-5 rounded-full bg-rose-100 text-rose-900 font-black text-[11px] flex items-center justify-center shrink-0 mt-0.5">3</span>
          <span>Matikan sakelar printer lalu nyalakan ulang.</span>
        </li>
        <li class="flex items-start gap-2.5 text-xs text-stone-700">
          <span class="w-5 h-5 rounded-full bg-rose-100 text-rose-900 font-black text-[11px] flex items-center justify-center shrink-0 mt-0.5">4</span>
          <span>Ketuk Coba Sambungkan Lagi di bawah setelah langkah tadi selesai.</span>
        </li>
      `;
    }

    if (statusBox) statusBox.classList.add('hidden');

    if (primaryBtn) {
      primaryBtn.className = 'flex-1 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-black text-xs shadow-md transition active:scale-95 flex items-center justify-center gap-1.5';
      primaryBtn.onclick = () => {
        closeUsbTroubleshootModal();
        setTimeout(() => { connectSerialPrinter(); }, 200);
      };
      if (primaryBtnIcon) primaryBtnIcon.textContent = 'refresh';
      if (primaryBtnText) primaryBtnText.textContent = 'Coba Sambungkan Lagi';
    }
  } else {
    // unsupported_browser
    if (iconBox) iconBox.className = 'w-11 h-11 rounded-2xl bg-amber-50 text-amber-700 border border-amber-200 flex items-center justify-center shrink-0';
    if (icon) icon.textContent = 'browser_updated';
    if (title) title.textContent = 'Browser Belum Mendukung USB Langsung';
    if (subtitle) subtitle.textContent = 'Gunakan Google Chrome atau Microsoft Edge di PC';
    if (msg) msg.textContent = 'Sambungan kabel USB langsung membutuhkan browser Chrome atau Edge versi komputer.';

    if (list) {
      list.innerHTML = `
        <li class="flex items-start gap-2.5 text-xs text-stone-700">
          <span class="w-5 h-5 rounded-full bg-stone-200 text-stone-900 font-black text-[11px] flex items-center justify-center shrink-0 mt-0.5">1</span>
          <span>Buka aplikasi kasir memakai Google Chrome atau Microsoft Edge di PC.</span>
        </li>
        <li class="flex items-start gap-2.5 text-xs text-stone-700">
          <span class="w-5 h-5 rounded-full bg-stone-200 text-stone-900 font-black text-[11px] flex items-center justify-center shrink-0 mt-0.5">2</span>
          <span>Pastikan kabel USB terpasang ke komputer dan printer menyala.</span>
        </li>
        <li class="flex items-start gap-2.5 text-xs text-stone-700">
          <span class="w-5 h-5 rounded-full bg-stone-200 text-stone-900 font-black text-[11px] flex items-center justify-center shrink-0 mt-0.5">3</span>
          <span>Ketuk Sambung USB lalu pilih nama printer pada jendela yang muncul.</span>
        </li>
      `;
    }

    if (statusBox) statusBox.classList.add('hidden');

    if (primaryBtn) {
      primaryBtn.className = 'flex-1 py-2.5 rounded-xl bg-stone-800 hover:bg-stone-900 text-white font-black text-xs shadow-md transition active:scale-95 flex items-center justify-center gap-1.5';
      primaryBtn.onclick = () => { closeUsbTroubleshootModal(); };
      if (primaryBtnIcon) primaryBtnIcon.textContent = 'check';
      if (primaryBtnText) primaryBtnText.textContent = 'Tutup';
    }
  }

  modal.classList.remove('hidden');
}

export function closeUsbTroubleshootModal() {
  const modal = document.getElementById('usbTroubleshootModal');
  if (modal) modal.classList.add('hidden');
}

export function openUsbSilentPrintGuide(label = '') {
  openUsbTroubleshootModal('windows_silent_usb', { label });
}

export function handlePrinterMethodSelectChange() {
  renderPrinterList();
}

async function copyTextOrPrompt(text, toastMessage, promptTitle) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      showToast(toastMessage, 'success', 5500);
      return true;
    }
  } catch (_) {}
  window.prompt(promptTitle, text);
  return false;
}

export async function copyKioskPrintingFlag() {
  return copyTextOrPrompt(
    '--kiosk-printing',
    'Flag "--kiosk-printing" tersalin. Tempel di akhir kolom Target pada Properties shortcut.',
    'Salin flag berikut lalu tempel di akhir kolom Target pada Properties shortcut:'
  );
}

export async function copyWindowsShortcutSetupCommand() {
  const isAndroidOrigin = typeof window !== 'undefined' && (
    Boolean(window.AndroidBridge) ||
    window.location?.hostname === 'appassets.androidplatform.net'
  );
  const baseUrl = (!isAndroidOrigin && typeof window !== 'undefined' && window.location && /^https?:/i.test(window.location.origin))
    ? `${window.location.origin}${window.location.pathname}`
    : 'https://miezlearning.github.io/aristotle-pos/';
  const safeUrl = String(baseUrl).replace(/'/g, '');
  const cmd = `$u='${safeUrl}';$b=(gp 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe','HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe','HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe' -EA 0|Select -First 1 -Expand '(default)');if(!$b){$b='msedge.exe'};$s=(New-Object -Com WScript.Shell).CreateShortcut("$HOME\\Desktop\\Aristotle POS.lnk");$s.TargetPath=$b;$s.Arguments="--app=$u --kiosk-printing";$s.Save();Start-Process ms-settings:printers`;
  return copyTextOrPrompt(
    cmd,
    'Perintah tersalin. Buka PowerShell di Windows, tempel dengan Ctrl+V, lalu tekan Enter.',
    'Salin perintah ini lalu jalankan di PowerShell Windows:'
  );
}

/**
 * Koneksi ke Printer via Web Serial (USB Port di PC) atau Native USB Host (di Android APK)
 */
export async function connectSerialPrinter(addToList = false) {
  // 1. Jalur Utama Native Android APK (USB OTG / USB Hub)
  if (window.AndroidBridge) {
    if (typeof window.AndroidBridge.hasUsbPrinter === 'function' && window.AndroidBridge.hasUsbPrinter()) {
      showToast('Menyambungkan printer thermal USB Hub...', 'info', 2000);
      const ok = typeof window.AndroidBridge.connectUsbPrinter === 'function' ? window.AndroidBridge.connectUsbPrinter() : false;
      if (ok) {
        showToast('Printer USB Hub berhasil terhubung!', 'success', 3000);
        updatePrinterUIStatus();
        return true;
      } else {
        showToast('Menunggu izin USB. Tekan "Izinkan" pada dialog layar HP Anda.', 'info', 4000);
        return false;
      }
    } else {
      openUsbTroubleshootModal('mobile_no_usb');
      return false;
    }
  }

  // 2. Lingkungan Browser / Desktop
  if (!navigator.serial) {
    if (/android|iphone|ipad|ipod/i.test(navigator.userAgent || '')) {
      openUsbTroubleshootModal('mobile_no_usb');
    } else {
      openUsbTroubleshootModal('unsupported_browser');
    }
    return false;
  }

  // Bersihkan lock port & writer sebelumnya untuk mencegah tab mengunci port sendiri
  if (serialWriter) {
    try { serialWriter.releaseLock(); } catch (_) {}
    serialWriter = null;
  }
  if (serialPort) {
    try { await serialPort.close(); } catch (_) {}
    serialPort = null;
  }

  try {
    serialPort = await navigator.serial.requestPort();
    await serialPort.open({ baudRate: 9600 });
    attachSerialDisconnectHook(serialPort);
    serialWriter = serialPort.writable.getWriter();
    
    updatePrinterStatusBadge('serial', 'USB Serial Printer');
    showDesktopAddChooser = false;
    const hasSerialEntry = getPrinterList().some(p => p && p.transport === 'serial');
    if (addToList || !hasSerialEntry) {
      addPrinterEntry({
        name: 'Printer USB Serial (COM)',
        hardwareName: 'Port COM Serial',
        address: 'usb-serial',
        transport: 'serial'
      });
    } else {
      renderPrinterList();
    }
    syncDesktopMethodState('serial');
    invalidateLocalHardwareCache();
    updatePrinterUIStatus(false);
    showToast('Berhasil terhubung ke Printer Serial (COM / USB)! Langsung cetak tanpa dialog.', 'success');
    return true;
  } catch (err) {
    if (err.name === 'NotFoundError' || err.message?.includes('No port selected')) {
      if (!isMobileBrowser()) {
        showToast('Tidak ada port COM dipilih. Jika printer USB Anda memakai Driver Windows (misal RPP02N), gunakan metode Driver Windows / Dialog Browser.', 'info', 4500);
      }
      return false; // Pengguna membatalkan dialog
    }
    console.warn('Serial Connection Warning:', err);
    const errMsg = (err.message || '').toLowerCase();
    const isBusyOrLocked = err.name === 'NetworkError' ||
                           errMsg.includes('failed to open') ||
                           errMsg.includes('access denied') ||
                           errMsg.includes('already open') ||
                           errMsg.includes('busy') ||
                           errMsg.includes('in use');
    if (isBusyOrLocked) {
      openUsbTroubleshootModal('port_locked');
    } else {
      showToast(`Serial: ${err.message}`, 'warning');
    }
    return false;
  }
}

/**
 * Kirim data raw ke printer Serial USB
 */
async function sendSerialData(bytes, sessionId = null) {
  if (isPrintSessionCancelled(sessionId)) throw createPrintAbortError();
  if (!serialWriter) {
    const ok = await connectSerialPrinter();
    if (isPrintSessionCancelled(sessionId)) throw createPrintAbortError();
    if (!ok) {
      throw new Error('Serial USB printer tidak terhubung.');
    }
  }

  try {
    const CHUNK_SIZE = 128;
    for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
      if (isPrintSessionCancelled(sessionId)) throw createPrintAbortError();
      await serialWriter.write(bytes.slice(i, i + CHUNK_SIZE));
    }
    return true;
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    console.error('Kirim Serial gagal:', e);
    clearSerialHandle();
    updatePrinterUIStatus(true);
    throw e;
  }
}

/**
 * Putuskan koneksi Serial USB
 */
export function disconnectSerialPrinter() {
  if (serialWriter) {
    try { serialWriter.releaseLock(); } catch (_) {}
    serialWriter = null;
  }
  if (serialPort) {
    try { serialPort.close(); } catch (_) {}
    serialPort = null;
  }
  resetPrinterStatusBadge();
  invalidateLocalHardwareCache();
  updatePrinterUIStatus(true);
  showToast('Koneksi port serial USB diputuskan.', 'info');
}

/**
 * Putuskan koneksi Bluetooth
 */
export function disconnectBluetoothPrinter() {
  if (bluetoothDevice && bluetoothDevice.gatt && bluetoothDevice.gatt.connected) {
    try { bluetoothDevice.gatt.disconnect(); } catch (_) {}
  }
  bluetoothDevice = null;
  bluetoothCharacteristic = null;
  resetPrinterStatusBadge();
  invalidateLocalHardwareCache();
  updatePrinterUIStatus(true);
  showToast('Koneksi Bluetooth diputuskan.', 'info');
}

function attachSerialDisconnectHook(port) {
  if (!port || port.__aristotleDisconnectBound || typeof port.addEventListener !== 'function') return;
  port.__aristotleDisconnectBound = true;
  try {
    port.addEventListener('disconnect', () => {
      if (!serialPort || serialPort === port) {
        clearSerialHandle();
        updatePrinterUIStatus(true);
        showToast('Port USB Serial terputus.', 'warning', 3000);
      }
    });
  } catch (_) {}
}

let liveTransportCheckInFlight = false;
async function verifyLiveBrowserTransports() {
  if (liveTransportCheckInFlight || typeof navigator === 'undefined') return;
  if (window.AndroidBridge) return;
  liveTransportCheckInFlight = true;
  let changed = false;
  try {
    if (usbDevice && navigator.usb && typeof navigator.usb.getDevices === 'function') {
      try {
        const devs = await navigator.usb.getDevices();
        const stillAttached = Array.isArray(devs) && devs.some(d => d === usbDevice || (d.vendorId === usbDevice.vendorId && d.productId === usbDevice.productId));
        if (!stillAttached || !usbDevice.opened || usbEndpointOut === null) {
          clearWebUsbHandle();
          changed = true;
        }
      } catch (_) {}
    }
    if (serialPort && navigator.serial && typeof navigator.serial.getPorts === 'function') {
      try {
        const ports = await navigator.serial.getPorts();
        const stillAttached = Array.isArray(ports) && ports.includes(serialPort);
        if (!stillAttached || !serialPort.writable) {
          clearSerialHandle();
          changed = true;
        }
      } catch (_) {}
    }
    if (bluetoothDevice && bluetoothDevice.gatt && !bluetoothDevice.gatt.connected && bluetoothCharacteristic) {
      bluetoothCharacteristic = null;
      changed = true;
    }
  } finally {
    liveTransportCheckInFlight = false;
    if (changed) {
      try { updatePrinterUIStatus(true); } catch (_) {}
    }
  }
}

function attachBluetoothDisconnectHook(device) {
  if (!device || device.__aristotleDisconnectBound) return;
  device.__aristotleDisconnectBound = true;
  try {
    device.addEventListener('gattserverdisconnected', () => {
      bluetoothCharacteristic = null;
      updatePrinterUIStatus(true);
      showToast(`Printer Bluetooth terputus: ${device.name || 'Printer'}`, 'warning', 3000);
    });
  } catch (_) {}
}

let liveHardwareEventsBound = false;
function registerLiveHardwareEvents() {
  if (liveHardwareEventsBound || typeof navigator === 'undefined') return;
  liveHardwareEventsBound = true;
  try {
    if (navigator.usb && typeof navigator.usb.addEventListener === 'function') {
      navigator.usb.addEventListener('disconnect', (ev) => {
        if (usbDevice && (!ev?.device || ev.device === usbDevice)) {
          usbDevice = null;
          usbEndpointOut = null;
          usbInterfaceNumber = null;
          updatePrinterUIStatus(true);
          showToast('Kabel printer USB dilepas.', 'warning', 3000);
        }
      });
      navigator.usb.addEventListener('connect', () => {
        autoReconnectWebUsb().then(() => updatePrinterUIStatus(true)).catch(() => updatePrinterUIStatus(true));
      });
    }
    if (navigator.serial && typeof navigator.serial.addEventListener === 'function') {
      navigator.serial.addEventListener('disconnect', () => {
        serialWriter = null;
        serialPort = null;
        updatePrinterUIStatus(true);
        showToast('Port USB Serial terputus.', 'warning', 3000);
      });
      navigator.serial.addEventListener('connect', () => {
        autoReconnectSerial().then(() => updatePrinterUIStatus(true)).catch(() => updatePrinterUIStatus(true));
      });
    }
  } catch (_) {}
}
registerLiveHardwareEvents();

/**
 * Reset badge status printer
 */
export function resetPrinterStatusBadge() {
  const badge = document.getElementById('printerConnectionBadge');
  if (badge) {
    badge.innerHTML = 'Siap Digunakan';
    badge.className = 'text-[10px] font-bold text-stone-500';
  }
}

/**
 * Deteksi apakah perangkat tersambung via Hotspot Kasir (Lokal Offline 192.168.43.x / 49.x / 44.x / 172.20.x)
 */
export function detectHotspotConnection() {
  if (window.AndroidBridge) {
    const ip = typeof window.AndroidBridge.getLocalIpAddress === 'function' ? window.AndroidBridge.getLocalIpAddress() : '';
    const gw = typeof window.AndroidBridge.getWifiGatewayIp === 'function' ? window.AndroidBridge.getWifiGatewayIp() : '';
    const isHs = (addr) => Boolean(addr && (
      addr.startsWith('192.168.43.') || 
      addr.startsWith('192.168.49.') || 
      addr.startsWith('192.168.50.') || 
      addr.startsWith('192.168.44.') || 
      addr.startsWith('172.20.10.')
    ));
    if (isHs(ip) || isHs(gw)) return true;
  }
  const savedIp = state.printerConfig?.localHostIp || localStorage.getItem('aristotle_local_host_ip') || '';
  if (savedIp.startsWith('192.168.43.') || savedIp.startsWith('192.168.49.') || savedIp.startsWith('172.20.10.')) {
    return true;
  }
  return false;
}

/**
 * Status konfirmasi pemilihan peran perangkat per toko (agar perangkat baru tidak otomatis mengaku Kasir Utama).
 */
export function hasConfirmedDeviceRole(storeId = null) {
  const sid = String(storeId || state.storeId || '').trim().toLowerCase();
  if (!sid) return true;
  if (sid === 'toko_demo') return true;
  return localStorage.getItem(`aristotle_device_role_confirmed_${sid}`) === '1';
}

export function markDeviceRoleConfirmed(storeId = null) {
  const sid = String(storeId || state.storeId || '').trim().toLowerCase();
  if (!sid) return;
  try {
    localStorage.setItem(`aristotle_device_role_confirmed_${sid}`, '1');
  } catch (_) {}
}

/**
 * Target cetak default per perangkat & toko: 'auto' | 'primary' | 'device:<deviceId>'
 */
export function getSelectedPrintTarget(storeId = null) {
  const sid = String(storeId || state.storeId || 'default').trim().toLowerCase();
  const saved = localStorage.getItem(`aristotle_print_target_${sid}`) || state.printerConfig?.preferredPrintTarget || 'auto';
  if (saved === 'primary' || saved === 'auto' || saved.startsWith('device:')) {
    return saved;
  }
  return 'auto';
}

export function setSelectedPrintTarget(target, silent = false) {
  const clean = (target === 'primary' || target === 'auto' || String(target || '').startsWith('device:'))
    ? String(target)
    : 'auto';
  const sid = String(state.storeId || 'default').trim().toLowerCase();
  try {
    localStorage.setItem(`aristotle_print_target_${sid}`, clean);
  } catch (_) {}
  if (!state.printerConfig) state.printerConfig = {};
  state.printerConfig.preferredPrintTarget = clean;
  try { savePrinterConfig(state.printerConfig); } catch (_) {}

  renderMainPosPrinterStatusStrip();
  renderStorePrinterNetworkList();
  renderReceiptPrintTargetBar();

  if (!silent) {
    const topo = getStorePrinterTopology();
    const label = describePrintTarget(clean, topo);
    showToast(`Tujuan cetak disetel: ${label}`, 'info', 2500);
  }
}

/**
 * Dapatkan peran printer perangkat saat ini ('host' = Kasir Utama, 'pelayan' = Kasir Sekunder)
 */
export function getDevicePrinterMode(storeId = null) {
  const sid = String(storeId || state.storeId || '').trim().toLowerCase();
  const otherHost = getActiveOtherHostRecord();

  // Perangkat yang belum dikonfirmasi untuk toko ini WAJIB mengalah sebagai Kasir Sekunder
  // bila sudah ada Kasir Utama lain yang online (mencegah nilai global lama membajak peran).
  if (sid && !hasConfirmedDeviceRole(sid) && otherHost) {
    return 'pelayan';
  }

  // Bila host_authority aktif di perangkat lain & perangkat ini tidak memegang klaim host,
  // selalu jalankan sebagai Kasir Sekunder.
  if (
    lastKnownHostAuthority
    && isRecordFreshOnline(lastKnownHostAuthority)
    && lastKnownHostAuthority.deviceId !== getDeviceId()
    && getStoredHostClaimedAt(sid) === 0
  ) {
    return 'pelayan';
  }

  if (sid) {
    const perStore = localStorage.getItem(`aristotle_printer_mode_${sid}`);
    if (perStore === 'client' || perStore === 'pelayan') return 'pelayan';
    if (perStore === 'host') return 'host';
  }
  const saved = localStorage.getItem('aristotle_printer_mode');
  if (saved === 'client' || saved === 'pelayan') {
    return 'pelayan';
  }
  if (saved === 'host') {
    return 'host';
  }
  const deviceRole = localStorage.getItem('aristotle_device_role');
  if (deviceRole === 'client' || deviceRole === 'pelayan') {
    return 'pelayan';
  }
  return 'host';
}

let isChangingDeviceRole = false;
let currentRoleEpoch = 0;
let localHostClaimedAt = 0;

function getHostClaimedStorageKey(storeId = null) {
  const sid = String(storeId || state.storeId || '').trim().toLowerCase();
  return sid ? `aristotle_host_claimed_at_${sid}` : 'aristotle_host_claimed_at';
}

function getStoredHostClaimedAt(storeId = null) {
  if (localHostClaimedAt > 0) return localHostClaimedAt;
  try {
    const val = Number(localStorage.getItem(getHostClaimedStorageKey(storeId)) || 0);
    if (val > 0) {
      localHostClaimedAt = val;
      return val;
    }
  } catch (_) {}
  return 0;
}

function setStoredHostClaimedAt(ts, storeId = null) {
  const num = Number(ts) || 0;
  localHostClaimedAt = num;
  try {
    const key = getHostClaimedStorageKey(storeId);
    if (num > 0) {
      localStorage.setItem(key, String(num));
    } else {
      localStorage.removeItem(key);
    }
  } catch (_) {}
}

function persistDeviceRoleLocal(cleanMode, storeId = null) {
  const sid = String(storeId || state.storeId || '').trim().toLowerCase();
  if (sid) {
    localStorage.setItem(`aristotle_printer_mode_${sid}`, cleanMode);
  }
  localStorage.setItem('aristotle_printer_mode', cleanMode);
  localStorage.setItem('aristotle_device_role', cleanMode);
}

/**
 * Atur peran printer perangkat ('host' = Kasir Utama atau 'pelayan' = Kasir Sekunder).
 * Kunci tunggal Kasir Utama: bila ada Kasir Utama lain yang aktif online, perangkat lain
 * otomatis terkunci sebagai Kasir Sekunder; pengalihan hanya bisa dilakukan dari perangkat Kasir Utama.
 */
export async function setDevicePrinterMode(mode, options = {}) {
  const { force = false, silent = false, fromSetup = false, authorizedTransfer = false } = (options && typeof options === 'object') ? options : {};
  const cleanMode = (mode === 'client' || mode === 'pelayan') ? 'pelayan' : 'host';
  if (isChangingDeviceRole && !force) return false;
  isChangingDeviceRole = true;
  const epoch = ++currentRoleEpoch;

  try {
    const prevMode = getDevicePrinterMode();
    const myId = getDeviceId();

    if (cleanMode === 'host') {
      let manualTakeoverConfirmed = false;
      // Kunci ketat: jika Kasir Utama lain sedang online, tolak klaim otomatis dari perangkat sekunder.
      if (!force && !authorizedTransfer && state.storeId && navigator.onLine) {
        let freshHost = getEffectiveHostRecord();
        try {
          const direct = await fetchEffectiveMainHostDirect();
          if (direct) {
            freshHost = direct;
            if (direct.source === 'authority') {
              lastKnownHostAuthority = direct;
            } else {
              lastKnownHostPresence = direct;
            }
          }
        } catch (_) {}

        const otherOnline = freshHost && freshHost.deviceId && freshHost.deviceId !== myId && isRecordFreshOnline(freshHost);
        if (otherOnline) {
          const who = freshHost.deviceName || freshHost.appShortLabel || 'Perangkat lain';
          // Saat login/boot otomatis (fromSetup atau silent), tetap mengalah otomatis sebagai Kasir Sekunder.
          if (fromSetup || silent) {
            persistDeviceRoleLocal('pelayan');
            setStoredHostClaimedAt(0);
            markDeviceRoleConfirmed(state.storeId);
            invalidateLocalHardwareCache();
            startHostHeartbeatLoop();
            setupRemotePrintHostListener();
            setupHostPresenceListener();
            pulseDevicePresence(true);
            updatePrinterUIStatus(true);
            return false;
          }
          // Saat user secara sadar menekan Kasir Utama di Pengaturan Printer, tampilkan konfirmasi pindah yang jelas.
          const confirmed = await showConfirmDialog({
            title: 'Pindahkan Kasir Utama ke Perangkat Ini?',
            message: `Kasir Utama saat ini aktif di "${who}". Jika dipindahkan, perangkat ini menjadi Kasir Utama dan "${who}" otomatis beralih ke Kasir Sekunder (printer lokalnya tetap terhubung).`,
            confirmText: 'Ya, Pindahkan ke Sini',
            confirmType: 'warning',
            icon: 'swap_horiz'
          });
          if (!confirmed) return false;
          manualTakeoverConfirmed = true;
        }
      }

      persistDeviceRoleLocal('host');
      if (fromSetup || state.storeId) markDeviceRoleConfirmed(state.storeId);
      setStoredHostClaimedAt(getSyncedNowMs());
      invalidateLocalHardwareCache();

      // Klaim secara atomik di cloud (host_authority)
      const identity = getCurrentDeviceIdentitySnapshot();
      try {
        const res = await claimMainCashierHost({ ...identity, claimedAt: localHostClaimedAt }, Boolean(force || authorizedTransfer || manualTakeoverConfirmed));
        if (res && res.conflict && !force && !authorizedTransfer && !manualTakeoverConfirmed) {
          if (res.currentHost) lastKnownHostAuthority = res.currentHost;
          const who = res.currentHost?.deviceName || res.currentHost?.appShortLabel || 'Perangkat lain';
          persistDeviceRoleLocal('pelayan');
          setStoredHostClaimedAt(0);
          markDeviceRoleConfirmed(state.storeId);
          invalidateLocalHardwareCache();
          startHostHeartbeatLoop();
          setupRemotePrintHostListener();
          setupHostPresenceListener();
          pulseDevicePresence(true);
          updatePrinterUIStatus(true);
          if (!silent) {
            showToast(
              `Kasir Utama sedang aktif di ${who}. Perangkat ini berjalan sebagai Kasir Sekunder.`,
              'warning',
              4500
            );
          }
          return false;
        }
        if (res && res.host) {
          lastKnownHostAuthority = res.host;
          setStoredHostClaimedAt(Number(res.host.claimedAt || localHostClaimedAt));
        }
      } catch (claimErr) {
        console.warn('claimMainCashierHost error:', claimErr);
      }

      if (!silent) {
        showToast('Perangkat ini sekarang Kasir Utama (Printer Utama).', 'success', 2800);
      }
    } else {
      const wasHost = prevMode === 'host';
      persistDeviceRoleLocal('pelayan');
      if (fromSetup || state.storeId) markDeviceRoleConfirmed(state.storeId);
      setStoredHostClaimedAt(0);
      invalidateLocalHardwareCache();

      if (wasHost && state.storeId) {
        releaseMainCashierHost(myId).catch(() => {});
      }
      if (!silent) {
        const localReady = isLocalPrinterReady();
        showToast(
          localReady
            ? 'Perangkat ini sekarang Kasir Sekunder. Printer lokal tetap aktif sebagai Printer Sekunder.'
            : 'Perangkat ini sekarang Kasir Sekunder (terhubung ke Printer Utama).',
          'info',
          3200
        );
      }
    }

    // 1. Update seluruh UI secara instan
    updatePrinterUIStatus(true);

    // 2. Pastikan lifecycle kehadiran + listener print aktif pada KEDUA peran
    startHostHeartbeatLoop();
    setupRemotePrintHostListener();
    setupHostPresenceListener();
    pulseDevicePresence(true);

    if (cleanMode === 'pelayan') {
      setTimeout(() => {
        if (currentRoleEpoch === epoch && getDevicePrinterMode() === 'pelayan') {
          reconnectPrinterHost(true, null, epoch);
        }
      }, 60);
    }

    renderActiveHostIdentityUI(getEffectiveHostRecord());
    renderMainPosPrinterStatusStrip();
    renderStorePrinterNetworkList();
    renderReceiptPrintTargetBar();
    return true;
  } catch (err) {
    console.warn('Error setting device printer mode:', err);
    return false;
  } finally {
    setTimeout(() => {
      isChangingDeviceRole = false;
    }, 150);
  }
}

function detectOsBrowserLabel() {
  const ua = String(navigator?.userAgent || '');
  let os = 'Perangkat';
  if (window.WindowsBridge || /Windows/i.test(ua)) os = 'Windows';
  else if (window.AndroidBridge || /Android/i.test(ua)) os = 'Android';
  else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Macintosh|Mac OS/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  let engine = 'Browser';
  if (window.WindowsBridge) engine = 'WebView2 (.exe/.msi)';
  else if (window.AndroidBridge) engine = 'Android WebView';
  else if (/Edg\//i.test(ua)) engine = 'Edge';
  else if (/Firefox\//i.test(ua)) engine = 'Firefox';
  else if (/Chrome\//i.test(ua) && !/Edg\//i.test(ua)) engine = 'Chrome';
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) engine = 'Safari';

  return `${os} • ${engine}`;
}

/**
 * Cek apakah perangkat saat ini adalah lingkungan mobile (Android APK, Android Chrome, iOS)
 */
export function isMobileBrowser() {
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) || !!window.AndroidBridge;
}

export function getRuntimeEnvironment() {
  const hasWindows = Boolean(typeof window !== 'undefined' && window.WindowsBridge);
  const hasAndroid = Boolean(typeof window !== 'undefined' && window.AndroidBridge);
  const mobileOs = isMobileBrowser();
  let standalonePwa = false;
  try {
    standalonePwa = Boolean(
      window.matchMedia?.('(display-mode: standalone)')?.matches
      || window.matchMedia?.('(display-mode: window-controls-overlay)')?.matches
      || window.navigator?.standalone === true
    );
  } catch (_) {}

  let verName = '';
  try { verName = getCurrentAppVersion()?.name || ''; } catch (_) {}
  const osBrowser = detectOsBrowserLabel();

  if (hasWindows) {
    return {
      platform: 'windows-app',
      isDesktopOS: true,
      isMobileOS: false,
      isStandalonePwa: true,
      label: 'Aplikasi Desktop Windows',
      appShortLabel: 'Windows (.exe / .msi)',
      appFullLabel: 'Aplikasi Desktop Windows (.exe / .msi)',
      appVersion: verName,
      osBrowser,
      summary: 'Printer USB Windows seperti RPP02N mencetak langsung tanpa jendela dialog.'
    };
  }
  if (hasAndroid) {
    return {
      platform: 'android-app',
      isDesktopOS: false,
      isMobileOS: true,
      isStandalonePwa: true,
      label: 'Aplikasi Android (APK)',
      appShortLabel: 'Android (APK)',
      appFullLabel: 'Aplikasi Android (APK)',
      appVersion: verName,
      osBrowser,
      summary: 'Mendukung printer Bluetooth dan kabel USB OTG langsung tanpa dialog.'
    };
  }
  if (mobileOs) {
    return {
      platform: standalonePwa ? 'pwa-mobile' : 'web-mobile',
      isDesktopOS: false,
      isMobileOS: true,
      isStandalonePwa: standalonePwa,
      label: standalonePwa ? 'PWA Browser HP' : 'Browser HP',
      appShortLabel: standalonePwa ? 'PWA Mobile' : 'Browser HP',
      appFullLabel: standalonePwa ? 'PWA Mobile (Terpasang di HP)' : 'Browser Web HP',
      appVersion: verName,
      osBrowser,
      summary: 'Mendukung printer Bluetooth dan RawBT. Untuk kabel USB OTG langsung, gunakan Aplikasi Android (APK).'
    };
  }
  return {
    platform: standalonePwa ? 'pwa-desktop' : 'web-desktop',
    isDesktopOS: true,
    isMobileOS: false,
    isStandalonePwa: standalonePwa,
    label: standalonePwa ? 'PWA Browser PC' : 'Browser PC',
    appShortLabel: standalonePwa ? 'PWA Desktop' : 'Browser PC',
    appFullLabel: standalonePwa ? 'PWA Desktop (Terpasang di PC)' : 'Browser Web PC',
    appVersion: verName,
    osBrowser,
    summary: 'Bluetooth langsung mencetak tanpa dialog. Untuk USB RPP02N tanpa dialog, gunakan Aplikasi Windows (.msi / Setup) atau port COM.'
  };
}

export function syncRuntimeEnvironmentUI() {
  const env = getRuntimeEnvironment();
  const card = document.getElementById('runtimeEnvCard');
  const icon = document.getElementById('runtimeEnvIcon');
  const title = document.getElementById('runtimeEnvTitle');
  const summary = document.getElementById('runtimeEnvSummary');
  const actionBtn = document.getElementById('runtimeEnvActionBtn');

  if (title) title.textContent = env.label;
  if (summary) summary.textContent = env.summary;
  if (icon) {
    icon.textContent = env.platform === 'windows-app'
      ? 'desktop_windows'
      : (env.platform === 'android-app' ? 'android' : (env.isMobileOS ? 'smartphone' : 'language'));
  }
  if (card) {
    card.className = (env.platform === 'windows-app' || env.platform === 'android-app')
      ? 'bg-emerald-50/70 border border-emerald-200 rounded-2xl p-3 flex flex-col gap-2'
      : 'bg-sky-50/70 border border-sky-200 rounded-2xl p-3 flex flex-col gap-2';
  }
  if (actionBtn) {
    if (env.platform === 'windows-app' || env.platform === 'android-app') {
      actionBtn.classList.add('hidden');
      actionBtn.onclick = null;
    } else {
      actionBtn.classList.remove('hidden');
      actionBtn.textContent = env.isMobileOS ? 'Unduh APK Android' : 'Unduh Aplikasi Windows';
      actionBtn.onclick = () => {
        window.open('https://github.com/miezlearning/aristotle-pos/releases/latest', '_blank', 'noopener,noreferrer');
      };
    }
  }

  const spoolerCard = document.getElementById('androidSpoolerHelpCard');
  if (spoolerCard) {
    spoolerCard.classList.toggle('hidden', !env.isMobileOS);
  }

  const btnBt = document.getElementById('quickBtnBluetooth');
  const btnBtLabel = document.getElementById('quickBtnBluetoothLabel');
  const btnUsb = document.getElementById('quickBtnUsb');
  const btnUsbLabel = document.getElementById('quickBtnUsbLabel');
  if (btnBt && btnBtLabel && btnUsb && btnUsbLabel) {
    if (env.platform === 'windows-app') {
      btnBtLabel.textContent = 'Sambung Bluetooth';
      btnBt.onclick = () => connectBluetoothPrinter();
      btnUsbLabel.textContent = 'Pilih Printer USB';
      btnUsb.onclick = () => connectWebUsbPrinter(true, false);
    } else if (env.platform === 'android-app') {
      btnBtLabel.textContent = 'Pilih Bluetooth';
      btnBt.onclick = () => connectBluetoothPrinter();
      btnUsbLabel.textContent = 'Sambung USB OTG';
      btnUsb.onclick = () => connectSerialPrinter();
    } else if (env.isMobileOS) {
      btnBtLabel.textContent = 'Sambung Bluetooth';
      btnBt.onclick = () => connectBluetoothPrinter();
      btnUsbLabel.textContent = 'Info Kabel USB HP';
      btnUsb.onclick = () => openUsbTroubleshootModal('mobile_no_usb');
    } else {
      btnBtLabel.textContent = 'Sambung Bluetooth';
      btnBt.onclick = () => connectBluetoothPrinter();
      btnUsbLabel.textContent = 'Sambung USB';
      btnUsb.onclick = () => connectWebUsbPrinter(true, true);
    }
  }

  const methodSelect = document.getElementById('printerMethodSelect');
  if (methodSelect) {
    const allowedByPlatform = {
      'windows-app': ['winspool', 'bluetooth'],
      'android-app': ['rawbt', 'browser'],
      'pwa-mobile': ['bluetooth', 'rawbt', 'browser'],
      'web-mobile': ['bluetooth', 'rawbt', 'browser'],
      'pwa-desktop': ['browser', 'serial', 'webusb', 'bluetooth'],
      'web-desktop': ['browser', 'serial', 'webusb', 'bluetooth']
    };
    const allowed = allowedByPlatform[env.platform] || ['browser', 'bluetooth'];
    Array.from(methodSelect.options || []).forEach(opt => {
      opt.hidden = !allowed.includes(opt.value);
    });
    if (!allowed.includes(methodSelect.value)) {
      methodSelect.value = allowed[0];
    }
    try { syncCustomSelect(methodSelect); } catch (_) {}
  }

  return env;
}

/**
 * Buka layar Pengaturan Cetak Android langsung untuk membatalkan antrean Print Spooler yang nyangkut
 */
export function openAndroidPrintSettings() {
  if (window.AndroidBridge && typeof window.AndroidBridge.openPrintSettings === 'function') {
    window.AndroidBridge.openPrintSettings();
  } else {
    showToast('Buka Pengaturan HP > Koneksi & Berbagi > Pencetakan untuk menghapus antrean spooler.', 'info', 6000);
  }
}

/**
 * Cek apakah ada hardware printer fisik yang tersambung ke perangkat INI (lepas dari peran host/sekunder).
 */
export function isHardwarePrinterLive() {
  if (window.AndroidBridge) {
    if (typeof window.AndroidBridge.isPrinterReady === 'function' && Boolean(window.AndroidBridge.isPrinterReady())) {
      return true;
    }
    if (typeof window.AndroidBridge.isUsbPrinterConnected === 'function' && window.AndroidBridge.isUsbPrinterConnected()) {
      return true;
    }
    if (typeof window.AndroidBridge.isBluetoothPrinterConnected === 'function' && Boolean(window.AndroidBridge.isBluetoothPrinterConnected())) {
      return true;
    }
    return false;
  }
  if (window.WindowsBridge) {
    if (typeof window.WindowsBridge.isPrinterReady === 'function' && window.WindowsBridge.isPrinterReady()) {
      return true;
    }
    if (getPrinterList().some(p => {
      if (!p || !p.enabled || p.transport !== 'winspool') return false;
      const winInfo = findWindowsSpoolPrinterInfo(p);
      return winInfo ? (winInfo.isOnline === true) : false;
    })) {
      return true;
    }
    return isWebBluetoothLive();
  }
  if (isWebBluetoothLive() || isWebUsbLive() || isSerialLive()) {
    return true;
  }
  return false;
}

/**
 * Apakah seluruh printer lokal di perangkat ini sedang dijeda ('Jeda').
 */
export function isLocalPrinterPaused() {
  const list = getPrinterList();
  if (list.length === 0) return false;
  return list.every(p => !p || p.enabled === false);
}

/**
 * Apakah perangkat ini punya konfigurasi printer lokal (walaupun sedang standby / dijeda).
 */
export function hasLocalPrinterConfigured() {
  const list = getPrinterList();
  if (list.length > 0) return true;
  if (isHardwarePrinterLive()) return true;
  if (window.AndroidBridge && typeof window.AndroidBridge.getConnectedPrinterInfo === 'function') {
    try {
      const info = String(window.AndroidBridge.getConnectedPrinterInfo() || '').trim();
      if (info && !/perlu izin/i.test(info)) return true;
    } catch (_) {}
  }
  return Boolean(state.printerConfig?.bluetoothAddress);
}

/**
 * Cek apakah perangkat saat ini punya printer lokal aktif & siap mencetak langsung.
 * Berlaku untuk KEDUA peran (Kasir Utama maupun Kasir Sekunder).
 */
export function isLocalPrinterReady(roleFilter = null) {
  const list = getPrinterList();
  if (list.length > 0 && isLocalPrinterPaused()) {
    return false;
  }
  if (roleFilter && list.length > 0) {
    const enabledForRole = list.filter(p => p && p.enabled && (!Array.isArray(p.roles) || p.roles.includes(roleFilter)));
    if (enabledForRole.length === 0) return false;
  }
  // Khusus Android APK Bluetooth: jika tidak error/dijeda & BT aktif, perangkat paired dianggap siap dicoba (cold connect)
  if (window.AndroidBridge) {
    const localHw = getLocalHardwarePrinterState();
    if (localHw.isError) return false;
    if (isHardwarePrinterLive() || localHw.isConnected) return true;
    const btEnabled = typeof window.AndroidBridge.isBluetoothEnabled === 'function' ? window.AndroidBridge.isBluetoothEnabled() : true;
    if (btEnabled && list.some(p => p && p.enabled && p.transport === 'bluetooth' && p.address)) {
      return true;
    }
    return false;
  }
  return isHardwarePrinterLive();
}

/**
 * Apakah ada minimal 1 printer siap dipakai di toko ini (lokal ATAU printer utama/sekunder online)
 * yang mendukung peran tertentu ('receipt' | 'kitchen' | 'drawer').
 */
export function hasAnyPrintableTarget(roleFilter = null) {
  const normalizedRole = roleFilter === 'shift_z' ? 'receipt' : roleFilter;
  if (isLocalPrinterReady(normalizedRole)) return true;
  const topo = getStorePrinterTopology();
  if (topo.primary && topo.primary.online && topo.primary.canPrint && nodeSupportsRole(topo.primary, normalizedRole)) return true;
  if (Array.isArray(topo.activeSecondaries) && topo.activeSecondaries.some(n => nodeSupportsRole(n, normalizedRole))) return true;
  // Desktop browser fallback HANYA jika user belum mendaftarkan printer lokal (bukan saat printer sengaja dijeda / peran dimatikan)
  const localList = getPrinterList();
  if (!isMobileBrowser() && localList.length === 0) return true;
  return false;
}

/**
 * Eksekusi Langsung Buka Laci Kasir secara lokal (hardware direct)
 */
export async function executeDirectLocalKickDrawer({ silent = false, pulseMode = null } = {}) {
  const configuredList = getPrinterList();
  if (configuredList.length > 0 && getPrintersByRole('drawer').length === 0) {
    if (!silent) {
      showToast(
        isLocalPrinterPaused()
          ? 'Printer perangkat ini sedang dijeda. Aktifkan kembali di Pengaturan Printer.'
          : 'Fungsi Laci sedang nonaktif di printer perangkat ini. Aktifkan di Pengaturan Printer.',
        'info',
        3500
      );
    }
    return false;
  }
  const bytes = buildOpenDrawerBytes(pulseMode, { standalone: true });

  // 0. Jalur Utama APK Native: kirim byte mode-terpilih lewat jalur cetak umum
  // (satu pintu keluar untuk semua mode pulsa). Fallback ke kickDrawer() bila tidak ada.
  if (window.AndroidBridge) {
    // Multi-printer: kick ke printer berperan 'drawer' (Bluetooth & USB OTG).
    const drawerTargets = getPrintersByRole('drawer');
    if (drawerTargets.length > 0) {
      const res = await fanOutKickToDrawer(pulseMode);
      if (res.okCount > 0) {
        if (!silent) showToast(res.total > 1 ? `Sinyal terkirim ke ${res.okCount} laci. Cek laci.` : 'Sinyal terkirim. Cek laci.', 'success');
        return true;
      }
      if (res.total > 0) {
        const errMsg = lastNativeBluetoothError || 'Printer laci tidak merespons.';
        if (!silent) showToast('Gagal membuka laci: ' + errMsg, 'warning', 4000);
        return false;
      }
    }
    try {
      const hasPrintPath = (typeof window.AndroidBridge.printBluetoothAsync === 'function')
        || (typeof window.AndroidBridge.printBluetooth === 'function');
      if (hasPrintPath) {
        const ok = await sendNativeBluetoothDataAsync(bytes);
        recordPrintResult(state.printerConfig?.bluetoothAddress, ok);
        if (ok) {
          if (!silent) showToast('Sinyal terkirim. Cek laci.', 'success');
          return true;
        }
        const errMsg = lastNativeBluetoothError || 'Printer Bluetooth tidak merespons.';
        if (!silent) showToast('Gagal membuka laci: ' + errMsg + ' Coba Tes Buka Laci di Pengaturan Printer.', 'warning', 4000);
        return false;
      }
    } catch (e) {
      console.warn('Native drawer-bytes kick error:', e);
    }
    try {
      const ok = await sendNativeKickDrawerAsync();
      recordPrintResult(state.printerConfig?.bluetoothAddress, ok);
      if (ok) {
        if (!silent) showToast('Sinyal terkirim. Cek laci.', 'success');
        return true;
      } else {
        const errMsg = lastNativeKickDrawerError || 'Printer Bluetooth tidak merespons.';
        if (!silent) showToast('Gagal membuka laci: ' + errMsg, 'warning', 3500);

        if (!silent && (errMsg.toLowerCase().includes('belum dipilih') || errMsg.toLowerCase().includes('belum ada printer'))) {
          setTimeout(() => {
            connectBluetoothPrinter();
          }, 600);
        }
        return false;
      }
    } catch (e) {
      console.warn('Native Android kick error:', e);
      if (!silent) showToast('Gagal membuka laci: ' + (e.message || 'Kesalahan sistem'), 'warning', 3500);
      return false;
    }
  }

  if (window.WindowsBridge) {
    const allDrawerTargets = getPrintersByRole('drawer');
    const winDrawerTargets = allDrawerTargets.filter(p => p.transport === 'winspool');
    const hasOtherDrawerTargets = allDrawerTargets.some(p => p.transport !== 'winspool');
    if (winDrawerTargets.length > 0) {
      const res = await fanOutBytesToEntries(winDrawerTargets, bytes);
      if (res.okCount > 0) {
        if (!silent) showToast('Sinyal buka laci terkirim. Cek laci.', 'success');
        return true;
      }
      if (!hasOtherDrawerTargets) {
        if (!silent) showToast('Gagal membuka laci: ' + (lastNativeBluetoothError || 'Printer Windows tidak merespons.'), 'warning', 3500);
        return false;
      }
    }
    if (configuredList.length === 0 && resolveDesktopPrintMethod(state.printerConfig?.printMethod) === 'winspool') {
      const ok = await sendNativeWindowsRawDataAsync(bytes);
      if (ok) {
        if (!silent) showToast('Sinyal buka laci terkirim. Cek laci.', 'success');
        return true;
      }
      if (!silent) showToast('Gagal membuka laci: ' + (lastNativeBluetoothError || 'Printer Windows tidak merespons.'), 'warning', 3500);
      return false;
    }
  }

  const modalMethod = document.getElementById('printerMethodSelect')?.value;
  const cfg = state.printerConfig || {};
  const method = (modalMethod && !document.getElementById('printerConfigModal')?.classList.contains('hidden') ? modalMethod : cfg.printMethod) || 'browser';

  // 1. Mode RawBT (Khusus browser eksternal yang diinstal RawBT)
  if (method === 'rawbt') {
    try {
      let binary = '';
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
      const b64 = window.btoa(binary);
      const intentUri = `intent:base64,${b64}#Intent;scheme=rawbt;package=ru.a402d.rawbtprinter;end;`;
      const link = document.createElement('a');
      link.href = intentUri;
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();
      setTimeout(() => { try { link.remove(); } catch (_) {} }, 500);
      if (!silent) showToast('Sinyal terkirim (RawBT). Cek laci.', 'success');
      return true;
    } catch (e) {
      console.warn('RawBT kick error:', e);
      if (!silent) showToast('Gagal membuka laci via RawBT: ' + (e.message || 'Kesalahan sistem'), 'warning', 3500);
      return false;
    }
  }

  // 2. Mode USB (WebUSB / USB Serial)
  if (method === 'webusb') {
    try {
      await sendWebUsbData(bytes);
      if (!silent) showToast('Sinyal terkirim (WebUSB). Cek laci.', 'success');
      return true;
    } catch (e) {
      console.warn('WebUSB kick error:', e);
      lastNativeBluetoothError = e.message || 'Gagal kirim sinyal ke WebUSB.';
      if (!silent) showToast('Gagal membuka laci (WebUSB): ' + lastNativeBluetoothError, 'warning', 3500);
      return false;
    }
  }
  if (method === 'serial') {
    try {
      await sendSerialData(bytes);
      if (!silent) showToast('Sinyal terkirim (USB). Cek laci.', 'success');
      return true;
    } catch (e) {
      console.warn('Serial kick error:', e);
      lastNativeBluetoothError = e.message || 'Gagal kirim sinyal ke port USB Serial.';
      if (!silent) showToast('Gagal membuka laci (USB Serial): ' + lastNativeBluetoothError, 'warning', 3500);
      return false;
    }
  }

  // 3. Mode Web Bluetooth
  if (method === 'bluetooth') {
    if (bluetoothCharacteristic) {
      try {
        await sendBluetoothData(bytes);
        if (!silent) showToast('Sinyal terkirim (Bluetooth). Cek laci.', 'success');
        return true;
      } catch (e) {
        console.warn('Bluetooth kick error:', e);
        lastNativeBluetoothError = e.message || 'Gagal kirim sinyal ke Bluetooth.';
        if (!silent) showToast('Gagal membuka laci (Bluetooth): ' + lastNativeBluetoothError, 'warning', 3500);
        return false;
      }
    }
    lastNativeBluetoothError = 'Printer Bluetooth browser belum tersambung.';
    if (!silent) showToast(lastNativeBluetoothError, 'warning', 3500);
    return false;
  }

  if (method === 'browser') {
    lastNativeBluetoothError = 'Mode Dialog Browser tidak bisa mengirim sinyal langsung ke laci. Gunakan Aplikasi Windows (.exe), WebUSB, Serial COM, atau Bluetooth.';
    if (!silent) showToast(lastNativeBluetoothError, 'warning', 4500);
    return false;
  }

  return false;
}

/**
 * Kipas struk ke printer berperan 'receipt' (native). Laci ikut ke printer
 * berperan 'drawer'; 1 printer pegang semua peran = 1 job seperti dulu.
 */
async function executeReceiptRoleFanOut(tx, shouldKickDrawer, receiptTargets, sessionId = null) {
  const drawerTargets = getPrintersByRole('drawer');
  const solo = receiptTargets.length === 1 && drawerTargets.length === 1
    && samePrinter(receiptTargets[0], drawerTargets[0]);
  try {
    if (isPrintSessionCancelled(sessionId)) return false;
    if (solo) {
      const bytes = await buildEscPosBytes(tx, shouldKickDrawer);
      if (isPrintSessionCancelled(sessionId)) return false;
      const ok = await sendBytesToPrinterEntry(receiptTargets[0], bytes);
      if (isPrintSessionCancelled(sessionId)) return false;
      if (ok) {
        showToast('Struk tercetak!', 'success');
        return true;
      }
      const errMsg = lastNativeBluetoothError || 'Printer Bluetooth tidak merespons. Pastikan printer hidup & terhubung.';
      showToast('Gagal mencetak: ' + errMsg, 'error', 4000);
      if (errMsg.toLowerCase().includes('belum dipilih') || errMsg.toLowerCase().includes('belum ada printer')) {
        setTimeout(() => { connectBluetoothPrinter(); }, 600);
      }
      return false;
    }
    // Tanpa printer laci khusus: jangan kirim pulsa laci bila fungsi Laci nonaktif di semua printer.
    const bytes = await buildEscPosBytes(tx, false);
    const res = await fanOutBytesToEntries(receiptTargets, bytes, sessionId);
    if (isPrintSessionCancelled(sessionId)) return false;
    if (shouldKickDrawer && drawerTargets.length > 0) {
      await fanOutKickToDrawer();
    }
    if (res.okCount === res.total && res.total > 0) {
      showToast(res.total > 1 ? `Struk tercetak di ${res.total} printer.` : 'Struk tercetak!', 'success');
      return true;
    }
    if (res.okCount > 0) {
      showToast(`Tercetak di ${res.okCount} dari ${res.total} printer (gagal: ${res.failed.join(', ')}).`, 'warning', 4000);
      return true;
    }
    showToast('Gagal mencetak ke semua printer kasir.', 'error', 4000);
    return false;
  } catch (e) {
    if (e?.name === 'AbortError' || isPrintSessionCancelled(sessionId)) return false;
    console.warn('Role receipt fan-out error:', e);
    showToast('Gagal mencetak: ' + (e.message || 'Kesalahan printer'), 'error', 4000);
    return false;
  }
}

function resolveDesktopPrintMethod(rawMethod) {
  if (window.AndroidBridge) return rawMethod || 'rawbt';
  if (isMobileBrowser()) {
    return ['winspool', 'webusb', 'serial'].includes(rawMethod) ? 'bluetooth' : (rawMethod || 'bluetooth');
  }
  const receiptTargets = getPrintersByRole('receipt');
  if (window.WindowsBridge) {
    const hasWinspoolReceipt = receiptTargets.some(p => p.transport === 'winspool');
    const winReady = typeof window.WindowsBridge.isPrinterReady === 'function' && window.WindowsBridge.isPrinterReady();
    if (!isWebBluetoothLive() && (hasWinspoolReceipt || winReady)) {
      return 'winspool';
    }
    return rawMethod || 'winspool';
  }
  const findActiveDirectTransport = () => {
    if (usbDevice && usbDevice.opened && usbEndpointOut !== null) return 'webusb';
    if (serialWriter && serialPort && serialPort.writable) return 'serial';
    if (bluetoothCharacteristic && bluetoothDevice?.gatt?.connected) return 'bluetooth';
    const listed = receiptTargets.find(p => ['webusb', 'serial', 'bluetooth'].includes(p.transport));
    return listed ? listed.transport : null;
  };
  if (rawMethod === 'rawbt' || rawMethod === 'winspool' || !rawMethod) {
    return findActiveDirectTransport() || 'browser';
  }
  if (rawMethod === 'browser') {
    const hasBrowserReceipt = receiptTargets.some(p => p.transport === 'browser');
    if (!hasBrowserReceipt && receiptTargets.length > 0) {
      return findActiveDirectTransport() || 'browser';
    }
  }
  return rawMethod;
}

function getEffectivePrinterConfig() {
  const base = state.printerConfig || {};
  const modal = document.getElementById('printerConfigModal');
  const rawMethod = (modal && !modal.classList.contains('hidden'))
    ? (document.getElementById('printerMethodSelect')?.value || base.printMethod || 'browser')
    : (base.printMethod || 'browser');
  const resolvedMethod = resolveDesktopPrintMethod(rawMethod);

  if (!modal || modal.classList.contains('hidden')) {
    return resolvedMethod === base.printMethod ? base : { ...base, printMethod: resolvedMethod };
  }
  return {
    ...base,
    paperWidth: document.getElementById('printerPaperWidth')?.value || base.paperWidth || '58mm',
    printMethod: resolvedMethod,
    showLogo: document.getElementById('printerShowLogo') ? document.getElementById('printerShowLogo').checked : base.showLogo !== false,
    headerStoreName: document.getElementById('printerStoreNameInput')?.value ?? base.headerStoreName ?? '',
    headerTagline: document.getElementById('printerTaglineInput')?.value ?? base.headerTagline ?? '',
    headerAddress: document.getElementById('printerAddressInput')?.value ?? base.headerAddress ?? '',
    headerPhone: document.getElementById('printerPhoneInput')?.value ?? base.headerPhone ?? '',
    cashierName: document.getElementById('printerCashierInput')?.value || base.cashierName || 'Kasir',
    footerSocial: document.getElementById('printerSocialInput')?.value ?? base.footerSocial ?? '',
    footerNote: document.getElementById('printerFooterNoteInput')?.value || base.footerNote || 'Terimakasih telah berkunjung.',
    showQueueBottom: document.getElementById('printerShowQueueBottom') ? document.getElementById('printerShowQueueBottom').checked : base.showQueueBottom !== false,
    feedLines: Number(document.getElementById('printerFeedLinesSelect')?.value ?? base.feedLines ?? 1),
    sectionSpacing: Number(document.getElementById('printerSectionSpacingSelect')?.value ?? base.sectionSpacing ?? 1),
    dividerStyle: document.getElementById('printerDividerStyleSelect')?.value || base.dividerStyle || 'dashed',
    itemPriceStyle: document.getElementById('printerItemPriceStyleSelect')?.value || base.itemPriceStyle || 'compact'
  };
}

function applyReceiptDividerStyle(containerEl, dividerStyle = 'dashed') {
  if (!containerEl) return;
  const divs = containerEl.querySelectorAll('.receipt-divider');
  divs.forEach(div => {
    if (dividerStyle === 'star') {
      div.classList.add('receipt-divider-star');
      div.style.borderTop = 'none';
      div.textContent = '*'.repeat(64);
    } else {
      div.classList.remove('receipt-divider-star');
      div.textContent = '';
      if (dividerStyle === 'double') {
        div.style.borderTop = '3px double #78716c';
      } else if (dividerStyle === 'dotted') {
        div.style.borderTop = '1px dotted #a8a29e';
      } else if (dividerStyle === 'solid') {
        div.style.borderTop = '1px solid #a8a29e';
      } else {
        div.style.borderTop = '1px dashed #a8a29e';
      }
    }
  });
}

let activePrintCleanup = null;

export function triggerBrowserPrint(mode = 'receipt', paperWidth = '58mm') {
  hideActivePrintBar();
  if (typeof activePrintCleanup === 'function') {
    try { activePrintCleanup(); } catch (_) {}
  }

  const is80 = paperWidth === '80mm';
  const pageW = is80 ? 80 : 58;
  const contentW = is80 ? '68mm' : '46mm';
  const activeCfg = getEffectivePrinterConfig();
  const sectionSpacing = activeCfg.sectionSpacing !== undefined ? Number(activeCfg.sectionSpacing) : 1;
  const gapPx = sectionSpacing === 0 ? '4px' : (sectionSpacing === 2 ? '8px' : '6px');
  const feedSetting = Math.max(1, Math.min(3, Number(activeCfg.feedLines !== undefined ? activeCfg.feedLines : 1)));
  const tearPadMm = feedSetting === 3 ? 17 : (feedSetting === 2 ? 14 : 11);

  const targetId = mode === 'kitchen' ? 'kitchenPrintArea' : (mode === 'shift-z' ? 'shiftZReportPrintArea' : 'printArea');
  const targetEl = document.getElementById(targetId);

  if (targetEl) {
    try {
      // Kloning hanya elemen struk, buang semua node tersembunyi agar tidak pernah bocor ke preview
      const clone = targetEl.cloneNode(true);
      clone.classList.remove('hidden');
      clone.querySelectorAll('.hidden').forEach(el => el.remove());
      clone.querySelectorAll('[style]').forEach(el => {
        if (el.style && el.style.display === 'none') el.remove();
      });
      clone.querySelectorAll('.receipt-tear-pad').forEach(el => {
        el.style.display = 'block';
        el.style.paddingTop = `${tearPadMm}mm`;
      });

      // Ukur tinggi aktual struk pada lebar cetak riil (46mm / 68mm)
      let pageH = 140;
      try {
        const measureHost = document.createElement('div');
        measureHost.style.cssText = `position:fixed;left:-99999px;top:0;width:${contentW};max-width:${contentW};padding:1.5mm 1.5mm 2mm 2mm;box-sizing:border-box;font-family:'Segoe UI',Arial,Helvetica,sans-serif;font-size:10.5px;line-height:1.35;visibility:hidden;pointer-events:none;`;
        measureHost.appendChild(clone.cloneNode(true));
        document.body.appendChild(measureHost);
        const pxH = measureHost.scrollHeight || measureHost.getBoundingClientRect().height || 0;
        measureHost.remove();
        if (pxH > 0) {
          pageH = Math.max(95, Math.ceil((pxH * 25.4) / 96) + 22);
        }
      } catch (_) {}

      const isolatedHtml = `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="UTF-8">
<title>Struk Aristotle POS</title>
<style>
  @page { size: ${pageW}mm ${pageH}mm; margin: 0mm !important; }
  * { box-sizing: border-box; color: #000000 !important; opacity: 1 !important; border-color: #000000 !important; -webkit-font-smoothing: none !important; overflow-wrap: anywhere; word-break: break-word; }
  html, body { width: 100%; max-width: ${pageW}mm; height: auto !important; min-height: 0 !important; margin: 0 !important; padding: 0 !important; background: #ffffff !important; color: #000000 !important; font-family: 'Segoe UI', Arial, Helvetica, sans-serif !important; font-size: 10.5px; line-height: 1.35; }
  .print-root { width: 100%; max-width: ${contentW}; margin: 0; padding: 1.5mm 1.5mm 2mm 2mm; background: #ffffff; }
  #printArea { display: flex; flex-direction: column; gap: ${gapPx}; width: 100%; max-height: none !important; overflow: visible !important; padding: 0 !important; border: none !important; border-radius: 0 !important; box-shadow: none !important; }
  #kitchenPrintArea, #shiftZReportPrintArea { display: block !important; width: 100%; max-height: none !important; overflow: visible !important; padding: 0 !important; border: none !important; }
  #shiftZReportPrintArea > div { width: 100% !important; max-width: none !important; padding: 0 !important; margin: 0 !important; font-size: 10px !important; }
  .flex { display: flex; }
  .flex-col { flex-direction: column; }
  .flex-1 { flex: 1 1 0%; min-width: 0; }
  .shrink-0 { flex-shrink: 0; }
  .items-center { align-items: center; }
  .items-start { align-items: flex-start; }
  .justify-between { justify-content: space-between; }
  .text-center { text-align: center; }
  .text-left { text-align: left; }
  .text-right { text-align: right; }
  .font-bold { font-weight: 700; }
  .font-black { font-weight: 900; }
  .font-semibold { font-weight: 600; }
  .uppercase { text-transform: uppercase; }
  .italic { font-style: italic; }
  .tracking-wide { letter-spacing: 0.025em; }
  .tracking-widest { letter-spacing: 0.1em; }
  .tracking-tight { letter-spacing: -0.025em; }
  .whitespace-nowrap { white-space: nowrap; overflow-wrap: normal !important; word-break: keep-all !important; }
  .shrink-0 { overflow-wrap: normal !important; word-break: keep-all !important; }
  .gap-0\\.5 { gap: 2px; }
  .gap-1 { gap: 4px; }
  .gap-1\\.5 { gap: 6px; }
  .gap-2 { gap: 8px; }
  .py-0\\.5 { padding-top: 2px; padding-bottom: 2px; }
  .pt-0\\.5 { padding-top: 2px; }
  .pt-1 { padding-top: 4px; }
  .pb-1 { padding-bottom: 4px; }
  .pl-3 { padding-left: 10px; }
  .mt-0\\.5 { margin-top: 2px; }
  .mt-1 { margin-top: 4px; }
  .mb-1 { margin-bottom: 4px; }
  .border-t { border-top-width: 1px; border-top-style: solid; }
  .border-dotted { border-top-style: dotted; }
  .divide-y > * + * { border-top: 1px solid #000000; }
  #printArea h4 { font-size: 13.5px; font-weight: 900; margin: 0 0 1px 0; line-height: 1.2; text-align: center; }
  #printArea p, #printArea span, #printArea div { margin: 0; line-height: 1.3; }
  #receiptTagline, #receiptAddress, #receiptPhone, #receiptTxId, #receiptDate, #receiptSocial, #receiptFooterNote { font-size: 10px; }
  #receiptItemList > div, #receiptItemList span { font-size: 10.5px; }
  #receiptTotal, #receiptTotalRow span { font-size: 12px; font-weight: 900; }
  #receiptQueueBottomBox { page-break-inside: avoid; break-inside: avoid; }
  #receiptQueueBottomText { font-size: 15px; font-weight: 900; letter-spacing: 0.5px; text-align: center; }
  #receiptLogoImg { max-height: 44px; max-width: 120px; margin: 0 auto 4px auto; display: block; object-fit: contain; filter: grayscale(100%) contrast(220%); image-rendering: pixelated; }
  .receipt-divider { width: 100%; margin: 0 !important; }
  .receipt-divider-star { border-top: none !important; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace !important; font-size: 10px !important; line-height: 1 !important; overflow: hidden; white-space: nowrap; text-align: center; }
  .receipt-tear-pad { display: block !important; padding-top: ${tearPadMm}mm !important; font-size: 6px !important; line-height: 1 !important; text-align: center !important; color: #000000 !important; page-break-inside: avoid; break-inside: avoid; }
</style>
</head>
<body>
  <div class="print-root">${clone.outerHTML}</div>
</body>
</html>`;

      let frame = document.getElementById('aristotlePrintFrame');
      if (frame) frame.remove();
      frame = document.createElement('iframe');
      frame.id = 'aristotlePrintFrame';
      frame.setAttribute('aria-hidden', 'true');
      frame.style.cssText = 'position:fixed;left:-99999px;top:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none;';
      document.body.appendChild(frame);

      const frameDoc = frame.contentDocument || frame.contentWindow?.document;
      if (frameDoc && frame.contentWindow) {
        frameDoc.open();
        frameDoc.write(isolatedHtml);
        frameDoc.close();
        void frameDoc.body?.offsetHeight;
        frame.contentWindow.focus();
        frame.contentWindow.print();
        return;
      }
    } catch (iframeErr) {
      console.warn('Isolated iframe print fallback to main window.print:', iframeErr);
    }
  }

  // Fallback aman bila iframe print tidak tersedia
  let pageStyleEl = document.getElementById('dynamicPrintPageStyle');
  if (!pageStyleEl) {
    pageStyleEl = document.createElement('style');
    pageStyleEl.id = 'dynamicPrintPageStyle';
    document.head.appendChild(pageStyleEl);
  }
  pageStyleEl.textContent = `@page { size: ${pageW}mm 160mm; margin: 0mm !important; }\n:root { --receipt-tear-pad: ${tearPadMm}mm; }`;
  const modeClass = `printing-${mode}`;
  const paperClass = is80 ? 'paper-80mm' : 'paper-58mm';
  document.body.classList.remove('printing-receipt', 'printing-kitchen', 'printing-shift-z', 'paper-58mm', 'paper-80mm');
  document.body.classList.add(modeClass, paperClass);
  const shiftEl = mode === 'shift-z' ? document.getElementById('shiftZReportPrintArea') : null;
  if (shiftEl) shiftEl.classList.remove('hidden');
  void document.body.offsetHeight;
  const cleanup = () => {
    document.body.classList.remove(modeClass, 'paper-58mm', 'paper-80mm');
    if (shiftEl) shiftEl.classList.add('hidden');
    window.removeEventListener('afterprint', cleanup);
    if (activePrintCleanup === cleanup) activePrintCleanup = null;
  };
  activePrintCleanup = cleanup;
  window.addEventListener('afterprint', cleanup, { once: true });
  window.print();
}

/**
 * Eksekusi Langsung Cetak Struk Utama secara lokal (hardware direct)
 */
export async function executeDirectLocalPrintReceipt(tx, shouldKickDrawer, forceMethod = null, { silent = false } = {}) {
  const configuredList = getPrinterList();
  if (configuredList.length > 0 && getPrintersByRole('receipt').length === 0) {
    if (!silent) {
      showToast(
        isLocalPrinterPaused()
          ? 'Printer perangkat ini sedang dijeda. Aktifkan kembali di Pengaturan Printer.'
          : 'Fungsi Struk sedang nonaktif di printer perangkat ini. Aktifkan di Pengaturan Printer.',
        'info',
        3500
      );
    }
    return false;
  }
  lastNativeBluetoothError = '';
  const cfg = getEffectivePrinterConfig();
  const method = forceMethod || cfg.printMethod || 'browser';

  // Jalur Browser / Dialog Windows RPP02N harus sinkron tanpa beginPrintSession async
  if (!window.AndroidBridge && (method === 'browser' || (method === 'rawbt' && !isMobileBrowser()))) {
    renderPrintableReceiptArea(tx, cfg);
    if (isMobileBrowser()) {
      if (forceMethod === 'browser') {
        triggerBrowserPrint('receipt', cfg.paperWidth);
        return true;
      }
      showToast('Printer belum terhubung. Buka Pengaturan Printer untuk menyambungkan printer Bluetooth.', 'warning', 4000);
      return false;
    }
    triggerBrowserPrint('receipt', cfg.paperWidth);
    showToast('Jendela cetak Windows dibuka. Pilih printer lalu klik Print.', 'info', 3000);
    return true;
  }

  // Jalur langsung Bluetooth / USB / APK: kirim ESC/POS seketika tanpa tunggu re-render DOM
  queueMicrotask(() => { try { renderPrintableReceiptArea(tx, cfg); } catch (_) {} });
  const sessionId = beginPrintSession('Mencetak struk kasir...');
  try {
    // 0. Jalur Utama APK Native (Bebas Dialog, Bebas RawBT, Zero UI Freeze)
    if (window.AndroidBridge) {
      const receiptTargets = getPrintersByRole('receipt');
      if (receiptTargets.length > 0) {
        return await executeReceiptRoleFanOut(tx, shouldKickDrawer, receiptTargets, sessionId);
      }
      try {
        const bytes = await buildEscPosBytes(tx, shouldKickDrawer);
        if (isPrintSessionCancelled(sessionId)) return false;
        const ok = await sendNativeBluetoothDataAsync(bytes);
        if (isPrintSessionCancelled(sessionId)) return false;
        recordPrintResult(state.printerConfig?.bluetoothAddress, ok);
        recordBtProbeOutcome(state.printerConfig?.bluetoothAddress, ok, ok ? '' : (lastNativeBluetoothError || ''));
        invalidateLocalHardwareCache();
        try {
          pulseDevicePresence(true);
          if (getDevicePrinterMode() === 'host') pulseHostPresence(true);
        } catch (_) {}
        if (ok) {
          showToast('Struk tercetak!', 'success');
          return true;
        } else {
          const errMsg = lastNativeBluetoothError || 'Printer Bluetooth tidak merespons. Pastikan printer hidup & terhubung.';
          showToast('Gagal mencetak: ' + errMsg, 'error', 4000);
          if (errMsg.toLowerCase().includes('belum dipilih') || errMsg.toLowerCase().includes('belum ada printer')) {
            setTimeout(() => { connectBluetoothPrinter(); }, 600);
          }
          return false;
        }
      } catch (e) {
        if (e?.name === 'AbortError' || isPrintSessionCancelled(sessionId)) return false;
        console.warn('Native Android Bluetooth print error:', e);
        showToast('Gagal mencetak: ' + (e.message || 'Kesalahan printer'), 'error', 4000);
        return false;
      }
    }

    if (window.WindowsBridge && method === 'winspool') {
      const winReceiptTargets = getPrintersByRole('receipt').filter(p => p.transport === 'winspool');
      if (winReceiptTargets.length > 0) {
        return await executeReceiptRoleFanOut(tx, shouldKickDrawer, winReceiptTargets, sessionId);
      }
      try {
        const bytes = await buildEscPosBytes(tx, shouldKickDrawer);
        if (isPrintSessionCancelled(sessionId)) return false;
        const ok = await sendNativeWindowsRawDataAsync(bytes);
        if (isPrintSessionCancelled(sessionId)) return false;
        if (ok) {
          showToast('Struk tercetak!', 'success');
          return true;
        }
        const errMsg = lastNativeBluetoothError || 'Printer USB Windows tidak merespons.';
        showToast('Gagal mencetak: ' + errMsg, 'error', 4000);
        return false;
      } catch (e) {
        if (e?.name === 'AbortError' || isPrintSessionCancelled(sessionId)) return false;
        console.warn('Windows native receipt print error:', e);
        showToast('Gagal mencetak: ' + (e.message || 'Kesalahan printer'), 'error', 4000);
        return false;
      }
    }

    if (method === 'rawbt' && isMobileBrowser()) {
      try {
        const bytes = await buildEscPosBytes(tx, shouldKickDrawer);
        if (isPrintSessionCancelled(sessionId)) return false;
        let binary = '';
        for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
        const b64 = window.btoa(binary);
        const intentUri = `intent:base64,${b64}#Intent;scheme=rawbt;package=ru.a402d.rawbtprinter;end;`;
        const link = document.createElement('a');
        link.href = intentUri;
        link.style.display = 'none';
        document.body.appendChild(link);
        link.click();
        setTimeout(() => { try { link.remove(); } catch (_) {} }, 500);
        showToast('Struk terkirim ke RawBT!', 'success');
        return true;
      } catch (e) {
        if (e?.name === 'AbortError' || isPrintSessionCancelled(sessionId)) return false;
        console.warn('RawBT print error:', e);
        showToast('Gagal cetak: Aplikasi RawBT tidak merespons.', 'warning', 3000);
        return false;
      }
    } else if (method === 'bluetooth') {
      try {
        const bytes = await buildEscPosBytes(tx, shouldKickDrawer);
        await sendBluetoothData(bytes, sessionId);
        showToast('Struk berhasil dicetak (Bluetooth)!', 'success');
        return true;
      } catch (e) {
        if (e?.name === 'AbortError' || isPrintSessionCancelled(sessionId)) return false;
        console.warn('Bluetooth print gagal:', e);
        if (!isMobileBrowser()) {
          showToast('Bluetooth terputus, membuka jendela cetak browser agar struk tetap tercetak.', 'info', 3500);
          triggerBrowserPrint('receipt', cfg.paperWidth);
          return true;
        }
        showToast('Gagal cetak: Printer Bluetooth terputus atau belum aktif. Struk aman tersimpan.', 'error', 4000);
        return false;
      }
    } else if (method === 'webusb') {
      try {
        const bytes = await buildEscPosBytes(tx, shouldKickDrawer);
        await sendWebUsbData(bytes, sessionId);
        showToast('Struk berhasil dicetak (WebUSB)!', 'success');
        return true;
      } catch (e) {
        if (e?.name === 'AbortError' || isPrintSessionCancelled(sessionId)) return false;
        console.warn('WebUSB print gagal:', e);
        if (!isMobileBrowser()) {
          showToast('USB langsung belum aktif, membuka jendela cetak Windows.', 'info', 3500);
          triggerBrowserPrint('receipt', cfg.paperWidth);
          return true;
        }
        showToast('Gagal cetak: Printer WebUSB tidak terdeteksi.', 'warning', 3000);
        return false;
      }
    } else if (method === 'serial') {
      try {
        const bytes = await buildEscPosBytes(tx, shouldKickDrawer);
        await sendSerialData(bytes, sessionId);
        showToast('Struk berhasil dicetak (USB Serial)!', 'success');
        return true;
      } catch (e) {
        if (e?.name === 'AbortError' || isPrintSessionCancelled(sessionId)) return false;
        console.warn('Serial print gagal:', e);
        if (!isMobileBrowser()) {
          showToast('Port COM belum terhubung, membuka jendela cetak Windows.', 'info', 3500);
          triggerBrowserPrint('receipt', cfg.paperWidth);
          return true;
        }
        showToast('Gagal cetak: Printer USB kabel tidak terdeteksi.', 'warning', 3000);
        return false;
      }
    }
    return false;
  } finally {
    endPrintSession(sessionId);
  }
}

/**
 * Kipas tiket dapur ke printer berperan 'kitchen' (native). Aturan kick sama
 * seperti struk: 1 printer pegang semua = 1 job; selain itu split ke laci.
 */
async function executeKitchenRoleFanOut(tx, shouldKickDrawer, kitchenTargets, sessionId = null) {
  const drawerTargets = getPrintersByRole('drawer');
  try {
    if (isPrintSessionCancelled(sessionId)) return false;
    const bytes = buildKitchenTicketEscPosBytes(tx, false);
    const res = await fanOutBytesToEntries(kitchenTargets, bytes, sessionId);
    if (isPrintSessionCancelled(sessionId)) return false;
    if (shouldKickDrawer && drawerTargets.length > 0) {
      await fanOutKickToDrawer();
    }
    if (res.okCount === res.total && res.total > 0) {
      showToast(res.total > 1 ? `Tiket dapur tercetak di ${res.total} printer.` : 'Tiket dapur tercetak!', 'success');
      return true;
    }
    if (res.okCount > 0) {
      showToast(`Tercetak di ${res.okCount} dari ${res.total} printer dapur (gagal: ${res.failed.join(', ')}).`, 'warning', 4000);
      return true;
    }
    showToast('Gagal mencetak ke semua printer dapur.', 'error', 4000);
    return false;
  } catch (e) {
    if (e?.name === 'AbortError' || isPrintSessionCancelled(sessionId)) return false;
    console.warn('Role kitchen fan-out error:', e);
    showToast('Gagal mencetak tiket dapur: ' + (e.message || 'Printer error'), 'error', 4000);
    return false;
  }
}

/**
 * Eksekusi Langsung Cetak Tiket Dapur secara lokal (hardware direct)
 */
export async function executeDirectLocalKitchenTicket(tx, shouldKickDrawer = false, { silent = false } = {}) {
  const configuredList = getPrinterList();
  if (configuredList.length > 0 && getPrintersByRole('kitchen').length === 0) {
    if (!silent) {
      showToast(
        isLocalPrinterPaused()
          ? 'Printer perangkat ini sedang dijeda. Aktifkan kembali di Pengaturan Printer.'
          : 'Fungsi Dapur sedang nonaktif di printer perangkat ini. Aktifkan di Pengaturan Printer.',
        'info',
        3500
      );
    }
    return false;
  }
  lastNativeBluetoothError = '';
  const bytes = buildKitchenTicketEscPosBytes(tx, shouldKickDrawer);
  const cfg = getEffectivePrinterConfig();
  const method = cfg.printMethod || 'browser';

  const hasDirectHardware = Boolean(
    window.AndroidBridge
    || (window.WindowsBridge && method === 'winspool')
    || method === 'bluetooth' || bluetoothCharacteristic
    || method === 'webusb' || (usbDevice && usbDevice.opened && usbEndpointOut !== null)
    || method === 'serial' || serialWriter
    || (method === 'rawbt' && isMobileBrowser())
  );
  const sessionId = hasDirectHardware ? beginPrintSession('Mencetak tiket dapur...') : null;

  try {
    // 1. Android APK Native (Bebas Dialog, Zero UI Freeze)
    if (window.AndroidBridge) {
      const kitchenTargets = getPrintersByRole('kitchen');
      if (kitchenTargets.length > 0) {
        return await executeKitchenRoleFanOut(tx, shouldKickDrawer, kitchenTargets, sessionId);
      }
      try {
        const ok = await sendNativeBluetoothDataAsync(bytes);
        if (isPrintSessionCancelled(sessionId)) return false;
        recordPrintResult(state.printerConfig?.bluetoothAddress, ok);
        recordBtProbeOutcome(state.printerConfig?.bluetoothAddress, ok, ok ? '' : (lastNativeBluetoothError || ''));
        invalidateLocalHardwareCache();
        try {
          pulseDevicePresence(true);
          if (getDevicePrinterMode() === 'host') pulseHostPresence(true);
        } catch (_) {}
        if (ok) {
          showToast('Tiket dapur tercetak!', 'success');
          return true;
        } else {
          const errMsg = lastNativeBluetoothError || 'Printer Bluetooth tidak merespons. Pastikan printer hidup & terhubung.';
          showToast('Gagal mencetak tiket dapur: ' + errMsg, 'error', 4000);
          if (errMsg.toLowerCase().includes('belum dipilih') || errMsg.toLowerCase().includes('belum ada printer')) {
            setTimeout(() => { connectBluetoothPrinter(); }, 600);
          }
          return false;
        }
      } catch (e) {
        if (e?.name === 'AbortError' || isPrintSessionCancelled(sessionId)) return false;
        console.warn('Android kitchen print note:', e);
        showToast('Gagal mencetak tiket dapur: ' + (e.message || 'Printer error'), 'error', 4000);
        return false;
      }
    }

    if (window.WindowsBridge && method === 'winspool') {
      const winKitchenTargets = getPrintersByRole('kitchen').filter(p => p.transport === 'winspool');
      if (winKitchenTargets.length > 0) {
        return await executeKitchenRoleFanOut(tx, shouldKickDrawer, winKitchenTargets, sessionId);
      }
      try {
        const ok = await sendNativeWindowsRawDataAsync(bytes);
        if (isPrintSessionCancelled(sessionId)) return false;
        if (ok) {
          showToast('Tiket dapur tercetak!', 'success');
          return true;
        }
        showToast('Gagal mencetak tiket dapur: ' + (lastNativeBluetoothError || 'Printer USB Windows tidak merespons.'), 'error', 4000);
        return false;
      } catch (e) {
        if (e?.name === 'AbortError' || isPrintSessionCancelled(sessionId)) return false;
        console.warn('Windows kitchen print error:', e);
        showToast('Gagal mencetak tiket dapur: ' + (e.message || 'Printer error'), 'error', 4000);
        return false;
      }
    }

    // 2. Web Bluetooth
    if (method === 'bluetooth' || bluetoothCharacteristic) {
      try {
        await sendBluetoothData(bytes, sessionId);
        showToast('Tiket dapur tercetak (Bluetooth)!', 'success');
        return true;
      } catch (e) {
        if (e?.name === 'AbortError' || isPrintSessionCancelled(sessionId)) return false;
        console.warn('Bluetooth kitchen print note:', e);
      }
    }

    // 3. WebUSB Direct
    if (method === 'webusb' || (usbDevice && usbDevice.opened && usbEndpointOut !== null)) {
      try {
        await sendWebUsbData(bytes, sessionId);
        showToast('Tiket dapur tercetak (WebUSB)!', 'success');
        return true;
      } catch (e) {
        if (e?.name === 'AbortError' || isPrintSessionCancelled(sessionId)) return false;
        console.warn('WebUSB kitchen print note:', e);
      }
    }

    // 4. USB Serial
    if (method === 'serial' || serialWriter) {
      try {
        await sendSerialData(bytes, sessionId);
        showToast('Tiket dapur tercetak (USB Serial)!', 'success');
        return true;
      } catch (e) {
        if (e?.name === 'AbortError' || isPrintSessionCancelled(sessionId)) return false;
        console.warn('Serial kitchen print note:', e);
      }
    }

    // 5. RawBT (Hanya untuk browser mobile Android, di laptop/PC langsung pakai dialog browser)
    if (method === 'rawbt' && isMobileBrowser()) {
      try {
        let binary = '';
        for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
        const link = document.createElement('a');
        link.href = `intent:base64,${window.btoa(binary)}#Intent;scheme=rawbt;package=ru.a402d.rawbtprinter;end;`;
        link.style.display = 'none';
        document.body.appendChild(link);
        link.click();
        setTimeout(() => { try { link.remove(); } catch (_) {} }, 500);
        showToast('Tiket dapur terkirim ke RawBT!', 'success');
        return true;
      } catch (e) {
        console.warn('RawBT kitchen print note:', e);
      }
    }

    // 6. Browser Fallback (Hanya untuk Desktop/Laptop, jangan spam spooler HP)
    const kitchenEl = document.getElementById('kitchenPrintArea');
    if (kitchenEl) {
      if (isMobileBrowser()) {
        console.log('Tiket dapur dilewati di HP karena belum terhubung ke printer thermal Bluetooth.');
        return false;
      }
      const rawOrder = String(tx.orderName || '01').replace(/^NO ANTRIAN:?\s*/i, '');
      const itemsHtml = (tx.items || []).map(it => `
        <div style="display:flex;justify-content:space-between;padding:3px 0;border-bottom:1px dashed #000;">
          <span>[  ] <b>${escapeHtml(it.name || 'Menu')}</b>${it.note ? `<br><small>* ${escapeHtml(it.note)}</small>` : ''}</span>
          <b>x${it.qty || 1}</b>
        </div>
      `).join('');

      kitchenEl.innerHTML = `
        <div style="font-family:'Segoe UI',Arial,sans-serif;font-size:11px;padding:4px 0;color:#000;">
          <div style="text-align:center;border-bottom:2px dashed #000;padding-bottom:5px;margin-bottom:5px;">
            <b>*** TIKET DAPUR / BAR ***</b><br>
            <span style="font-size:17px;font-weight:900;">NO ANTRIAN ${escapeHtml(rawOrder.toUpperCase())}</span>
          </div>
          ${itemsHtml}
          <div style="text-align:center;margin-top:8px;font-size:10.5px;font-weight:700;">[  ] SELESAI DIMASAK</div>
          <div class="receipt-tear-pad" aria-hidden="true">.</div>
        </div>
      `;
      triggerBrowserPrint('kitchen', cfg.paperWidth || '58mm');
      return true;
    }

    return false;
  } finally {
    if (sessionId) endPrintSession(sessionId);
  }
}

/**
 * Eksekusi Buka Laci Kasir (Cash Drawer Kick)
 * Jika perangkat terhubung printer -> Buka langsung.
 * Jika perangkat sekunder (Device 2) -> Relay via Cloud Firestore ke Device 1!
 */
/**
 * Dapatkan token autentikasi POS lokal deterministik berbasis Store ID
 */
export function getLocalPosToken(storeId) {
  const s = String(storeId || state.storeId || 'aristotle_pos').trim().toLowerCase();
  let hash = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    hash ^= s.charCodeAt(i);
    hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
  }
  return 'pos_' + (hash >>> 0).toString(16) + '_sec';
}

/**
 * Mencoba mencetak via Local Wi-Fi / Hotspot LAN HTTP Server (Terproteksi Token)
 * Mengembalikan true jika berhasil, false jika gagal / timeout
 */
async function tryPrintViaLocalLan(bytes, overrideIp = null) {
  let hostIp = overrideIp || state.printerConfig?.localHostIp || localStorage.getItem('aristotle_local_host_ip');
  if (!hostIp) {
    if (window.AndroidBridge && typeof window.AndroidBridge.getWifiGatewayIp === 'function') {
      try {
        const gw = window.AndroidBridge.getWifiGatewayIp();
        if (gw && gw.trim() && !gw.startsWith('127.')) hostIp = gw.trim();
      } catch (_) {}
    }
  }
  if (!hostIp && detectHotspotConnection()) {
    hostIp = '192.168.43.1';
  }
  // Standar fallback hotspot tethering jika perangkat disetel sebagai pelayan
  if (!hostIp && getDevicePrinterMode() === 'pelayan') {
    hostIp = '192.168.43.1';
  }
  if (!hostIp) return false;

  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  const b64 = window.btoa(binary);
  const token = getLocalPosToken(state.storeId);

  // 1. Jalur Utama Native Android Bridge (Bebas Mixed-Content, Bypass Cellular Data, Timeout Cukup untuk Cold BT Handshake)
  if (window.AndroidBridge && typeof window.AndroidBridge.sendLocalHttpRequest === 'function') {
    try {
      const respStr = window.AndroidBridge.sendLocalHttpRequest(
        `http://${hostIp}:8088/print`,
        'POST',
        JSON.stringify({ base64: b64 }),
        token,
        6000
      );
      if (respStr) {
        const data = JSON.parse(respStr);
        if (data.status === 'success') return true;
      }
    } catch (err) {
      console.log('Native LAN print note:', err.message);
    }
    if (window.location?.protocol === 'https:') {
      return false;
    }
  }

  // 2. Jalur Web Fetch Fallback
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);

    const res = await fetch(`http://${hostIp}:8088/print`, {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        'X-POS-Token': token
      },
      body: JSON.stringify({ base64: b64 }),
      signal: controller.signal
    });
    clearTimeout(timeout);
    if (res.ok) {
      const data = await res.json();
      return data.status === 'success';
    }
  } catch (e) {
    console.log('Local LAN print note:', e.message);
  }
  return false;
}
async function tryKickDrawerViaLocalLan(overrideIp = null) {
  let hostIp = overrideIp || state.printerConfig?.localHostIp || localStorage.getItem('aristotle_local_host_ip');
  if (!hostIp) {
    if (window.AndroidBridge && typeof window.AndroidBridge.getWifiGatewayIp === 'function') {
      try {
        const gw = window.AndroidBridge.getWifiGatewayIp();
        if (gw && gw.trim() && !gw.startsWith('127.')) hostIp = gw.trim();
      } catch (_) {}
    }
  }
  if (!hostIp && detectHotspotConnection()) {
    hostIp = '192.168.43.1';
  }
  if (!hostIp && getDevicePrinterMode() === 'pelayan') {
    hostIp = '192.168.43.1';
  }
  if (!hostIp) return false;

  const token = getLocalPosToken(state.storeId);

  // 1. Jalur Utama Native Android Bridge
  if (window.AndroidBridge && typeof window.AndroidBridge.sendLocalHttpRequest === 'function') {
    try {
      const respStr = window.AndroidBridge.sendLocalHttpRequest(
        `http://${hostIp}:8088/drawer`,
        'POST',
        JSON.stringify({ action: 'kick' }),
        token,
        5000
      );
      if (respStr) {
        const data = JSON.parse(respStr);
        if (data.status === 'success') return true;
      }
    } catch (err) {
      console.log('Native LAN drawer note:', err.message);
    }
    if (window.location?.protocol === 'https:') {
      return false;
    }
  }

  // 2. Jalur Web Fetch Fallback
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);

    const res = await fetch(`http://${hostIp}:8088/drawer`, {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        'X-POS-Token': token
      },
      body: JSON.stringify({ action: 'kick' }),
      signal: controller.signal
    });
    clearTimeout(timeout);
    if (res.ok) {
      const data = await res.json();
      return data.status === 'success';
    }
  } catch (e) {
    console.log('Local LAN drawer note:', e.message);
  }
  return false;
}

// Anti-spam concurrency guard untuk seluruh interaksi printer & laci kasir
let isPrinterActionBusy = false;

export async function kickCashDrawer(directOnly = false, options = null) {
  const silent = Boolean(options?.silent);
  const pulseMode = options?.pulseMode || null;
  if (!silent) playClick('cash');

  // Dulu: perintah hangus bila printer sibuk (cetak struk + tendang laci
  // berkejaran → laci tidak pernah terbuka tanpa jejak). Sekarang: antre.
  if (isPrinterActionBusy) {
    if (!silent) showToast('Printer sibuk. Perintah laci menunggu.', 'info', 2000);
    const freed = await waitForPrinterIdle(3500);
    if (!freed) {
      if (!silent) showToast('Printer masih sibuk. Coba lagi.', 'warning', 3000);
      return false;
    }
  }
  isPrinterActionBusy = true;

  try {
    if (directOnly) {
      return await enqueueLocalHardwareTask(() => executeDirectLocalKickDrawer({ silent, pulseMode }));
    }
    return await dispatchPrintOperation({
      type: 'drawer',
      explicitTarget: null,
      silent,
      pulseMode
    });
  } finally {
    isPrinterActionBusy = false;
  }
}

/**
 * Tunggu printer menganggur (polling). true bila bebas dalam batas waktu.
 */
export function waitForPrinterIdle(timeoutMs = 3500) {
  return new Promise((resolve) => {
    if (!isPrinterActionBusy) return resolve(true);
    const t0 = Date.now();
    const timer = setInterval(() => {
      if (!isPrinterActionBusy || Date.now() - t0 > timeoutMs) {
        clearInterval(timer);
        resolve(!isPrinterActionBusy);
      }
    }, 300);
  });
}

/**
 * Tes Laci 4 mode berurutan (Pin 2 → Pin 5 → Sinyal kuat → Kompatibel),
 * mendukung printer lokal maupun jaringan multi-device, dengan deteksi gagal jujur.
 */
export async function testDrawerPulseSequence(options = null) {
  playClick('pop');
  if (isPrinterActionBusy) {
    showToast('Tunggu printer selesai dulu.', 'warning', 2500);
    return false;
  }

  const topo = getStorePrinterTopology();
  const pref = topo.selectedTarget || 'auto';
  const candidates = resolvePrintTargetCandidates(pref, topo, 'drawer');
  const localList = getPrinterList();

  if (candidates.length === 0) {
    if (localList.length > 0 && isLocalPrinterPaused()) {
      showToast('Printer sedang dijeda. Aktifkan kembali printer untuk tes laci.', 'warning', 3500);
    } else if (localList.length > 0 && getPrintersByRole('drawer').length === 0) {
      showToast('Fungsi Laci sedang nonaktif di printer. Aktifkan centang Laci pada kartu printer dulu.', 'warning', 3500);
    } else {
      showToast('Belum ada printer aktif dengan fungsi Laci. Sambungkan printer dulu.', 'warning', 3500);
    }
    return false;
  }

  const primaryTarget = candidates[0];
  const modal = document.getElementById('printerConfigModal');
  const modalOpen = Boolean(modal && !modal.classList.contains('hidden'));
  if (primaryTarget.isSelf && !window.AndroidBridge && !window.WindowsBridge) {
    const modalMethod = document.getElementById('printerMethodSelect')?.value;
    const cfg = state.printerConfig || {};
    const method = (modalMethod && modalOpen ? modalMethod : cfg.printMethod) || 'browser';
    if (method === 'browser') {
      showToast('Mode Dialog Browser tidak bisa mengirim sinyal langsung ke laci. Gunakan Aplikasi Windows (.exe), WebUSB, Serial COM, atau Bluetooth.', 'warning', 4500);
      return false;
    }
  }

  const sel = document.getElementById('printerDrawerPulseSelect');
  const selLive = Boolean(sel && modalOpen);
  const originalMode = selLive ? sel.value : null;
  const stepDelayMs = Number.isFinite(options?.stepDelayMs) ? Math.max(0, options.stepDelayMs) : 1800;

  isPrinterActionBusy = true;
  let sentCount = 0;
  try {
    const steps = [
      ['pin2', 'Pin 2 (100ms)'],
      ['pin5', 'Pin 5 (100ms)'],
      ['panjang', 'Sinyal kuat (200ms)'],
      ['kompatibel', 'Kompatibel (DLE DC4 / BEL)']
    ];
    for (let i = 0; i < steps.length; i++) {
      const [stepMode, stepLabel] = steps[i];
      if (selLive) {
        sel.value = stepMode;
        try { syncCustomSelect(sel); } catch (_) {}
      }
      showToast(`Tes ${i + 1} dari ${steps.length}: ${stepLabel}. Lihat laci.`, 'info', 2200);
      let ok = false;
      try {
        if (primaryTarget.isSelf) {
          ok = await enqueueLocalHardwareTask(() => executeDirectLocalKickDrawer({ silent: true, pulseMode: stepMode }));
        } else {
          ok = await dispatchPrintOperation({ type: 'drawer', pulseMode: stepMode, silent: true });
        }
      } catch (e) {
        console.warn('Drawer pulse test note:', e);
        ok = false;
      }
      if (ok) sentCount++;
      if (!ok && i === 0) break;
      if (stepDelayMs > 0) {
        const waitMs = i === steps.length - 1 ? Math.min(stepDelayMs, 1200) : stepDelayMs;
        await new Promise(r => setTimeout(r, waitMs));
      }
    }
  } finally {
    if (selLive && originalMode !== null) {
      sel.value = originalMode;
      try { syncCustomSelect(sel); } catch (_) {}
    }
    isPrinterActionBusy = false;
  }

  if (sentCount === 0) {
    const detail = lastNativeBluetoothError || lastNativeKickDrawerError || 'Printer tidak merespons.';
    showToast(`Gagal mengirim sinyal tes laci: ${detail}`, 'warning', 4500);
    return false;
  }

  let opened = false;
  try {
    opened = await showConfirmDialog({
      title: 'Apakah laci terbuka?',
      message: 'Lihat laci fisik. Jika terbuka di tes 3 pilih Sinyal kuat, atau di tes 4 pilih Kompatibel.',
      confirmText: 'Ya, Terbuka',
      confirmType: 'success',
      icon: 'lock_open'
    });
  } catch (_) {
    opened = false;
  }
  try {
    savePrinterConfig({ drawerLastTest: { at: new Date().toISOString(), opened: Boolean(opened) } });
  } catch (_) {}
  renderDrawerStatus();
  showToast(
    opened ? 'Tersimpan: laci terbuka. Pilih sinyalnya lalu Simpan.' : 'Tersimpan: laci tidak terbuka. Cek kabel RJ11 dan daya printer, lalu tes lagi.',
    opened ? 'success' : 'warning',
    4000
  );
  return true;
}

/**
 * Resolusi daftar target kandidat berdasarkan target terpilih & topologi toko live.
 */
export function resolvePrintTargetCandidates(targetPref = 'auto', topo = null, roleFilter = null) {
  const t = topo || getStorePrinterTopology();
  const pref = targetPref || t.selectedTarget || 'auto';
  const normalizedRole = roleFilter === 'shift_z' ? 'receipt' : roleFilter;

  if (pref === 'primary') {
    if (!t.primary) return [];
    return [t.primary];
  }

  if (pref && pref.startsWith('device:')) {
    const wantId = pref.slice(7);
    const node = t.allNodes.find(n => n.deviceId === wantId);
    return node ? [node] : [];
  }

  // 'auto': prioritaskan node sehat yang mendukung peran tersebut (ready -> standby; Utama dulu lalu Sekunder lokal dulu),
  // dan taruh Primary yang sedang error di paling akhir sebagai fallback darurat.
  const ordered = [];
  const pushUnique = (node) => {
    if (node && nodeSupportsRole(node, normalizedRole) && !ordered.some(x => x.deviceId === node.deviceId)) ordered.push(node);
  };
  const primaryHealthy = Boolean(
    t.primary && t.primary.online && !t.primary.printerPaused && t.primary.hasLocalPrinter
    && t.primary.statusKey !== 'error' && nodeSupportsRole(t.primary, normalizedRole)
  );
  const activeSec = (t.activeSecondaries || [])
    .filter(s => nodeSupportsRole(s, normalizedRole))
    .slice()
    .sort((a, b) => {
      const aReady = a.statusKey === 'ready' ? 1 : 0;
      const bReady = b.statusKey === 'ready' ? 1 : 0;
      if (aReady !== bReady) return bReady - aReady;
      if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });

  if (primaryHealthy && t.primary.statusKey === 'ready') {
    pushUnique(t.primary);
  } else if (primaryHealthy) {
    // Primary standby tetap didahulukan jika tidak ada secondary yang sudah live 'ready'
    const hasReadySec = activeSec.some(s => s.statusKey === 'ready');
    if (!hasReadySec) pushUnique(t.primary);
  }
  for (const s of activeSec) {
    pushUnique(s);
  }
  if (primaryHealthy) {
    pushUnique(t.primary);
  }
  if (t.primary && t.primary.online && !t.primary.printerPaused && t.primary.hasLocalPrinter && t.primary.statusKey === 'error' && nodeSupportsRole(t.primary, normalizedRole)) {
    pushUnique(t.primary);
  }
  // Jika belum ada yang aktif tapi perangkat ini sendiri punya hardware lokal siap cetak (dan mendukung peran), tetap coba
  if (ordered.length === 0) {
    const selfNode = t.allNodes.find(n => n.isSelf);
    const localList = getPrinterList();
    if (
      selfNode && !selfNode.printerPaused && nodeSupportsRole(selfNode, normalizedRole)
      && (selfNode.hasLocalPrinter || (!isMobileBrowser() && localList.length === 0))
    ) {
      pushUnique(selfNode);
    }
  }
  return ordered;
}

function shouldAttemptLanForNode(node) {
  if (!node || !node.ip || node.ip === '127.0.0.1') return false;
  // Browser/WebView2 HTTPS akan memblokir HTTP LAN :8088 (mixed content) -> langsung pakai Cloud Relay.
  if (!window.AndroidBridge && typeof window !== 'undefined' && window.location?.protocol === 'https:') return false;
  // Server HTTP lokal port 8088 hanya berjalan di Aplikasi Android (APK).
  // Windows Desktop & Web Browser langsung memakai Cloud Relay Firestore (tanpa buang 6s timeout LAN).
  if (node.appPlatform && node.appPlatform !== 'android-app') return false;
  if (!node.appPlatform && !detectHotspotConnection()) return false;
  return true;
}

function getLocalHardwareTransportLabel() {
  if (window.WindowsBridge) return 'USB Windows';
  if (window.AndroidBridge) {
    try {
      if (typeof window.AndroidBridge.isUsbPrinterConnected === 'function' && window.AndroidBridge.isUsbPrinterConnected()) {
        return 'USB OTG';
      }
    } catch (_) {}
    return 'Bluetooth';
  }
  if (isWebUsbLive()) return 'WebUSB';
  if (isSerialLive()) return 'USB Serial';
  if (isWebBluetoothLive()) return 'Bluetooth BLE';
  const list = getPrinterList();
  const active = list.find(p => p && p.enabled) || list[0];
  if (active?.transport === 'winspool') return 'USB Windows';
  if (active?.transport === 'webusb') return 'WebUSB';
  if (active?.transport === 'serial') return 'USB Serial';
  if (active?.transport === 'bluetooth') return 'Bluetooth';
  if (active?.transport === 'rawbt') return 'RawBT';
  if (active?.transport === 'browser') return 'Dialog Windows';
  return isMobileBrowser() ? 'Bluetooth' : 'Browser';
}

/**
 * Dispatcher Terpadu Lintas Perangkat (Utama <-> Sekunder, USB <-> Bluetooth, Anti-Jeda & Anti-Duplikat)
 */
async function dispatchPrintOperation({ type, tx = null, shiftSummary = null, kickDrawer = false, forceMethod = null, explicitTarget = null, silent = false, pulseMode = null }) {
  const topo = getStorePrinterTopology();
  const pref = explicitTarget || topo.selectedTarget || 'auto';
  const roleFilter = type === 'shift_z' ? 'receipt' : type;
  const roleNameMap = { receipt: 'Struk', kitchen: 'Dapur', drawer: 'Laci' };
  const roleName = roleNameMap[roleFilter] || 'Struk';
  const candidates = resolvePrintTargetCandidates(pref, topo, roleFilter);
  const labelMap = {
    receipt: 'struk',
    kitchen: 'tiket dapur',
    drawer: 'perintah laci',
    shift_z: 'Laporan Z'
  };
  const jobLabel = labelMap[type] || 'dokumen';

  // Validasi target eksplisit yang sedang dijeda, fungsi nonaktif, atau offline
  if (pref.startsWith('device:') || pref === 'primary') {
    const targetNode = candidates[0] || null;
    if (!targetNode) {
      if (!silent) {
        showToast(
          pref === 'primary'
            ? 'Printer Utama belum aktif atau sedang offline. Pilih Printer Sekunder atau mode Otomatis.'
            : 'Printer tujuan tidak ditemukan atau sedang offline.',
          'warning',
          4000
        );
      }
      return false;
    }
    if (targetNode.printerPaused) {
      if (!silent) {
        showToast(
          `Printer "${targetNode.printerName || targetNode.deviceName}" sedang dijeda. Aktifkan kembali atau pilih printer lain.`,
          'warning',
          4000
        );
      }
      return false;
    }
    if (!nodeSupportsRole(targetNode, roleFilter)) {
      if (!silent) {
        showToast(
          `Fungsi ${roleName} sedang nonaktif di "${targetNode.printerName || targetNode.deviceName}". Aktifkan di Pengaturan Printer.`,
          'warning',
          4000
        );
      }
      return false;
    }
    if (!targetNode.online && !targetNode.isSelf) {
      if (!silent) {
        showToast(
          `Perangkat "${targetNode.deviceName}" sedang offline. Pastikan aplikasi terbuka dan terhubung internet.`,
          'warning',
          4000
        );
      }
      return false;
    }
  }

  if (candidates.length === 0) {
    // Fallback offline hotspot khusus perangkat Kasir Sekunder saat internet mati (tidak berlaku jika fungsi dimatikan di printer lokal)
    let fallbackIp = state.printerConfig?.localHostIp || localStorage.getItem('aristotle_local_host_ip');
    if (!fallbackIp && detectHotspotConnection()) fallbackIp = '192.168.43.1';
    if (fallbackIp && !navigator.onLine && getDevicePrinterMode() === 'pelayan' && (type === 'receipt' || type === 'kitchen' || type === 'drawer')) {
      try {
        if (type === 'drawer') {
          const okLan = await tryKickDrawerViaLocalLan(fallbackIp);
          if (okLan) {
            if (!silent) showToast('Laci dibuka via jaringan lokal.', 'success', 2500);
            return true;
          }
        } else {
          const bytes = type === 'kitchen'
            ? buildKitchenTicketEscPosBytes(tx, kickDrawer)
            : await buildEscPosBytes(tx, kickDrawer);
          const okLan = await tryPrintViaLocalLan(bytes, fallbackIp);
          if (okLan) {
            if (!silent) showToast(`${jobLabel} berhasil dicetak via jaringan lokal.`, 'success', 2500);
            return true;
          }
        }
      } catch (_) {}
    }
    if (!silent) {
      showToast(`Belum ada printer aktif dengan fungsi ${roleName} untuk mencetak ${jobLabel}.`, 'warning', 4000);
    }
    return false;
  }

  const errors = [];
  for (let i = 0; i < candidates.length; i++) {
    const node = candidates[i];
    const hasNext = i < candidates.length - 1;

    // 1. Jika tujuan adalah perangkat INI sendiri -> eksekusi langsung via antrean hardware lokal
    if (node.isSelf) {
      if (node.printerPaused) {
        errors.push(`Printer lokal sedang dijeda`);
        continue;
      }
      const ok = await enqueueLocalHardwareTask(async () => {
        if (type === 'receipt') return await executeDirectLocalPrintReceipt(tx, kickDrawer, forceMethod, { silent });
        if (type === 'kitchen') return await executeDirectLocalKitchenTicket(tx, kickDrawer, { silent });
        if (type === 'drawer') return await executeDirectLocalKickDrawer({ silent, pulseMode });
        if (type === 'shift_z') return await executeDirectLocalShiftZReport(shiftSummary);
        return false;
      });
      if (ok) return true;
      errors.push(`${node.printerName || node.deviceName} gagal mencetak`);
      if (hasNext && pref === 'auto' && !silent) {
        showToast(`Printer ${node.isPrimary ? 'Utama' : 'lokal'} gagal, mencoba printer cadangan...`, 'info', 2200);
      }
      continue;
    }

    // 2. Tujuan perangkat LAIN -> coba LAN langsung (khusus APK Android Host dengan pre-probe cepat 350ms), lalu Cloud Relay Firestore
    if (shouldAttemptLanForNode(node) && (type === 'receipt' || type === 'kitchen' || type === 'drawer')) {
      try {
        let lanReachable = true;
        if (window.AndroidBridge && typeof window.AndroidBridge.probeLocalHost === 'function') {
          try {
            lanReachable = Boolean(window.AndroidBridge.probeLocalHost(node.ip, 8088, 350));
          } catch (_) {
            lanReachable = false;
          }
        }
        if (lanReachable) {
          if (type === 'drawer') {
            const okLan = await tryKickDrawerViaLocalLan(node.ip);
            if (okLan) {
              showToast(`Laci dibuka di ${node.deviceName}.`, 'success', 2500);
              return true;
            }
          } else {
            const escPosBytes = type === 'kitchen'
              ? buildKitchenTicketEscPosBytes(tx, kickDrawer)
              : await buildEscPosBytes(tx, kickDrawer);
            const localOk = await tryPrintViaLocalLan(escPosBytes, node.ip);
            if (localOk) {
              showToast(`Berhasil dicetak di ${node.printerName || node.deviceName}.`, 'success', 2500);
              return true;
            }
          }
        }
      } catch (err) {
        console.log('LAN lokal dilewati, beralih ke Cloud Relay:', err);
      }
    }

    if (!navigator.onLine) {
      errors.push(`${node.deviceName} tidak terjangkau offline`);
      continue;
    }

    const tierLabel = node.isPrimary ? 'Utama' : 'Sekunder';
    const targetName = node.printerName || node.deviceName;
    const remoteSessionId = beginPrintSession(`Mengirim ${jobLabel} ke ${tierLabel}: ${targetName}...`);
    try {
      const jobPayload = {
        type,
        kickDrawer: Boolean(kickDrawer),
        forceMethod: forceMethod || null,
        targetDeviceId: node.deviceId,
        targetLabel: targetName,
        targetTier: node.isPrimary ? 'primary' : 'secondary',
        useLegacyPending: Boolean(node.isLegacyHost),
        ttlMs: 90000
      };
      if (type === 'drawer' || pulseMode) jobPayload.pulseMode = pulseMode || null;
      if (tx) jobPayload.tx = tx;
      if (shiftSummary) jobPayload.shiftSummary = shiftSummary;

      const jobId = await dispatchRemotePrintJob(jobPayload);
      if (isPrintSessionCancelled(remoteSessionId)) {
        cancelRemotePrintJob(jobId, 'Dibatalkan pengguna.').catch(() => {});
        return false;
      }

      await waitForRemotePrintJob(jobId, 15000, (prog) => {
        showActivePrintBar(`Mencetak di ${prog?.claimedByName || targetName}...`);
      });

      if (isPrintSessionCancelled(remoteSessionId)) return false;
      showToast(`Tercetak di ${tierLabel}: ${targetName}`, 'success', 2600);
      return true;
    } catch (err) {
      if (isPrintSessionCancelled(remoteSessionId)) return false;
      errors.push(`${targetName}: ${err?.message || 'tidak merespons'}`);
      if (hasNext && pref === 'auto') {
        showToast(`${tierLabel} (${targetName}) belum merespons, mencoba printer cadangan...`, 'info', 2500);
      }
    } finally {
      endPrintSession(remoteSessionId);
    }
  }

  const msg = errors.length > 0 ? errors[errors.length - 1] : 'Tidak ada printer yang merespons.';
  if (!silent) showToast(`Gagal cetak ${jobLabel}: ${msg}`, 'warning', 4000);
  return false;
}

/**
 * Cetak Transaksi Utama (Otomatis pilih Utama -> cadangan Sekunder, atau target spesifik user)
 */
export async function printReceipt(tx, shouldKickDrawer = null, forceMethod = null, explicitTarget = null, options = null) {
  const silent = Boolean(options?.silent);
  if (!silent) playClick('pop');
  if (!tx) return false;

  const cfg = state.printerConfig || {};
  const isCash = tx?.method === 'TUNAI' || tx?.paymentMethod === 'TUNAI' || (!tx?.isQris && tx?.method !== 'QRIS');
  const resolvedKick = (shouldKickDrawer !== null && shouldKickDrawer !== undefined)
    ? Boolean(shouldKickDrawer)
    : Boolean(cfg.autoKickDrawer !== false && isCash);

  return await dispatchPrintOperation({
    type: 'receipt',
    tx,
    kickDrawer: resolvedKick,
    forceMethod,
    explicitTarget,
    silent
  });
}

/**
 * Cetak Tiket Dapur / Kitchen Checkpoint (Lintas Perangkat Utama <-> Sekunder)
 */
export async function printKitchenTicket(tx, shouldKickDrawer = false, explicitTarget = null, options = null) {
  const silent = Boolean(options?.silent);
  if (!silent) playClick('pop');
  if (!tx) {
    if (!silent) showToast('Tidak ada data transaksi untuk dicetak.', 'warning');
    return false;
  }

  return await dispatchPrintOperation({
    type: 'kitchen',
    tx,
    kickDrawer: Boolean(shouldKickDrawer),
    explicitTarget,
    silent
  });
}

// ================= CLOUD REMOTE PRINT LISTENER (UTAMA & SEKUNDER) =================
let remotePrintUnsubscribe = null;
let localHardwareJobQueue = Promise.resolve();
const seenRemoteJobIds = new Set();

function enqueueLocalHardwareTask(taskFn) {
  const result = localHardwareJobQueue.then(() => taskFn());
  localHardwareJobQueue = result.catch(err => {
    console.warn('Local hardware print queue error:', err);
  });
  return result;
}

/**
 * Aktifkan listener di background untuk memproses tugas cetak dari perangkat lain di toko.
 * Berjalan di SEMUA perangkat (Kasir Utama maupun Kasir Sekunder yang punya printer BT/USB).
 */
let lastRemoteListenerStoreId = '';

export function setupRemotePrintHostListener() {
  if (!state.storeId) {
    if (remotePrintUnsubscribe) {
      try { remotePrintUnsubscribe(); } catch (_) {}
      remotePrintUnsubscribe = null;
    }
    lastRemoteListenerStoreId = '';
    return;
  }
  if (remotePrintUnsubscribe) {
    try { remotePrintUnsubscribe(); } catch (_) {}
    remotePrintUnsubscribe = null;
  }

  const myId = getDeviceId();
  if (lastRemoteListenerStoreId !== state.storeId) {
    lastRemoteListenerStoreId = state.storeId;
    console.log('Remote Print Worker aktif untuk toko:', state.storeId, 'device:', myId);
  }

  remotePrintUnsubscribe = listenToRemotePrintJobs((job, meta = {}) => {
    if (!job || !job.id || (job.status !== 'pending' && job.status !== 'queued')) return;
    if (seenRemoteJobIds.has(job.id)) return;

    // 1. Jangan memproses job buatan sendiri
    if (job.createdBy && job.createdBy === myId) return;

    // 2. Job realtime (bukan initial snapshot) JANGAN pernah dibuang karena selisih jam PC vs HP!
    if (meta && meta.isInitialSnapshot) {
      const serverMs = extractTimestampMs(job.serverCreatedAt, 0);
      const fallbackMs = Number(job.createdAtMs || (job.createdAt ? new Date(job.createdAt).getTime() : 0));
      const ttlMs = Number(job.ttlMs || 90000);
      const isExpired = (
        (serverMs > 0 && isServerClockCalibrated() && (getSyncedNowMs() - serverMs > ttlMs))
        || (!serverMs && fallbackMs > 0 && (Date.now() - fallbackMs > ttlMs) && Math.abs(Date.now() - fallbackMs) < 12 * 3600 * 1000)
      );
      if (isExpired) return;
    }

    // 3. Cek apakah job ini ditujukan ke perangkat ini
    const myRole = getDevicePrinterMode();
    if (job.targetDeviceId) {
      if (job.targetDeviceId !== myId) return;
    } else {
      // Legacy / untargeted job: hanya Kasir Utama yang boleh mengklaim
      if (myRole !== 'host') return;
    }

    seenRemoteJobIds.add(job.id);
    if (seenRemoteJobIds.size > 200) {
      const first = seenRemoteJobIds.values().next().value;
      if (first) seenRemoteJobIds.delete(first);
    }

    enqueueLocalHardwareTask(async () => {
      // 4. Klaim atomik via Firestore transaction (mencegah cetak ganda antar banyak perangkat)
      const claim = await claimRemotePrintJob(job.id);
      if (!claim || !claim.claimed) {
        console.log('Job cetak dilewati (sudah diklaim perangkat lain):', job.id, claim?.reason);
        return;
      }

      // 5. Probe jarak jauh (tanpa kertas) diproses lebih dulu termasuk saat dijeda
      if (job.type === 'probe') {
        try {
          const probeRes = await executeDirectLocalHardwareProbe();
          await updateRemotePrintJobStatus(job.id, probeRes.ok ? 'completed' : 'failed', {
            probeResult: probeRes,
            error: probeRes.ok ? '' : (probeRes.detail || 'Printer tidak siap.')
          });
        } catch (err) {
          await updateRemotePrintJobStatus(job.id, 'failed', {
            error: err?.message || 'Gagal mengecek printer.'
          });
        }
        return;
      }

      // 6. Jika printer lokal perangkat ini sedang dijeda, laporkan gagal cepat agar pengirim tahu
      if (isLocalPrinterPaused()) {
        await updateRemotePrintJobStatus(job.id, 'failed', {
          error: `Printer di ${getDeviceName()} sedang dijeda.`
        });
        return;
      }

      console.log('Menerima tugas cetak remote (terklaim atomik):', job.createdByName, job.type, job.id);
      try {
        if (job.type === 'receipt' && job.tx) {
          const cfg = state.printerConfig || {};
          const isCash = job.tx.method === 'TUNAI';
          const shouldKick = job.kickDrawer !== undefined ? Boolean(job.kickDrawer) : Boolean(cfg.autoKickDrawer !== false && isCash);
          const ok = await executeDirectLocalPrintReceipt(job.tx, shouldKick, job.forceMethod);
          if (!ok) throw new Error(lastNativeBluetoothError || `Cetak struk gagal di ${getDeviceName()}.`);
          showToast(`Mencetak struk dari [${job.createdByName || 'Staf'}]`, 'info', 2800);
        } else if (job.type === 'kitchen' && job.tx) {
          const cfg = state.printerConfig || {};
          const isCash = job.tx.method === 'TUNAI';
          const shouldKick = job.kickDrawer !== undefined ? Boolean(job.kickDrawer) : Boolean(cfg.autoKickDrawer !== false && isCash);
          const ok = await executeDirectLocalKitchenTicket(job.tx, shouldKick);
          if (!ok) throw new Error(lastNativeBluetoothError || `Cetak tiket dapur gagal di ${getDeviceName()}.`);
          showToast(`Mencetak tiket dapur dari [${job.createdByName || 'Staf'}]`, 'info', 2800);
        } else if (job.type === 'drawer') {
          const ok = await executeDirectLocalKickDrawer({ pulseMode: job.pulseMode || null });
          if (!ok) throw new Error(lastNativeKickDrawerError || lastNativeBluetoothError || `Buka laci gagal di ${getDeviceName()}.`);
          showToast(`Buka laci (perintah [${job.createdByName || 'Staf'}])`, 'info', 2800);
        } else if (job.type === 'shift_z' && job.shiftSummary) {
          const ok = await executeDirectLocalShiftZReport(job.shiftSummary);
          if (!ok) throw new Error(lastNativeBluetoothError || `Cetak Laporan Z gagal di ${getDeviceName()}.`);
          showToast(`Mencetak Laporan Z dari [${job.createdByName || 'Staf'}]`, 'info', 2800);
        }

        await updateRemotePrintJobStatus(job.id, 'completed');
      } catch (err) {
        console.error('Eksekusi remote print job gagal:', err);
        await updateRemotePrintJobStatus(job.id, 'failed', { error: err?.message || 'Gagal cetak' });
      }
    });
  });
}

// Otomatis kaitkan listener saat modul dimuat & Firebase siap
try {
  registerRemotePrintListener(() => setupRemotePrintHostListener());
} catch (_) {}

/**
 * Update realtime UI indikator status printer di Header & Modal
 */
export function updatePrinterUIStatus(skipHeartbeat = false) {
  const isHotspot = detectHotspotConnection();

  // Header badges
  const headerBadge = document.getElementById('headerPrinterStatusBadge');
  const headerDot = document.getElementById('headerPrinterDot');
  const headerIcon = document.getElementById('headerPrinterIcon');
  const headerText = document.getElementById('headerPrinterText');
  const mobileDot = document.getElementById('mobileHeaderPrinterDot');
  const railDot = document.getElementById('railPrinterDot');

  // Modal elements
  const modalBadge = document.getElementById('printerConnectionBadge');
  const roleCard = document.getElementById('multiDeviceRoleCard');
  const roleDot = document.getElementById('multiDeviceRoleDot');
  const roleTitle = document.getElementById('multiDeviceRoleTitle');
  const roleBadge = document.getElementById('multiDeviceRoleBadge');
  const roleDesc = document.getElementById('multiDeviceRoleDesc');
  const rolePrinterName = document.getElementById('multiDevicePrinterNameDisplay');
  const btnTestRelay = document.getElementById('btnTestCloudRelay');

  const currentRole = getDevicePrinterMode();

  // Jangan panggil start heartbeat/listener/presence berulang-ulang sebelum toko dipilih atau tiap 2.5 detik.
  if (!skipHeartbeat && state.storeId) {
    if (!hostHeartbeatTimer) startHostHeartbeatLoop();
    if (!remotePrintUnsubscribe) setupRemotePrintHostListener();
    if (!hostPresenceUnsub) setupHostPresenceListener();
  }

  const topo = getStorePrinterTopology();
  const localHw = getLocalHardwarePrinterState();
  const isUsb = (localHw.transportLabel || '').includes('USB') || (localHw.transportLabel || '').includes('WebUSB') || (localHw.transportLabel || '').includes('COM');
  const localPaused = isLocalPrinterPaused();

  const neutralCardClass = 'bg-white border border-stone-200 rounded-2xl p-4 flex flex-col gap-3';

  if (currentRole === 'host') {
    let displayName = 'Kasir Utama';
    let badgeHtml = '<span class="text-stone-600 font-medium text-xs">Standby</span>';
    let dotClass = 'w-2.5 h-2.5 rounded-full bg-stone-400 shrink-0';
    let roleBadgeText = isHotspot ? 'Hotspot' : 'Standby';
    let roleBadgeClass = isHotspot
      ? 'px-2.5 py-0.5 rounded-full bg-amber-50 text-amber-900 border border-amber-200 font-semibold text-xs shrink-0'
      : 'px-2.5 py-0.5 rounded-full bg-stone-100 text-stone-700 border border-stone-200 font-semibold text-xs shrink-0';
    let descText = isHotspot
      ? 'Hotspot HP aktif. Perangkat lain dapat tersambung langsung atau via Cloud.'
      : 'Pusat kasir & Printer Utama. Perangkat lain dapat mencetak ke printer ini.';
    let hardwareLabel = 'Printer Utama: Standby';

    if (localPaused) {
      displayName = 'Utama (Jeda)';
      badgeHtml = '<span class="text-amber-800 font-semibold text-xs">Dijeda</span>';
      dotClass = 'w-2.5 h-2.5 rounded-full bg-amber-500 shrink-0';
      roleBadgeText = 'Dijeda';
      roleBadgeClass = 'px-2.5 py-0.5 rounded-full bg-amber-50 text-amber-900 border border-amber-200 font-semibold text-xs shrink-0';
      descText = 'Printer lokal sedang dijeda. Perangkat tetap terhubung dan bisa memakai Printer Sekunder yang aktif.';
      hardwareLabel = 'Printer Utama: Dijeda';
    } else if (localHw.isConnected) {
      const uLabel = localHw.displayName || 'Printer';
      displayName = isUsb ? `Utama: ${uLabel}` : `Utama: ${uLabel}`;
      badgeHtml = `<span class="text-emerald-800 font-semibold text-xs">Siap (${escapeHtml(uLabel)})</span>`;
      dotClass = 'w-2.5 h-2.5 rounded-full bg-emerald-500 shrink-0';
      roleBadgeText = 'Siap';
      roleBadgeClass = 'px-2.5 py-0.5 rounded-full bg-emerald-50 text-emerald-800 border border-emerald-200 font-semibold text-xs shrink-0';
      descText = `Terhubung ke ${uLabel} (${localHw.transportLabel}).${isHotspot ? ' Hotspot aktif.' : ' Siap terima cetak dari semua perangkat.'}`;
      hardwareLabel = `Printer Utama: ${uLabel}`;
    } else if (localHw.isError) {
      displayName = localHw.displayName || 'Printer Terputus';
      badgeHtml = `<span class="text-rose-700 font-semibold text-xs">${escapeHtml(localHw.badgeText || 'Terputus')}</span>`;
      dotClass = 'w-2.5 h-2.5 rounded-full bg-rose-500 shrink-0';
      roleBadgeText = 'Terputus';
      roleBadgeClass = 'px-2.5 py-0.5 rounded-full bg-rose-50 text-rose-800 border border-rose-200 font-semibold text-xs shrink-0';
      descText = `${localHw.displayName}: ${localHw.transportLabel}.`;
      hardwareLabel = `Printer Utama: ${localHw.transportLabel}`;
    } else if (localHw.isPending) {
      displayName = localHw.displayName || 'Kasir Utama';
      badgeHtml = `<span class="text-amber-800 font-semibold text-xs">${escapeHtml(localHw.badgeText || 'Standby')}</span>`;
      dotClass = 'w-2.5 h-2.5 rounded-full bg-amber-500 shrink-0';
      descText = `${localHw.transportLabel}.`;
      hardwareLabel = `Printer Utama: ${localHw.displayName}`;
    }

    const indicatorColor = localHw.isConnected && !localPaused
      ? 'bg-emerald-500'
      : (localHw.isError ? 'bg-rose-500' : ((localHw.isPending || localPaused || isHotspot) ? 'bg-amber-500' : 'bg-stone-400'));
    if (headerBadge) headerBadge.className = 'hidden';
    if (headerDot) headerDot.className = dotClass.replace('w-2.5 h-2.5', 'w-2 h-2');
    if (railDot) railDot.className = `pointer-events-none absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border border-white z-10 ${indicatorColor}`;
    if (headerIcon) {
      headerIcon.textContent = isHotspot ? 'wifi_tethering' : (isUsb && (localHw.isConnected || localHw.isError) ? 'usb' : 'print');
      headerIcon.className = (localHw.isConnected && !localPaused)
        ? 'material-symbols-rounded text-sm text-emerald-700'
        : (localHw.isError ? 'material-symbols-rounded text-sm text-rose-600' : ((localHw.isPending || localPaused || isHotspot) ? 'material-symbols-rounded text-sm text-amber-700' : 'material-symbols-rounded text-sm text-stone-500'));
    }
    if (headerText) headerText.textContent = displayName;
    if (mobileDot) mobileDot.className = `absolute top-1.5 right-1.5 w-2 h-2 rounded-full border border-white ${indicatorColor}`;

    if (modalBadge) modalBadge.innerHTML = badgeHtml;
    if (roleCard) roleCard.className = neutralCardClass;
    if (roleDot) roleDot.className = dotClass;
    if (roleTitle) roleTitle.textContent = 'Kasir Utama';
    if (roleBadge) {
      roleBadge.textContent = roleBadgeText;
      roleBadge.className = roleBadgeClass;
    }
    if (roleDesc) roleDesc.textContent = descText;
    if (rolePrinterName) rolePrinterName.textContent = hardwareLabel;

    const isAndroidApk = Boolean(window.AndroidBridge && typeof window.AndroidBridge.getLocalIpAddress === 'function');
    const localOfflineInfo = document.getElementById('localOfflineHostInfo');
    const webHostInfo = document.getElementById('webBrowserHostInfo');
    const localIpBadge = document.getElementById('localHostIpBadge');
    const localHostIpContainer = document.getElementById('localHostIpInputContainer');

    if (isAndroidApk) {
      if (localOfflineInfo) localOfflineInfo.classList.remove('hidden');
      if (webHostInfo) webHostInfo.classList.add('hidden');
      const myIp = window.AndroidBridge.getLocalIpAddress();
      if (localIpBadge) localIpBadge.textContent = `${myIp}:8088`;
    } else {
      if (localOfflineInfo) localOfflineInfo.classList.add('hidden');
      if (webHostInfo) webHostInfo.classList.remove('hidden');
    }

    if (localHostIpContainer) localHostIpContainer.classList.add('hidden');
    if (btnTestRelay) btnTestRelay.classList.add('hidden');

  } else {
    // KASIR SEKUNDER (Tetap terhubung ke Printer Utama & boleh memakai/menjeda printer lokal sendiri)
    const primaryOnline = Boolean(topo.primary && topo.primary.online);
    const localReady = isLocalPrinterReady();
    if (headerBadge) headerBadge.className = 'hidden';
    if (modalBadge) {
      modalBadge.innerHTML = localPaused
        ? `<span class="text-amber-800 font-semibold text-xs">Lokal Dijeda</span>`
        : (localReady
          ? `<span class="text-emerald-800 font-semibold text-xs">Sekunder Siap</span>`
          : (primaryOnline
            ? `<span class="text-emerald-800 font-semibold text-xs">Via Utama</span>`
            : `<span class="text-amber-800 font-semibold text-xs">Sekunder</span>`));
    }

    if (roleCard) {
      roleCard.className = neutralCardClass;
    }
    if (roleDot) {
      roleDot.className = `w-2.5 h-2.5 rounded-full shrink-0 ${primaryOnline || localReady ? 'bg-emerald-500' : 'bg-amber-500'}`;
    }
    if (roleTitle) roleTitle.textContent = 'Kasir Sekunder';
    if (roleBadge) {
      roleBadge.textContent = localReady ? 'Printer Aktif' : (localPaused ? 'Lokal Jeda' : 'Terhubung');
      roleBadge.className = localReady
        ? 'px-2.5 py-0.5 rounded-full bg-emerald-50 text-emerald-800 border border-emerald-200 font-semibold text-xs shrink-0'
        : (localPaused
          ? 'px-2.5 py-0.5 rounded-full bg-amber-50 text-amber-900 border border-amber-200 font-semibold text-xs shrink-0'
          : 'px-2.5 py-0.5 rounded-full bg-stone-100 text-stone-700 border border-stone-200 font-semibold text-xs shrink-0');
    }
    if (roleDesc) {
      roleDesc.textContent = localReady
        ? 'Printer lokal perangkat ini aktif sebagai Printer Sekunder dan bisa dicetak dari perangkat lain. Tetap terhubung ke Printer Utama.'
        : (localPaused
          ? 'Printer lokal sedang dijeda. Perangkat ini tetap terhubung ke jaringan printer toko dan otomatis memakai Printer Utama.'
          : 'Terhubung ke Printer Utama. Anda juga dapat menyambungkan printer Bluetooth lokal di bawah sebagai Printer Sekunder.');
    }
    if (rolePrinterName) {
      rolePrinterName.textContent = primaryOnline
        ? `Printer Utama: ${topo.primary.printerName || topo.primary.deviceName}`
        : 'Menunggu Printer Utama';
    }

    const localOfflineInfo = document.getElementById('localOfflineHostInfo');
    const webHostInfo = document.getElementById('webBrowserHostInfo');
    const localHostIpContainer = document.getElementById('localHostIpInputContainer');
    if (localOfflineInfo) localOfflineInfo.classList.add('hidden');
    if (webHostInfo) webHostInfo.classList.add('hidden');
    if (localHostIpContainer) localHostIpContainer.classList.remove('hidden');
  }

  // Pastikan token LAN lokal APK selalu terisi untuk KEDUA peran (Utama & Sekunder)
  if (window.AndroidBridge && state.storeId && typeof window.AndroidBridge.setLocalPosToken === 'function') {
    try { window.AndroidBridge.setLocalPosToken(getLocalPosToken(state.storeId)); } catch (_) {}
  }

  // Atur tombol QR di kartu peran sesuai mode perangkat
  const qrBtn = document.getElementById('btnHeaderQrPairing');
  const qrText = document.getElementById('btnHeaderQrPairingText');
  if (qrBtn) {
    if (currentRole === 'host') {
      qrBtn.onclick = () => openHostQrPairingModal();
      if (qrText) qrText.textContent = 'QR';
      qrBtn.setAttribute('data-tooltip', 'Tampilkan QR untuk sambungkan perangkat lain');
    } else {
      qrBtn.onclick = () => openQrPairingScannerModal();
      if (qrText) qrText.textContent = 'Scan QR';
      qrBtn.setAttribute('data-tooltip', 'Scan QR dari Kasir Utama');
    }
  }

  // Update label bagian hardware lokal dengan bahasa sehari-hari yang jelas
  const localTitle = document.getElementById('localPrinterSectionTitle');
  const localHint = document.getElementById('localPrinterSectionHint');
  const deviceNoun = (window.AndroidBridge || isMobileBrowser()) ? 'HP Ini' : 'PC Ini';
  if (localTitle) {
    localTitle.textContent = `Printer di ${deviceNoun}`;
  }
  if (localHint) {
    localHint.textContent = currentRole === 'host'
      ? 'Printer USB atau Bluetooth yang tersambung langsung ke perangkat ini (dipakai sebagai Printer Utama toko).'
      : 'Opsional. Pasang printer di sini hanya jika ingin dipakai sebagai Printer Sekunder (cadangan).';
  }

  // Update styling tombol toggle peran (keduanya selalu terbaca & bisa ditekan; pindah manual minta konfirmasi)
  const btnHost = document.getElementById('btnRoleHost');
  const btnHostIcon = document.getElementById('btnRoleHostIcon');
  const btnPelayan = document.getElementById('btnRolePelayan');
  const otherHost = getActiveOtherHostRecord();
  if (btnHost && btnPelayan) {
    const base = 'min-h-[44px] px-3 rounded-lg text-xs flex items-center justify-center gap-1.5 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 focus-visible:ring-offset-1 ';
    if (currentRole === 'host') {
      btnHost.className = base + 'font-semibold bg-emerald-700 text-white';
      btnHost.removeAttribute('data-tooltip');
      if (btnHostIcon) btnHostIcon.textContent = 'print';
      btnPelayan.className = base + 'font-medium text-stone-700 hover:text-stone-900 hover:bg-stone-200/60';
    } else if (otherHost) {
      btnHost.className = base + 'font-medium text-stone-700 hover:text-stone-900 hover:bg-stone-200/60';
      btnHost.setAttribute('data-tooltip', `Pindahkan Kasir Utama ke perangkat ini`);
      if (btnHostIcon) btnHostIcon.textContent = 'swap_horiz';
      btnPelayan.className = base + 'font-semibold bg-emerald-700 text-white';
    } else {
      btnHost.className = base + 'font-medium text-stone-700 hover:text-stone-900 hover:bg-stone-200/60';
      btnHost.setAttribute('data-tooltip', 'Jadikan perangkat ini Kasir Utama');
      if (btnHostIcon) btnHostIcon.textContent = 'print';
      btnPelayan.className = base + 'font-semibold bg-emerald-700 text-white';
    }
  }
  renderHostTransferActionBar(topo);
  syncLivePrinterStatusUI();
  renderActiveHostIdentityUI(getEffectiveHostRecord());
  renderMainPosPrinterStatusStrip();
  renderStorePrinterNetworkList();
  renderReceiptPrintTargetBar();
  if (document.getElementById('printerListContainer') && !document.getElementById('printerConfigModal')?.classList.contains('hidden')) {
    renderPrinterList();
  }
}

/**
 * Uji Coba Pengiriman Cetak dari HP Pelayan ke Kasir Utama (Coba LAN Zero-Delay dulu, lalu Cloud)
 */
export async function testCloudRelayPrint() {
  playClick('pop');
  const tx = {
    id: 'TES-' + Math.floor(1000 + Math.random() * 9000),
    date: new Date().toISOString(),
    items: [
      { name: 'Tes Koneksi Multi-Device', qty: 1, price: 0, subtotal: 0 },
      { name: `Dari: ${getDeviceName() || 'Perangkat'}`, qty: 1, price: 0, subtotal: 0 },
      { name: 'Ke: Printer Utama', qty: 1, price: 0, subtotal: 0 }
    ],
    total: 0,
    paid: 0,
    change: 0,
    method: 'TUNAI',
    cashier: getDeviceName() || 'Kasir'
  };
  return await printReceipt(tx, false, null, 'primary');
}

// Auto-update UI status badge periodically
if (typeof window !== 'undefined') {
  setInterval(() => {
    try { verifyLiveBrowserTransports().catch(() => {}); } catch (_) {}
    try { updatePrinterUIStatus(); } catch (_) {}
  }, 2500);
}

/**
 * Render elemen HTML #printArea agar pas 100% untuk kertas thermal 58mm
 */
export function renderPrintableReceiptArea(tx, cfg = null) {
  const config = cfg || getEffectivePrinterConfig();
  const modalCardEl = document.getElementById('receiptModalCard');
  if (modalCardEl) {
    modalCardEl.classList.remove('max-w-[325px]', 'sm:max-w-[335px]', 'max-w-[385px]', 'sm:max-w-[395px]');
    if (config.paperWidth === '80mm') {
      modalCardEl.classList.add('max-w-[385px]', 'sm:max-w-[395px]');
    } else {
      modalCardEl.classList.add('max-w-[325px]', 'sm:max-w-[335px]');
    }
  }
  const logoImgEl = document.getElementById('receiptLogoImg');
  const storeNameEl = document.getElementById('receiptStoreName');
  const taglineEl = document.getElementById('receiptTagline');
  const addressEl = document.getElementById('receiptAddress');
  const phoneEl = document.getElementById('receiptPhone');
  const txIdEl = document.getElementById('receiptTxId');
  const dateEl = document.getElementById('receiptDate');
  const orderTimeEl = document.getElementById('receiptOrderTime');
  const cashierEl = document.getElementById('receiptCashier');
  const itemListEl = document.getElementById('receiptItemList');
  const subtotalEl = document.getElementById('receiptSubtotal');
  const totalEl = document.getElementById('receiptTotal');
  const methodRow = document.getElementById('receiptMethodRow');
  const methodValEl = document.getElementById('receiptMethodVal');
  const cashRow = document.getElementById('receiptCashRow');
  const changeRow = document.getElementById('receiptChangeRow');
  const socialEl = document.getElementById('receiptSocial');
  const footerNoteEl = document.getElementById('receiptFooterNote');
  const queueBoxEl = document.getElementById('receiptQueueBottomBox');
  const queueTextEl = document.getElementById('receiptQueueBottomText');

  // Logo Toko
  if (logoImgEl) {
    if (config.logoBase64 && config.showLogo !== false) {
      logoImgEl.src = config.logoBase64;
      logoImgEl.classList.remove('hidden');
    } else {
      logoImgEl.src = '';
      logoImgEl.classList.add('hidden');
    }
  }

  const activeStoreName = config.headerStoreName || state.storeProfile?.name || 'TOKO UTAMA';
  if (storeNameEl) storeNameEl.innerText = activeStoreName.toUpperCase();
  if (taglineEl) {
    taglineEl.innerText = config.headerTagline || '';
    taglineEl.style.display = config.headerTagline ? 'block' : 'none';
  }
  if (addressEl) {
    addressEl.innerText = config.headerAddress || state.storeProfile?.city || '';
    addressEl.style.display = (config.headerAddress || state.storeProfile?.city) ? 'block' : 'none';
  }
  if (phoneEl) {
    const ph = config.headerPhone || state.auth?.phone || '';
    phoneEl.innerText = ph ? `Telp/WA: ${ph}` : '';
    phoneEl.style.display = ph ? 'block' : 'none';
  }

  const d = tx.date ? new Date(tx.date) : new Date();
  const txDate = `${d.getDate().toString().padStart(2, '0')}/${(d.getMonth() + 1).toString().padStart(2, '0')}/${d.getFullYear()} ${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`;
  
  if (txIdEl) txIdEl.innerText = `No. Kwitansi: #${tx.id ? tx.id.replace('TX-', '') : '001'}`;
  if (dateEl) dateEl.innerText = txDate;
  if (orderTimeEl) orderTimeEl.innerText = txDate;
  if (cashierEl) cashierEl.innerText = config.cashierName || state.auth?.ownerName || 'Kasir';

  const itemStyle = config.itemPriceStyle || 'compact';
  const sectionSpacing = config.sectionSpacing !== undefined ? Number(config.sectionSpacing) : 1;

  const printArea = document.getElementById('printArea');
  if (printArea) {
    printArea.classList.remove('gap-1', 'gap-1.5', 'gap-2', 'gap-3', 'leading-tight', 'leading-normal', 'leading-relaxed');
    if (sectionSpacing === 0) {
      printArea.classList.add('gap-1', 'leading-tight');
    } else if (sectionSpacing === 2) {
      printArea.classList.add('gap-2', 'leading-relaxed');
    } else {
      printArea.classList.add('gap-1.5', 'leading-normal');
    }
    applyReceiptDividerStyle(printArea, config.dividerStyle || 'dashed');
  }

  if (itemListEl && Array.isArray(tx.items)) {
    itemListEl.innerHTML = tx.items.map(item => {
      const addOns = Array.isArray(item.addOns) ? item.addOns : [];
      const addOnTotal = addOns.reduce((sum, ao) => sum + (Number(ao.price) || 0), 0);
      const basePrice = (typeof item.basePrice === 'number') ? item.basePrice : Math.max(0, (Number(item.price) || 0) - addOnTotal);
      const hasPricedAddons = addOns.some(ao => Number(ao.price) > 0);
      const baseSubtotal = (hasPricedAddons ? basePrice : (Number(item.price) || basePrice)) * item.qty;
      const basePriceStr = formatRp(baseSubtotal).replace('Rp ', '');
      const hasDetail = itemStyle === 'detailed' && item.qty > 1;
      const unitPriceStr = formatRp(hasPricedAddons ? basePrice : item.price).replace('Rp ', '');

      return `
        <div class="py-0.5 flex flex-col text-[10.5px] leading-tight">
          <div class="flex justify-between items-start gap-1">
            <span class="font-bold text-stone-900 break-words flex-1 text-left">${item.qty}x ${escapeHtml(item.name)}</span>
            <span class="font-black text-stone-900 whitespace-nowrap text-right shrink-0">${basePriceStr}</span>
          </div>
          ${hasDetail ? `<div class="text-[9.5px] text-stone-500 pl-3">@ ${unitPriceStr}</div>` : ''}
          ${hasPricedAddons ? `
            <div class="flex flex-col pl-3 mt-0.5 gap-0.5">
              ${addOns.map(ao => {
                const aoUnit = Number(ao.price) || 0;
                const aoSub = aoUnit * item.qty;
                return `
                  <div class="flex justify-between text-[9.5px] text-stone-700">
                    <span>+ ${escapeHtml(ao.name)}${item.qty > 1 ? ` (${item.qty}x)` : ''}</span>
                    <span class="font-semibold">${aoUnit > 0 ? formatRp(aoSub).replace('Rp ', '') : 'Gratis'}</span>
                  </div>
                `;
              }).join('')}
            </div>
          ` : (addOns.length > 0 ? `
            <div class="text-[9.5px] text-stone-600 pl-3">
              ${addOns.map(ao => `+ ${escapeHtml(ao.name)}`).join(', ')}
            </div>
          ` : '')}
          ${item.note ? `<span class="text-[9px] text-stone-600 italic pl-3 mt-0.5">* ${escapeHtml(item.note)}</span>` : ''}
        </div>
      `;
    }).join('');
  }

  const rawSubtotal = tx.subtotal || tx.total;
  if (subtotalEl) subtotalEl.innerText = formatRp(rawSubtotal);

  const discountRow = document.getElementById('receiptDiscountRow');
  const discountLabelEl = document.getElementById('receiptDiscountLabel');
  const discountValEl = document.getElementById('receiptDiscountVal');

  if (tx.discount && tx.discount.amount > 0) {
    if (discountRow) discountRow.style.display = 'flex';
    if (discountLabelEl) {
      const discReason = tx.discount.reason ? `, ${{ rutin: 'Pelanggan', promo: 'Promo', rusak: 'Rusak', acara: 'Acara' }[tx.discount.reason] || tx.discount.reason}` : '';
      discountLabelEl.innerText = tx.discount.type === 'percent' 
        ? `Diskon (${tx.discount.value}%${discReason}):` 
        : `Diskon${discReason}:`;
    }
    if (discountValEl) discountValEl.innerText = `-${formatRp(tx.discount.amount)}`;
  } else {
    if (discountRow) discountRow.style.display = 'none';
  }

  {
    const svcRow = document.getElementById('receiptServiceRow');
    const svcLabelEl = document.getElementById('receiptServiceLabel');
    const svcValEl = document.getElementById('receiptServiceVal');
    const taxRow = document.getElementById('receiptTaxRow');
    const taxLabelEl = document.getElementById('receiptTaxLabel');
    const taxValEl = document.getElementById('receiptTaxVal');
    if (tx.tax && tx.tax.serviceAmt > 0) {
      if (svcRow) svcRow.style.display = 'flex';
      if (svcLabelEl) svcLabelEl.innerText = `Service (${tx.tax.servicePct}%):`;
      if (svcValEl) svcValEl.innerText = `+${formatRp(tx.tax.serviceAmt)}`;
    } else if (svcRow) {
      svcRow.style.display = 'none';
    }
    if (tx.tax && tx.tax.taxAmt > 0) {
      if (taxRow) taxRow.style.display = 'flex';
      if (taxLabelEl) taxLabelEl.innerText = `${tx.tax.label || 'PBJT'} (${tx.tax.taxPct}%):`;
      if (taxValEl) taxValEl.innerText = `+${formatRp(tx.tax.taxAmt)}`;
    } else if (taxRow) {
      taxRow.style.display = 'none';
    }
  }

  if (totalEl) totalEl.innerText = formatRp(tx.total);

  if (tx.method === 'QRIS') {
    if (methodRow) {
      methodRow.style.display = 'flex';
      if (methodValEl) methodValEl.innerText = 'QRIS (LUNAS)';
    }
    if (cashRow) cashRow.style.display = 'none';
    if (changeRow) changeRow.style.display = 'none';
  } else {
    if (methodRow) methodRow.style.display = 'none';
    if (cashRow) {
      cashRow.style.display = 'flex';
      const cashValEl = document.getElementById('receiptCash');
      if (cashValEl) cashValEl.innerText = formatRp(tx.cashGiven || tx.total);
    }
    if (changeRow) {
      const changeVal = (tx.cashGiven || tx.total) - tx.total;
      if (changeVal > 0) {
        changeRow.style.display = 'flex';
        const changeValEl = document.getElementById('receiptChange');
        if (changeValEl) changeValEl.innerText = formatRp(changeVal);
      } else {
        changeRow.style.display = 'none';
      }
    }
  }

  if (socialEl) {
    socialEl.innerText = config.footerSocial || '';
    socialEl.style.display = config.footerSocial ? 'block' : 'none';
  }
  if (footerNoteEl) {
    footerNoteEl.innerText = config.footerNote || 'Terimakasih telah berkunjung.';
  }

  // Banner No Antrian Besar di Bawah
  if (queueBoxEl) {
    queueBoxEl.style.display = config.showQueueBottom !== false ? 'block' : 'none';
    if (queueTextEl) {
      queueTextEl.innerText = `NO ANTRIAN ${tx.orderName ? tx.orderName.toUpperCase() : '01'}`;
    }
  }

  // Stempel VOID standar POS: salinan jelas BUKAN struk berlaku + jejak audit
  // (ditempatkan di akhir agar menimpa nilai normal di atas).
  if (tx && tx.voided) {
    if (taglineEl) {
      taglineEl.innerText = '*** VOID - TIDAK BERLAKU ***';
      taglineEl.style.display = 'block';
    }
    if (footerNoteEl) {
      const when = tx.voidAt ? (() => { try { return new Date(tx.voidAt).toLocaleString('id-ID'); } catch (_) { return ''; } })() : '';
      footerNoteEl.innerText = `Dibatalkan (${tx.voidReasonLabel || tx.voidReason || 'Batal'}) oleh ${tx.voidBy || 'Owner'}${when ? ' • ' + when : ''}.`;
    }
    if (queueTextEl) queueTextEl.innerText = 'VOID';
  }
}

/**
 * Handle Upload Gambar Logo Toko
 */
export function handleLogoUpload(e) {
  const file = e.target.files?.[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = (event) => {
    const base64 = event.target.result;
    
    // Resize & convert via canvas agar ramah memori & thermal
    const img = new Image();
    img.onload = () => {
      const maxDim = 512;
      let w = img.width;
      let h = img.height;
      if (w > maxDim || h > maxDim) {
        if (w > h) {
          h = Math.round((h * maxDim) / w);
          w = maxDim;
        } else {
          w = Math.round((w * maxDim) / h);
          h = maxDim;
        }
      }
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, w, h);
      }
      const optimizedBase64 = canvas.toDataURL('image/png');

      // Update state
      if (!state.printerConfig) state.printerConfig = {};
      state.printerConfig.logoBase64 = optimizedBase64;
      state.printerConfig.showLogo = true;

      // Update Preview di Form Modal
      const previewImg = document.getElementById('printerLogoPreviewImg');
      const placeholder = document.getElementById('printerLogoPlaceholder');
      const removeBtn = document.getElementById('printerRemoveLogoBtn');
      if (previewImg) {
        previewImg.src = optimizedBase64;
        previewImg.classList.remove('hidden');
      }
      if (placeholder) placeholder.classList.add('hidden');
      if (removeBtn) removeBtn.classList.remove('hidden');

      updateLiveReceiptPreview();
      showToast('Logo toko berhasil diunggah!', 'success');
    };
    img.src = base64;
  };
  reader.readAsDataURL(file);
}

/**
 * Hapus Gambar Logo Toko
 */
export function removeLogoImage() {
  playClick('tap');
  if (!state.printerConfig) state.printerConfig = {};
  state.printerConfig.logoBase64 = '';
  
  const previewImg = document.getElementById('printerLogoPreviewImg');
  const placeholder = document.getElementById('printerLogoPlaceholder');
  const removeBtn = document.getElementById('printerRemoveLogoBtn');
  const logoInput = document.getElementById('printerLogoInput');

  if (previewImg) {
    previewImg.src = '';
    previewImg.classList.add('hidden');
  }
  if (placeholder) placeholder.classList.remove('hidden');
  if (removeBtn) removeBtn.classList.add('hidden');
  if (logoInput) logoInput.value = '';

  updateLiveReceiptPreview();
  showToast('Logo toko dihapus.', 'info');
}

/**
 * Ambil daftar produk riil toko untuk sampel struk
 */
function getSampleTxData() {
  const realProducts = Array.isArray(state.products) && state.products.length > 0 ? state.products : null;
  let items = [];

  if (realProducts && realProducts.length >= 2) {
    const hasAddonsOnFirst = Array.isArray(realProducts[0].addOns) && realProducts[0].addOns.length > 0;
    const sampleAddon = hasAddonsOnFirst ? realProducts[0].addOns[0] : { name: 'Ekstra Topping', price: 3000 };
    items = [
      { 
        name: realProducts[0].name, 
        basePrice: realProducts[0].price, 
        price: realProducts[0].price + (Number(sampleAddon.price) || 0), 
        qty: 1, 
        subtotal: realProducts[0].price + (Number(sampleAddon.price) || 0),
        addOns: [sampleAddon]
      },
      { name: realProducts[1].name, basePrice: realProducts[1].price, price: realProducts[1].price, qty: 2, subtotal: realProducts[1].price * 2 }
    ];
  } else {
    items = [
      { name: 'Nasi Uduk Komplit', basePrice: 14000, price: 17000, qty: 1, subtotal: 17000, addOns: [{ name: 'Telur Balado', price: 3000 }] },
      { name: 'Ayam Geprek + Nasi', basePrice: 17000, price: 17000, qty: 1, subtotal: 17000 },
      { name: 'Es Teh Manis', basePrice: 5000, price: 5000, qty: 2, subtotal: 10000 }
    ];
  }

  const total = items.reduce((sum, it) => sum + it.subtotal, 0);

  return {
    id: 'TX-' + Math.floor(100000 + Math.random() * 900000),
    date: new Date().toISOString(),
    orderName: '01',
    method: 'TUNAI',
    items,
    total,
    cashGiven: total + 10000,
    change: 10000
  };
}

/**
 * Uji Coba Cetak Struk 58mm (Sample Test Print Menu Riil Toko)
 */
export async function testPrintReceipt() {
  playClick('tap');
  if (isPrinterActionBusy) {
    showToast('Sedang memproses uji coba sebelumnya. Ketuk Batal pada bilah cetak bila macet.', 'info', 2000);
    return;
  }
  isPrinterActionBusy = true;

  try {
    const sampleTx = getSampleTxData();
    const modalCheckbox = document.getElementById('printerAutoKickDrawer');
    const autoKickFromModal = modalCheckbox ? modalCheckbox.checked : undefined;
    const cfgKick = state.printerConfig?.autoKickDrawer !== false;
    const shouldKick = autoKickFromModal !== undefined ? autoKickFromModal : cfgKick;

    await printReceipt(sampleTx, shouldKick, null, null);
  } catch (err) {
    console.error('Test receipt error:', err);
    showToast('Gagal tes struk: ' + (err.message || 'Kesalahan sistem'), 'error');
  } finally {
    isPrinterActionBusy = false;
  }
}

/**
 * Uji Coba Cetak Tiket Dapur 58mm (Sample Test Print Kitchen Ticket)
 */
export async function testPrintKitchenTicket() {
  playClick('tap');
  if (isPrinterActionBusy) {
    showToast('Sedang memproses uji coba sebelumnya. Ketuk Batal pada bilah cetak bila macet.', 'info', 2000);
    return;
  }
  isPrinterActionBusy = true;

  try {
    const sampleTx = getSampleTxData();
    const modalCheckbox = document.getElementById('printerAutoKickDrawer');
    const autoKickFromModal = modalCheckbox ? modalCheckbox.checked : undefined;
    const cfgKick = state.printerConfig?.autoKickDrawer !== false;
    const shouldKick = autoKickFromModal !== undefined ? autoKickFromModal : cfgKick;

    await printKitchenTicket(sampleTx, shouldKick, null);
  } catch (err) {
    console.error('Test kitchen ticket error:', err);
    showToast('Gagal tes tiket dapur: ' + (err.message || 'Kesalahan sistem'), 'error');
  } finally {
    isPrinterActionBusy = false;
  }
}

export function switchPrinterConfigTab(tab = 'connection') {
  const isReceipt = tab === 'receipt';
  const connPanel = document.getElementById('printerTabConnection');
  const rcptPanel = document.getElementById('printerTabReceipt');
  const connBtn = document.getElementById('printerTabBtnConnection');
  const rcptBtn = document.getElementById('printerTabBtnReceipt');

  if (connPanel) connPanel.classList.toggle('hidden', isReceipt);
  if (rcptPanel) rcptPanel.classList.toggle('hidden', !isReceipt);

  const activeCls = 'min-h-[40px] px-3 rounded-lg text-xs font-semibold bg-white text-stone-900 shadow-2xs border border-stone-200/80 transition-colors cursor-pointer flex items-center justify-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700';
  const idleCls = 'min-h-[40px] px-3 rounded-lg text-xs font-medium text-stone-600 hover:text-stone-900 transition-colors cursor-pointer flex items-center justify-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700';
  if (connBtn) connBtn.className = isReceipt ? idleCls : activeCls;
  if (rcptBtn) rcptBtn.className = isReceipt ? activeCls : idleCls;

  if (isReceipt) {
    updateLiveReceiptPreview(true);
  }
}

/**
 * Buka Modal Pengaturan Printer & Struk
 */
export function openPrinterConfigModal() {
  playClick('pop');
  const cfg = state.printerConfig || {};
  
  const modal = document.getElementById('printerConfigModal');
  const paperWidthSelect = document.getElementById('printerPaperWidth');
  const printMethodSelect = document.getElementById('printerMethodSelect');
  const autoPrintCheckbox = document.getElementById('printerAutoPrint');
  const autoPrintKitchenCheckbox = document.getElementById('printerAutoPrintKitchen');
  const autoKickCheckbox = document.getElementById('printerAutoKickDrawer');
  const drawerPulseSelect = document.getElementById('printerDrawerPulseSelect');
  const showLogoCheckbox = document.getElementById('printerShowLogo');
  const previewImg = document.getElementById('printerLogoPreviewImg');
  const placeholder = document.getElementById('printerLogoPlaceholder');
  const removeBtn = document.getElementById('printerRemoveLogoBtn');
  const storeNameInput = document.getElementById('printerStoreNameInput');
  const taglineInput = document.getElementById('printerTaglineInput');
  const addressInput = document.getElementById('printerAddressInput');
  const phoneInput = document.getElementById('printerPhoneInput');
  const cashierInput = document.getElementById('printerCashierInput');
  const socialInput = document.getElementById('printerSocialInput');
  const footerNoteInput = document.getElementById('printerFooterNoteInput');
  const showQueueBottomCheckbox = document.getElementById('printerShowQueueBottom');
  const feedLinesSelect = document.getElementById('printerFeedLinesSelect');
  const sectionSpacingSelect = document.getElementById('printerSectionSpacingSelect');
  const dividerStyleSelect = document.getElementById('printerDividerStyleSelect');
  const itemPriceStyleSelect = document.getElementById('printerItemPriceStyleSelect');

  if (paperWidthSelect) paperWidthSelect.value = cfg.paperWidth || '58mm';
  try { sanitizeLocalPrinterListForPlatform(); } catch (_) {}
  if (window.WindowsBridge) {
    ensureWindowsBridgePrinterSeeded();
  }
  if (window.AndroidBridge) {
    ensureAndroidBridgePrinterSeeded();
  }
  if (printMethodSelect) {
    if (window.AndroidBridge) {
      printMethodSelect.value = (cfg.printMethod && cfg.printMethod !== 'serial') ? cfg.printMethod : 'rawbt';
    } else if (window.WindowsBridge) {
      printMethodSelect.value = resolveDesktopPrintMethod(cfg.printMethod || 'winspool');
    } else if (isMobileBrowser() && ['winspool', 'webusb', 'serial'].includes(cfg.printMethod)) {
      printMethodSelect.value = 'bluetooth';
    } else if (!isMobileBrowser() && (cfg.printMethod === 'rawbt' || cfg.printMethod === 'winspool')) {
      printMethodSelect.value = resolveDesktopPrintMethod(cfg.printMethod);
    } else {
      printMethodSelect.value = cfg.printMethod || 'browser';
    }
  }
  syncRuntimeEnvironmentUI();
  if (feedLinesSelect) feedLinesSelect.value = String(cfg.feedLines !== undefined ? cfg.feedLines : 1);
  if (sectionSpacingSelect) sectionSpacingSelect.value = String(cfg.sectionSpacing !== undefined ? cfg.sectionSpacing : 1);
  if (dividerStyleSelect) dividerStyleSelect.value = cfg.dividerStyle || 'dashed';
  if (itemPriceStyleSelect) itemPriceStyleSelect.value = cfg.itemPriceStyle || 'compact';
  if (autoPrintCheckbox) autoPrintCheckbox.checked = !!cfg.autoPrint;
  if (autoPrintKitchenCheckbox) autoPrintKitchenCheckbox.checked = !!cfg.autoPrintKitchen;
  if (autoKickCheckbox) autoKickCheckbox.checked = cfg.autoKickDrawer !== false;
  if (drawerPulseSelect) {
    drawerPulseSelect.value = cfg.drawerPulseMode || 'auto';
    try { syncCustomSelect(drawerPulseSelect); } catch (_) {}
  }
  renderDrawerStatus();
  if (showLogoCheckbox) showLogoCheckbox.checked = cfg.showLogo !== false;

  if (cfg.logoBase64) {
    if (previewImg) { previewImg.src = cfg.logoBase64; previewImg.classList.remove('hidden'); }
    if (placeholder) placeholder.classList.add('hidden');
    if (removeBtn) removeBtn.classList.remove('hidden');
  } else {
    if (previewImg) { previewImg.src = ''; previewImg.classList.add('hidden'); }
    if (placeholder) placeholder.classList.remove('hidden');
    if (removeBtn) removeBtn.classList.add('hidden');
  }

  if (storeNameInput) storeNameInput.value = cfg.headerStoreName || state.storeProfile?.name || '';
  if (taglineInput) taglineInput.value = cfg.headerTagline || '';
  if (addressInput) addressInput.value = cfg.headerAddress || state.storeProfile?.city || '';
  if (phoneInput) phoneInput.value = cfg.headerPhone || state.auth?.phone || '';
  if (cashierInput) cashierInput.value = cfg.cashierName || 'Kasir';
  if (socialInput) socialInput.value = cfg.footerSocial || '';
  if (footerNoteInput) footerNoteInput.value = cfg.footerNote || 'Terimakasih telah berkunjung.';
  if (showQueueBottomCheckbox) showQueueBottomCheckbox.checked = cfg.showQueueBottom !== false;

  const localHostIpInput = document.getElementById('printerLocalHostIp');
  if (localHostIpInput) {
    localHostIpInput.value = cfg.localHostIp || localStorage.getItem('aristotle_local_host_ip') || '';
  }

  switchPrinterConfigTab('connection');
  updateLiveReceiptPreview();
  updatePrinterUIStatus();
  renderPrinterList();
  renderStorePrinterNetworkList(true);
  renderAutoPrintRoleHints();
  refreshActiveHostIdentity(true);

  if (modal) modal.classList.remove('hidden');
}

/**
 * Simpan saklar cetak otomatis seketika saat diubah di Tab 1 (Printer & Jaringan).
 */
export function toggleAutoPrintSetting(key, checked) {
  const validKeys = {
    autoPrint: ['Cetak struk otomatis diaktifkan.', 'Cetak struk otomatis dimatikan.'],
    autoPrintKitchen: ['Cetak tiket dapur otomatis diaktifkan.', 'Cetak tiket dapur otomatis dimatikan.'],
    autoKickDrawer: ['Buka laci otomatis diaktifkan.', 'Buka laci otomatis dimatikan.']
  };
  if (!Object.prototype.hasOwnProperty.call(validKeys, key)) return false;
  playClick('tap');
  const nextVal = Boolean(checked);
  savePrinterConfig({ [key]: nextVal });
  try { syncSavePrinterConfig(state.printerConfig); } catch (_) {}
  renderAutoPrintRoleHints();
  const [onMsg, offMsg] = validKeys[key];
  showToast(nextVal ? onMsg : offMsg, 'info', 2200);
  return true;
}

/**
 * Tampilkan peringatan 1 baris bila saklar otomatis ON tetapi tidak ada printer aktif dengan fungsi terkait.
 */
export function renderAutoPrintRoleHints() {
  const rules = [
    {
      key: 'autoPrint',
      inputId: 'printerAutoPrint',
      hintId: 'autoPrintReceiptHint',
      role: 'receipt',
      text: 'Fungsi Struk belum aktif di printer mana pun. Struk tidak akan tercetak.'
    },
    {
      key: 'autoPrintKitchen',
      inputId: 'printerAutoPrintKitchen',
      hintId: 'autoPrintKitchenHint',
      role: 'kitchen',
      text: 'Fungsi Dapur belum aktif di printer mana pun. Tiket dapur tidak akan tercetak.'
    },
    {
      key: 'autoKickDrawer',
      inputId: 'printerAutoKickDrawer',
      hintId: 'autoPrintDrawerHint',
      role: 'drawer',
      text: 'Fungsi Laci belum aktif di printer mana pun. Laci tidak akan terbuka.'
    }
  ];
  for (const r of rules) {
    const hintEl = document.getElementById(r.hintId);
    if (!hintEl) continue;
    const inputEl = document.getElementById(r.inputId);
    const isOn = inputEl
      ? Boolean(inputEl.checked)
      : (r.key === 'autoKickDrawer' ? state.printerConfig?.autoKickDrawer !== false : Boolean(state.printerConfig?.[r.key]));
    const ready = hasAnyPrintableTarget(r.role);
    if (isOn && !ready) {
      hintEl.textContent = r.text;
      hintEl.classList.remove('hidden');
    } else {
      hintEl.classList.add('hidden');
      hintEl.textContent = '';
    }
  }
}

/**
 * Tutup Modal Pengaturan Printer
 */
export function closePrinterConfigModal() {
  const modal = document.getElementById('printerConfigModal');
  if (modal) modal.classList.add('hidden');
}

let liveReceiptPreviewTimer = null;

/**
 * Perbarui teks pratinjau struk secara realtime di dalam modal (Smooth Debounced)
 */
export function updateLiveReceiptPreview(immediate = false) {
  if (liveReceiptPreviewTimer) {
    clearTimeout(liveReceiptPreviewTimer);
    liveReceiptPreviewTimer = null;
  }

  if (immediate) {
    _renderLiveReceiptPreviewInternal();
    return;
  }

  liveReceiptPreviewTimer = setTimeout(() => {
    _renderLiveReceiptPreviewInternal();
  }, 40);
}

function _renderLiveReceiptPreviewInternal() {
  const cfg = getEffectivePrinterConfig();

  const sampleTx = getSampleTxData();

  // 1. Update Realistic Paper Container Width & Badge
  const paperContainer = document.getElementById('liveReceiptPaper');
  const paperBadge = document.getElementById('previewPaperBadge');
  if (paperContainer) {
    if (cfg.paperWidth === '80mm') {
      paperContainer.className = 'w-full max-w-[340px] bg-white p-4 shadow-md rounded-xl border border-dashed border-stone-300 text-stone-900 font-sans text-xs leading-normal flex flex-col gap-1.5 transition-all';
      if (paperBadge) paperBadge.innerText = '80mm (Lebar)';
    } else {
      paperContainer.className = 'w-full max-w-[280px] bg-white p-3.5 shadow-md rounded-xl border border-dashed border-stone-300 text-stone-900 font-sans text-xs leading-normal flex flex-col gap-1.5 transition-all';
      if (paperBadge) paperBadge.innerText = '58mm (Standar)';
    }
  }

  // 2. Logo Toko
  const logoImg = document.getElementById('prevReceiptLogoImg');
  if (logoImg) {
    if (cfg.logoBase64 && cfg.showLogo) {
      logoImg.src = cfg.logoBase64;
      logoImg.classList.remove('hidden');
    } else {
      logoImg.src = '';
      logoImg.classList.add('hidden');
    }
  }

  // 3. Header Informasi Toko
  const storeNameEl = document.getElementById('prevReceiptStoreName');
  if (storeNameEl) {
    storeNameEl.innerText = (cfg.headerStoreName || state.storeProfile?.name || 'TOKO SAYA').toUpperCase();
  }

  const taglineEl = document.getElementById('prevReceiptTagline');
  if (taglineEl) {
    taglineEl.innerText = cfg.headerTagline || '';
    taglineEl.style.display = cfg.headerTagline ? 'block' : 'none';
  }

  const addressEl = document.getElementById('prevReceiptAddress');
  if (addressEl) {
    addressEl.innerText = cfg.headerAddress || state.storeProfile?.city || '';
    addressEl.style.display = (cfg.headerAddress || state.storeProfile?.city) ? 'block' : 'none';
  }

  const phoneEl = document.getElementById('prevReceiptPhone');
  if (phoneEl) {
    phoneEl.innerText = cfg.headerPhone ? 'Telp/WA: ' + cfg.headerPhone : '';
    phoneEl.style.display = cfg.headerPhone ? 'block' : 'none';
  }

  const cashierEl = document.getElementById('prevReceiptCashier');
  if (cashierEl) {
    cashierEl.innerText = cfg.cashierName || state.auth?.ownerName || 'Kasir';
  }

  const modalSectionSpacing = document.getElementById('printerSectionSpacingSelect')?.value;
  const sectionSpacing = modalSectionSpacing !== undefined ? Number(modalSectionSpacing) : (cfg.sectionSpacing !== undefined ? Number(cfg.sectionSpacing) : 1);
  const modalItemStyle = document.getElementById('printerItemPriceStyleSelect')?.value;
  const itemStyle = modalItemStyle || cfg.itemPriceStyle || 'compact';

  const livePaper = document.getElementById('liveReceiptPaper');
  if (livePaper) {
    livePaper.classList.remove('gap-1', 'gap-1.5', 'gap-2', 'gap-3', 'leading-tight', 'leading-normal', 'leading-relaxed');
    if (sectionSpacing === 0) {
      livePaper.classList.add('gap-1', 'leading-tight');
    } else if (sectionSpacing === 2) {
      livePaper.classList.add('gap-2', 'leading-relaxed');
    } else {
      livePaper.classList.add('gap-1.5', 'leading-normal');
    }
    applyReceiptDividerStyle(livePaper, cfg.dividerStyle || 'dashed');
  }

  // 4. Sample Item List (Mirip 100% #printArea)
  const itemListEl = document.getElementById('prevReceiptItemList');
  if (itemListEl && Array.isArray(sampleTx.items)) {
    itemListEl.innerHTML = sampleTx.items.map(it => {
      const priceStr = formatRp(it.subtotal || (it.qty * it.price)).replace('Rp ', '');
      const unitPriceStr = formatRp(it.price).replace('Rp ', '');
      const hasDetail = itemStyle === 'detailed' && it.qty > 1;

      return `
        <div class="py-0.5 flex flex-col text-[10.5px] leading-tight">
          <div class="flex justify-between items-start gap-1">
            <span class="font-bold text-stone-900 break-words flex-1 text-left">${it.qty}x ${escapeHtml(it.name)}</span>
            <span class="font-black text-stone-900 whitespace-nowrap text-right shrink-0">${priceStr}</span>
          </div>
          ${hasDetail ? `<div class="text-[9.5px] text-stone-500 pl-3">@ ${unitPriceStr}</div>` : ''}
        </div>
      `;
    }).join('');
  }

  // 5. Totals & Payment
  const subtotalEl = document.getElementById('prevReceiptSubtotal');
  if (subtotalEl) subtotalEl.innerText = formatRp(sampleTx.total);
  const totalEl = document.getElementById('prevReceiptTotal');
  if (totalEl) totalEl.innerText = formatRp(sampleTx.total);
  const cashEl = document.getElementById('prevReceiptCash');
  if (cashEl) cashEl.innerText = formatRp(sampleTx.cashGiven);
  const changeEl = document.getElementById('prevReceiptChange');
  if (changeEl) changeEl.innerText = formatRp(sampleTx.change);

  // 6. Footer Notes & Social
  const socialEl = document.getElementById('prevReceiptSocial');
  if (socialEl) {
    socialEl.innerText = cfg.footerSocial ? cfg.footerSocial : '';
    socialEl.style.display = cfg.footerSocial ? 'block' : 'none';
  }

  const footerNoteEl = document.getElementById('prevReceiptFooterNote');
  if (footerNoteEl) {
    footerNoteEl.innerText = cfg.footerNote || 'Terimakasih telah berkunjung.';
  }

  // 7. Bottom Queue Banner
  const queueBox = document.getElementById('prevReceiptQueueBottomBox');
  if (queueBox) {
    queueBox.style.display = cfg.showQueueBottom ? 'block' : 'none';
  }
}

/**
 * Simpan Formulir Pengaturan Printer
 */
export function savePrinterSettings(e) {
  if (e) e.preventDefault();
  playClick('pop');

  const paperWidth = document.getElementById('printerPaperWidth')?.value || '58mm';
  const printMethod = document.getElementById('printerMethodSelect')?.value || 'browser';
  const autoPrint = document.getElementById('printerAutoPrint')?.checked || false;
  const autoPrintKitchen = document.getElementById('printerAutoPrintKitchen')?.checked || false;
  const autoKickDrawer = document.getElementById('printerAutoKickDrawer')?.checked !== false;
  const drawerPulseMode = document.getElementById('printerDrawerPulseSelect')?.value || 'auto';
  const drawerLastTest = state.printerConfig?.drawerLastTest || null;
  const showLogo = document.getElementById('printerShowLogo')?.checked !== false;
  const logoBase64 = state.printerConfig?.logoBase64 || '';
  const headerStoreName = document.getElementById('printerStoreNameInput')?.value.trim() || '';
  const headerTagline = document.getElementById('printerTaglineInput')?.value.trim() || '';
  const headerAddress = document.getElementById('printerAddressInput')?.value.trim() || '';
  const headerPhone = document.getElementById('printerPhoneInput')?.value.trim() || '';
  const cashierName = document.getElementById('printerCashierInput')?.value.trim() || 'Kasir';
  const footerSocial = document.getElementById('printerSocialInput')?.value.trim() || '';
  const footerNote = document.getElementById('printerFooterNoteInput')?.value.trim() || 'Terimakasih telah berkunjung.';
  const showQueueBottom = document.getElementById('printerShowQueueBottom')?.checked !== false;
  const feedLines = Number(document.getElementById('printerFeedLinesSelect')?.value) || 1;
  const sectionSpacing = Number(document.getElementById('printerSectionSpacingSelect')?.value ?? 1);
  const dividerStyle = document.getElementById('printerDividerStyleSelect')?.value || 'dashed';
  const itemPriceStyle = document.getElementById('printerItemPriceStyleSelect')?.value || 'compact';

  const baseCfg = {
    paperWidth,
    printMethod,
    autoPrint,
    autoPrintKitchen,
    autoKickDrawer,
    drawerPulseMode,
    drawerLastTest,
    showLogo,
    logoBase64,
    cashierName,
    headerStoreName,
    headerTagline,
    headerAddress,
    headerPhone,
    footerSocial,
    footerNote,
    footerHelp: 'Powered by Aristotle POS',
    showQueueBottom,
    feedLines,
    sectionSpacing,
    dividerStyle,
    itemPriceStyle,
    localHostIp: document.getElementById('printerLocalHostIp')?.value.trim() || ''
  };
  if (baseCfg.localHostIp) {
    localStorage.setItem('aristotle_local_host_ip', baseCfg.localHostIp);
  } else {
    localStorage.removeItem('aristotle_local_host_ip');
  }

  savePrinterConfig(baseCfg);
  syncSavePrinterConfig(baseCfg);
  closePrinterConfigModal();
  showToast('Pengaturan printer & struk berhasil disimpan!', 'success');
}

/**
 * Handler input manual alamat IP Kasir Utama
 * Menyimpan seketika tanpa perlu submit tombol, dan menguji otomatis jika sudah 4 blok angka
 */
export function handleLocalHostIpInput(val) {
  const cleanIp = (val || '').trim();
  if (!state.printerConfig) state.printerConfig = {};
  state.printerConfig.localHostIp = cleanIp;
  if (cleanIp) {
    localStorage.setItem('aristotle_local_host_ip', cleanIp);
  } else {
    localStorage.removeItem('aristotle_local_host_ip');
  }

  // Jika format IP 4 oktet sudah lengkap (misal 192.168.1.5), uji otomatis seketika!
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(cleanIp)) {
    testLocalLanPing(true, cleanIp);
  }
}

// ==================== MULTI-DEVICE HEARTBEAT, PRESENCE & TOPOLOGY ====================
let hostHeartbeatTimer = null;
let hostAuthorityUnsub = null;
let hostPresenceUnsub = null;
let devicesPresenceUnsub = null;
let lastKnownHostAuthority = null;
let lastKnownHostPresence = null;
let lastKnownDevicesPresence = {};
let lastDevicePublishedSig = '';
let lastDevicePublishedAt = 0;

function isRecordFreshOnline(rec, now = getSyncedNowMs()) {
  const ts = extractTimestampMs(rec?.serverUpdatedAt, rec?.updatedAt);
  return Boolean(
    rec
    && rec.deviceId
    && !rec.releasedAt
    && ts
    && (now - ts < 90000)
  );
}

function getEffectiveHostRecord(now = getSyncedNowMs()) {
  if (isRecordFreshOnline(lastKnownHostAuthority, now)) return lastKnownHostAuthority;
  if (isRecordFreshOnline(lastKnownHostPresence, now)) return lastKnownHostPresence;
  return lastKnownHostAuthority || lastKnownHostPresence || null;
}

function getActiveOtherHostRecord(now = getSyncedNowMs()) {
  const rec = getEffectiveHostRecord(now);
  if (rec && rec.deviceId && rec.deviceId !== getDeviceId() && isRecordFreshOnline(rec, now)) {
    return rec;
  }
  return null;
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.storeId) {
      try {
        if (getDevicePrinterMode() === 'host') pulseHostPresence(true);
        pulseDevicePresence(true);
        renderMainPosPrinterStatusStrip();
      } catch (_) {}
    }
  });
}

export function startHostHeartbeatLoop() {
  stopHostHeartbeatLoop();
  if (!state.storeId) return;

  if (getDevicePrinterMode() === 'host') {
    pulseHostPresence(true);
  }
  pulseDevicePresence(true);

  hostHeartbeatTimer = setInterval(() => {
    if (!state.storeId) return;
    if (getDevicePrinterMode() === 'host') {
      pulseHostPresence(false);
    }
    pulseDevicePresence(false);
    renderMainPosPrinterStatusStrip();
  }, 25000);
}

export function stopHostHeartbeatLoop() {
  if (hostHeartbeatTimer) {
    clearInterval(hostHeartbeatTimer);
    hostHeartbeatTimer = null;
  }
}

let clockCalibratedListenerBound = false;

export function startDevicePresenceLifecycle() {
  if (!state.storeId) return;
  try { sanitizeLocalPrinterListForPlatform(); } catch (_) {}
  if (window.WindowsBridge) {
    try { ensureWindowsBridgePrinterSeeded(); } catch (_) {}
  }
  if (window.AndroidBridge) {
    try { ensureAndroidBridgePrinterSeeded(); } catch (_) {}
  }
  if (!clockCalibratedListenerBound && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    clockCalibratedListenerBound = true;
    window.addEventListener('aristotle-clock-calibrated', () => {
      try {
        invalidateLocalHardwareCache();
        updatePrinterUIStatus(true);
        renderMainPosPrinterStatusStrip();
        renderStorePrinterNetworkList(true);
        renderReceiptPrintTargetBar(true);
      } catch (_) {}
    });
  }
  startHostHeartbeatLoop();
  setupHostPresenceListener();
  setupRemotePrintHostListener();
  renderMainPosPrinterStatusStrip();
}

let lastPublishedSignature = '';
let lastPublishedTime = 0;

/**
 * Status hardware printer fisik milik PERANGKAT INI (terlepas dari peran host/sekunder).
 * Di-memoize 350ms agar tidak membanjiri bridge JNI Android/Windows dalam satu pass render.
 */
export function getLocalHardwarePrinterState(forceFresh = false) {
  const now = Date.now();
  if (!forceFresh && cachedLocalHwState && (now - cachedLocalHwAt < LOCAL_HW_CACHE_TTL_MS)) {
    return cachedLocalHwState;
  }
  const computed = computeLocalHardwarePrinterState();
  cachedLocalHwState = computed;
  cachedLocalHwAt = now;
  return computed;
}

function computeLocalHardwarePrinterState() {
  const list = getPrinterList();
  const activeReceipt = list.find(p => p && p.enabled && Array.isArray(p.roles) && p.roles.includes('receipt'))
    || list.find(p => p && p.enabled)
    || list[0];

  if (list.length > 0 && isLocalPrinterPaused()) {
    const first = list[0];
    return {
      status: 'paused',
      badgeText: 'Dijeda',
      isConnected: false,
      isPending: true,
      isError: false,
      isPaused: true,
      displayName: first?.name || 'Printer Lokal',
      hardwareName: first?.hardwareName && first.hardwareName !== first.name ? first.hardwareName : '',
      transportLabel: 'Dijeda • tetap terhubung ke jaringan printer toko',
      entryId: first?.id || null
    };
  }

  if (window.WindowsBridge) {
    let winReady = false;
    let winPrinter = '';
    try {
      winReady = typeof window.WindowsBridge.isPrinterReady === 'function' && Boolean(window.WindowsBridge.isPrinterReady());
      winPrinter = typeof window.WindowsBridge.getConnectedPrinterInfo === 'function'
        ? String(window.WindowsBridge.getConnectedPrinterInfo() || '').trim()
        : '';
    } catch (_) {}
    const matched = list.find(p => p && p.transport === 'winspool' && ((p.hardwareName && p.hardwareName === winPrinter) || p.address === `winspool:${winPrinter}`))
      || list.find(p => p && p.enabled && p.transport === 'winspool');
    const winInfo = findWindowsSpoolPrinterInfo(matched || winPrinter);
    const isWinOnline = winInfo ? (winInfo.isOnline === true) : winReady;
    const displayPrinter = matched?.name || winPrinter || '';
    const hwModel = (matched?.hardwareName && matched.hardwareName !== matched.name)
      ? matched.hardwareName
      : (matched?.name && winPrinter && matched.name !== winPrinter ? winPrinter : '');
    const portTag = winInfo?.portName ? `Port ${winInfo.portName}` : '';
    const queueTag = Number(winInfo?.queuedJobs || 0) > 0 ? `${winInfo.queuedJobs} antrean tertahan` : '';
    const bleLive = isWebBluetoothLive();
    const preferBle = state.printerConfig?.printMethod === 'bluetooth';

    if (bleLive && (preferBle || !(displayPrinter && winReady && isWinOnline))) {
      const rawBt = bluetoothDevice.name || 'Bluetooth BLE';
      const btMatched = list.find(p => p && p.transport === 'bluetooth' && (!bluetoothDevice.id || p.address === bluetoothDevice.id)) || activeReceipt;
      return {
        status: 'connected',
        badgeText: 'Terhubung',
        isConnected: true,
        isPending: false,
        isError: false,
        displayName: btMatched?.name || rawBt,
        hardwareName: rawBt && btMatched?.name !== rawBt ? rawBt : '',
        transportLabel: 'Bluetooth BLE',
        entryId: btMatched?.id || null
      };
    }

    if (displayPrinter && winReady && isWinOnline) {
      return {
        status: 'connected',
        badgeText: 'Terhubung',
        isConnected: true,
        isPending: false,
        isError: false,
        displayName: displayPrinter,
        hardwareName: hwModel,
        transportLabel: [portTag ? `USB Windows (${winInfo.portName})` : 'USB Windows (Langsung)', 'Online', queueTag].filter(Boolean).join(' • '),
        entryId: matched?.id || null
      };
    }
    if (displayPrinter) {
      return {
        status: 'error',
        badgeText: 'Terputus',
        isConnected: false,
        isPending: false,
        isError: true,
        displayName: displayPrinter,
        hardwareName: hwModel,
        transportLabel: [portTag, winInfo?.statusText || 'Kabel USB tercabut / printer mati', queueTag].filter(Boolean).join(' • '),
        entryId: matched?.id || null
      };
    }
  }

  if (window.AndroidBridge) {
    let btEnabled = true;
    let isUsbConn = false;
    let hasUsb = false;
    let isBtConn = false;
    let btMac = '';
    let usbName = '';
    let btPrinter = '';
    try {
      if (typeof window.AndroidBridge.isBluetoothEnabled === 'function') btEnabled = window.AndroidBridge.isBluetoothEnabled();
      if (typeof window.AndroidBridge.isUsbPrinterConnected === 'function') isUsbConn = window.AndroidBridge.isUsbPrinterConnected();
      if (typeof window.AndroidBridge.hasUsbPrinter === 'function') hasUsb = window.AndroidBridge.hasUsbPrinter();
      if (typeof window.AndroidBridge.isBluetoothPrinterConnected === 'function') {
        isBtConn = Boolean(window.AndroidBridge.isBluetoothPrinterConnected());
      } else if (typeof window.AndroidBridge.isPrinterReady === 'function') {
        isBtConn = Boolean(window.AndroidBridge.isPrinterReady()) && !isUsbConn;
      }
      if (typeof window.AndroidBridge.getConnectedBluetoothAddress === 'function') {
        btMac = String(window.AndroidBridge.getConnectedBluetoothAddress() || '').trim();
      }
      if (typeof window.AndroidBridge.getConnectedUsbPrinterName === 'function') usbName = String(window.AndroidBridge.getConnectedUsbPrinterName() || '').trim();
      if (typeof window.AndroidBridge.getConnectedPrinterInfo === 'function') btPrinter = String(window.AndroidBridge.getConnectedPrinterInfo() || '').trim();
    } catch (_) {}

    if (isUsbConn) {
      const matched = list.find(p => p && (p.transport === 'serial' || p.transport === 'webusb')) || activeReceipt;
      return {
        status: 'connected',
        badgeText: 'Terhubung',
        isConnected: true,
        isPending: false,
        isError: false,
        displayName: matched?.name || usbName || 'Printer USB OTG',
        hardwareName: usbName && matched?.name !== usbName ? usbName : '',
        transportLabel: 'USB OTG (Android)',
        entryId: matched?.id || null
      };
    }
    if (hasUsb) {
      return {
        status: 'pending',
        badgeText: 'Perlu Izin',
        isConnected: false,
        isPending: true,
        isError: false,
        displayName: usbName || 'Printer USB Terpasang',
        hardwareName: '',
        transportLabel: 'Perlu Izin USB OTG',
        entryId: activeReceipt?.id || null
      };
    }
    if (!btEnabled) {
      return {
        status: 'error',
        badgeText: 'Bluetooth Mati',
        isConnected: false,
        isPending: false,
        isError: true,
        displayName: 'Bluetooth HP Mati',
        hardwareName: '',
        transportLabel: 'Nyalakan Bluetooth HP',
        entryId: activeReceipt?.id || null
      };
    }
    const fallbackBtEntry = list.find(p => p && p.transport === 'bluetooth' && p.address);
    const btTargetAddr = btMac || state.printerConfig?.bluetoothAddress || fallbackBtEntry?.address || '';
    const btLabel = btPrinter || fallbackBtEntry?.name || '';
    if (btLabel) {
      const matched = list.find(p => p && p.transport === 'bluetooth' && (!btTargetAddr || String(p.address || '').toLowerCase() === btTargetAddr.toLowerCase())) || fallbackBtEntry || activeReceipt;
      const recentProbe = getRecentBtProbe(btTargetAddr || matched?.address || '');
      const hwDisplay = (matched?.hardwareName && matched.hardwareName !== matched.name)
        ? matched.hardwareName
        : (matched?.name && btPrinter && matched.name !== btPrinter ? btPrinter : '');
      if (isBtConn || recentProbe?.ok) {
        return {
          status: 'connected',
          badgeText: 'Terhubung',
          isConnected: true,
          isPending: false,
          isError: false,
          displayName: matched?.name || btLabel,
          hardwareName: hwDisplay,
          transportLabel: 'Bluetooth Android • Aktif',
          entryId: matched?.id || null
        };
      }
      if (recentProbe && !recentProbe.ok) {
        return {
          status: 'error',
          badgeText: 'Tidak Terjangkau',
          isConnected: false,
          isPending: false,
          isError: true,
          displayName: matched?.name || btLabel,
          hardwareName: hwDisplay,
          transportLabel: recentProbe.reason || 'Bluetooth tidak merespons • nyalakan printer & dekatkan HP',
          entryId: matched?.id || null
        };
      }
      return {
        status: 'pending',
        badgeText: 'Standby',
        isConnected: false,
        isPending: true,
        isError: false,
        displayName: matched?.name || btLabel,
        hardwareName: hwDisplay,
        transportLabel: 'Bluetooth dipasangkan • nyalakan printer atau ketuk Cek',
        entryId: matched?.id || null
      };
    }
  }

  if (isWebUsbLive()) {
    const rawName = usbDevice.productName || 'WebUSB Printer';
    const matched = list.find(p => p && p.transport === 'webusb') || activeReceipt;
    return {
      status: 'connected',
      badgeText: 'Terhubung',
      isConnected: true,
      isPending: false,
      isError: false,
      displayName: matched?.name || rawName,
      hardwareName: rawName && matched?.name !== rawName ? rawName : '',
      transportLabel: 'WebUSB Langsung',
      entryId: matched?.id || null
    };
  }
  if (isSerialLive()) {
    const matched = list.find(p => p && p.transport === 'serial') || activeReceipt;
    return {
      status: 'connected',
      badgeText: 'Terhubung',
      isConnected: true,
      isPending: false,
      isError: false,
      displayName: matched?.name || 'USB Serial (COM)',
      hardwareName: matched?.hardwareName && matched.hardwareName !== matched.name ? matched.hardwareName : '',
      transportLabel: 'USB Port COM (Langsung)',
      entryId: matched?.id || null
    };
  }
  if (isWebBluetoothLive()) {
    const rawBt = bluetoothDevice.name || 'Bluetooth BLE';
    const matched = list.find(p => p && p.transport === 'bluetooth' && (!bluetoothDevice.id || p.address === bluetoothDevice.id)) || activeReceipt;
    return {
      status: 'connected',
      badgeText: 'Terhubung',
      isConnected: true,
      isPending: false,
      isError: false,
      displayName: matched?.name || rawBt,
      hardwareName: rawBt && matched?.name !== rawBt ? rawBt : '',
      transportLabel: 'Bluetooth BLE',
      entryId: matched?.id || null
    };
  }

  if (isMobileBrowser() && !window.AndroidBridge && state.printerConfig?.printMethod === 'rawbt') {
    const rawbtEntry = list.find(p => p && p.enabled && p.transport === 'rawbt');
    return {
      status: 'pending',
      badgeText: 'Mode RawBT',
      isConnected: false,
      isPending: true,
      isError: false,
      displayName: rawbtEntry?.name || 'Printer RawBT',
      hardwareName: rawbtEntry?.hardwareName && rawbtEntry.hardwareName !== rawbtEntry?.name ? rawbtEntry.hardwareName : '',
      transportLabel: 'Mode RawBT (status printer dicek di aplikasi RawBT)',
      entryId: rawbtEntry?.id || activeReceipt?.id || null
    };
  }

  const winDriverEntry = list.find(p => p && p.enabled && p.transport === 'browser');
  if (winDriverEntry) {
    return {
      status: 'pending',
      badgeText: 'Mode Dialog',
      isConnected: false,
      isPending: true,
      isError: false,
      displayName: winDriverEntry.name || 'Driver Windows (USB)',
      hardwareName: winDriverEntry.hardwareName && winDriverEntry.hardwareName !== winDriverEntry.name ? winDriverEntry.hardwareName : '',
      transportLabel: 'Mode Dialog Windows (status kabel tidak bisa dibaca browser)',
      entryId: winDriverEntry.id
    };
  }

  if (activeReceipt) {
    return {
      status: 'pending',
      badgeText: 'Terputus',
      isConnected: false,
      isPending: true,
      isError: false,
      displayName: activeReceipt.name || 'Printer Tersimpan',
      hardwareName: activeReceipt.hardwareName && activeReceipt.hardwareName !== activeReceipt.name ? activeReceipt.hardwareName : '',
      transportLabel: 'Belum tersambung sesi ini (Ketuk Sambung)',
      entryId: activeReceipt.id
    };
  }

  return {
    status: 'disconnected',
    badgeText: 'Belum Terhubung',
    isConnected: false,
    isPending: false,
    isError: false,
    displayName: 'Belum ada printer',
    hardwareName: '',
    transportLabel: 'Tambahkan printer USB atau Bluetooth',
    entryId: null
  };
}

export function getLivePrinterState() {
  const role = getDevicePrinterMode();
  const localHw = getLocalHardwarePrinterState();
  if (role === 'pelayan') {
    const topo = getStorePrinterTopology();
    if (localHw.isConnected && !localHw.isPaused) {
      return {
        ...localHw,
        transportLabel: `${localHw.transportLabel} • Sekunder`
      };
    }
    const primaryOnline = Boolean(topo.primary && topo.primary.online);
    return {
      status: primaryOnline ? 'remote' : (localHw.isPaused ? 'paused' : 'remote_offline'),
      badgeText: primaryOnline ? 'Via Utama' : (localHw.isPaused ? 'Lokal Jeda' : 'Menunggu'),
      isConnected: primaryOnline,
      isPending: !primaryOnline && localHw.isPaused,
      isError: !primaryOnline && !localHw.isPaused,
      isPaused: localHw.isPaused || false,
      displayName: primaryOnline
        ? (topo.primary.printerName || topo.primary.deviceName || 'Kasir Utama')
        : (localHw.isPaused ? `${localHw.displayName} (Jeda)` : 'Menunggu Kasir Utama'),
      hardwareName: primaryOnline ? (topo.primary.printerTransport || '') : (localHw.hardwareName || ''),
      transportLabel: primaryOnline
        ? `Printer Utama • ${topo.primary.appShortLabel || 'Kasir Utama'}`
        : (localHw.isPaused ? 'Dijeda • tetap terhubung ke toko' : 'Kasir Sekunder'),
      entryId: localHw.entryId || null
    };
  }
  return localHw;
}

export function syncLivePrinterStatusUI() {
  const topo = getStorePrinterTopology();
  const live = getLocalHardwarePrinterState();
  const isOk = live.isConnected;
  const isWarn = live.isPending;
  const isErr = live.isError;

  // 1. Pill status live di Header Desktop / Tablet (tampilkan ringkas Utama + Sekunder)
  const deskBtn = document.getElementById('desktopLivePrinterBtn');
  const deskDot = document.getElementById('desktopLivePrinterDot');
  const deskIcon = document.getElementById('desktopLivePrinterIcon');
  const deskText = document.getElementById('desktopLivePrinterText');
  const primary = topo.primary;
  const primaryReady = Boolean(primary && primary.online && primary.canPrint);
  const activeSec = topo.activeSecondaries || [];
  const secCount = activeSec.length;
  const anyReady = primaryReady || secCount > 0;
  const anyPaused = Boolean((primary && primary.printerPaused) || (topo.secondaries || []).some(s => s.printerPaused));

  if (deskBtn && deskDot && deskIcon && deskText) {
    const clsBase = 'flex items-center gap-1.5 px-3 py-1.5 rounded-2xl border text-xs font-bold shadow-2xs transition active:scale-95 cursor-pointer min-w-0 max-w-[200px] lg:max-w-[240px] ';
    deskBtn.className = anyReady
      ? clsBase + 'bg-emerald-50 hover:bg-emerald-100 border-emerald-200/90 text-emerald-950'
      : (anyPaused
        ? clsBase + 'bg-amber-50 hover:bg-amber-100 border-amber-200/90 text-amber-950'
        : clsBase + 'bg-stone-100 hover:bg-stone-200/80 border-stone-200/90 text-stone-700');
    deskDot.className = anyReady
      ? 'w-2 h-2 rounded-full bg-emerald-500 shrink-0'
      : (anyPaused ? 'w-2 h-2 rounded-full bg-amber-500 shrink-0' : 'w-2 h-2 rounded-full bg-stone-400 shrink-0');
    deskIcon.textContent = primary?.printerTransport?.includes('USB') ? 'usb' : (anyReady ? 'print' : 'print_disabled');
    deskIcon.className = anyReady
      ? 'material-symbols-rounded text-sm text-emerald-700 shrink-0'
      : (anyPaused ? 'material-symbols-rounded text-sm text-amber-700 shrink-0' : 'material-symbols-rounded text-sm text-stone-500 shrink-0');

    let shortPill = 'Printer Standby';
    if (primaryReady && secCount > 0) {
      shortPill = `${primary.shortName} (+${secCount})`;
    } else if (primaryReady) {
      shortPill = primary.shortName;
    } else if (secCount > 0) {
      shortPill = `${activeSec[0].shortName}${secCount > 1 ? ` (+${secCount - 1})` : ''}`;
    } else if (anyPaused) {
      shortPill = 'Printer Dijeda';
    }
    deskText.textContent = shortPill;
    const tipLines = [
      `Peran perangkat ini: ${topo.myRole === 'host' ? 'Kasir Utama' : 'Kasir Sekunder'}`,
      primary ? `Printer Utama: ${primary.printerName || primary.deviceName} (${primary.statusLabel})` : 'Printer Utama: Belum aktif',
      secCount > 0 ? `Printer Sekunder: ${activeSec.map(s => `${s.printerName || s.deviceName} (${s.statusLabel})`).join(', ')}` : 'Printer Sekunder: Tidak ada aktif'
    ];
    deskBtn.setAttribute('data-tooltip', tipLines.join(' | '));
  }

  // Tooltip Rail Desktop & Header Mobile
  const tipFull = `${live.displayName} (${live.transportLabel})`;
  const mobileBtn = document.getElementById('mobileHeaderPrinterBtn');
  const railBtn = document.getElementById('railPrinterBtn');
  const mobileDot = document.getElementById('mobileHeaderPrinterDot');
  const railDot = document.getElementById('railPrinterDot');
  const dotClr = anyReady ? 'bg-emerald-500' : (anyPaused ? 'bg-amber-500' : 'bg-rose-400');
  if (mobileDot) mobileDot.className = `absolute top-1.5 right-1.5 w-2 h-2 rounded-full border border-white ${dotClr}`;
  if (railDot) railDot.className = `pointer-events-none absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border border-white z-10 ${dotClr}`;
  if (mobileBtn) mobileBtn.setAttribute('data-tooltip', tipFull);
  if (railBtn) railBtn.setAttribute('data-tooltip', tipFull);

  // 2. Kartu Status Live di Modal Pengaturan Printer (#livePrinterStatusCard)
  const card = document.getElementById('livePrinterStatusCard');
  const dot = document.getElementById('livePrinterStatusDot');
  const badge = document.getElementById('livePrinterStateBadge');
  const iconBox = document.getElementById('livePrinterIconBox');
  const iconEl = document.getElementById('livePrinterIcon');
  const nameEl = document.getElementById('livePrinterActiveName');
  const metaEl = document.getElementById('livePrinterActiveMeta');
  const renameBtn = document.getElementById('livePrinterRenameBtn');
  const actionBtn = document.getElementById('livePrinterQuickActionBtn');
  const actionIcon = document.getElementById('livePrinterQuickActionIcon');
  const actionText = document.getElementById('livePrinterQuickActionText');

  if (!card || !nameEl || !metaEl) return live;

  card.className = isOk
    ? 'bg-emerald-50/75 border border-emerald-200 rounded-2xl p-3 flex flex-col gap-2 shadow-2xs'
    : (isWarn
      ? 'bg-amber-50/75 border border-amber-200 rounded-2xl p-3 flex flex-col gap-2 shadow-2xs'
      : (isErr
        ? 'bg-rose-50/75 border border-rose-200 rounded-2xl p-3 flex flex-col gap-2 shadow-2xs'
        : 'bg-stone-50 border border-stone-200 rounded-2xl p-3 flex flex-col gap-2 shadow-2xs'));
  if (dot) {
    dot.className = isOk
      ? 'w-2.5 h-2.5 rounded-full bg-emerald-500 shrink-0'
      : (isWarn ? 'w-2.5 h-2.5 rounded-full bg-amber-500 shrink-0' : (isErr ? 'w-2.5 h-2.5 rounded-full bg-rose-500 shrink-0' : 'w-2.5 h-2.5 rounded-full bg-stone-400 shrink-0'));
  }
  if (badge) {
    badge.textContent = live.badgeText || (isOk ? 'Terhubung' : (isWarn ? 'Perlu Sambung' : (isErr ? 'Terputus' : 'Belum Terhubung')));
    badge.className = isOk
      ? 'px-2 py-0.5 rounded-full bg-emerald-200/80 text-emerald-950 text-[10px] font-black shrink-0'
      : (isWarn ? 'px-2 py-0.5 rounded-full bg-amber-200 text-amber-950 text-[10px] font-black shrink-0' : (isErr ? 'px-2 py-0.5 rounded-full bg-rose-200 text-rose-950 text-[10px] font-black shrink-0' : 'px-2 py-0.5 rounded-full bg-stone-200 text-stone-700 text-[10px] font-black shrink-0'));
  }
  if (iconBox && iconEl) {
    iconBox.className = isOk
      ? 'w-9 h-9 rounded-xl bg-emerald-600 text-white flex items-center justify-center shrink-0'
      : (isWarn ? 'w-9 h-9 rounded-xl bg-amber-500 text-white flex items-center justify-center shrink-0' : (isErr ? 'w-9 h-9 rounded-xl bg-rose-600 text-white flex items-center justify-center shrink-0' : 'w-9 h-9 rounded-xl bg-stone-200 text-stone-600 flex items-center justify-center shrink-0'));
    iconEl.textContent = live.transportLabel.includes('Bluetooth') ? 'bluetooth_connected' : (live.transportLabel.includes('USB') || live.transportLabel.includes('WebUSB') ? 'usb' : 'print');
  }
  nameEl.textContent = (live.displayName && live.status !== 'disconnected') ? live.displayName : 'Belum ada printer tersambung';
  metaEl.textContent = [live.hardwareName ? `Model ${live.hardwareName}` : '', live.transportLabel].filter(Boolean).join(' • ');

  if (renameBtn) {
    const canRename = Boolean(live.entryId || getPrinterList().length > 0);
    renameBtn.classList.toggle('hidden', !canRename);
    renameBtn.classList.toggle('flex', canRename);
  }
  if (actionBtn && actionText && !isRecheckingLivePrinter) {
    actionBtn.disabled = false;
    if (isOk) {
      if (actionIcon) actionIcon.textContent = 'print';
      actionText.textContent = 'Tes Struk';
      actionBtn.className = 'px-2.5 py-1.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-[11px] font-bold flex items-center gap-1 transition active:scale-95 cursor-pointer';
      actionBtn.onclick = () => testPrintReceipt();
    } else if (isErr || (isWarn && window.WindowsBridge)) {
      if (actionIcon) actionIcon.textContent = 'refresh';
      actionText.textContent = 'Cek Ulang';
      actionBtn.className = isErr
        ? 'px-2.5 py-1.5 rounded-xl bg-rose-700 hover:bg-rose-800 text-white text-[11px] font-bold flex items-center gap-1 transition active:scale-95 cursor-pointer'
        : 'px-2.5 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-bold flex items-center gap-1 transition active:scale-95 cursor-pointer';
      actionBtn.onclick = () => recheckLivePrinterStatus();
    } else {
      if (actionIcon) actionIcon.textContent = 'add_circle';
      actionText.textContent = 'Sambung';
      actionBtn.className = 'px-2.5 py-1.5 rounded-xl bg-stone-800 hover:bg-stone-900 text-white text-[11px] font-bold flex items-center gap-1 transition active:scale-95 cursor-pointer';
      actionBtn.onclick = () => openAddPrinterPicker();
    }
  }
  return live;
}

async function executeDirectLocalHardwareProbe() {
  const transport = getLocalHardwareTransportLabel();
  if (isLocalPrinterPaused()) {
    const first = getPrinterList()[0];
    return {
      ok: false,
      paused: true,
      printerName: first?.name || 'Printer Lokal',
      transport,
      detail: 'Printer lokal sedang dijeda'
    };
  }
  if (window.WindowsBridge) {
    await waitForWindowsStateRefresh(1500);
    invalidateLocalHardwareCache();
    const hw = getLocalHardwarePrinterState(true);
    const ok = Boolean(hw.isConnected);
    try {
      pulseDevicePresence(true);
      if (getDevicePrinterMode() === 'host') pulseHostPresence(true);
    } catch (_) {}
    return {
      ok,
      printerName: hw.displayName || 'Printer Windows',
      transport: hw.transportLabel || transport,
      detail: ok ? 'Terhubung & siap cetak' : (hw.transportLabel || 'Printer USB offline')
    };
  }
  if (window.AndroidBridge) {
    ensureAndroidBridgePrinterSeeded();
    const isUsbConn = typeof window.AndroidBridge.isUsbPrinterConnected === 'function' && window.AndroidBridge.isUsbPrinterConnected();
    if (isUsbConn) {
      invalidateLocalHardwareCache();
      const hw = getLocalHardwarePrinterState(true);
      try {
        pulseDevicePresence(true);
        if (getDevicePrinterMode() === 'host') pulseHostPresence(true);
      } catch (_) {}
      return { ok: true, printerName: hw.displayName || 'USB OTG', transport: 'USB OTG', detail: 'Terhubung & siap cetak' };
    }
    const btEntry = getPrinterList().find(p => p && p.enabled && p.transport === 'bluetooth' && p.address);
    const addr = btEntry?.address || state.printerConfig?.bluetoothAddress || (typeof window.AndroidBridge.getPreferredPrinter === 'function' ? window.AndroidBridge.getPreferredPrinter() : '');
    if (addr) {
      const probeRes = await probeAddressWithDetail(addr);
      const ok = probeRes.ok;
      const reason = probeRes.reason || '';
      recordBtProbeOutcome(addr, ok === true, reason);
      if (ok === true && typeof window.AndroidBridge.setPreferredPrinter === 'function') {
        try { window.AndroidBridge.setPreferredPrinter(addr); } catch (_) {}
      }
      invalidateLocalHardwareCache();
      const hw = getLocalHardwarePrinterState(true);
      try {
        pulseDevicePresence(true);
        if (getDevicePrinterMode() === 'host') pulseHostPresence(true);
      } catch (_) {}
      return {
        ok: ok === true,
        printerName: btEntry?.name || hw.displayName || 'Printer Bluetooth',
        transport: 'Bluetooth',
        detail: ok === true ? 'Terhubung & siap cetak' : (reason || 'Bluetooth tidak merespons (cek daya/jarak printer)')
      };
    }
    invalidateLocalHardwareCache();
    const hw = getLocalHardwarePrinterState(true);
    return {
      ok: Boolean(hw.isConnected),
      printerName: hw.displayName || 'Belum ada printer',
      transport,
      detail: hw.isConnected ? 'Terhubung & siap cetak' : (hw.transportLabel || 'Belum ada printer dipasangkan')
    };
  }
  await verifyLiveBrowserTransports();
  if (!isHardwarePrinterLive()) {
    await autoReconnectWebUsb().catch(() => false);
    if (!isHardwarePrinterLive()) await autoReconnectSerial().catch(() => false);
    if (!isHardwarePrinterLive()) await autoReconnectBluetooth().catch(() => false);
  }
  invalidateLocalHardwareCache();
  const hw = getLocalHardwarePrinterState(true);
  try {
    pulseDevicePresence(true);
    if (getDevicePrinterMode() === 'host') pulseHostPresence(true);
  } catch (_) {}
  return {
    ok: Boolean(hw.isConnected),
    printerName: hw.displayName || 'Browser',
    transport: hw.transportLabel || transport,
    detail: hw.isConnected ? 'Terhubung & siap cetak' : (hw.transportLabel || 'Belum terhubung di sesi browser ini')
  };
}

export async function recheckLivePrinterStatus() {
  if (isRecheckingLivePrinter) return;
  playClick('tap');
  isRecheckingLivePrinter = true;

  const actionBtn = document.getElementById('livePrinterQuickActionBtn');
  const actionIcon = document.getElementById('livePrinterQuickActionIcon');
  const actionText = document.getElementById('livePrinterQuickActionText');
  if (actionBtn) actionBtn.disabled = true;
  if (actionIcon) actionIcon.textContent = 'sync';
  if (actionIcon) actionIcon.classList.add('animate-spin');
  if (actionText) actionText.textContent = 'Mengecek...';

  try {
    if (window.WindowsBridge) {
      await waitForWindowsStateRefresh(1500);
    } else if (window.AndroidBridge) {
      ensureAndroidBridgePrinterSeeded();
      if (typeof window.AndroidBridge.hasUsbPrinter === 'function'
        && window.AndroidBridge.hasUsbPrinter()
        && !(typeof window.AndroidBridge.isUsbPrinterConnected === 'function' && window.AndroidBridge.isUsbPrinterConnected())) {
        try { window.AndroidBridge.connectUsbPrinter?.(); } catch (_) {}
      }
      const btEntry = getPrinterList().find(p => p && p.enabled && p.transport === 'bluetooth' && p.address);
      const btAddr = btEntry?.address || state.printerConfig?.bluetoothAddress || '';
      if (btAddr) {
        const probeRes = await probeAddressWithDetail(btAddr);
        const ok = probeRes.ok;
        recordBtProbeOutcome(btAddr, ok === true, probeRes.reason || '');
        if (ok === true && typeof window.AndroidBridge.setPreferredPrinter === 'function') {
          try { window.AndroidBridge.setPreferredPrinter(btAddr); } catch (_) {}
        }
      }
      await new Promise(r => setTimeout(r, 150));
    } else {
      await verifyLiveBrowserTransports();
      if (!isLocalPrinterReady()) {
        await autoReconnectWebUsb().catch(() => false);
        if (!isLocalPrinterReady()) await autoReconnectSerial().catch(() => false);
        if (!isLocalPrinterReady()) await autoReconnectBluetooth().catch(() => false);
      }
    }
    if (navigator.onLine && state.storeId) {
      refreshActiveHostIdentity(true).catch(() => {});
    }
  } finally {
    isRecheckingLivePrinter = false;
    if (actionIcon) actionIcon.classList.remove('animate-spin');
    if (actionBtn) actionBtn.disabled = false;
  }

  invalidateLocalHardwareCache();
  updatePrinterUIStatus(true);
  renderPrinterList(true);
  try { pulseDevicePresence(true); } catch (_) {}
  const live = getLocalHardwarePrinterState(true);
  if (live.isConnected) {
    showToast(`Printer terhubung: ${live.displayName} (${live.transportLabel})`, 'success', 3500);
  } else if (live.isError) {
    showToast(`${live.displayName}: ${live.transportLabel}`, 'error', 4500);
  } else if (live.isPending) {
    showToast(`${live.displayName}: ${live.transportLabel}`, 'warning', 4000);
  } else {
    showToast('Belum ada printer terdeteksi. Pastikan printer menyala & terhubung USB atau Bluetooth.', 'warning', 4000);
  }
  return live;
}

function getResolvedHostIpAndPrinter(localHwOverride = null) {
  let hostIp = '';
  if (window.AndroidBridge && typeof window.AndroidBridge.getLocalIpAddress === 'function') {
    try {
      const ip = window.AndroidBridge.getLocalIpAddress();
      if (ip && ip !== '127.0.0.1') hostIp = ip;
    } catch (_) {}
  }

  // KRITIS: Selalu baca hardware lokal (BUKAN getLivePrinterState) agar tidak rekursif
  // dengan getStorePrinterTopology() pada mode Kasir Sekunder!
  const live = localHwOverride || getLocalHardwarePrinterState();
  let printerName = (live && live.displayName && live.status !== 'disconnected' && !live.isError)
    ? (live.hardwareName ? `${live.displayName} (${live.hardwareName})` : live.displayName)
    : '';
  if (!printerName) {
    const activeReceipt = getPrintersByRole('receipt')[0];
    if (activeReceipt?.name) printerName = activeReceipt.name;
  }
  if (!printerName && getDevicePrinterMode() === 'host') {
    printerName = isLocalPrinterReady() ? 'Printer Siap' : 'Kasir Utama Standby';
  }
  return { hostIp, printerName };
}

function formatHostVersion(ver) {
  const clean = String(ver || '').trim();
  if (!clean) return '';
  return clean.startsWith('v') ? clean : `v${clean}`;
}

function formatRelativePresenceTime(ts) {
  const num = Number(ts || 0);
  if (!num) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - num) / 1000));
  if (diffSec < 45) return 'baru saja';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} mnt lalu`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} jam lalu`;
  return formatDateShort(new Date(num));
}

export function getCurrentDeviceIdentitySnapshot() {
  const env = getRuntimeEnvironment();
  const localHw = getLocalHardwarePrinterState();
  const { hostIp, printerName } = getResolvedHostIpAndPrinter(localHw);
  const isCashier = state.userRole === 'cashier';
  const ownerNick = (state.auth?.ownerName && state.auth.ownerName !== 'Pemilik Toko')
    ? state.auth.ownerName
    : (state.currentUser?.displayName || '');
  const rawCashierName = String(state.activeCashier?.name || '').trim();
  const operatorName = isCashier
    ? (rawCashierName && rawCashierName.toLowerCase() !== 'kasir' ? `Kasir: ${rawCashierName}` : 'Kasir Umum')
    : (ownerNick ? `Owner (${ownerNick})` : 'Owner (Pemilik Toko)');
  const shiftCashier = (state.activeShift && state.activeShift.status === 'open' && state.activeShift.cashierName)
    ? String(state.activeShift.cashierName).trim()
    : '';

  return {
    deviceId: getDeviceId(),
    deviceName: getDeviceName(),
    roleMode: getDevicePrinterMode(),
    operatorRole: isCashier ? 'cashier' : 'owner',
    operatorName,
    shiftCashier,
    googleEmail: state.currentUser?.email || '',
    appPlatform: env.platform,
    appLabel: env.appFullLabel || env.label,
    appShortLabel: env.appShortLabel || env.label,
    appVersion: env.appVersion ? env.appVersion.replace(/^v/, '') : '',
    osBrowser: env.osBrowser || '',
    printerName,
    printerHardware: localHw.hardwareName || '',
    printerTransport: getLocalHardwareTransportLabel(),
    hasLocalPrinter: hasLocalPrinterConfigured(),
    localPrinterEnabled: hasLocalPrinterConfigured() && !isLocalPrinterPaused(),
    localPrinterReady: isLocalPrinterReady(),
    localPrinterStatus: localHw.status || 'disconnected',
    localPrinterDetail: localHw.transportLabel || '',
    printerPaused: isLocalPrinterPaused(),
    localPrinterRoles: Array.from(new Set(getPrinterList().filter(p => p && p.enabled).flatMap(p => Array.isArray(p.roles) ? p.roles : []))),
    ip: hostIp,
    isReady: isLocalPrinterReady(),
    claimedAt: localHostClaimedAt || 0,
    updatedAt: getSyncedNowMs()
  };
}

const HOST_PLATFORM_BADGE_MAP = {
  'windows-app': { label: 'Windows (.exe / .msi)', cls: 'bg-emerald-100 text-emerald-900', icon: 'desktop_windows' },
  'android-app': { label: 'Android (APK)', cls: 'bg-emerald-100 text-emerald-900', icon: 'android' },
  'pwa-mobile': { label: 'PWA HP', cls: 'bg-sky-100 text-sky-900', icon: 'install_mobile' },
  'web-mobile': { label: 'Browser HP', cls: 'bg-amber-100 text-amber-900', icon: 'smartphone' },
  'pwa-desktop': { label: 'PWA PC', cls: 'bg-sky-100 text-sky-900', icon: 'install_desktop' },
  'web-desktop': { label: 'Browser PC', cls: 'bg-stone-100 text-stone-800', icon: 'language' }
};

export function renderActiveHostIdentityUI(cloudData = getEffectiveHostRecord()) {
  const local = getCurrentDeviceIdentitySnapshot();
  const now = getSyncedNowMs();
  const hasCloud = Boolean(cloudData && typeof cloudData === 'object' && (cloudData.serverUpdatedAt || cloudData.updatedAt || cloudData.operatorName || cloudData.appPlatform || cloudData.printerName));
  const cloudUpdatedAt = hasCloud ? extractTimestampMs(cloudData.serverUpdatedAt, cloudData.updatedAt) : 0;
  const cloudIsOnline = Boolean(hasCloud && cloudUpdatedAt && (now - cloudUpdatedAt < 90000));
  const cloudIsThisDevice = Boolean(hasCloud && cloudData.deviceId && cloudData.deviceId === local.deviceId);

  // 1. Update Cloud Modal ("Status Login & Aplikasi Kasir")
  const localModeBadge = document.getElementById('cloudLocalModeBadge');
  const localUserText = document.getElementById('cloudLocalUserText');
  const localAppText = document.getElementById('cloudLocalAppText');
  const hostStatusBadge = document.getElementById('cloudMainHostStatusBadge');
  const hostUserText = document.getElementById('cloudMainHostUserText');
  const hostAppText = document.getElementById('cloudMainHostAppText');

  if (localModeBadge) {
    localModeBadge.textContent = local.roleMode === 'host' ? 'Kasir Utama' : 'Kasir Sekunder';
    localModeBadge.className = local.roleMode === 'host'
      ? 'px-1.5 py-px rounded bg-emerald-100 text-emerald-900 text-[9.5px] font-black shrink-0'
      : 'px-1.5 py-px rounded bg-stone-200 text-stone-800 text-[9.5px] font-black shrink-0';
  }
  if (localUserText) {
    localUserText.textContent = local.shiftCashier ? `${local.operatorName} • Shift ${local.shiftCashier}` : local.operatorName;
  }
  if (localAppText) {
    const localVer = formatHostVersion(local.appVersion);
    localAppText.textContent = [local.appShortLabel, localVer, local.osBrowser].filter(Boolean).join(' • ');
  }

  // Pilih sumber "Kasir Utama Toko" yang paling akurat untuk ringkasan cloud modal
  const useCloudRecord = Boolean(hasCloud && (!cloudIsThisDevice || local.roleMode !== 'host'));
  if (hostStatusBadge && hostUserText && hostAppText) {
    if (useCloudRecord && cloudIsOnline) {
      const ver = formatHostVersion(cloudData.appVersion);
      hostStatusBadge.textContent = 'Aktif';
      hostStatusBadge.className = 'px-1.5 py-px rounded bg-emerald-100 text-emerald-900 text-[9.5px] font-black shrink-0';
      hostUserText.textContent = cloudData.operatorName || cloudData.model || 'Kasir Utama';
      hostAppText.textContent = [cloudData.appShortLabel || cloudData.appLabel || cloudData.deviceName || 'Aplikasi POS', ver, cloudData.printerName].filter(Boolean).join(' • ');
    } else if (local.roleMode === 'host') {
      const ver = formatHostVersion(local.appVersion);
      hostStatusBadge.textContent = cloudIsOnline ? 'Aktif (Ini)' : 'Perangkat Ini';
      hostStatusBadge.className = 'px-1.5 py-px rounded bg-emerald-100 text-emerald-900 text-[9.5px] font-black shrink-0';
      hostUserText.textContent = local.operatorName;
      hostAppText.textContent = [local.appShortLabel, ver, local.printerName].filter(Boolean).join(' • ');
    } else if (hasCloud) {
      const ver = formatHostVersion(cloudData.appVersion);
      const rel = formatRelativePresenceTime(cloudUpdatedAt);
      hostStatusBadge.textContent = 'Offline';
      hostStatusBadge.className = 'px-1.5 py-px rounded bg-rose-100 text-rose-800 text-[9.5px] font-black shrink-0';
      hostUserText.textContent = cloudData.operatorName || cloudData.model || 'Kasir Utama';
      hostAppText.textContent = [cloudData.appShortLabel || cloudData.appLabel || 'Aplikasi POS', ver, rel ? `terakhir ${rel}` : ''].filter(Boolean).join(' • ');
    } else {
      hostStatusBadge.textContent = 'Belum Ada';
      hostStatusBadge.className = 'px-1.5 py-px rounded bg-stone-100 text-stone-600 text-[9.5px] font-black shrink-0';
      hostUserText.textContent = 'Belum ada Kasir Utama aktif';
      hostAppText.textContent = state.storeId ? 'Aktifkan Kasir Utama di perangkat printer' : 'Masuk toko untuk melihat status';
    }
  }

  // 2. Update compact Identity Chip di header #printerConfigModal (dekat tombol X)
  const chipEl = document.getElementById('printerHeaderIdentityChip');
  const chipDot = document.getElementById('printerHeaderIdentityDot');
  const chipIcon = document.getElementById('printerHeaderIdentityIcon');
  const chipText = document.getElementById('printerHeaderIdentityText');
  if (chipEl && chipText) {
    const roleShort = local.roleMode === 'host' ? 'Utama' : 'Sekunder';
    const platShort = local.appPlatform === 'windows-app'
      ? 'Windows'
      : (local.appPlatform === 'android-app'
        ? 'Android'
        : (local.appShortLabel || 'POS'));
    const localVer = formatHostVersion(local.appVersion);
    chipText.textContent = `${roleShort} • ${platShort}`;
    if (chipDot) {
      chipDot.className = local.roleMode === 'host'
        ? 'w-2 h-2 rounded-full bg-emerald-500 shrink-0'
        : (cloudIsOnline ? 'w-2 h-2 rounded-full bg-emerald-500 shrink-0' : 'w-2 h-2 rounded-full bg-amber-500 shrink-0');
    }
    if (chipIcon) {
      chipIcon.textContent = local.appPlatform === 'windows-app'
        ? 'desktop_windows'
        : (local.appPlatform === 'android-app' ? 'smartphone' : 'devices');
    }
    const tipParts = [
      local.operatorName,
      [local.appShortLabel, localVer].filter(Boolean).join(' '),
      local.deviceName
    ];
    if (hasCloud && !cloudIsThisDevice && cloudData.deviceName) {
      tipParts.push(`Kasir Utama: ${cloudData.deviceName}${cloudIsOnline ? '' : ' (Offline)'}`);
    }
    chipEl.setAttribute('data-tooltip', tipParts.filter(Boolean).join(' | '));
  }

  // 3. Update Printer Modal Card legacy (#hostIdentitySummaryCard) jika masih ada di DOM
  const headingEl = document.getElementById('hostIdentityCardHeading');
  const iconEl = document.getElementById('hostIdentityPlatformIcon');
  const badgeEl = document.getElementById('hostIdentityPlatformBadge');
  const userEl = document.getElementById('hostIdentityUserText');
  const appEl = document.getElementById('hostIdentityAppText');
  const deviceEl = document.getElementById('hostIdentityDeviceText');
  const conflictEl = document.getElementById('hostIdentityConflictNote');

  if (!headingEl || !badgeEl || !userEl || !appEl || !deviceEl) return;

  if (local.roleMode === 'host') {
    const pMeta = HOST_PLATFORM_BADGE_MAP[local.appPlatform] || { label: local.appShortLabel, cls: 'bg-emerald-100 text-emerald-900', icon: 'devices' };
    const localVer = formatHostVersion(local.appVersion);
    headingEl.textContent = 'Kasir Utama (Perangkat Ini)';
    if (iconEl) iconEl.textContent = pMeta.icon;
    badgeEl.textContent = pMeta.label;
    badgeEl.className = `px-2 py-0.5 rounded-full text-[10px] font-black max-w-[155px] truncate ${pMeta.cls}`;

    const userParts = [local.operatorName];
    if (local.shiftCashier) userParts.push(`Shift: ${local.shiftCashier}`);
    if (local.googleEmail) userParts.push(local.googleEmail);
    userEl.textContent = userParts.join(' • ');

    appEl.textContent = [local.appLabel, localVer, local.osBrowser].filter(Boolean).join(' • ');
    deviceEl.textContent = [local.deviceName, local.printerName, local.ip ? `IP ${local.ip}` : ''].filter(Boolean).join(' • ');

    if (conflictEl) {
      if (hasCloud && !cloudIsThisDevice && cloudUpdatedAt && (now - cloudUpdatedAt < 120000)) {
        const otherWho = cloudData.operatorName || cloudData.model || 'Kasir';
        const otherApp = cloudData.appShortLabel || cloudData.appLabel || cloudData.deviceName || 'Perangkat lain';
        const rel = formatRelativePresenceTime(cloudUpdatedAt);
        conflictEl.textContent = `Perangkat lain juga tercatat sebagai Kasir Utama di cloud: ${otherWho} di ${otherApp} (${rel}).`;
        conflictEl.classList.remove('hidden');
      } else {
        conflictEl.classList.add('hidden');
        conflictEl.textContent = '';
      }
    }
  } else {
    headingEl.textContent = 'Kasir Utama Toko';
    if (conflictEl) {
      conflictEl.classList.add('hidden');
      conflictEl.textContent = '';
    }
    if (hasCloud) {
      const pMeta = HOST_PLATFORM_BADGE_MAP[cloudData.appPlatform] || {
        label: cloudData.appShortLabel || cloudData.appLabel || cloudData.deviceName || (cloudIsOnline ? 'Aktif' : 'Offline'),
        cls: cloudIsOnline ? 'bg-emerald-100 text-emerald-900' : 'bg-stone-100 text-stone-700',
        icon: 'devices'
      };
      const cVer = formatHostVersion(cloudData.appVersion);
      if (iconEl) iconEl.textContent = pMeta.icon;
      badgeEl.textContent = cloudIsOnline ? pMeta.label : `${pMeta.label} (Offline)`;
      badgeEl.className = `px-2 py-0.5 rounded-full text-[10px] font-black max-w-[165px] truncate ${cloudIsOnline ? pMeta.cls : 'bg-rose-100 text-rose-800'}`;

      const userParts = [cloudData.operatorName || cloudData.model || 'Kasir Utama'];
      if (cloudData.shiftCashier) userParts.push(`Shift: ${cloudData.shiftCashier}`);
      if (cloudData.googleEmail) userParts.push(cloudData.googleEmail);
      userEl.textContent = userParts.join(' • ');

      appEl.textContent = [cloudData.appLabel || cloudData.deviceName || 'Aplikasi belum tercatat', cVer, cloudData.osBrowser].filter(Boolean).join(' • ');
      const rel = formatRelativePresenceTime(cloudUpdatedAt);
      const timeTag = rel ? (cloudIsOnline ? `Aktif ${rel}` : `Terakhir ${rel}`) : '';
      deviceEl.textContent = [cloudData.deviceName || 'Perangkat Kasir', cloudData.printerName || cloudData.model || 'Printer Standby', cloudData.ip ? `IP ${cloudData.ip}` : '', timeTag].filter(Boolean).join(' • ');
    } else {
      if (iconEl) iconEl.textContent = 'cloud_off';
      badgeEl.textContent = 'Belum Terdeteksi';
      badgeEl.className = 'px-2 py-0.5 rounded-full text-[10px] font-black max-w-[155px] truncate bg-stone-100 text-stone-600';
      userEl.textContent = 'Belum ada Kasir Utama aktif tercatat';
      appEl.textContent = 'Menunggu perangkat Kasir Utama membuka aplikasi toko ini';
      deviceEl.textContent = 'Buka Pengaturan Printer di perangkat printer lalu pilih Kasir Utama';
    }
  }
}

export async function refreshActiveHostIdentity(silent = false) {
  const currentEffective = getEffectiveHostRecord();
  renderActiveHostIdentityUI(currentEffective);
  if (!state.storeId || !navigator.onLine) {
    if (!silent) {
      showToast('Info perangkat diperbarui secara lokal.', 'info', 2000);
    }
    return currentEffective;
  }
  try {
    const [freshEffective, freshDevices] = await Promise.all([
      fetchEffectiveMainHostDirect(),
      fetchDevicesPresenceDirect()
    ]);
    if (freshEffective && typeof freshEffective === 'object') {
      if (freshEffective.source === 'authority') {
        lastKnownHostAuthority = freshEffective;
      } else {
        lastKnownHostPresence = freshEffective;
      }
    }
    if (freshDevices && typeof freshDevices === 'object') {
      lastKnownDevicesPresence = freshDevices;
    }
    const effective = getEffectiveHostRecord();
    renderActiveHostIdentityUI(effective);
    renderMainPosPrinterStatusStrip();
    renderStorePrinterNetworkList();
    renderReceiptPrintTargetBar();
    if (getDevicePrinterMode() === 'pelayan') {
      renderPelayanConnectionStatus(effective);
    }
    if (!silent) {
      if (effective && isRecordFreshOnline(effective)) {
        const who = effective.operatorName || effective.model || 'Kasir Utama';
        const app = effective.appShortLabel || effective.appLabel || effective.deviceName || 'POS';
        showToast(`Kasir Utama aktif: ${who} (${app})`, 'success', 3000);
      } else {
        showToast('Belum ada Kasir Utama yang sedang aktif di cloud.', 'info', 2500);
      }
    }
    return effective;
  } catch (_) {
    renderActiveHostIdentityUI(getEffectiveHostRecord());
    return getEffectiveHostRecord();
  }
}

export function syncHostIdentityOnChange() {
  if (state.storeId) {
    if (getDevicePrinterMode() === 'host') pulseHostPresence(false);
    pulseDevicePresence(false);
  }
  renderActiveHostIdentityUI(getEffectiveHostRecord());
  renderMainPosPrinterStatusStrip();
}

export function pulseDevicePresence(force = false) {
  if (!state.storeId) return;
  const snap = getCurrentDeviceIdentitySnapshot();
  const sig = [
    snap.deviceId,
    snap.roleMode,
    snap.operatorName,
    snap.appPlatform,
    snap.printerName,
    snap.printerTransport,
    snap.hasLocalPrinter ? '1' : '0',
    snap.printerPaused ? '1' : '0',
    snap.localPrinterReady ? '1' : '0',
    snap.localPrinterStatus || '',
    (snap.localPrinterRoles || []).join(','),
    snap.ip
  ].join('|');

  const now = Date.now();
  if (!force && sig === lastDevicePublishedSig && (now - lastDevicePublishedAt < 45000)) {
    return;
  }
  lastDevicePublishedSig = sig;
  lastDevicePublishedAt = now;

  // Perbarui cache lokal langsung agar UI instan tanpa menunggu snapshot cloud
  lastKnownDevicesPresence = {
    ...(lastKnownDevicesPresence || {}),
    [snap.deviceId]: { ...snap, updatedAt: getSyncedNowMs() }
  };

  try {
    syncPublishDevicePresence(snap);
  } catch (_) {}
}

export function pulseHostPresence(force = false) {
  const role = getDevicePrinterMode();
  if (role !== 'host') return;

  const identity = getCurrentDeviceIdentitySnapshot();
  const sig = [
    identity.ip,
    identity.printerName,
    identity.printerTransport,
    identity.printerPaused ? '1' : '0',
    identity.isReady ? '1' : '0',
    identity.localPrinterStatus || '',
    (identity.localPrinterRoles || []).join(','),
    identity.deviceId,
    identity.operatorRole,
    identity.operatorName,
    identity.shiftCashier,
    identity.googleEmail,
    identity.appPlatform,
    identity.appVersion
  ].join('|');

  const now = Date.now();
  if (!force && sig === lastPublishedSignature && (now - lastPublishedTime < 45000)) {
    return;
  }

  lastPublishedSignature = sig;
  lastPublishedTime = now;

  try {
    syncHeartbeatHostAuthority(identity).then((res) => {
      if (res && res.ownedByOther && res.currentHost) {
        lastKnownHostAuthority = res.currentHost;
        persistDeviceRoleLocal('pelayan');
        markDeviceRoleConfirmed(state.storeId);
        setStoredHostClaimedAt(0);
        invalidateLocalHardwareCache();
        pulseDevicePresence(true);
        updatePrinterUIStatus(true);
        showToast(
          `Kasir Utama aktif di ${res.currentHost.deviceName || 'perangkat lain'}. Perangkat ini berjalan sebagai Kasir Sekunder.`,
          'info',
          4200
        );
      } else if (res && res.host) {
        lastKnownHostAuthority = res.host;
      }
    }).catch(() => {});
  } catch (_) {}
  renderActiveHostIdentityUI(getEffectiveHostRecord());
}

/**
 * Topologi Jaringan Printer Toko Live: 1 Printer Utama + N Printer Sekunder.
 */
function shortPrinterLabel(name, max = 14) {
  const s = String(name || 'Printer').trim();
  if (s.length <= max) return s;
  return s.slice(0, max - 1) + '…';
}

function nodeSupportsRole(node, role) {
  if (!node || !role) return true;
  const normalizedRole = role === 'shift_z' ? 'receipt' : role;
  if (node.isSelf) {
    const list = getPrinterList();
    if (list.length > 0) {
      return getPrintersByRole(normalizedRole).length > 0;
    }
    return true;
  }
  if (Array.isArray(node.roles)) {
    return node.roles.includes(normalizedRole);
  }
  return true;
}

function buildDeviceNode(raw, isSelf, isPrimary) {
  const now = getSyncedNowMs();
  const updatedAt = extractTimestampMs(raw?.serverUpdatedAt, raw?.updatedAt);
  const online = isSelf ? true : Boolean(updatedAt && (now - updatedAt < 90000) && !raw?.releasedAt);
  const hasPrinter = Boolean(raw?.hasLocalPrinter || (raw?.printerName && !/standby/i.test(raw.printerName)));
  const paused = Boolean(raw?.printerPaused);
  const ready = Boolean(raw?.localPrinterReady ?? raw?.isReady);
  const hwStatus = String(raw?.localPrinterStatus || '').trim();

  let statusKey = 'offline';
  let statusLabel = 'Offline';
  if (!online) {
    statusKey = 'offline';
    statusLabel = 'Offline';
  } else if (paused) {
    statusKey = 'paused';
    statusLabel = 'Dijeda';
  } else if (hwStatus === 'error') {
    statusKey = 'error';
    statusLabel = 'Tidak Merespons';
  } else if (hwStatus === 'connected' || (!hwStatus && ready)) {
    statusKey = 'ready';
    statusLabel = 'Siap';
  } else if (hwStatus === 'pending' || hasPrinter) {
    statusKey = 'standby';
    statusLabel = 'Standby';
  } else {
    statusKey = 'no_printer';
    statusLabel = 'Tanpa Printer';
  }

  const canPrint = online && !paused && hasPrinter && statusKey !== 'error';

  const pName = hasPrinter
    ? (raw?.printerName || 'Printer')
    : 'Belum ada printer';
  const transport = raw?.printerTransport || '';
  return {
    deviceId: raw?.deviceId || '',
    deviceName: raw?.deviceName || 'Perangkat POS',
    operatorName: raw?.operatorName || '',
    appPlatform: raw?.appPlatform || '',
    appShortLabel: raw?.appShortLabel || raw?.appLabel || raw?.deviceName || 'POS',
    ip: raw?.ip || '',
    printerName: pName,
    shortName: hasPrinter ? shortPrinterLabel(pName) : 'Belum ada',
    printerTransport: transport,
    hasLocalPrinter: hasPrinter,
    printerPaused: paused,
    roles: Array.isArray(raw?.localPrinterRoles) ? raw.localPrinterRoles : null,
    ready,
    canPrint,
    online,
    isSelf,
    isPrimary,
    statusKey,
    statusLabel,
    printerDetail: raw?.localPrinterDetail || '',
    updatedAt
  };
}

let isBuildingTopology = false;

export function getStorePrinterTopology() {
  const myId = getDeviceId();
  const myRole = getDevicePrinterMode();
  if (isBuildingTopology) {
    return {
      myDeviceId: myId,
      myRole,
      primary: null,
      secondaries: [],
      allSecondaries: [],
      activeSecondaries: [],
      allNodes: [],
      selectedTarget: getSelectedPrintTarget(),
      resolvedTarget: null
    };
  }
  isBuildingTopology = true;
  try {
    const selfSnap = getCurrentDeviceIdentitySnapshot();
    const now = getSyncedNowMs();
    const rawDevices = { ...(lastKnownDevicesPresence || {}) };
    rawDevices[myId] = { ...selfSnap, updatedAt: now };

    // Tentukan perangkat mana yang menjadi Kasir Utama (Primary) dari sumber otoritatif
    let primaryDeviceId = '';
    const hostDoc = getEffectiveHostRecord(now);
    const hostDocFresh = isRecordFreshOnline(hostDoc, now);
    if (hostDocFresh) {
      primaryDeviceId = hostDoc.deviceId;
    } else if (myRole === 'host') {
      primaryDeviceId = myId;
    } else if (hostDoc && hostDoc.deviceId) {
      primaryDeviceId = hostDoc.deviceId;
    }

    const allNodes = [];
    const seenIds = new Set();

    if (primaryDeviceId) {
      const rawPrimary = rawDevices[primaryDeviceId]
        ? { ...(hostDoc && hostDoc.deviceId === primaryDeviceId ? hostDoc : {}), ...rawDevices[primaryDeviceId] }
        : (hostDoc && hostDoc.deviceId === primaryDeviceId ? hostDoc : null);
      if (rawPrimary) {
        const node = buildDeviceNode(rawPrimary, primaryDeviceId === myId, true);
        if (!rawDevices[primaryDeviceId] && lastKnownHostPresence && lastKnownHostPresence.deviceId === primaryDeviceId && !isRecordFreshOnline(lastKnownHostAuthority, now)) {
          node.isLegacyHost = true;
          node.appShortLabel = `${node.appShortLabel} (Versi Lama)`;
        }
        allNodes.push(node);
        seenIds.add(primaryDeviceId);
      }
    }

    Object.keys(rawDevices).forEach((id) => {
      if (seenIds.has(id)) return;
      const d = rawDevices[id];
      if (!d) return;
      // Buang perangkat mati > 24 jam agar daftar tidak penuh sampah
      const dUpdated = extractTimestampMs(d.serverUpdatedAt, d.updatedAt);
      if (id !== myId && dUpdated && (now - dUpdated > 24 * 60 * 60 * 1000)) return;
      allNodes.push(buildDeviceNode(d, id === myId, false));
      seenIds.add(id);
    });

    // Tampilkan tablet/perangkat versi lama yang masih mengirim heartbeat `host_presence`
    // agar tetap terlihat di jaringan printer toko tanpa membajak peran Kasir Utama v2.
    if (
      lastKnownHostPresence
      && lastKnownHostPresence.deviceId
      && !seenIds.has(lastKnownHostPresence.deviceId)
      && isRecordFreshOnline(lastKnownHostPresence, now)
    ) {
      const legacyNode = buildDeviceNode(lastKnownHostPresence, false, false);
      legacyNode.isLegacyHost = true;
      legacyNode.appShortLabel = `${legacyNode.appShortLabel} (Versi Lama)`;
      allNodes.push(legacyNode);
      seenIds.add(lastKnownHostPresence.deviceId);
    }

    const primary = allNodes.find(n => n.isPrimary) || null;
    const secondaries = allNodes.filter(n => !n.isPrimary && (n.hasLocalPrinter || n.printerPaused || (n.online && n.deviceId)));
    const printerSecondaries = allNodes.filter(n => !n.isPrimary && (n.hasLocalPrinter || n.printerPaused));
    const activeSecondaries = printerSecondaries.filter(n => n.online && !n.printerPaused && n.canPrint);
    const selectedTarget = getSelectedPrintTarget();
    const candidates = resolvePrintTargetCandidates(selectedTarget, {
      myDeviceId: myId,
      myRole,
      primary,
      secondaries: printerSecondaries,
      activeSecondaries,
      allNodes,
      selectedTarget
    });

    return {
      myDeviceId: myId,
      myRole,
      primary,
      secondaries: printerSecondaries,
      allSecondaries: secondaries,
      activeSecondaries,
      allNodes,
      selectedTarget,
      resolvedTarget: candidates[0] || null
    };
  } finally {
    isBuildingTopology = false;
  }
}

export function describePrintTarget(target, topo = null) {
  const t = topo || getStorePrinterTopology();
  const pref = target || t.selectedTarget || 'auto';
  if (pref === 'primary') {
    return t.primary ? `Utama: ${t.primary.shortName}` : 'Printer Utama';
  }
  if (pref.startsWith('device:')) {
    const id = pref.slice(7);
    const node = t.allNodes.find(n => n.deviceId === id);
    if (node) {
      return `${node.isPrimary ? 'Utama' : 'Sekunder'}: ${node.shortName}${node.printerPaused ? ' (Jeda)' : ''}`;
    }
    return 'Perangkat Pilihan';
  }
  if (t.resolvedTarget) {
    return `Otomatis (${t.resolvedTarget.isPrimary ? 'Utama' : 'Sekunder'}: ${t.resolvedTarget.shortName})`;
  }
  return 'Otomatis (Utama, cadangan Sekunder)';
}

/**
 * Strip status Printer Utama & Sekunder di halaman utama POS (#posPrinterStatusStrip).
 */
export function renderMainPosPrinterStatusStrip() {
  const strip = document.getElementById('posPrinterStatusStrip');
  if (!strip) return;

  const topo = getStorePrinterTopology();
  const roleBadge = document.getElementById('posStripRoleBadge');
  const primaryDot = document.getElementById('posStripPrimaryDot');
  const primaryText = document.getElementById('posStripPrimaryText');
  const secDot = document.getElementById('posStripSecondaryDot');
  const secText = document.getElementById('posStripSecondaryText');
  const targetText = document.getElementById('posStripTargetText');

  if (roleBadge) {
    roleBadge.textContent = topo.myRole === 'host' ? 'Kasir Utama' : 'Kasir Sekunder';
    roleBadge.className = topo.myRole === 'host'
      ? 'px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-900 text-[10px] font-black shrink-0 whitespace-nowrap'
      : 'px-2 py-0.5 rounded-full bg-stone-200 text-stone-800 text-[10px] font-black shrink-0 whitespace-nowrap';
  }

  const p = topo.primary;
  if (primaryDot && primaryText) {
    if (!p) {
      primaryDot.className = 'w-2 h-2 rounded-full bg-stone-400 shrink-0';
      primaryText.textContent = 'Belum ada';
    } else if (!p.online) {
      primaryDot.className = 'w-2 h-2 rounded-full bg-rose-500 shrink-0';
      primaryText.textContent = `${p.shortName} (Offline)`;
    } else if (p.printerPaused) {
      primaryDot.className = 'w-2 h-2 rounded-full bg-amber-500 shrink-0';
      primaryText.textContent = `${p.shortName} (Jeda)`;
    } else if (!p.hasLocalPrinter) {
      primaryDot.className = 'w-2 h-2 rounded-full bg-stone-400 shrink-0';
      primaryText.textContent = 'Belum ada printer';
    } else if (p.statusKey === 'error') {
      primaryDot.className = 'w-2 h-2 rounded-full bg-rose-500 shrink-0';
      primaryText.textContent = `${p.shortName} (${p.statusLabel})`;
    } else if (p.statusKey === 'ready' || p.ready) {
      primaryDot.className = 'w-2 h-2 rounded-full bg-emerald-500 shrink-0';
      primaryText.textContent = `${p.shortName}${p.printerTransport ? ' • ' + p.printerTransport : ''}`;
    } else {
      primaryDot.className = 'w-2 h-2 rounded-full bg-amber-500 shrink-0';
      primaryText.textContent = `${p.shortName} (${p.statusLabel})`;
    }
  }

  const secs = topo.secondaries || [];
  const onlineSecs = secs.filter(s => s.online);
  const readySecs = topo.activeSecondaries || [];
  if (secDot && secText) {
    if (readySecs.length > 0) {
      secDot.className = 'w-2 h-2 rounded-full bg-emerald-500 shrink-0';
      const first = readySecs[0];
      secText.textContent = readySecs.length === 1
        ? `${first.shortName}${first.printerTransport ? ' • ' + first.printerTransport : ''}`
        : `${first.shortName} +${readySecs.length - 1}`;
    } else if (onlineSecs.some(s => s.printerPaused)) {
      secDot.className = 'w-2 h-2 rounded-full bg-amber-500 shrink-0';
      const firstP = onlineSecs.find(s => s.printerPaused);
      secText.textContent = `${firstP.shortName} (Jeda)`;
    } else if (secs.length > 0) {
      secDot.className = 'w-2 h-2 rounded-full bg-stone-400 shrink-0';
      secText.textContent = `${secs[0].shortName} (Offline)`;
    } else {
      secDot.className = 'w-2 h-2 rounded-full bg-stone-300 shrink-0';
      secText.textContent = 'Belum ada';
    }
  }

  if (targetText) {
    targetText.textContent = describePrintTarget(topo.selectedTarget, topo);
  }
}

let lastNetworkSelectSig = '';
let lastNetworkListHtml = '';
let lastReceiptTargetSig = '';

let lastHostTransferBarSig = '';

function renderHostTransferActionBar(topo = null) {
  const bar = document.getElementById('hostTransferActionBar');
  const textEl = document.getElementById('hostTransferActionText');
  const btnsEl = document.getElementById('hostTransferActionButtons');
  if (!bar || !textEl || !btnsEl) return;

  const t = topo || getStorePrinterTopology();
  if (t.myRole === 'host') {
    const onlinePeers = (t.allNodes || []).filter(n => !n.isSelf && !n.isPrimary && n.online && !n.isLegacyHost);
    if (onlinePeers.length === 0) {
      bar.classList.add('hidden');
      lastHostTransferBarSig = 'hidden';
      return;
    }
    const nextText = 'Pindahkan Kasir Utama ke perangkat lain:';
    const nextBtns = onlinePeers.map(n => {
      const jsId = String(n.deviceId || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
      return `<button type="button" onclick="KasirApp.transferMainCashierRole('${jsId}')"
        class="min-h-[38px] px-3 rounded-lg bg-white hover:bg-stone-100 text-stone-900 border border-stone-300 text-xs font-semibold flex items-center gap-1.5 transition-colors active:scale-95 cursor-pointer">
        <span class="material-symbols-rounded text-sm text-stone-600" aria-hidden="true">swap_horiz</span>
        <span>${escapeHtml(n.deviceName || 'Perangkat')}</span>
      </button>`;
    }).join('');
    const sig = `host|${nextText}|${onlinePeers.map(n => `${n.deviceId}:${n.deviceName}`).join(',')}`;
    bar.classList.remove('hidden');
    if (sig !== lastHostTransferBarSig) {
      lastHostTransferBarSig = sig;
      textEl.textContent = nextText;
      btnsEl.innerHTML = nextBtns;
    }
    return;
  }

  const otherHost = getActiveOtherHostRecord();
  if (!otherHost) {
    bar.classList.add('hidden');
    lastHostTransferBarSig = 'hidden';
    return;
  }
  const nextText = `Kasir Utama aktif di ${otherHost.deviceName || 'perangkat lain'}.`;
  const btnLabel = 'Pindahkan ke Sini';
  const sig = `pelayan|${nextText}|${btnLabel}`;
  bar.classList.remove('hidden');
  if (sig !== lastHostTransferBarSig) {
    lastHostTransferBarSig = sig;
    textEl.textContent = nextText;
    btnsEl.innerHTML = `<button type="button" onclick="KasirApp.setDevicePrinterRole('host')"
      class="min-h-[38px] px-3.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold flex items-center gap-1.5 transition-colors active:scale-95 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 focus-visible:ring-offset-1">
      <span class="material-symbols-rounded text-sm" aria-hidden="true">swap_horiz</span>
      <span>${escapeHtml(btnLabel)}</span>
    </button>`;
  }
}

/**
 * Daftar Jaringan Printer Toko di dalam #printerConfigModal.
 * Menggunakan diff cache agar tidak pernah me-rewrite DOM / menutup dropdown yang sedang dibuka.
 */
export function renderStorePrinterNetworkList(force = false) {
  const modal = document.getElementById('printerConfigModal');
  if (!force && (!modal || modal.classList.contains('hidden'))) return;

  const container = document.getElementById('storePrinterNetworkList');
  const selectEl = document.getElementById('defaultPrintTargetSelect');
  const topo = getStorePrinterTopology();

  if (selectEl) {
    const isMenuOpen = Boolean(selectEl._m3Wrapper?.querySelector('.m3-select-menu:not(.hidden)'));
    const isFocused = document.activeElement === selectEl;
    if (force || (!isMenuOpen && !isFocused)) {
      const opts = [
        { value: 'auto', label: 'Otomatis (Utama, cadangan Sekunder)' },
        { value: 'primary', label: topo.primary && topo.primary.hasLocalPrinter ? `Selalu Printer Utama (${topo.primary.printerName})` : 'Selalu Printer Utama' }
      ];
      topo.allNodes.forEach(n => {
        if (!n.isPrimary && (n.hasLocalPrinter || n.printerPaused)) {
          const suffix = n.isSelf ? ' • Perangkat Ini' : '';
          opts.push({
            value: `device:${n.deviceId}`,
            label: `Sekunder: ${n.printerName}${suffix} (${n.statusLabel})`
          });
        }
      });
      const desired = topo.selectedTarget || 'auto';
      const sig = desired + '|' + opts.map(o => `${o.value}=${o.label}`).join(';');
      if (force || sig !== lastNetworkSelectSig) {
        lastNetworkSelectSig = sig;
        selectEl.innerHTML = opts.map(o => `<option value="${escapeHtml(o.value)}"${o.value === desired ? ' selected' : ''}>${escapeHtml(o.label)}</option>`).join('');
        try { syncCustomSelect(selectEl); } catch (_) {}
      }
    }
  }

  if (!container) return;
  const printableNodes = topo.allNodes
    .filter(n => n.isPrimary || n.hasLocalPrinter || n.printerPaused || n.online)
    .slice()
    .sort((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      const aHasP = (a.hasLocalPrinter || a.printerPaused) ? 1 : 0;
      const bHasP = (b.hasLocalPrinter || b.printerPaused) ? 1 : 0;
      if (aHasP !== bHasP) return bHasP - aHasP;
      const nameCmp = String(a.deviceName || '').localeCompare(String(b.deviceName || ''), 'id');
      if (nameCmp !== 0) return nameCmp;
      return String(a.deviceId || '').localeCompare(String(b.deviceId || ''));
    });
  const otherNodes = printableNodes.filter(n => !n.isSelf);
  let nextHtml = '';
  if (otherNodes.length === 0) {
    nextHtml = '<p class="text-xs text-stone-600 bg-stone-50 border border-stone-200 rounded-xl px-3 py-2.5">Hanya perangkat ini yang sedang aktif. Kelola printernya di bagian atas.</p>';
  } else {
    nextHtml = printableNodes.map(n => {
      const targetValue = n.isPrimary ? 'primary' : `device:${n.deviceId}`;
      const isSelected = topo.selectedTarget === targetValue;
      const isAutoResolved = topo.selectedTarget === 'auto' && Boolean(topo.resolvedTarget && topo.resolvedTarget.deviceId === n.deviceId);
      const dotCls = n.statusKey === 'ready'
        ? 'bg-emerald-500'
        : (n.statusKey === 'paused' || n.statusKey === 'standby' ? 'bg-amber-500' : (n.statusKey === 'offline' || n.statusKey === 'error' ? 'bg-rose-500' : 'bg-stone-400'));
      const tierBadge = n.isPrimary
        ? '<span class="px-2 py-0.5 rounded-md bg-stone-100 text-stone-800 border border-stone-200 text-[11px] font-semibold shrink-0">Utama</span>'
        : (n.hasLocalPrinter || n.printerPaused
          ? '<span class="px-2 py-0.5 rounded-md bg-stone-100 text-stone-700 border border-stone-200 text-[11px] font-semibold shrink-0">Sekunder</span>'
          : '<span class="px-2 py-0.5 rounded-md bg-stone-100 text-stone-600 border border-stone-200 text-[11px] font-medium shrink-0">Staf</span>');
      const legacyBadge = n.isLegacyHost
        ? '<span class="px-2 py-0.5 rounded-md bg-amber-50 text-amber-900 border border-amber-200 text-[11px] font-semibold shrink-0">Versi Lama</span>'
        : '';
      const stateBadgeCls = n.statusKey === 'ready'
        ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
        : (n.statusKey === 'paused' || n.statusKey === 'standby'
          ? 'bg-amber-50 text-amber-900 border border-amber-200'
          : (n.statusKey === 'offline' || n.statusKey === 'error'
            ? 'bg-rose-50 text-rose-800 border border-rose-200'
            : 'bg-stone-100 text-stone-600 border border-stone-200'));
      const iconName = (n.printerTransport || '').includes('USB') ? 'usb' : ((n.printerTransport || '').includes('Bluetooth') ? 'bluetooth' : 'devices');
      const canPick = n.hasLocalPrinter || n.printerPaused;
      const canRemoteTest = canPick && !n.isSelf;
      const canTransfer = topo.myRole === 'host' && !n.isPrimary && !n.isSelf && n.online && !n.isLegacyHost;
      const canSelfClaim = !n.isPrimary && n.isSelf && topo.myRole === 'pelayan';
      const jsId = String(n.deviceId || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
      const pickTargetOnClick = isSelected ? 'auto' : targetValue;

      return `
      <div class="p-3 rounded-xl ${isSelected ? 'bg-white border border-emerald-600 ring-1 ring-emerald-600/20' : 'bg-stone-50/70 border border-stone-200'} flex flex-col gap-2.5 min-w-0">
        <div class="flex items-center justify-between gap-2 min-w-0">
          <div class="flex items-center gap-3 min-w-0 flex-1">
            <div class="w-9 h-9 rounded-lg bg-white text-stone-600 border border-stone-200 flex items-center justify-center shrink-0">
              <span class="material-symbols-rounded text-lg" aria-hidden="true">${iconName}</span>
            </div>
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-1.5 min-w-0 flex-wrap">
                <span class="w-2 h-2 rounded-full ${dotCls} shrink-0"></span>
                <p class="text-xs font-bold text-stone-900 truncate">${escapeHtml(n.printerName || n.deviceName)}</p>
                ${tierBadge}
                ${legacyBadge}
                ${n.isSelf ? '<span class="text-[11px] font-medium text-stone-600">(Perangkat ini)</span>' : ''}
                ${isAutoResolved ? '<span class="text-[11px] font-medium text-emerald-800">• Tujuan Otomatis</span>' : ''}
              </div>
              <p class="text-xs text-stone-600 truncate mt-0.5">${escapeHtml([n.deviceName, n.printerTransport || n.appShortLabel].filter(Boolean).join(' • '))}</p>
            </div>
          </div>
          <span class="px-2.5 py-0.5 rounded-full text-[11px] font-semibold max-w-[125px] truncate shrink-0 ${stateBadgeCls}">${escapeHtml(n.statusLabel)}</span>
        </div>
        ${(canPick || canTransfer || canSelfClaim) ? `
        <div class="pt-2 border-t border-stone-200/80 flex items-center gap-1.5 flex-wrap">
          ${canPick ? `
            <button type="button" onclick="KasirApp.setSelectedPrintTarget('${escapeHtml(pickTargetOnClick)}')"
              aria-pressed="${isSelected ? 'true' : 'false'}"
              title="${isSelected ? 'Klik untuk kembali ke mode Otomatis' : 'Jadikan tujuan cetak default'}"
              class="min-h-[38px] px-3 rounded-lg text-xs font-semibold border transition-colors active:scale-95 cursor-pointer ${isSelected ? 'bg-emerald-700 text-white border-emerald-700' : 'bg-white hover:bg-stone-100 text-stone-800 border-stone-300'}">
              ${isSelected ? 'Dipilih' : 'Pilih'}
            </button>
          ` : ''}
          ${canRemoteTest ? `
            <button type="button" onclick="KasirApp.probeNetworkPrinter('${jsId}')"
              ${probingNetworkDeviceId === n.deviceId ? 'disabled' : ''}
              class="min-h-[38px] px-3 rounded-lg text-xs font-semibold bg-white hover:bg-stone-100 text-stone-800 border border-stone-300 transition-colors active:scale-95 cursor-pointer flex items-center gap-1 ${probingNetworkDeviceId === n.deviceId ? 'opacity-70' : ''}">
              <span class="material-symbols-rounded text-sm text-stone-600 ${probingNetworkDeviceId === n.deviceId ? 'animate-spin' : ''}" aria-hidden="true">sync</span>
              <span>Cek</span>
            </button>
            <button type="button" onclick="KasirApp.testSpecificNetworkPrinter('${jsId}')"
              class="min-h-[38px] px-3 rounded-lg text-xs font-semibold bg-white hover:bg-stone-100 text-stone-800 border border-stone-300 transition-colors active:scale-95 cursor-pointer">
              Tes
            </button>
          ` : ''}
          ${canTransfer ? `
            <button type="button" onclick="KasirApp.transferMainCashierRole('${jsId}')"
              class="ml-auto min-h-[38px] px-3 rounded-lg text-xs font-semibold bg-white hover:bg-stone-100 text-stone-800 border border-stone-300 transition-colors active:scale-95 cursor-pointer flex items-center gap-1">
              <span class="material-symbols-rounded text-sm text-stone-600" aria-hidden="true">swap_horiz</span>
              <span>Jadikan Utama</span>
            </button>
          ` : ''}
          ${canSelfClaim ? `
            <button type="button" onclick="KasirApp.setDevicePrinterRole('host')"
              class="ml-auto min-h-[38px] px-3 rounded-lg text-xs font-semibold bg-white hover:bg-stone-100 text-stone-800 border border-stone-300 transition-colors active:scale-95 cursor-pointer flex items-center gap-1">
              <span class="material-symbols-rounded text-sm text-stone-600" aria-hidden="true">swap_horiz</span>
              <span>Jadikan Utama</span>
            </button>
          ` : ''}
        </div>
        ` : ''}
      </div>`;
    }).join('');
  }
  if (force || nextHtml !== lastNetworkListHtml || container.innerHTML.trim() === '') {
    lastNetworkListHtml = nextHtml;
    container.innerHTML = nextHtml;
  }
  renderHostTransferActionBar(topo);
}

export async function probeNetworkPrinter(deviceId) {
  if (probingNetworkDeviceId) return false;
  playClick('tap');
  const topo = getStorePrinterTopology();
  const node = topo.allNodes.find(n => n.deviceId === deviceId);
  if (!node) {
    showToast('Perangkat printer tidak ditemukan.', 'warning');
    return false;
  }
  const tier = node.isPrimary ? 'Utama' : 'Sekunder';
  probingNetworkDeviceId = deviceId;
  renderStorePrinterNetworkList(true);
  try {
    if (node.isSelf) {
      const res = await executeDirectLocalHardwareProbe();
      updatePrinterUIStatus(true);
      renderPrinterList(true);
      showToast(
        `${tier} (${res.printerName} • ${res.transport}): ${res.detail}`,
        res.ok ? 'success' : (res.paused ? 'warning' : 'error'),
        3800
      );
      return res.ok;
    }
    if (!node.online) {
      showToast(`${node.deviceName} sedang offline. Pastikan aplikasi terbuka dan terhubung internet.`, 'warning', 3800);
      return false;
    }
    if (node.isLegacyHost) {
      showToast(`${node.deviceName} masih memakai versi lama dan belum mendukung Cek jarak jauh. Gunakan Tes atau perbarui APK.`, 'info', 4200);
      return false;
    }
    const jobId = await dispatchRemotePrintJob({
      type: 'probe',
      targetDeviceId: node.deviceId,
      targetLabel: node.printerName || node.deviceName,
      targetTier: node.isPrimary ? 'primary' : 'secondary',
      useLegacyPending: false,
      ttlMs: 30000
    });
    const result = await waitForRemotePrintJob(jobId, 16000);
    await refreshActiveHostIdentity(true);
    const pr = result?.probeResult || {};
    const pName = pr.printerName || node.printerName || node.deviceName;
    const tr = pr.transport || node.printerTransport || 'Printer';
    const detail = pr.detail || 'Terhubung & siap cetak';
    showToast(`${tier} (${pName} • ${tr}): ${detail}`, 'success', 3800);
    return true;
  } catch (err) {
    refreshActiveHostIdentity(true).catch(() => {});
    showToast(`${tier} (${node.deviceName}): ${err?.message || 'Tidak merespons'}`, 'warning', 4200);
    return false;
  } finally {
    probingNetworkDeviceId = null;
    renderStorePrinterNetworkList(true);
  }
}

export async function testSpecificNetworkPrinter(deviceId) {
  playClick('tap');
  const topo = getStorePrinterTopology();
  const node = topo.allNodes.find(n => n.deviceId === deviceId);
  if (!node) {
    showToast('Perangkat printer tidak ditemukan.', 'warning');
    return false;
  }
  const sampleTx = {
    ...getSampleTxData(),
    id: 'TES-' + Math.floor(1000 + Math.random() * 9000),
    orderName: `TES ${node.isPrimary ? 'UTAMA' : 'SEKUNDER'}`
  };
  return await printReceipt(sampleTx, false, null, `device:${deviceId}`);
}

export function renderReceiptPrintTargetBar(force = false) {
  const modal = document.getElementById('receiptModal');
  if (!force && (!modal || modal.classList.contains('hidden'))) return;
  const sel = document.getElementById('receiptPrintTargetSelect');
  if (!sel) return;
  const isMenuOpen = Boolean(sel._m3Wrapper?.querySelector('.m3-select-menu:not(.hidden)'));
  if (!force && (isMenuOpen || document.activeElement === sel)) return;
  const topo = getStorePrinterTopology();
  const opts = [
    { value: 'auto', label: `Otomatis (${topo.resolvedTarget && topo.resolvedTarget.hasLocalPrinter ? (topo.resolvedTarget.isPrimary ? 'Utama: ' : 'Sekunder: ') + topo.resolvedTarget.shortName : 'Cek Printer'})` }
  ];
  if (topo.primary) {
    opts.push({ value: 'primary', label: `Utama: ${topo.primary.shortName} (${topo.primary.statusLabel})` });
  }
  topo.allNodes.forEach(n => {
    if (!n.isPrimary && (n.hasLocalPrinter || n.printerPaused)) {
      opts.push({ value: `device:${n.deviceId}`, label: `Sekunder: ${n.shortName} (${n.statusLabel})` });
    }
  });
  const desired = sel.dataset.override || topo.selectedTarget || 'auto';
  const sig = desired + '|' + opts.map(o => `${o.value}=${o.label}`).join(';');
  if (!force && sig === lastReceiptTargetSig) return;
  lastReceiptTargetSig = sig;
  sel.innerHTML = opts.map(o => `<option value="${escapeHtml(o.value)}"${o.value === desired ? ' selected' : ''}>${escapeHtml(o.label)}</option>`).join('');
  try { syncCustomSelect(sel); } catch (_) {}
}

// ==================== MODAL PILIH PERAN PERANGKAT AWAL ====================
let isRolePickerOpen = false;

export async function openDeviceRolePickerModal(options = {}) {
  const modal = document.getElementById('deviceRolePickerModal');
  if (!modal) return;

  const statusBox = document.getElementById('rolePickerCurrentHostStatus');
  const recHost = document.getElementById('rolePickerHostRecBadge');
  const recSec = document.getElementById('rolePickerSecondaryRecBadge');
  const hostBtn = document.getElementById('rolePickerHostBtn');
  const hostIcon = document.getElementById('rolePickerHostIcon');
  const hostLockBadge = document.getElementById('rolePickerHostLockBadge');
  const hostDesc = document.getElementById('rolePickerHostDesc');
  const secBtn = document.getElementById('rolePickerSecondaryBtn');
  const closeBtn = document.getElementById('rolePickerCloseBtn');

  let hostInfo = getEffectiveHostRecord();
  if (state.storeId && navigator.onLine) {
    try {
      const fresh = await fetchEffectiveMainHostDirect();
      if (fresh) {
        hostInfo = fresh;
        if (fresh.source === 'authority') {
          lastKnownHostAuthority = fresh;
        } else {
          lastKnownHostPresence = fresh;
        }
      }
    } catch (_) {}
  }

  const myId = getDeviceId();
  const otherHostOnline = Boolean(
    hostInfo
    && hostInfo.deviceId
    && hostInfo.deviceId !== myId
    && isRecordFreshOnline(hostInfo)
  );
  const hostName = otherHostOnline
    ? (hostInfo.deviceName || hostInfo.appShortLabel || 'Perangkat lain')
    : '';

  // Saat boot otomatis, bila Kasir Utama sudah aktif di perangkat lain -> langsung masuk Kasir Sekunder tanpa dialog!
  if (otherHostOnline && options.autoBoot) {
    persistDeviceRoleLocal('pelayan');
    setStoredHostClaimedAt(0);
    markDeviceRoleConfirmed(state.storeId);
    invalidateLocalHardwareCache();
    pulseDevicePresence(true);
    updatePrinterUIStatus(true);
    showToast(`Masuk otomatis sebagai Kasir Sekunder (Kasir Utama aktif di ${hostName}).`, 'info', 3500);
    return;
  }

  isRolePickerOpen = true;
  if (closeBtn) {
    closeBtn.classList.toggle('hidden', Boolean(options.required && !hasConfirmedDeviceRole()));
  }

  if (statusBox) {
    if (otherHostOnline) {
      statusBox.textContent = `Kasir Utama aktif di ${hostName} (${hostInfo.printerName || 'Printer Standby'}). Perangkat ini berjalan sebagai Kasir Sekunder (peran dapat dipindahkan kapan saja lewat Pengaturan Printer).`;
      statusBox.className = 'p-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-xs font-semibold text-emerald-900';
    } else {
      statusBox.textContent = 'Belum ada Kasir Utama aktif di toko ini. Jadikan perangkat ini Kasir Utama jika terhubung ke printer utama.';
      statusBox.className = 'p-2.5 rounded-xl bg-stone-50 border border-stone-200 text-xs font-medium text-stone-700';
    }
  }
  if (recHost) recHost.classList.toggle('hidden', otherHostOnline);
  if (recSec) recSec.classList.toggle('hidden', !otherHostOnline);

  if (hostBtn) {
    hostBtn.disabled = otherHostOnline;
    hostBtn.className = otherHostOnline
      ? 'w-full p-3.5 rounded-2xl border border-stone-200 bg-stone-50 text-left flex items-start gap-3 opacity-55 cursor-not-allowed min-h-[68px]'
      : 'w-full p-3.5 rounded-2xl border border-stone-200 hover:border-emerald-700 hover:bg-emerald-50/50 bg-white text-left flex items-start gap-3 transition-colors active:scale-[0.98] cursor-pointer min-h-[68px]';
  }
  if (hostIcon) hostIcon.textContent = otherHostOnline ? 'lock' : 'print';
  if (hostLockBadge) hostLockBadge.classList.toggle('hidden', !otherHostOnline);
  if (hostDesc) {
    hostDesc.textContent = otherHostOnline
      ? `Aktif di ${hostName}. Peran dapat dipindahkan kapan saja lewat Pengaturan Printer.`
      : 'Pusat kasir & Printer Utama (USB / Bluetooth). Menerima cetakan dari semua perangkat lain.';
  }
  if (secBtn) {
    secBtn.className = otherHostOnline
      ? 'w-full p-3.5 rounded-2xl border-2 border-emerald-700 bg-emerald-50/60 hover:bg-emerald-50 text-left flex items-start gap-3 transition active:scale-[0.98] cursor-pointer min-h-[68px]'
      : 'w-full p-3.5 rounded-2xl border border-stone-200/90 hover:border-emerald-600 hover:bg-emerald-50/50 bg-white text-left flex items-start gap-3 transition active:scale-[0.98] cursor-pointer min-h-[68px]';
  }

  modal.classList.remove('hidden');
}

export async function transferMainCashierRole(targetDeviceId) {
  playClick('pop');
  if (getDevicePrinterMode() !== 'host') {
    showToast('Hanya perangkat Kasir Utama yang dapat mengalihkan peran Kasir Utama.', 'warning', 3500);
    return false;
  }
  const topo = getStorePrinterTopology();
  const target = topo.allNodes.find(n => n.deviceId === targetDeviceId);
  if (!target || target.isSelf || !target.online) {
    showToast('Pilih perangkat Kasir Sekunder yang sedang online untuk dijadikan Kasir Utama.', 'warning', 3500);
    return false;
  }
  if (target.isLegacyHost) {
    showToast(`Perangkat "${target.deviceName}" masih memakai versi lama. Perbarui aplikasinya terlebih dahulu untuk menerima pengalihan Kasir Utama.`, 'warning', 4500);
    return false;
  }
  const confirmed = await showConfirmDialog({
    title: 'Alihkan Kasir Utama?',
    message: `Jadikan "${target.deviceName}" sebagai Kasir Utama berikutnya? Perangkat ini akan otomatis menjadi Kasir Sekunder dan printernya tetap terhubung.`,
    confirmText: 'Ya, Alihkan',
    confirmType: 'warning',
    icon: 'swap_horiz'
  });
  if (!confirmed) return false;

  const targetSnap = lastKnownDevicesPresence?.[target.deviceId] || target;
  const res = await transferMainCashierHost(getDeviceId(), { ...targetSnap, deviceId: target.deviceId });
  if (!res || !res.ok) {
    showToast('Gagal mengalihkan Kasir Utama. Pastikan koneksi internet aktif.', 'warning', 3500);
    return false;
  }
  lastKnownHostAuthority = res.host;
  persistDeviceRoleLocal('pelayan');
  setStoredHostClaimedAt(0);
  markDeviceRoleConfirmed(state.storeId);
  invalidateLocalHardwareCache();
  pulseDevicePresence(true);
  updatePrinterUIStatus(true);
  showToast(`Kasir Utama dialihkan ke ${target.deviceName}. Perangkat ini sekarang Kasir Sekunder.`, 'success', 3800);
  return true;
}

export function closeDeviceRolePickerModal() {
  const modal = document.getElementById('deviceRolePickerModal');
  if (modal) modal.classList.add('hidden');
  isRolePickerOpen = false;
}

export async function confirmInitialDeviceRole(mode) {
  playClick('pop');
  const cleanMode = mode === 'pelayan' ? 'pelayan' : 'host';
  const ok = await setDevicePrinterMode(cleanMode, { fromSetup: true, force: false });
  if (ok !== false) {
    markDeviceRoleConfirmed(state.storeId);
    closeDeviceRolePickerModal();
  }
}

export function renderPelayanConnectionStatus(data = lastKnownHostPresence) {
  if (getDevicePrinterMode() !== 'pelayan') return;

  const titleEl = document.getElementById('pelayanLiveHostTitle');
  const descEl = document.getElementById('pelayanLiveHostDesc');
  const dotEl = document.getElementById('pelayanLiveHostDot');
  const badgeEl = document.getElementById('pelayanLiveHostBadge');
  const lanBadge = document.getElementById('localLanStatusBadge');

  const isOnline = isRecordFreshOnline(data);

  if (isOnline) {
    const storeName = state.storeProfile?.name || state.storeId || 'Toko';
    const printerInfo = data.printerName || 'Printer Siap';
    const who = data.operatorName || '';
    const appInfo = data.appShortLabel || data.appLabel || '';
    const hostSummary = [who, appInfo].filter(Boolean).join(' • ');
    if (titleEl) titleEl.textContent = 'Kasir Utama Aktif';
    if (descEl) descEl.textContent = hostSummary
      ? `${hostSummary} • ${printerInfo}`
      : `Toko: ${storeName} • ${printerInfo}`;
    if (dotEl) dotEl.className = 'w-2.5 h-2.5 rounded-full bg-emerald-500';
    if (badgeEl) {
      badgeEl.textContent = data.printerPaused ? 'Dijeda' : 'Terhubung';
      badgeEl.className = data.printerPaused
        ? 'text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-900'
        : 'text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800';
    }
    if (lanBadge) {
      lanBadge.textContent = data.appPlatform === 'android-app' ? 'Hotspot & Cloud' : 'Cloud Relay';
      lanBadge.className = 'text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300';
    }
  } else {
    if (titleEl) titleEl.textContent = 'Kasir Utama Belum Aktif';
    if (descEl) {
      const lastWho = data?.operatorName ? `${data.operatorName} (${data.appShortLabel || data.appLabel || 'POS'})` : '';
      descEl.textContent = lastWho
        ? `Terakhir aktif: ${lastWho}. Printer lokal tetap bisa dipakai jika tersedia.`
        : 'Pastikan perangkat Kasir Utama membuka aplikasi toko ini.';
    }
    if (dotEl) dotEl.className = 'w-2.5 h-2.5 rounded-full bg-rose-500';
    if (badgeEl) {
      badgeEl.textContent = 'Offline';
      badgeEl.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-100 text-rose-800';
    }
    if (lanBadge) {
      lanBadge.textContent = 'Belum Terhubung';
      lanBadge.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-stone-100 text-stone-600';
    }
  }
  syncLivePrinterStatusUI();
  renderMainPosPrinterStatusStrip();
  renderStorePrinterNetworkList();
  renderReceiptPrintTargetBar();
  renderActiveHostIdentityUI(data);
}

export function stopHostPresenceListener() {
  if (hostAuthorityUnsub) {
    try { hostAuthorityUnsub(); } catch (_) {}
    hostAuthorityUnsub = null;
  }
  if (hostPresenceUnsub) {
    try { hostPresenceUnsub(); } catch (_) {}
    hostPresenceUnsub = null;
  }
  if (devicesPresenceUnsub) {
    try { devicesPresenceUnsub(); } catch (_) {}
    devicesPresenceUnsub = null;
  }
}

export function setupHostPresenceListener() {
  stopHostPresenceListener();
  if (!state.storeId) return;

  const currentEpoch = currentRoleEpoch;
  const myId = getDeviceId();
  try {
    // 1. Listener otoritatif v2 (`host_authority`): mengatur promosi handoff resmi & demosi anti split-brain.
    hostAuthorityUnsub = listenToHostAuthority((authData) => {
      if (currentRoleEpoch !== currentEpoch) return;
      lastKnownHostAuthority = authData || null;

      // Promosi otomatis bila Kasir Utama sebelumnya resmi mengalihkan peran ke perangkat ini
      if (
        authData
        && authData.deviceId === myId
        && !authData.releasedAt
        && isRecordFreshOnline(authData)
        && getDevicePrinterMode() !== 'host'
      ) {
        persistDeviceRoleLocal('host');
        markDeviceRoleConfirmed(state.storeId);
        setStoredHostClaimedAt(Number(authData.claimedAt || getSyncedNowMs()));
        invalidateLocalHardwareCache();
        pulseHostPresence(true);
        pulseDevicePresence(true);
        showToast(
          `Perangkat ini kini menjadi Kasir Utama${authData.transferredFromDeviceName ? ' (dialihkan dari ' + authData.transferredFromDeviceName + ')' : ''}.`,
          'success',
          4500
        );
        updatePrinterUIStatus(true);
        return;
      }

      // Demosi otoritatif bila perangkat lain memegang `host_authority` lebih baru / aktif
      const incomingClaimedAt = Number(authData?.claimedAt || authData?.updatedAt || 0);
      const myClaimedAt = getStoredHostClaimedAt();
      if (
        getDevicePrinterMode() === 'host'
        && authData
        && authData.deviceId
        && authData.deviceId !== myId
        && isRecordFreshOnline(authData)
        && (myClaimedAt === 0 || incomingClaimedAt >= myClaimedAt)
      ) {
        persistDeviceRoleLocal('pelayan');
        markDeviceRoleConfirmed(state.storeId);
        setStoredHostClaimedAt(0);
        invalidateLocalHardwareCache();
        pulseDevicePresence(true);
        showToast(
          `Kasir Utama aktif di ${authData.deviceName || 'perangkat lain'}. Perangkat ini sekarang Kasir Sekunder (printer lokal tetap terhubung).`,
          'info',
          4500
        );
        updatePrinterUIStatus(true);
        return;
      }

      const effective = getEffectiveHostRecord();
      if (getDevicePrinterMode() === 'pelayan') {
        renderPelayanConnectionStatus(effective);
      }
      renderActiveHostIdentityUI(effective);
      syncLivePrinterStatusUI();
      renderMainPosPrinterStatusStrip();
      renderStorePrinterNetworkList();
      renderReceiptPrintTargetBar();
    });

    // 2. Listener legacy (`host_presence`): hanya untuk menampilkan tablet/HP versi lama.
    // TIDAK PERNAH menurunkan Kasir Utama v2 yang aktif di `host_authority`.
    hostPresenceUnsub = listenToHostPresence((legacyData) => {
      if (currentRoleEpoch !== currentEpoch) return;
      lastKnownHostPresence = legacyData || null;

      const effective = getEffectiveHostRecord();
      if (getDevicePrinterMode() === 'pelayan') {
        if (effective && effective.ip && effective.appPlatform === 'android-app') {
          localStorage.setItem('aristotle_local_host_ip', effective.ip);
          if (!state.printerConfig) state.printerConfig = {};
          state.printerConfig.localHostIp = effective.ip;
        }
        renderPelayanConnectionStatus(effective);
      }
      renderActiveHostIdentityUI(effective);
      syncLivePrinterStatusUI();
      renderMainPosPrinterStatusStrip();
      renderStorePrinterNetworkList();
      renderReceiptPrintTargetBar();
    });

    devicesPresenceUnsub = listenToDevicesPresence((devicesMap) => {
      if (currentRoleEpoch !== currentEpoch) return;
      lastKnownDevicesPresence = devicesMap || {};
      syncLivePrinterStatusUI();
      renderMainPosPrinterStatusStrip();
      renderStorePrinterNetworkList();
      renderReceiptPrintTargetBar();
    });
  } catch (_) {}
}

let isReconnectingHost = false;

/**
 * Uji probe satu IP (Native Socket TCP jika APK, atau Fetch AbortController)
 */
async function probeSingleHostIp(ip) {
  if (!ip) throw new Error('Empty IP');

  // Yield ke browser event loop agar rendering dan touch tetap 100% responsif
  await new Promise(resolve => setTimeout(resolve, 0));

  // 1. Native Socket Check (Zero Mixed-Content, Sangat Cepat)
  if (window.AndroidBridge && typeof window.AndroidBridge.probeLocalHost === 'function') {
    try {
      const isLive = window.AndroidBridge.probeLocalHost(ip, 8088, 250);
      if (isLive) return ip;
    } catch (_) {}
    if (window.location?.protocol === 'https:') {
      throw new Error('Unreachable: ' + ip);
    }
  }

  // 2. Web Fetch Fallback
  const ctrl = new AbortController();
  const tm = setTimeout(() => ctrl.abort(), 400);
  try {
    const res = await fetch(`http://${ip}:8088/ping`, { signal: ctrl.signal });
    clearTimeout(tm);
    if (res && res.ok) return ip;
  } catch (_) {
    clearTimeout(tm);
  }
  throw new Error('Unreachable: ' + ip);
}

/**
 * Hubungkan Kembali (1-Tap Reconnect & Parallel Diagnose - Bebas Lag)
 */
export async function reconnectPrinterHost(silent = false, customTargetIp = null, expectedEpoch = null) {
  // Jika epoch sudah usang atau bukan mode pelayan, batalkan seketika
  if (expectedEpoch !== null && expectedEpoch !== currentRoleEpoch) return false;
  if (getDevicePrinterMode() !== 'pelayan') return false;

  if (isReconnectingHost) return false;
  isReconnectingHost = true;

  if (!silent) playClick('tap');

  const btnText = document.getElementById('btnReconnectHostText');
  const badge = document.getElementById('localLanStatusBadge');
  if (btnText) btnText.textContent = 'Menghubungkan...';
  if (badge) {
    badge.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-300 animate-pulse';
    badge.textContent = 'Memeriksa...';
  }

  try {
    // 1. Kumpulkan kandidat IP prioritas tinggi secara cerdas
    const candidateSet = new Set();

    if (customTargetIp && customTargetIp.trim()) {
      candidateSet.add(customTargetIp.trim());
    }

    // IP presence cloud terakhir (IP aktual yang baru saja diumumkan oleh Kasir Utama)
    if (lastKnownHostPresence?.ip && lastKnownHostPresence.ip.trim()) {
      candidateSet.add(lastKnownHostPresence.ip.trim());
    }

    // IP tersimpan di config / localStorage
    const savedIp = (state.printerConfig?.localHostIp || localStorage.getItem('aristotle_local_host_ip') || '').trim();
    if (savedIp) {
      candidateSet.add(savedIp);
    }

    // Default Gateway Wi-Fi perangkat (Sangat akurat saat HP staf nempel ke hotspot kasir)
    if (window.AndroidBridge && typeof window.AndroidBridge.getWifiGatewayIp === 'function') {
      try {
        const gw = window.AndroidBridge.getWifiGatewayIp();
        if (gw && gw.trim() && !gw.startsWith('127.')) {
          candidateSet.add(gw.trim());
        }
      } catch (_) {}
    }

    // Ekstrak prefix gateway dari IP lokal perangkat sendiri (misal 192.168.49.123 -> 192.168.49.1)
    if (window.AndroidBridge && typeof window.AndroidBridge.getLocalIpAddress === 'function') {
      try {
        const myIp = window.AndroidBridge.getLocalIpAddress();
        if (myIp && myIp.includes('.')) {
          const parts = myIp.split('.');
          if (parts.length === 4) {
            candidateSet.add(`${parts[0]}.${parts[1]}.${parts[2]}.1`);
          }
        }
      } catch (_) {}
    }

    // Default hotspot IP candidates (Android Tethering 192.168.43.1 & iOS 172.20.10.1)
    if (detectHotspotConnection() || window.AndroidBridge || getDevicePrinterMode() === 'pelayan') {
      candidateSet.add('192.168.43.1');
      candidateSet.add('172.20.10.1');
      candidateSet.add('192.168.49.1');
    }

    const candidateIps = Array.from(candidateSet).filter(Boolean);

    // 2. Eksekusi Probe Sekuensial dengan Short-Circuit (Cepat ~5-10ms jika ketemu)
    let localConnected = false;
    let winningIp = null;

    for (const ip of candidateIps) {
      if (getDevicePrinterMode() !== 'pelayan' || (expectedEpoch !== null && expectedEpoch !== currentRoleEpoch)) {
        return false;
      }
      try {
        const liveIp = await probeSingleHostIp(ip);
        if (liveIp) {
          localConnected = true;
          winningIp = liveIp;
          localStorage.setItem('aristotle_local_host_ip', winningIp);
          if (!state.printerConfig) state.printerConfig = {};
          state.printerConfig.localHostIp = winningIp;
          break; // Host ditemukan, hentikan probe kandidat lain
        }
      } catch (_) {}
    }

    if (getDevicePrinterMode() !== 'pelayan' || (expectedEpoch !== null && expectedEpoch !== currentRoleEpoch)) {
      return false;
    }

    // 3. Ambil data presence Cloud terbaru (One-Shot Direct Fetch)
    let freshPresence = null;
    try {
      freshPresence = await fetchHostPresenceDirect();
      if (freshPresence && getDevicePrinterMode() === 'pelayan') {
        lastKnownHostPresence = freshPresence;
        // Jika belum terhubung lokal tapi cloud mengumumkan IP baru, coba probe sekali lagi
        if (!localConnected && freshPresence.ip && !candidateSet.has(freshPresence.ip)) {
          try {
            const probeOk = await probeSingleHostIp(freshPresence.ip);
            if (probeOk && getDevicePrinterMode() === 'pelayan') {
              localConnected = true;
              winningIp = freshPresence.ip;
              localStorage.setItem('aristotle_local_host_ip', freshPresence.ip);
              if (!state.printerConfig) state.printerConfig = {};
              state.printerConfig.localHostIp = freshPresence.ip;
            }
          } catch (_) {}
        }
      }
    } catch (_) {}

    // Pastikan masih dalam mode pelayan sebelum render hasil
    if (getDevicePrinterMode() !== 'pelayan' || (expectedEpoch !== null && expectedEpoch !== currentRoleEpoch)) {
      return false;
    }

    const isCloudOnline = Boolean(lastKnownHostPresence && lastKnownHostPresence.updatedAt && (Date.now() - lastKnownHostPresence.updatedAt < 90000));

    renderPelayanConnectionStatus(lastKnownHostPresence);

    if (btnText) btnText.textContent = 'Hubungkan Kembali';
    if (badge) {
      if (localConnected) {
        badge.className = 'text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300';
        badge.textContent = winningIp ? `Hotspot (${winningIp})` : 'Hotspot Direct';
      } else if (isCloudOnline) {
        badge.className = 'text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300';
        badge.textContent = 'Cloud Relay';
      } else {
        badge.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-stone-100 text-stone-600';
        badge.textContent = 'Belum Terhubung';
      }
    }

    if (!silent) {
      if (localConnected) {
        showToast(`Terhubung ke Kasir Utama via Hotspot (${winningIp || 'Lokal'})!`, 'success', 2500);
      } else if (isCloudOnline) {
        showToast('Terhubung ke Kasir Utama via Cloud Relay!', 'success', 2500);
      } else {
        showToast('Kasir Utama belum terdeteksi. Pastikan HP Kasir membuka aplikasi.', 'warning', 3000);
      }
    }

    return localConnected || isCloudOnline;

  } finally {
    isReconnectingHost = false;
  }
}

export function autoDiscoverLocalPrinterHost(silent = false) {
  return reconnectPrinterHost(silent);
}

/**
 * Uji Koneksi IP Wi-Fi Lokal
 */
export async function testLocalLanPing(silent = false, targetIp = null) {
  return reconnectPrinterHost(silent, targetIp);
}

/**
 * Update Status Badge UI
 */
function updatePrinterStatusBadge(type, name) {
  const badge = document.getElementById('printerConnectionBadge');
  if (badge) {
    badge.innerHTML = `
      <span class="w-2 h-2 rounded-full bg-emerald-500"></span>
      <span>${type.toUpperCase()}: ${name}</span>
    `;
    badge.className = 'px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-800 border border-emerald-300 font-extrabold text-[11px] flex items-center gap-1.5';
  }
}

// ==================== SISTEM PAIRING QR CODE (SENIOR & CASUAL FRIENDLY) ====================

/**
 * Buka Modal Tampilan QR Code di HP Kasir Utama (Host)
 */
export function openHostQrPairingModal() {
  playClick('tap');
  const modal = document.getElementById('hostQrPairingModal');
  if (!modal) return;

  const storeId = state.storeId;
  const storeName = state.storeProfile?.name || storeId;
  let hostIp = '';
  if (window.AndroidBridge && typeof window.AndroidBridge.getLocalIpAddress === 'function') {
    try {
      const ip = window.AndroidBridge.getLocalIpAddress();
      if (ip && ip !== '127.0.0.1') hostIp = ip;
    } catch (_) {}
  }
  if (!hostIp) {
    hostIp = state.printerConfig?.localHostIp || localStorage.getItem('aristotle_local_host_ip') || '';
  }
  if (!hostIp && detectHotspotConnection()) {
    hostIp = '192.168.43.1';
  }

  // Gunakan Canonical Production Web URL jika berjalan di APK (file:// atau appassets.androidplatform.net)
  let baseUrl = window.location.origin + window.location.pathname;
  if (!baseUrl || baseUrl.startsWith('file:') || baseUrl.startsWith('null') || baseUrl.includes('/android_asset/') || window.location.hostname === 'appassets.androidplatform.net') {
    baseUrl = 'https://miezlearning.github.io/aristotle-pos/';
  }

  // URL pairing lengkap yang memuat store, role, auth, token, dan hostIp
  const params = new URLSearchParams();
  params.set('store', storeId);
  params.set('role', 'pelayan');
  params.set('auth', '1');
  const token = getLocalPosToken(storeId);
  if (token) params.set('token', token);
  if (hostIp) params.set('hostIp', hostIp);
  const pairingUrl = `${baseUrl.split('?')[0]}?${params.toString()}`;

  const container = document.getElementById('hostQrCanvasContainer');
  if (container) {
    renderQRToContainer(container, pairingUrl, 220);
  }

  const nameEl = document.getElementById('hostQrStoreName');
  if (nameEl) nameEl.textContent = storeName;

  const ipEl = document.getElementById('hostQrIpDisplay');
  if (ipEl) {
    const isHs = hostIp && hostIp.startsWith('192.168.43.');
    const netLabel = isHs ? `Hotspot (${hostIp})` : (hostIp ? `Wi-Fi Lokal (${hostIp})` : 'Cloud Firebase');
    ipEl.textContent = `Toko: ${storeName} • Jalur: ${netLabel}`;
  }

  modal.classList.remove('hidden');
}

export function closeHostQrPairingModal() {
  playClick('tap');
  const modal = document.getElementById('hostQrPairingModal');
  if (modal) modal.classList.add('hidden');
}

// State Live Camera Scanner untuk HP Pelayan
let qrScanStream = null;
let qrScanAnimFrame = null;
let isScanning = false;

/**
 * Buka Modal Live Camera Scanner di HP Pelayan
 */
export async function openQrPairingScannerModal() {
  playClick('tap');
  const modal = document.getElementById('qrPairingScannerModal');
  if (!modal) return;
  modal.classList.remove('hidden');

  const video = document.getElementById('qrScanVideo');
  const errorEl = document.getElementById('qrScanError');
  if (errorEl) errorEl.classList.add('hidden');

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    if (errorEl) {
      errorEl.textContent = 'Browser ini belum mendukung akses kamera langsung. Silakan gunakan tombol pilih foto QR.';
      errorEl.classList.remove('hidden');
    }
    return;
  }

  try {
    isScanning = true;
    qrScanStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } }
    });
    if (video) {
      video.srcObject = qrScanStream;
      video.setAttribute('playsinline', true);
      await video.play();
      qrScanAnimFrame = requestAnimationFrame(tickQrScanner);
    }
  } catch (err) {
    console.warn('Camera open error:', err);
    isScanning = false;
    if (errorEl) {
      errorEl.textContent = 'Izin kamera belum aktif. Berikan izin kamera di pengaturan browser/HP, atau gunakan tombol pilih foto QR di bawah.';
      errorEl.classList.remove('hidden');
    }
  }
}

function tickQrScanner() {
  if (!isScanning) return;
  const video = document.getElementById('qrScanVideo');
  const canvas = document.getElementById('qrScanCanvasHidden');
  if (!video || !canvas) return;

  if (video.readyState === video.HAVE_ENOUGH_DATA) {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    if (window.jsQR) {
      const code = window.jsQR(imageData.data, imageData.width, imageData.height, {
        inversionAttempts: 'dontInvert'
      });
      if (code && code.data) {
        isScanning = false;
        handleScannedPairingData(code.data);
        return;
      }
    }
  }

  qrScanAnimFrame = requestAnimationFrame(tickQrScanner);
}

export function closeQrPairingScannerModal() {
  playClick('tap');
  isScanning = false;
  if (qrScanAnimFrame) {
    cancelAnimationFrame(qrScanAnimFrame);
    qrScanAnimFrame = null;
  }
  if (qrScanStream) {
    qrScanStream.getTracks().forEach(t => t.stop());
    qrScanStream = null;
  }
  const modal = document.getElementById('qrPairingScannerModal');
  if (modal) modal.classList.add('hidden');
}

/**
  * Tangani Data QR yang Terbaca (Pairing Printer & Pra-isi Login Toko).
  * Keamanan tautan (Opsi A): QR TIDAK PERNAH memberi sesi toko.
  * Hasil scan hanya mengisi nama toko + info printer, masuk tetap wajib PIN.
  */
export function handleScannedPairingData(rawText) {
  closeQrPairingScannerModal();
  if (!rawText || typeof rawText !== 'string') {
    showToast('Kode QR kosong atau tidak terbaca.', 'warning', 3000);
    return;
  }

  try {
    let store = '';
    let role = 'pelayan';
    let hostIp = '';

    const trimmed = rawText.trim();

    // 1. Format JSON standar
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const obj = JSON.parse(trimmed);
        store = obj.store || obj.storeId || obj.id || '';
        if (obj.role) role = (obj.role === 'client' || obj.role === 'pelayan') ? 'pelayan' : 'host';
        hostIp = obj.hostIp || obj.ip || '';
      } catch (_) {}
    }

    // 2. Format URL atau Query string (?store=... atau store=...)
    if (!store) {
      let queryString = '';
      if (trimmed.includes('?')) {
        queryString = trimmed.substring(trimmed.indexOf('?') + 1);
      } else if (trimmed.includes('store=')) {
        queryString = trimmed;
      }

      if (queryString) {
        const searchParams = new URLSearchParams(queryString);
        store = searchParams.get('store') || '';
        const rawRole = searchParams.get('role');
        if (rawRole) {
          role = (rawRole === 'client' || rawRole === 'pelayan') ? 'pelayan' : 'host';
        }
        hostIp = searchParams.get('hostIp') || '';
      }
    }

    // 3. Regex Fallback
    if (!store) {
      const matchStore = trimmed.match(/[?&]?store=([^&#\s]+)/i);
      if (matchStore && matchStore[1]) {
        store = decodeURIComponent(matchStore[1]);
      }
      const matchIp = trimmed.match(/[?&]?hostIp=([^&#\s]+)/i);
      if (matchIp && matchIp[1]) {
        hostIp = decodeURIComponent(matchIp[1]);
      }
    }

    if (!store) {
      showToast('Kode QR tidak valid (Data toko tidak ditemukan).', 'warning', 3000);
      return;
    }

    const cleanStore = store.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');

    // 1. Keamanan tautan (Opsi A): isi QR TIDAK PERNAH memberi sesi toko.
    //    Yang diterapkan hanya info routing printer lokal (bukan kredensial).
    if (hostIp) {
      localStorage.setItem('aristotle_local_host_ip', hostIp);
      if (!state.printerConfig) state.printerConfig = {};
      state.printerConfig.localHostIp = hostIp;
    }

    // 2. Terapkan peran printer (relay cetak saja, BUKAN hak aplikasi)
    setDevicePrinterMode(role);

    // 3. Arahkan ke login PIN: pra-isi nama toko + buka modal login
    closePrinterConfigModal();
    if (window.KasirApp && typeof window.KasirApp.openUniversalLoginModal === 'function') {
      window.KasirApp.openUniversalLoginModal('login');
    }
    if (window.KasirApp && typeof window.KasirApp.selectStoreForLogin === 'function') {
      window.KasirApp.selectStoreForLogin(cleanStore);
    } else {
      const storeInput = document.getElementById('loginStoreIdInput');
      const pinInput = document.getElementById('loginPinInput');
      if (storeInput) storeInput.value = cleanStore;
      if (pinInput) { pinInput.value = ''; pinInput.focus(); }
    }

    // 4. Coba sambungkan relay printer ke kasir utama
    setTimeout(() => {
      reconnectPrinterHost(false, hostIp || null);
    }, 120);

    showToast(`Toko [${cleanStore.replace(/_/g, ' ').toUpperCase()}] ditemukan. Masukkan PIN untuk masuk.`, 'info', 4000);
  } catch (err) {
    console.error('Scan parse error:', err);
    showToast('Gagal memproses kode QR.', 'warning', 3000);
  }
}

/**
 * Pindai dari File / Gambar Galeri HP jika kamera tidak dapat dibuka
 */
export function handleQrScanFromFile(event) {
  const file = event.target?.files?.[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = (e) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0);
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      if (window.jsQR) {
        const code = window.jsQR(imageData.data, imageData.width, imageData.height, {
          inversionAttempts: 'attemptBoth'
        });
        if (code && code.data) {
          handleScannedPairingData(code.data);
          return;
        }
      }
      showToast('Tidak ada kode QR pairing yang terdeteksi pada gambar.', 'warning', 4000);
    };
    img.src = e.target.result;
  };
  reader.readAsDataURL(file);
}

/**
 * Konversi Data Rekap Shift / Tutup Kasir (Z-Report) menjadi ESC/POS Byte Array
 */
export async function buildShiftZReportEscPosBytes(shiftSummary) {
  const cfg = state.printerConfig || {};
  const width = cfg.paperWidth === '80mm' ? 48 : 32;
  const divider = '-'.repeat(width) + '\n';
  const doubleDivider = '='.repeat(width) + '\n';
  const commands = [];

  const addBytes = (...bytes) => {
    for (let b of bytes) commands.push(b);
  };

  const addText = (text) => {
    const clean = String(text || '')
      .replace(/[\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/g, ' ')
      .replace(/[^\x20-\x7E\n]/g, '');
    for (let i = 0; i < clean.length; i++) {
      commands.push(clean.charCodeAt(i));
    }
  };

  const padCenter = (text) => {
    const str = String(text || '').trim();
    if (str.length >= width) return str.substring(0, width);
    const leftPad = Math.floor((width - str.length) / 2);
    const rightPad = width - str.length - leftPad;
    return ' '.repeat(leftPad) + str + ' '.repeat(rightPad);
  };

  const padBetween = (left, right) => {
    const lStr = String(left || '').trim();
    const rStr = String(right || '').trim();
    const space = width - lStr.length - rStr.length;
    if (space < 1) {
      return lStr.substring(0, Math.max(1, width - rStr.length - 1)) + ' ' + rStr;
    }
    return lStr + ' '.repeat(space) + rStr;
  };

  // Init ESC @ PC437
  addBytes(0x1B, 0x40);
  addBytes(0x1B, 0x74, 0x00);

  const zSpacing = cfg.sectionSpacing !== undefined ? Number(cfg.sectionSpacing) : 1;
  if (zSpacing === 0) {
    addBytes(0x1B, 0x33, 24);
  } else if (zSpacing === 2) {
    addBytes(0x1B, 0x33, 34);
  } else {
    addBytes(0x1B, 0x32);
  }

  const storeName = cfg.headerStoreName || state.storeProfile?.name || 'TOKO UTAMA';
  const cashier = shiftSummary.cashierName || state.auth?.ownerName || 'Kasir';

  const formatDt = (iso) => {
    if (!iso) return '-';
    const d = new Date(iso);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  // Header Laporan
  addBytes(0x1B, 0x61, 0x01); // Center
  addText(doubleDivider);
  addBytes(0x1B, 0x45, 0x01); // Bold ON
  addBytes(0x1D, 0x21, 0x11); // Double size
  addText('LAPORAN Z\n');
  addBytes(0x1D, 0x21, 0x00); // Normal size
  addText('REKAP TUTUP SHIFT KASIR\n');
  addBytes(0x1B, 0x45, 0x00); // Bold OFF
  addText(storeName.toUpperCase() + '\n');
  addText(doubleDivider);

  // Detail Shift (Align Left)
  addBytes(0x1B, 0x61, 0x00); // Left
  addText(padBetween('No. Shift', '#' + (shiftSummary.shiftId ? shiftSummary.shiftId.replace('SHIFT-', '') : '001')) + '\n');
  addText(padBetween('Kasir', cashier) + '\n');
  addText(padBetween('Buka Shift', formatDt(shiftSummary.startTime)) + '\n');
  addText(padBetween('Tutup Shift', formatDt(shiftSummary.endTime)) + '\n');
  addText(divider);

  // Penjualan & Modal
  addText(padBetween('Modal Awal (Kas)', formatRp(shiftSummary.initialCash || 0)) + '\n');
  addText(padBetween('Penjualan Tunai', formatRp(shiftSummary.cashSales || 0)) + '\n');
  addText(padBetween('Penjualan QRIS', formatRp(shiftSummary.qrisSales || 0)) + '\n');
  if (shiftSummary.totalExpenses > 0) {
    addText(padBetween('Pengeluaran Kas', '-' + formatRp(shiftSummary.totalExpenses)) + '\n');
  }
  addText(divider);

  // Total Omset Penjualan
  addBytes(0x1B, 0x45, 0x01); // Bold ON
  addText(padBetween('TOTAL OMSET', formatRp(shiftSummary.totalSales || 0)) + '\n');
  addText(padBetween('Total Transaksi', `${shiftSummary.txCount || 0} Struk`) + '\n');
  addBytes(0x1B, 0x45, 0x00); // Bold OFF
  if ((shiftSummary.voidCount || 0) > 0) {
    addText(padBetween('Void (audit, non-omzet)', `${shiftSummary.voidCount}x / ${formatRp(shiftSummary.voidNominal || 0)}`) + '\n');
  }
  addText(divider);

  // Audit Uang Fisik Laci
  addText(padBetween('Kas Seharusnya', formatRp(shiftSummary.expectedCash || 0)) + '\n');
  if (shiftSummary.actualCash !== null && shiftSummary.actualCash !== undefined) {
    addText(padBetween('Kas Fisik Aktual', formatRp(shiftSummary.actualCash)) + '\n');
    const diff = shiftSummary.difference || 0;
    let diffStatus = 'Rp 0 (PAS)';
    if (diff > 0) diffStatus = `+${formatRp(diff)} (LEBIH)`;
    else if (diff < 0) diffStatus = `-${formatRp(Math.abs(diff))} (KURANG)`;

    addBytes(0x1B, 0x45, 0x01); // Bold ON
    addText(padBetween('Selisih Kas', diffStatus) + '\n');
    addBytes(0x1B, 0x45, 0x00); // Bold OFF
  }
  addText(divider);

  if (shiftSummary.closingNotes) {
    addText(`Catatan: ${shiftSummary.closingNotes}\n`);
    addText(divider);
  }

  // Footer & Tanda Tangan
  addBytes(0x1B, 0x61, 0x01); // Center
  addText('Dicetak Otomatis • Aristotle POS\n\n');
  addText('(___________________)\n');
  addText(`Ttd. Kasir (${cashier})\n`);

  addBytes(0x1B, 0x64, getEscPosFeedLines(cfg));
  return new Uint8Array(commands);
}

/**
 * Render HTML printable Z-Report area
 */
export function renderPrintableShiftZReport(shiftSummary) {
  let container = document.getElementById('shiftZReportPrintArea');
  if (!container) {
    container = document.createElement('div');
    container.id = 'shiftZReportPrintArea';
    container.className = 'hidden';
    document.body.appendChild(container);
  }

  const storeName = state.printerConfig?.headerStoreName || state.storeProfile?.name || 'TOKO UTAMA';
  const cashier = shiftSummary.cashierName || state.auth?.ownerName || 'Kasir';

  const formatDt = (iso) => {
    if (!iso) return '-';
    const d = new Date(iso);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  const diff = shiftSummary.difference || 0;
  let diffStatus = 'Rp 0 (PAS)';
  if (diff > 0) diffStatus = `+${formatRp(diff)} (LEBIH)`;
  else if (diff < 0) diffStatus = `-${formatRp(Math.abs(diff))} (KURANG)`;

  container.innerHTML = `
    <div style="width: 100%; font-family: 'Segoe UI', Arial, sans-serif; font-size: 10px; line-height: 1.3; color: #000; padding: 0;">
      <div style="text-align: center; font-weight: bold; border-bottom: 1px dashed #000; padding-bottom: 5px; margin-bottom: 5px;">
        <div style="font-size: 13px; font-weight: 900;">LAPORAN Z</div>
        <div style="font-size: 10px;">REKAP TUTUP SHIFT KASIR</div>
        <div style="font-size: 11px; margin-top: 2px;">${escapeHtml(storeName.toUpperCase())}</div>
      </div>
      <div style="display: flex; justify-content: space-between; gap: 4px;"><span>No. Shift:</span><span>#${escapeHtml((shiftSummary.shiftId || '001').replace('SHIFT-', ''))}</span></div>
      <div style="display: flex; justify-content: space-between; gap: 4px;"><span>Kasir:</span><span>${escapeHtml(cashier)}</span></div>
      <div style="display: flex; justify-content: space-between; gap: 4px;"><span>Buka:</span><span>${formatDt(shiftSummary.startTime)}</span></div>
      <div style="display: flex; justify-content: space-between; gap: 4px;"><span>Tutup:</span><span>${formatDt(shiftSummary.endTime)}</span></div>
      <div style="border-top: 1px dashed #000; margin: 5px 0;"></div>
      <div style="display: flex; justify-content: space-between; gap: 4px;"><span>Modal Awal:</span><span>${formatRp(shiftSummary.initialCash || 0)}</span></div>
      <div style="display: flex; justify-content: space-between; gap: 4px;"><span>Tunai:</span><span>${formatRp(shiftSummary.cashSales || 0)}</span></div>
      <div style="display: flex; justify-content: space-between; gap: 4px;"><span>QRIS:</span><span>${formatRp(shiftSummary.qrisSales || 0)}</span></div>
      ${shiftSummary.totalExpenses > 0 ? `<div style="display: flex; justify-content: space-between; gap: 4px;"><span>Pengeluaran:</span><span>-${formatRp(shiftSummary.totalExpenses)}</span></div>` : ''}
      <div style="border-top: 1px dashed #000; margin: 5px 0;"></div>
      <div style="display: flex; justify-content: space-between; gap: 4px; font-weight: 900;"><span>TOTAL OMSET:</span><span>${formatRp(shiftSummary.totalSales || 0)}</span></div>
      <div style="display: flex; justify-content: space-between; gap: 4px;"><span>Total Struk:</span><span>${shiftSummary.txCount || 0} Struk</span></div>
      ${(shiftSummary.voidCount || 0) > 0 ? `<div style="display: flex; justify-content: space-between; gap: 4px;"><span>Void (audit):</span><span>${shiftSummary.voidCount}x / ${formatRp(shiftSummary.voidNominal || 0)}</span></div>` : ''}
      <div style="border-top: 1px dashed #000; margin: 5px 0;"></div>
      <div style="display: flex; justify-content: space-between; gap: 4px;"><span>Kas Seharusnya:</span><span>${formatRp(shiftSummary.expectedCash || 0)}</span></div>
      <div style="display: flex; justify-content: space-between; gap: 4px; font-weight: bold;"><span>Kas Fisik:</span><span>${formatRp(shiftSummary.actualCash !== null ? shiftSummary.actualCash : shiftSummary.expectedCash)}</span></div>
      <div style="display: flex; justify-content: space-between; gap: 4px; font-weight: 900;"><span>Selisih:</span><span>${diffStatus}</span></div>
      ${shiftSummary.closingNotes ? `<div style="border-top: 1px dashed #000; margin: 5px 0;"></div><div>Catatan: ${escapeHtml(shiftSummary.closingNotes)}</div>` : ''}
      <div style="text-align: center; margin-top: 12px; border-top: 1px dashed #000; padding-top: 6px;">
        <div>Aristotle POS • Kasir Pintar UMKM</div>
        <div style="margin-top: 20px;">(___________________)</div>
        <div style="margin-top: 4px;">Ttd. Kasir (${escapeHtml(cashier)})</div>
      </div>
      <div class="receipt-tear-pad" aria-hidden="true">.</div>
    </div>
  `;
}

/**
 * Eksekusi langsung cetak Laporan Z (Tutup Shift) di hardware lokal perangkat ini.
 */
export async function executeDirectLocalShiftZReport(shiftSummary) {
  if (!shiftSummary) return false;
  renderPrintableShiftZReport(shiftSummary);

  const hasDirectZ = Boolean(
    window.AndroidBridge
    || window.WindowsBridge
    || bluetoothCharacteristic
    || (usbDevice && usbDevice.opened && usbEndpointOut !== null)
    || serialWriter
  );
  const sessionId = hasDirectZ ? beginPrintSession('Mencetak Laporan Z...') : null;

  try {
    if (window.WindowsBridge && resolveDesktopPrintMethod(state.printerConfig?.printMethod) === 'winspool') {
      try {
        const bytes = await buildShiftZReportEscPosBytes(shiftSummary);
        if (isPrintSessionCancelled(sessionId)) return false;
        const ok = await sendNativeWindowsRawDataAsync(bytes);
        if (isPrintSessionCancelled(sessionId)) return false;
        if (ok) {
          showToast('Laporan Z berhasil dicetak!', 'success');
          return true;
        }
        showToast('Gagal cetak Laporan Z: ' + (lastNativeBluetoothError || 'Printer USB Windows tidak merespons.'), 'error', 3500);
        return false;
      } catch (e) {
        if (e?.name === 'AbortError' || isPrintSessionCancelled(sessionId)) return false;
        console.warn('Windows print Z-Report error:', e);
        showToast('Gagal cetak Laporan Z: ' + (e.message || 'Kesalahan printer'), 'error', 3500);
        return false;
      }
    }

    if (window.AndroidBridge) {
      try {
        const bytes = await buildShiftZReportEscPosBytes(shiftSummary);
        if (isPrintSessionCancelled(sessionId)) return false;
        const ok = await sendNativeBluetoothDataAsync(bytes);
        if (isPrintSessionCancelled(sessionId)) return false;
        if (ok) {
          showToast('Laporan Z berhasil dicetak!', 'success');
          return true;
        } else {
          const errMsg = lastNativeBluetoothError || 'Printer Bluetooth tidak merespons.';
          showToast('Gagal cetak Laporan Z: ' + errMsg, 'error', 3500);
          return false;
        }
      } catch (e) {
        if (e?.name === 'AbortError' || isPrintSessionCancelled(sessionId)) return false;
        console.warn('Native Android Bluetooth print Z-Report error:', e);
        showToast('Gagal cetak Laporan Z: ' + (e.message || 'Kesalahan printer'), 'error', 3500);
        return false;
      }
    }

    if (bluetoothCharacteristic) {
      try {
        const bytes = await buildShiftZReportEscPosBytes(shiftSummary);
        await sendBluetoothData(bytes, sessionId);
        showToast('Laporan Z tercetak (Bluetooth)!', 'success');
        return true;
      } catch (e) {
        if (e?.name === 'AbortError' || isPrintSessionCancelled(sessionId)) return false;
        console.warn('Bluetooth print Z-Report gagal:', e);
      }
    }

    if (usbDevice && usbDevice.opened && usbEndpointOut !== null) {
      try {
        const bytes = await buildShiftZReportEscPosBytes(shiftSummary);
        await sendWebUsbData(bytes, sessionId);
        showToast('Laporan Z tercetak (WebUSB)!', 'success');
        return true;
      } catch (e) {
        if (e?.name === 'AbortError' || isPrintSessionCancelled(sessionId)) return false;
        console.warn('WebUSB print Z-Report gagal:', e);
      }
    }

    if (serialWriter) {
      try {
        const bytes = await buildShiftZReportEscPosBytes(shiftSummary);
        await sendSerialData(bytes, sessionId);
        showToast('Laporan Z tercetak (USB Serial)!', 'success');
        return true;
      } catch (e) {
        if (e?.name === 'AbortError' || isPrintSessionCancelled(sessionId)) return false;
        console.warn('Serial print Z-Report gagal:', e);
      }
    }

    if (isMobileBrowser()) {
      showToast('Printer lokal belum aktif di perangkat ini.', 'warning', 3000);
      return false;
    }

    const printEl = document.getElementById('shiftZReportPrintArea');
    if (printEl) {
      triggerBrowserPrint('shift-z', state.printerConfig?.paperWidth || '58mm');
      return true;
    }
    return false;
  } finally {
    if (sessionId) endPrintSession(sessionId);
  }
}

/**
 * Cetak Struk Rekap Tutup Shift (Z-Report) lintas perangkat (Utama maupun Sekunder).
 */
export async function printShiftZReport(shiftSummary, explicitTarget = null) {
  if (!shiftSummary) {
    showToast('Data shift tidak ditemukan', 'warning');
    return false;
  }
  renderPrintableShiftZReport(shiftSummary);
  return await dispatchPrintOperation({
    type: 'shift_z',
    shiftSummary,
    explicitTarget
  });
}


