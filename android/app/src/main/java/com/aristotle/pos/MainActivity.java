package com.aristotle.pos;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.AlertDialog;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import android.provider.Settings;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothSocket;
import android.bluetooth.BluetoothClass;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.content.pm.Signature;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkInfo;
import android.net.RouteInfo;
import android.net.Uri;
import android.net.DhcpInfo;
import android.net.wifi.WifiManager;
import android.hardware.usb.UsbManager;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbInterface;
import android.hardware.usb.UsbEndpoint;
import android.hardware.usb.UsbDeviceConnection;
import android.hardware.usb.UsbConstants;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.IntentFilter;
import java.util.HashMap;
import java.net.InetSocketAddress;
import android.graphics.Bitmap;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.InputStreamReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import android.util.Base64;
import android.util.Log;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.WindowManager;
import android.webkit.GeolocationPermissions;
import android.webkit.JavascriptInterface;
import android.webkit.JsResult;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.webkit.WebViewAssetLoader;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.IOException;
import java.io.OutputStream;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

public class MainActivity extends AppCompatActivity {

    private static final String TAG = "AristotlePOS";
    private static final int PERMISSION_REQUEST_CODE = 101;
    private static final int FILE_CHOOSER_REQUEST_CODE = 1002;
    private static final int UNKNOWN_SOURCES_PERMISSION_REQUEST_CODE = 1003;
    private boolean pendingInstallAfterPermission = false;

    private static final String PRODUCTION_URL = "https://miezlearning.github.io/aristotle-pos/";
    private static final String APP_ASSETS_ORIGIN = "https://appassets.androidplatform.net";
    private static final String OFFLINE_FALLBACK_URL = APP_ASSETS_ORIGIN + "/assets/index.html";
    private static final String LEGACY_MIGRATION_URL = "file:///android_asset/migrate-origin.html";
    private static final String RESTORE_MIGRATION_URL = APP_ASSETS_ORIGIN + "/assets/migrate-origin.html?mode=restore";
    private static final String ORIGIN_PREFS_NAME = "AristotleOriginPrefs";
    private static final String KEY_ORIGIN_MIGRATED_V1 = "migrated_to_appassets_v1";

    private WebViewAssetLoader assetLoader;
    private volatile boolean isMigratingOrigin = false;
    private volatile boolean clearHistoryOnNextMainLoad = false;
    private volatile String pendingMigratedStorageJson = null;

    // Kepercayaan unduhan update (anti APK jahat): hanya rilis resmi repo ini.
    private static final String TRUSTED_UPDATE_HOST = "github.com";
    private static final String TRUSTED_UPDATE_PATH_PREFIX = "/miezlearning/aristotle-pos/releases/download/";
    private static final String[] TRUSTED_REDIRECT_HOSTS = {
            "github.com",
            "objects.githubusercontent.com",
            "release-assets.githubusercontent.com"
    };

    // URL halaman aktif (dicatat di UI thread). Dibaca oleh gate bridge yang
    // jalan di thread background — JANGAN panggil webView.getUrl() dari sana
    // (bisa null/rancu → penolakan palsu seperti "Halaman tidak tepercaya").
    private volatile String currentPageUrl = OFFLINE_FALLBACK_URL;

    // Telemetri native: URL webhook TIDAK di-hardcode (pernah bocor & dihapus
    // Discord). Yang disimpan hanya URL PROXY (publik, aman) — rahasia webhook
    // tinggal di server proxy. Isi sekali via bridge setTelemetryProxyUrl().
    private static final String TELEMETRY_PREFS_NAME = "AristotleTelemetryPrefs";
    private static final String KEY_TELEMETRY_PROXY = "telemetry_proxy_url";

    private String getTelemetryProxyUrl() {
        try {
            android.content.SharedPreferences prefs = getSharedPreferences(TELEMETRY_PREFS_NAME, MODE_PRIVATE);
            String url = prefs.getString(KEY_TELEMETRY_PROXY, "");
            if (url != null && url.startsWith("https://")) {
                return url;
            }
        } catch (Exception ignored) {}
        return "";
    }

    // Standard Serial Port Profile (SPP) UUID for Classic Bluetooth Thermal Printers
    private static final UUID SPP_UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");
    private static final String PRINTER_PREFS_NAME = "AristotlePrinterPrefs";
    private static final String KEY_PREF_PRINTER_MAC = "preferred_printer_mac";

    private WebView webView;
    private BluetoothAdapter bluetoothAdapter;
    private volatile String preferredPrinterAddress = null;
    private volatile String lastPrintErrorMessage = "";
    private volatile String lastProbeErrorMessage = "";

    // Persistent Bluetooth Socket & Output Stream for Instant Zero-Delay Printing
    private static final int BT_CONNECT_TIMEOUT_MS = 6500;
    private static final int BT_PROBE_TIMEOUT_MS = 5500;
    private volatile BluetoothSocket activeSocket = null;
    private volatile OutputStream activeOutputStream = null;
    private volatile String connectedDeviceAddress = null;
    private volatile BluetoothSocket pendingConnectSocket = null;
    private volatile BluetoothSocket pendingProbeSocket = null;
    private final Object socketLock = new Object();
    private final Object btConnectLock = new Object();
    private final AtomicBoolean isConnectingOrPrinting = new AtomicBoolean(false);
    private final AtomicBoolean warmupPending = new AtomicBoolean(false);
    private final ExecutorService printExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService backgroundTaskExecutor = Executors.newCachedThreadPool();
    private final ScheduledExecutorService btTimeoutScheduler = Executors.newSingleThreadScheduledExecutor();
    private volatile ScheduledFuture<?> idleDisconnectFuture = null;
    private volatile boolean printCancelRequested = false;

    // USB Host & OTG Thermal Printer Support
    private static final String ACTION_USB_PERMISSION = "com.aristotle.pos.USB_PERMISSION";
    private UsbManager usbManager;
    private UsbDevice activeUsbDevice = null;
    private UsbDeviceConnection activeUsbConnection = null;
    private UsbInterface activeUsbInterface = null;
    private UsbEndpoint activeUsbEndpointOut = null;
    private final Object usbLock = new Object();
    private BroadcastReceiver usbReceiver = null;
    private BroadcastReceiver bluetoothStateReceiver = null;

    // Callback untuk pemilih file/gambar (HTML <input type="file">)
    private ValueCallback<Uri[]> filePathCallback;

    public static final String NOTIFICATION_CHANNEL_ID = "aristotle_pos_alerts";
    public static final String NOTIFICATION_CHANNEL_NAME = "Notifikasi Aristotle POS";

    private void setupNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                NOTIFICATION_CHANNEL_ID,
                NOTIFICATION_CHANNEL_NAME,
                NotificationManager.IMPORTANCE_HIGH
            );
            channel.setDescription("Peringatan pesanan masuk, pembayaran kasir, dan stok menipis");
            channel.enableVibration(true);
            channel.setVibrationPattern(new long[]{0, 250, 150, 250});
            NotificationManager notificationManager = getSystemService(NotificationManager.class);
            if (notificationManager != null) {
                notificationManager.createNotificationChannel(channel);
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setupNotificationChannel();
        setupCrashTelemetry();

        webView = new WebView(this);
        FrameLayout rootContainer = new FrameLayout(this);
        rootContainer.setBackgroundColor(0xFFFAFAF9);
        rootContainer.addView(webView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
        ));
        setContentView(rootContainer);

        ViewCompat.setOnApplyWindowInsetsListener(rootContainer, (v, windowInsets) -> {
            Insets insets = windowInsets.getInsets(
                    WindowInsetsCompat.Type.systemBars()
                            | WindowInsetsCompat.Type.displayCutout()
                            | WindowInsetsCompat.Type.ime()
            );
            v.setPadding(insets.left, insets.top, insets.right, insets.bottom);
            return WindowInsetsCompat.CONSUMED;
        });

        WindowInsetsControllerCompat insetsController = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (insetsController != null) {
            insetsController.setAppearanceLightStatusBars(true);
            insetsController.setAppearanceLightNavigationBars(true);
        }

        webView.setLayerType(View.LAYER_TYPE_HARDWARE, null);
        // Pastikan layar mesin kasir tetap menyala (tidak sleep/doze) saat bertugas
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        assetLoader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        bluetoothAdapter = BluetoothAdapter.getDefaultAdapter();
        try {
            SharedPreferences prefs = getSharedPreferences(PRINTER_PREFS_NAME, MODE_PRIVATE);
            preferredPrinterAddress = prefs.getString(KEY_PREF_PRINTER_MAC, null);
            if (preferredPrinterAddress != null) {
                Log.d(TAG, "Memuat preferensi printer Bluetooth tersimpan: " + preferredPrinterAddress);
            }
        } catch (Exception ignored) {}

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setMediaPlaybackRequiresUserGesture(false);

        // Cache-First with HTTPS WebViewAssetLoader origin
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        }

        webView.setWebViewClient(new WebViewClient() {
            @Nullable
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (assetLoader != null && request != null && request.getUrl() != null) {
                    WebResourceResponse res = assetLoader.shouldInterceptRequest(request.getUrl());
                    if (res != null) {
                        return ensureAssetMimeType(request.getUrl().getPath(), res);
                    }
                }
                return super.shouldInterceptRequest(view, request);
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                super.onPageStarted(view, url, favicon);
                if (url != null) {
                    currentPageUrl = url;
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                if (url != null) {
                    currentPageUrl = url;
                }
                if (clearHistoryOnNextMainLoad && url != null && url.startsWith(OFFLINE_FALLBACK_URL)) {
                    clearHistoryOnNextMainLoad = false;
                    view.clearHistory();
                }
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (request != null && request.getUrl() != null) {
                    return handleExternalUrl(request.getUrl().toString());
                }
                return false;
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleExternalUrl(url);
            }

            private boolean handleExternalUrl(String url) {
                if (url == null) return false;

                // 1. Biarkan WebView menangani halaman aplikasi sendiri (URL Cloud & HTTPS WebViewAssetLoader)
                if (url.startsWith("https://miezlearning.github.io/aristotle-pos") ||
                    url.startsWith(APP_ASSETS_ORIGIN + "/") ||
                    (isMigratingOrigin && url.equals(LEGACY_MIGRATION_URL))) {
                    return false;
                }

                // 2. WhatsApp: arahkan langsung ke aplikasi WhatsApp native resmi
                if (url.startsWith("https://wa.me/") || 
                    url.startsWith("https://api.whatsapp.com/") || 
                    url.startsWith("whatsapp://")) {
                    try {
                        Intent waIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                        waIntent.setPackage("com.whatsapp");
                        waIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        startActivity(waIntent);
                        return true;
                    } catch (Exception e) {
                        try {
                            Intent genericIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                            genericIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            startActivity(genericIntent);
                            return true;
                        } catch (Exception err) {
                            Log.e(TAG, "Gagal membuka WhatsApp: " + url, err);
                        }
                    }
                    return true;
                }

                // 3. Telepon, SMS, Email, Peta
                if (url.startsWith("tel:") || url.startsWith("mailto:") || url.startsWith("sms:") || url.startsWith("geo:")) {
                    try {
                        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        startActivity(intent);
                        return true;
                    } catch (Exception e) {
                        Log.e(TAG, "Gagal membuka link aksi: " + url, e);
                    }
                    return true;
                }

                // 4. Custom Intent Android (intent:... atau intent://...)
                if (url.startsWith("intent:")) {
                    try {
                        Intent intent = Intent.parseUri(url, Intent.URI_INTENT_SCHEME);
                        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        PackageManager pm = getPackageManager();
                        if (pm != null && intent.resolveActivity(pm) != null) {
                            startActivity(intent);
                        } else {
                            String fallbackUrl = intent.getStringExtra("browser_fallback_url");
                            if (fallbackUrl != null && !fallbackUrl.isEmpty()) {
                                Intent fallbackIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(fallbackUrl));
                                fallbackIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                                startActivity(fallbackIntent);
                            } else {
                                String pkg = intent.getPackage();
                                if (pkg != null && !pkg.isEmpty()) {
                                    try {
                                        Intent marketIntent = new Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=" + pkg));
                                        marketIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                                        startActivity(marketIntent);
                                    } catch (Exception eMarket) {
                                        Intent webMarket = new Intent(Intent.ACTION_VIEW, Uri.parse("https://play.google.com/store/apps/details?id=" + pkg));
                                        webMarket.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                                        startActivity(webMarket);
                                    }
                                } else {
                                    runOnUiThread(() -> Toast.makeText(MainActivity.this, "Aplikasi eksternal pendukung tidak ditemukan.", Toast.LENGTH_SHORT).show());
                                }
                            }
                        }
                    } catch (Exception e) {
                        Log.e(TAG, "Gagal memproses intent: " + url, e);
                    }
                    // KRUSIAL: Selalu kembalikan true agar WebView TIDAK PERNAH memuat URL intent ke dalam frame web internal (mencegah net::ERR_UNKNOWN_URL_SCHEME)
                    return true;
                }

                // 5. Market / Play Store Link
                if (url.startsWith("market://")) {
                    try {
                        Intent marketIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                        marketIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        startActivity(marketIntent);
                    } catch (Exception e) {
                        Log.e(TAG, "Gagal membuka Play Store: " + url, e);
                    }
                    return true;
                }

                // 6. Tautan website luar lainnya (http://, https://) -> Buka di browser eksternal Android
                try {
                    Intent browserIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                    browserIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(browserIntent);
                    return true;
                } catch (Exception e) {
                    Log.e(TAG, "Gagal membuka browser luar untuk: " + url, e);
                }

                // Jangan izinkan WebView memuat skema kustom asing apa pun secara internal
                return true;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                super.onReceivedError(view, request, error);
                // Pulihkan tampilan jika terjadi error pada main frame
                if (request != null && request.isForMainFrame()) {
                    String reqUrl = request.getUrl() != null ? request.getUrl().toString() : "";
                    // Cegah halaman error ERR_UNKNOWN_URL_SCHEME atau skema asing yang merusak layar POS
                    if (reqUrl.startsWith("intent:") || reqUrl.startsWith("market:") ||
                        (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && error != null && error.getErrorCode() == WebViewClient.ERROR_UNSUPPORTED_SCHEME)) {
                        Log.w(TAG, "Mencegah layar error skema URL asing, memulihkan ke aset lokal...");
                        view.loadUrl(OFFLINE_FALLBACK_URL);
                        return;
                    }
                    if (reqUrl.startsWith("http") && !reqUrl.startsWith(APP_ASSETS_ORIGIN + "/")) {
                        Log.w(TAG, "Gagal memuat URL cloud utama, beralih ke aset offline internal...");
                        view.loadUrl(OFFLINE_FALLBACK_URL);
                    }
                }
            }

            @Override
            public void onReceivedError(WebView view, int errorCode, String description, String failingUrl) {
                // Abaikan error sub-resource (CDN, font, analytics, dll) agar WebView tidak reload sendiri
                if (failingUrl != null && failingUrl.startsWith("intent:")) {
                    view.loadUrl(OFFLINE_FALLBACK_URL);
                    return;
                }
                if (failingUrl != null && PRODUCTION_URL.equalsIgnoreCase(failingUrl)) {
                    Log.w(TAG, "Gagal koneksi internet ke URL cloud produksi, beralih ke offline.");
                    view.loadUrl(OFFLINE_FALLBACK_URL);
                }
            }
        });

        // WebChromeClient dengan dukungan Upload Gambar & Kamera
        webView.setWebChromeClient(new WebChromeClient() {

            // 1. Dukungan Upload Gambar / File (<input type="file">)
            @Override
            public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> filePathCallback, FileChooserParams fileChooserParams) {
                if (MainActivity.this.filePathCallback != null) {
                    MainActivity.this.filePathCallback.onReceiveValue(null);
                    MainActivity.this.filePathCallback = null;
                }

                MainActivity.this.filePathCallback = filePathCallback;

                Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("image/*");

                try {
                    startActivityForResult(Intent.createChooser(intent, "Pilih Gambar Logo Struk"), FILE_CHOOSER_REQUEST_CODE);
                    return true;
                } catch (Exception e) {
                    MainActivity.this.filePathCallback = null;
                    Toast.makeText(MainActivity.this, "Tidak dapat membuka galeri: " + e.getMessage(), Toast.LENGTH_SHORT).show();
                    return false;
                }
            }

            // 2. Izin Kamera Web untuk Scan QRIS & Barcode Scanner (hanya halaman first-party)
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                MainActivity.this.runOnUiThread(() -> {
                    if (MainActivity.this.isFirstPartyPage()) {
                        request.grant(request.getResources());
                    } else {
                        request.deny();
                    }
                });
            }

            // 3. Izin Lokasi web tidak dipakai oleh aplikasi POS
            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
                callback.invoke(origin, false, false);
            }

            // 4. Alert bawaan JavaScript
            @Override
            public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setTitle("Aristotle POS")
                        .setMessage(message)
                        .setPositiveButton("OK", (dialog, which) -> result.confirm())
                        .setCancelable(false)
                        .show();
                return true;
            }

            // 5. Confirm bawaan JavaScript
            @Override
            public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setTitle("Konfirmasi")
                        .setMessage(message)
                        .setPositiveButton("Ya", (dialog, which) -> result.confirm())
                        .setNegativeButton("Batal", (dialog, which) -> result.cancel())
                        .setCancelable(false)
                        .show();
                return true;
            }
        });

        // Injeksi Native JavaScript Bridge untuk cetak dan laci kasir
        webView.addJavascriptInterface(new AndroidBridge(), "AndroidBridge");

        checkAndRequestPermissions();

        // Jalankan Local Offline LAN Print Server (Zero Internet Printer Relay)
        startLocalHttpServer();

        // Inisialisasi USB Host Manager untuk printer thermal kabel OTG / USB Hub
        usbManager = (UsbManager) getSystemService(Context.USB_SERVICE);
        setupUsbReceiver();
        setupBluetoothStateReceiver();
        connectUsbPrinter(false);

        // Warmup printer standby di latar belakang agar HP Staf langsung bisa cetak tanpa cold delay
        warmupPrinterConnectionAsync();

        // Bersihkan file update lama jika versi saat ini sudah sama atau lebih baru
        try {
            File cacheDir = getExternalCacheDir() != null ? getExternalCacheDir() : getCacheDir();
            File apkFile = new File(cacheDir, "Aristotle-POS-update.apk");
            if (apkFile.exists()) {
                PackageInfo archiveInfo = getPackageManager().getPackageArchiveInfo(apkFile.getAbsolutePath(), 0);
                if (archiveInfo != null) {
                    int cachedCode = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) ? (int) archiveInfo.getLongVersionCode() : archiveInfo.versionCode;
                    PackageInfo pInfo = getPackageManager().getPackageInfo(getPackageName(), 0);
                    int currentCode = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) ? (int) pInfo.getLongVersionCode() : pInfo.versionCode;
                    if (cachedCode <= currentCode) {
                        apkFile.delete();
                    }
                }
            }
        } catch (Exception ignored) {}

        // Standar Industri POS: Jalankan UI dari aset internal melalui origin HTTPS resmi
        // WebViewAssetLoader (tanpa izin file:// berbahaya). Pada upgrade pertama dari
        // versi lama, lakukan migrasi satu kali localStorage secara aman.
        SharedPreferences originPrefs = getSharedPreferences(ORIGIN_PREFS_NAME, MODE_PRIVATE);
        if (originPrefs.getBoolean(KEY_ORIGIN_MIGRATED_V1, false)) {
            Log.i(TAG, "Memuat UI POS langsung dari aset internal HTTPS (0ms startup)...");
            currentPageUrl = OFFLINE_FALLBACK_URL;
            webView.loadUrl(OFFLINE_FALLBACK_URL);
        } else {
            Log.i(TAG, "Menjalankan migrasi satu kali localStorage ke origin HTTPS baru...");
            isMigratingOrigin = true;
            clearHistoryOnNextMainLoad = true;
            currentPageUrl = LEGACY_MIGRATION_URL;
            webView.loadUrl(LEGACY_MIGRATION_URL);
            new Handler(Looper.getMainLooper()).postDelayed(() -> {
                if (isMigratingOrigin) {
                    isMigratingOrigin = false;
                    getSharedPreferences(ORIGIN_PREFS_NAME, MODE_PRIVATE)
                            .edit()
                            .putBoolean(KEY_ORIGIN_MIGRATED_V1, true)
                            .apply();
                    currentPageUrl = OFFLINE_FALLBACK_URL;
                    if (webView != null) {
                        webView.loadUrl(OFFLINE_FALLBACK_URL);
                    }
                }
            }, 2500);
        }
    }

    /**
     * Memeriksa apakah perangkat terhubung ke internet yang aktif
     */
    private boolean isNetworkConnected() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    Network network = cm.getActiveNetwork();
                    if (network != null) {
                        NetworkCapabilities caps = cm.getNetworkCapabilities(network);
                        return caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
                    }
                } else {
                    NetworkInfo info = cm.getActiveNetworkInfo();
                    return info != null && info.isConnected();
                }
            }
        } catch (Exception ignored) {}
        return false;
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, @Nullable Intent data) {
        super.onActivityResult(requestCode, resultCode, data);

        if (requestCode == FILE_CHOOSER_REQUEST_CODE) {
            if (filePathCallback != null) {
                Uri[] results = null;
                if (resultCode == RESULT_OK && data != null) {
                    if (data.getData() != null) {
                        results = new Uri[]{data.getData()};
                    } else if (data.getClipData() != null) {
                        int count = data.getClipData().getItemCount();
                        results = new Uri[count];
                        for (int i = 0; i < count; i++) {
                            results[i] = data.getClipData().getItemAt(i).getUri();
                        }
                    }
                }
                filePathCallback.onReceiveValue(results);
                filePathCallback = null;
            }
        }
        if (requestCode == UNKNOWN_SOURCES_PERMISSION_REQUEST_CODE) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && getPackageManager().canRequestPackageInstalls()) {
                installExistingUpdateApk();
            }
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (idleDisconnectFuture != null) {
            idleDisconnectFuture.cancel(false);
            idleDisconnectFuture = null;
        }
        warmupPrinterConnectionAsync();
        if (pendingInstallAfterPermission) {
            pendingInstallAfterPermission = false;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && getPackageManager().canRequestPackageInstalls()) {
                installExistingUpdateApk();
            }
        }
    }

    @Override
    protected void onStop() {
        super.onStop();
        if (idleDisconnectFuture != null) {
            idleDisconnectFuture.cancel(false);
        }
        idleDisconnectFuture = btTimeoutScheduler.schedule(() -> {
            backgroundTaskExecutor.execute(() -> {
                if (!isConnectingOrPrinting.get()) {
                    closeActiveSocket();
                    notifyWebViewPrinterStatusChanged();
                }
            });
        }, 15, TimeUnit.SECONDS);
    }

    private void checkAndRequestPermissions() {
        List<String> permissionsNeeded = new ArrayList<>();

        // Izin Kamera
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            permissionsNeeded.add(Manifest.permission.CAMERA);
        }

        // Izin Bluetooth Android 12+
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED) {
                permissionsNeeded.add(Manifest.permission.BLUETOOTH_CONNECT);
            }
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.BLUETOOTH_SCAN) != PackageManager.PERMISSION_GRANTED) {
                permissionsNeeded.add(Manifest.permission.BLUETOOTH_SCAN);
            }
        } else {
            // Android 11 ke bawah
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
                permissionsNeeded.add(Manifest.permission.ACCESS_FINE_LOCATION);
            }
        }

        // Izin Notifikasi Sistem Android 13+
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                permissionsNeeded.add(Manifest.permission.POST_NOTIFICATIONS);
            }
        }

        if (!permissionsNeeded.isEmpty()) {
            ActivityCompat.requestPermissions(this, permissionsNeeded.toArray(new String[0]), PERMISSION_REQUEST_CODE);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, @NonNull String[] permissions, @NonNull int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == PERMISSION_REQUEST_CODE) {
            boolean allGranted = true;
            for (int res : grantResults) {
                if (res != PackageManager.PERMISSION_GRANTED) {
                    allGranted = false;
                    break;
                }
            }
            if (allGranted) {
                Log.d(TAG, "Semua izin sistem telah disetujui pengguna.");
            }
        }
    }

    private long lastBackPressTime = 0;
    private Toast exitToast = null;

    @Override
    public void onBackPressed() {
        if (webView != null) {
            // Tanyakan ke frontend JavaScript apakah ada modal terbuka atau sub-view yang perlu dikembalikan
            webView.evaluateJavascript(
                "(function() { return (typeof window.handleAppBackPress === 'function') ? window.handleAppBackPress() : false; })();",
                value -> {
                    boolean handledByJs = "true".equalsIgnoreCase(value) || "\"true\"".equalsIgnoreCase(value);
                    if (!handledByJs) {
                        runOnUiThread(() -> {
                            if (webView.canGoBack()) {
                                webView.goBack();
                                return;
                            }
                            long currentTime = System.currentTimeMillis();
                            if (currentTime - lastBackPressTime < 2000) {
                                if (exitToast != null) {
                                    exitToast.cancel();
                                }
                                MainActivity.super.onBackPressed();
                            } else {
                                lastBackPressTime = currentTime;
                                if (exitToast != null) {
                                    exitToast.cancel();
                                }
                                exitToast = Toast.makeText(MainActivity.this, "Tekan sekali lagi untuk keluar dari aplikasi", Toast.LENGTH_SHORT);
                                exitToast.show();
                            }
                        });
                    }
                }
            );
            return;
        }
        super.onBackPressed();
    }

    /**
     * Native JavaScript Interface exposed to frontend Web App via `window.AndroidBridge`
     */
    public class AndroidBridge {

        @JavascriptInterface
        public boolean isNativeApp() {
            return true;
        }

        @JavascriptInterface
        public void completeOriginMigration(String jsonDump) {
            if (!isMigratingOrigin) {
                return;
            }
            isMigratingOrigin = false;
            boolean hasEntries = false;
            if (jsonDump != null && !jsonDump.isEmpty()) {
                try {
                    JSONObject parsed = new JSONObject(jsonDump);
                    hasEntries = parsed.length() > 0;
                } catch (Exception ignored) {
                    hasEntries = false;
                }
            }
            if (hasEntries) {
                pendingMigratedStorageJson = jsonDump;
                runOnUiThread(() -> {
                    currentPageUrl = RESTORE_MIGRATION_URL;
                    if (webView != null) {
                        webView.loadUrl(RESTORE_MIGRATION_URL);
                    }
                });
            } else {
                getSharedPreferences(ORIGIN_PREFS_NAME, MODE_PRIVATE)
                        .edit()
                        .putBoolean(KEY_ORIGIN_MIGRATED_V1, true)
                        .apply();
                runOnUiThread(() -> {
                    currentPageUrl = OFFLINE_FALLBACK_URL;
                    if (webView != null) {
                        webView.loadUrl(OFFLINE_FALLBACK_URL);
                    }
                });
            }
        }

        @JavascriptInterface
        public String consumeMigratedStorage() {
            if (!MainActivity.this.isFirstPartyPage() || pendingMigratedStorageJson == null) {
                return "";
            }
            String data = pendingMigratedStorageJson;
            pendingMigratedStorageJson = null;
            getSharedPreferences(ORIGIN_PREFS_NAME, MODE_PRIVATE)
                    .edit()
                    .putBoolean(KEY_ORIGIN_MIGRATED_V1, true)
                    .apply();
            return data;
        }

        @JavascriptInterface
        public void reportErrorToDiscord(String title, String message, String stack) {
            backgroundTaskExecutor.execute(() -> {
                sendCustomErrorToDiscord(title, message, stack);
            });
        }

        @JavascriptInterface
        public boolean setTelemetryProxyUrl(String url) {
            if (!MainActivity.this.isFirstPartyPage()) {
                Log.w(TAG, "setTelemetryProxyUrl ditolak: bukan halaman first-party.");
                return false;
            }
            try {
                String clean = url != null ? url.trim() : "";
                if (!clean.startsWith("https://")) {
                    return false;
                }
                getSharedPreferences(TELEMETRY_PREFS_NAME, MODE_PRIVATE)
                        .edit()
                        .putString(KEY_TELEMETRY_PROXY, clean)
                        .apply();
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        @JavascriptInterface
        public String getAppVersion() {
            return getAppVersionName() + " (Aristotle POS)";
        }

        @JavascriptInterface
        public int getAppVersionCode() {
            try {
                PackageInfo pInfo = getPackageManager().getPackageInfo(getPackageName(), 0);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    return (int) pInfo.getLongVersionCode();
                } else {
                    return pInfo.versionCode;
                }
            } catch (Exception e) {
                return 85;
            }
        }

        @JavascriptInterface
        public String getAppVersionName() {
            try {
                PackageInfo pInfo = getPackageManager().getPackageInfo(getPackageName(), 0);
                return pInfo.versionName;
            } catch (Exception e) {
                return "1.2.37";
            }
        }

        @JavascriptInterface
        public void downloadAndInstallApk(final String downloadUrl) {
            if (!MainActivity.this.isFirstPartyPage()) {
                Log.w(TAG, "downloadAndInstallApk ditolak: bukan halaman first-party.");
                MainActivity.this.notifyUpdateError("Halaman pemanggil tidak tepercaya.");
                return;
            }
            MainActivity.this.startApkDownloadAndInstall(downloadUrl);
        }

        @JavascriptInterface
        public boolean hasDownloadedUpdateApk() {
            File cacheDir = getExternalCacheDir() != null ? getExternalCacheDir() : getCacheDir();
            File apkFile = new File(cacheDir, "Aristotle-POS-update.apk");
            if (!apkFile.exists() || apkFile.length() < 100000) return false;

            try {
                PackageInfo archiveInfo = getPackageManager().getPackageArchiveInfo(apkFile.getAbsolutePath(), 0);
                if (archiveInfo != null) {
                    int cachedCode = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) ? (int) archiveInfo.getLongVersionCode() : archiveInfo.versionCode;
                    int currentCode = getAppVersionCode();
                    if (cachedCode <= currentCode) {
                        apkFile.delete();
                        return false;
                    }
                    return true;
                }
            } catch (Exception e) {
                Log.w(TAG, "Error checking archive info: " + e.getMessage());
            }
            return false;
        }

        @JavascriptInterface
        public boolean installDownloadedApk() {
            if (!MainActivity.this.isFirstPartyPage()) {
                Log.w(TAG, "installDownloadedApk ditolak: bukan halaman first-party.");
                return false;
            }
            return MainActivity.this.installExistingUpdateApk();
        }

        @JavascriptInterface
        public String getPairedDevices() {
            JSONArray arr = new JSONArray();
            if (bluetoothAdapter == null || !bluetoothAdapter.isEnabled()) {
                return arr.toString();
            }

            try {
                Set<BluetoothDevice> pairedDevices = bluetoothAdapter.getBondedDevices();
                if (pairedDevices != null) {
                    for (BluetoothDevice device : pairedDevices) {
                        JSONObject obj = new JSONObject();
                        obj.put("name", device.getName());
                        obj.put("address", device.getAddress());
                        arr.put(obj);
                    }
                }
            } catch (SecurityException se) {
                Log.e(TAG, "Izin Bluetooth ditolak: " + se.getMessage());
            } catch (Exception e) {
                Log.e(TAG, "Error getPairedDevices: " + e.getMessage());
            }
            return arr.toString();
        }

        @JavascriptInterface
        public void setPreferredPrinter(String address) {
            String nextAddr = (address != null && !address.trim().isEmpty()) ? address.trim() : null;
            String prevAddr = preferredPrinterAddress;
            boolean changed = (nextAddr == null ? prevAddr != null : !nextAddr.equalsIgnoreCase(prevAddr));
            preferredPrinterAddress = nextAddr;
            try {
                SharedPreferences.Editor editor = getSharedPreferences(PRINTER_PREFS_NAME, MODE_PRIVATE).edit();
                if (preferredPrinterAddress != null) {
                    editor.putString(KEY_PREF_PRINTER_MAC, preferredPrinterAddress);
                } else {
                    editor.remove(KEY_PREF_PRINTER_MAC);
                }
                editor.apply();
                Log.d(TAG, "Preferred printer MAC updated: " + preferredPrinterAddress);
            } catch (Exception ignored) {}
            if (!isConnectingOrPrinting.get()) {
                printCancelRequested = false;
                if (changed) {
                    backgroundTaskExecutor.execute(() -> closePendingConnectSocket());
                }
            }
            if (preferredPrinterAddress != null && (!hasLiveBluetoothSocket() || !preferredPrinterAddress.equalsIgnoreCase(connectedDeviceAddress))) {
                warmupPrinterConnectionAsync();
            }
        }

        @JavascriptInterface
        public String getPreferredPrinter() {
            return preferredPrinterAddress != null ? preferredPrinterAddress : "";
        }

        @JavascriptInterface
        public void showNotification(String title, String message, String tag) {
            runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(MainActivity.this, MainActivity.class);
                    intent.setFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
                    PendingIntent pendingIntent = PendingIntent.getActivity(
                        MainActivity.this,
                        0,
                        intent,
                        Build.VERSION.SDK_INT >= Build.VERSION_CODES.M
                            ? PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
                            : PendingIntent.FLAG_UPDATE_CURRENT
                    );

                    NotificationCompat.Builder builder = new NotificationCompat.Builder(MainActivity.this, NOTIFICATION_CHANNEL_ID)
                        .setSmallIcon(R.mipmap.ic_launcher)
                        .setContentTitle(title != null ? title : "Aristotle POS")
                        .setContentText(message != null ? message : "")
                        .setStyle(new NotificationCompat.BigTextStyle().bigText(message != null ? message : ""))
                        .setPriority(NotificationCompat.PRIORITY_HIGH)
                        .setDefaults(NotificationCompat.DEFAULT_ALL)
                        .setAutoCancel(true)
                        .setContentIntent(pendingIntent);

                    int notifId = (tag != null && !tag.isEmpty()) ? tag.hashCode() : (int) System.currentTimeMillis();
                    NotificationManagerCompat manager = NotificationManagerCompat.from(MainActivity.this);
                    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
                        ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
                        manager.notify(notifId, builder.build());
                    }
                } catch (Exception e) {
                    Log.e(TAG, "Gagal memunculkan notifikasi native: " + e.getMessage());
                }
            });
        }

        @JavascriptInterface
        public boolean hasNotificationPermission() {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                return ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
            }
            return NotificationManagerCompat.from(MainActivity.this).areNotificationsEnabled();
        }

        @JavascriptInterface
        public void requestNotificationPermission() {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    ActivityCompat.requestPermissions(MainActivity.this, new String[]{Manifest.permission.POST_NOTIFICATIONS}, PERMISSION_REQUEST_CODE);
                }
            }
        }

        @JavascriptInterface
        public void openPrintSettings() {
            try {
                Intent intent = new Intent(Settings.ACTION_PRINT_SETTINGS);
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(intent);
            } catch (Exception e) {
                Log.e(TAG, "Gagal membuka pengaturan cetak Android: " + e.getMessage());
                try {
                    Intent fallback = new Intent(Settings.ACTION_SETTINGS);
                    fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(fallback);
                } catch (Exception ignored) {}
            }
        }

        @JavascriptInterface
        public boolean isBluetoothEnabled() {
            return bluetoothAdapter != null && bluetoothAdapter.isEnabled();
        }

        @JavascriptInterface
        public boolean hasUsbPrinter() {
            return findUsbThermalPrinter() != null;
        }

        @JavascriptInterface
        public boolean isUsbPrinterConnected() {
            synchronized (usbLock) {
                return activeUsbConnection != null && activeUsbEndpointOut != null;
            }
        }

        @JavascriptInterface
        public String getConnectedUsbPrinterName() {
            synchronized (usbLock) {
                if (activeUsbDevice != null) {
                    return getUsbDeviceDisplayName(activeUsbDevice);
                }
                UsbDevice found = findUsbThermalPrinter();
                if (found != null) {
                    return getUsbDeviceDisplayName(found);
                }
            }
            return "";
        }

        @JavascriptInterface
        public boolean connectUsbPrinter() {
            return MainActivity.this.connectUsbPrinter(true);
        }

        @JavascriptInterface
        public boolean printUsb(String base64Data) {
            if (base64Data == null || base64Data.isEmpty()) return false;
            byte[] bytes = Base64.decode(base64Data, Base64.DEFAULT);
            return sendRawBytesToUsb(bytes);
        }

        @JavascriptInterface
        public boolean isPrinterReady() {
            synchronized (usbLock) {
                if (activeUsbConnection != null && activeUsbEndpointOut != null) return true;
            }
            return hasLiveBluetoothSocket();
        }

        @JavascriptInterface
        public boolean isBluetoothPrinterConnected() {
            return hasLiveBluetoothSocket();
        }

        @JavascriptInterface
        public String getConnectedBluetoothAddress() {
            if (!hasLiveBluetoothSocket()) return "";
            String addr = connectedDeviceAddress;
            return addr != null ? addr : "";
        }

        @JavascriptInterface
        public String getConnectedPrinterInfo() {
            synchronized (usbLock) {
                if (activeUsbConnection != null && activeUsbEndpointOut != null) {
                    return "USB: " + getUsbDeviceDisplayName(activeUsbDevice);
                }
                UsbDevice d = findUsbThermalPrinter();
                if (d != null) {
                    if (usbManager != null && usbManager.hasPermission(d)) {
                        return "USB: " + getUsbDeviceDisplayName(d);
                    }
                    return "USB (Perlu Izin Akses)";
                }
            }
            BluetoothSocket sock = activeSocket;
            if (sock != null && sock.isConnected()) {
                try {
                    BluetoothDevice dev = sock.getRemoteDevice();
                    if (dev != null) {
                        return dev.getName() != null && !dev.getName().isEmpty() ? dev.getName() : dev.getAddress();
                    }
                } catch (Exception ignored) {}
            }
            if (bluetoothAdapter != null && bluetoothAdapter.isEnabled()) {
                try {
                    Set<BluetoothDevice> paired = bluetoothAdapter.getBondedDevices();
                    if (paired != null && !paired.isEmpty()) {
                        if (preferredPrinterAddress != null && !preferredPrinterAddress.isEmpty()) {
                            for (BluetoothDevice d : paired) {
                                if (preferredPrinterAddress.equalsIgnoreCase(d.getAddress())) {
                                    return d.getName() != null && !d.getName().isEmpty() ? d.getName() : d.getAddress();
                                }
                            }
                        }
                        for (BluetoothDevice d : paired) {
                            if (!isExcludedDevice(d) && isThermalPrinterName(d.getName())) {
                                return d.getName() != null && !d.getName().isEmpty() ? d.getName() : d.getAddress();
                            }
                        }
                    }
                } catch (Exception ignored) {}
            }
            return "";
        }

        @JavascriptInterface
        public void disconnectBluetooth() {
            if (idleDisconnectFuture != null) {
                idleDisconnectFuture.cancel(false);
                idleDisconnectFuture = null;
            }
            backgroundTaskExecutor.execute(() -> {
                try {
                    closePendingConnectSocket();
                    closePendingProbeSocket();
                    closeActiveSocket();
                } catch (Exception ignored) {}
                notifyWebViewPrinterStatusChanged();
            });
        }

        @JavascriptInterface
        public void cancelActivePrint() {
            printCancelRequested = true;
            lastPrintErrorMessage = "Pencetakan dibatalkan oleh pengguna.";
            backgroundTaskExecutor.execute(() -> {
                try {
                    closePendingConnectSocket();
                    closePendingProbeSocket();
                    closeActiveSocket();
                } catch (Exception ignored) {}
            });
        }

        @JavascriptInterface
        public boolean printBluetooth(String base64Data) {
            printCancelRequested = false;
            if (base64Data == null || base64Data.isEmpty()) return false;
            byte[] bytes = Base64.decode(base64Data, Base64.DEFAULT);
            return sendRawBytesToPrinter(bytes);
        }

        @JavascriptInterface
        public void printBluetoothAsync(final String base64Data, final String callbackId) {
            printCancelRequested = false;
            printExecutor.execute(() -> {
                if (base64Data == null || base64Data.isEmpty()) {
                    notifyPrintResult(callbackId, false, "Data struk kosong");
                    return;
                }
                try {
                    byte[] bytes = Base64.decode(base64Data, Base64.DEFAULT);
                    boolean ok = sendRawBytesToPrinter(bytes);
                    notifyPrintResult(callbackId, ok, ok ? "" : lastPrintErrorMessage);
                } catch (Exception e) {
                    Log.e(TAG, "Error async printBluetooth: " + e.getMessage(), e);
                    notifyPrintResult(callbackId, false, e.getMessage());
                }
            });
        }

        @JavascriptInterface
        public boolean kickDrawer() {
            return MainActivity.this.kickDrawer();
        }

        @JavascriptInterface
        public void kickDrawerAsync(final String callbackId) {
            printExecutor.execute(() -> {
                boolean ok = MainActivity.this.kickDrawer();
                notifyPrintResult(callbackId, ok, ok ? "" : lastPrintErrorMessage);
            });
        }

        @JavascriptInterface
        public void openBluetoothSettings() {
            try {
                Intent intent = new Intent(android.provider.Settings.ACTION_BLUETOOTH_SETTINGS);
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(intent);
            } catch (Exception e) {
                Log.e(TAG, "Gagal membuka pengaturan Bluetooth: " + e.getMessage());
            }
        }

        @JavascriptInterface
        public String getLocalIpAddress() {
            return MainActivity.this.getLocalIpAddress();
        }

        @JavascriptInterface
        public String getWifiGatewayIp() {
            return MainActivity.this.getWifiGatewayIp();
        }

        @JavascriptInterface
        public boolean probeLocalHost(String ip, int port, int timeoutMs) {
            if (!MainActivity.this.isFirstPartyPage()) {
                Log.w(TAG, "probeLocalHost ditolak: bukan halaman first-party.");
                return false;
            }
            return MainActivity.this.probeLocalHost(ip, port, timeoutMs);
        }

        // Uji sambungan Bluetooth ke 1 alamat (tanpa kirim byte = tanpa buang kertas).
        // Berjalan di thread background, hasil via callback JS __onNativeProbeResult.
        @JavascriptInterface
        public void probeBluetoothPrinterAsync(final String address, final String callbackId) {
            final String safeId = (callbackId != null) ? callbackId.replace("'", "") : "";
            if (!MainActivity.this.isFirstPartyPage()) {
                Log.w(TAG, "probeBluetoothPrinterAsync ditolak: bukan halaman first-party.");
                runOnUiThread(() -> {
                    if (webView != null) {
                        webView.evaluateJavascript(
                            "window.__onNativeProbeResult && window.__onNativeProbeResult('" + safeId + "', false, 'Halaman tidak tepercaya.');",
                            null);
                    }
                });
                return;
            }
            backgroundTaskExecutor.execute(() -> {
                boolean ok = false;
                String errMsg = "";
                try {
                    closePendingProbeSocket();
                    ok = probeBluetoothAddress(address);
                    if (!ok) {
                        errMsg = lastProbeErrorMessage != null ? lastProbeErrorMessage : "";
                    }
                } catch (Exception e) {
                    errMsg = e.getMessage() != null ? e.getMessage() : "Probe gagal.";
                    Log.w(TAG, "Probe gagal: " + errMsg);
                }
                final boolean result = ok;
                final String safeErr = errMsg.replace("\\", "\\\\").replace("'", "\\'").replace("\n", " ").replace("\r", " ");
                runOnUiThread(() -> {
                    if (webView != null) {
                        webView.evaluateJavascript(
                            "window.__onNativeProbeResult && window.__onNativeProbeResult('" + safeId + "', " + result + ", '" + safeErr + "');",
                            null);
                    }
                });
            });
        }

        @JavascriptInterface
        public String sendLocalHttpRequest(String urlStr, String method, String jsonPayload, String posToken, int timeoutMs) {
            if (!MainActivity.this.isFirstPartyPage()) {
                Log.w(TAG, "sendLocalHttpRequest ditolak: bukan halaman first-party.");
                return "";
            }
            return MainActivity.this.sendLocalHttpRequest(urlStr, method, jsonPayload, posToken, timeoutMs);
        }

        @JavascriptInterface
        public int getLocalServerPort() {
            return LOCAL_SERVER_PORT;
        }

        @JavascriptInterface
        public void setLocalPosToken(String token) {
            MainActivity.this.setLocalPosToken(token);
        }

        @JavascriptInterface
        public void triggerHaptic(int type) {
            runOnUiThread(() -> {
                if (webView != null) {
                    if (type == 2) {
                        webView.performHapticFeedback(HapticFeedbackConstants.CONFIRM);
                    } else if (type == 1) {
                        webView.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS);
                    } else {
                        webView.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP);
                    }
                }
            });
        }

        private boolean sendRawBytesToPrinter(byte[] data) {
            return MainActivity.this.sendRawBytesToPrinter(data);
        }

        private void showToastOnUI(final String msg) {
            runOnUiThread(() -> Toast.makeText(MainActivity.this, msg, Toast.LENGTH_SHORT).show());
        }
    }

    private void notifyPrintResult(final String callbackId, final boolean success, final String errorMsg) {
        runOnUiThread(() -> {
            if (webView != null && callbackId != null && !callbackId.isEmpty()) {
                String safeMsg = (errorMsg != null ? errorMsg : "").replace("\\", "\\\\").replace("'", "\\'").replace("\n", " ");
                webView.evaluateJavascript(
                    "window.__onNativePrintResult && window.__onNativePrintResult('" + callbackId + "', " + success + ", '" + safeMsg + "');",
                    null
                );
            }
        });
    }

    public boolean kickDrawer() {
        byte[] drawerPulse = new byte[] {
            // 1. ESC p Pin 2 (m = 0, t1 = 30 * 2ms = 60ms, t2 = 125 * 2ms = 250ms)
            0x1B, 0x70, 0x00, 0x1E, 0x7D,
            // 2. ESC p Pin 5 (m = 1)
            0x1B, 0x70, 0x01, 0x1E, 0x7D,
            // 3. ESC p Pin 2 Format Karakter ASCII '0' (0x30)
            0x1B, 0x70, 0x30, 0x1E, 0x7D,
            // 4. ESC p Pin 5 Format Karakter ASCII '1' (0x31)
            0x1B, 0x70, 0x31, 0x1E, 0x7D,
            // 5. DLE DC4 Real-time pulse Pin 2
            0x10, 0x14, 0x01, 0x00, 0x08,
            // 6. DLE DC4 Real-time pulse Pin 5
            0x10, 0x14, 0x01, 0x01, 0x08,
            // 7. Karakter BEL (0x07) standar pembuka laci kasir tertentu
            0x07
        };
        return sendRawBytesToPrinter(drawerPulse);
    }

    private boolean isThermalPrinterName(String name) {
        if (name == null) return false;
        String lower = name.toLowerCase();
        return lower.contains("pos") || lower.contains("rpp") || lower.contains("vsc") ||
               lower.contains("thermal") || lower.contains("printer") || lower.contains("58") ||
               lower.contains("80") || lower.contains("mpt") || lower.contains("zj") ||
               lower.contains("panda") || lower.contains("kassen") || lower.contains("iware") ||
               lower.contains("eppos") || lower.contains("bellav") || lower.contains("goojprt") ||
               lower.contains("sunmi") || lower.contains("inner");
    }

    private boolean isExcludedDevice(BluetoothDevice dev) {
        if (dev == null) return true;
        try {
            if (dev.getBluetoothClass() != null) {
                int major = dev.getBluetoothClass().getMajorDeviceClass();
                if (major == BluetoothClass.Device.Major.AUDIO_VIDEO ||
                    major == BluetoothClass.Device.Major.PHONE ||
                    major == BluetoothClass.Device.Major.WEARABLE) {
                    return true;
                }
            }
        } catch (Exception ignored) {}
        return false;
    }

    private boolean hasLiveBluetoothSocket() {
        if (bluetoothAdapter == null || !bluetoothAdapter.isEnabled()) return false;
        BluetoothSocket sock = activeSocket;
        OutputStream out = activeOutputStream;
        return sock != null && sock.isConnected() && out != null;
    }

    private void closePendingConnectSocket() {
        BluetoothSocket p = pendingConnectSocket;
        pendingConnectSocket = null;
        if (p != null) {
            try { p.close(); } catch (Exception ignored) {}
        }
    }

    private void closePendingProbeSocket() {
        BluetoothSocket p = pendingProbeSocket;
        pendingProbeSocket = null;
        if (p != null) {
            try { p.close(); } catch (Exception ignored) {}
        }
    }

    private void connectSocketWithTimeout(final BluetoothSocket sock, final int timeoutMs, final boolean isProbe) throws IOException {
        if (sock == null) throw new IOException("Soket Bluetooth tidak valid.");
        if (!isProbe && printCancelRequested) {
            try { sock.close(); } catch (Exception ignored) {}
            throw new IOException("Pencetakan dibatalkan oleh pengguna.");
        }
        if (isProbe) {
            pendingProbeSocket = sock;
        } else {
            pendingConnectSocket = sock;
        }
        final AtomicBoolean timedOut = new AtomicBoolean(false);
        final ScheduledFuture<?> watchdog = btTimeoutScheduler.schedule(() -> {
            timedOut.set(true);
            try { sock.close(); } catch (Exception ignored) {}
        }, timeoutMs, TimeUnit.MILLISECONDS);
        try {
            sock.connect();
        } catch (IOException ioe) {
            if (timedOut.get()) {
                throw new IOException("Koneksi Bluetooth timeout (" + (timeoutMs / 1000) + " dtk). Pastikan printer menyala & dekat HP.");
            }
            throw ioe;
        } finally {
            watchdog.cancel(false);
            if (isProbe) {
                if (pendingProbeSocket == sock) pendingProbeSocket = null;
            } else {
                if (pendingConnectSocket == sock) pendingConnectSocket = null;
            }
        }
    }

    private OutputStream getOrConnectPrinter() throws IOException {
        synchronized (btConnectLock) {
            // 1. Jika socket sudah aktif terhubung ke perangkat yang sesuai, gunakan langsung (ZERO DELAY!)
            BluetoothSocket curSock = activeSocket;
            OutputStream curOut = activeOutputStream;
            String curAddr = connectedDeviceAddress;
            String prefAddr = preferredPrinterAddress;
            if (curSock != null && curSock.isConnected() && curOut != null) {
                if (prefAddr == null || prefAddr.equalsIgnoreCase(curAddr)) {
                    return curOut;
                }
            }

            if (bluetoothAdapter == null || !bluetoothAdapter.isEnabled()) {
                throw new IOException("Bluetooth HP sedang mati. Mohon aktifkan Bluetooth di HP Anda.");
            }

            Set<BluetoothDevice> pairedDevices = null;
            try {
                pairedDevices = bluetoothAdapter.getBondedDevices();
            } catch (SecurityException se) {
                throw new IOException("Izin Bluetooth belum diaktifkan di Pengaturan HP: " + se.getMessage());
            }

            if (pairedDevices == null || pairedDevices.isEmpty()) {
                throw new IOException("Belum ada printer Bluetooth yang di-pair di HP. Buka Pengaturan Bluetooth HP untuk memindai printer kasir.");
            }

            BluetoothDevice targetDevice = null;
            // Prioritaskan printer yang dipilih oleh pengguna di aplikasi (atau tersimpan di SharedPreferences)
            if (prefAddr != null && !prefAddr.isEmpty()) {
                for (BluetoothDevice dev : pairedDevices) {
                    if (prefAddr.equalsIgnoreCase(dev.getAddress())) {
                        targetDevice = dev;
                        break;
                    }
                }
            }

            // Jika belum ada printer terpilih atau printer yang disimpan tidak ditemukan lagi:
            if (targetDevice == null) {
                for (BluetoothDevice dev : pairedDevices) {
                    if (!isExcludedDevice(dev) && isThermalPrinterName(dev.getName())) {
                        targetDevice = dev;
                        break;
                    }
                }
            }

            // Fallback: Jika hanya ada 1 perangkat yang di-pair dan bukan perangkat audio/ponsel
            if (targetDevice == null && pairedDevices.size() == 1) {
                BluetoothDevice single = pairedDevices.iterator().next();
                if (!isExcludedDevice(single)) {
                    targetDevice = single;
                }
            }

            if (targetDevice == null) {
                throw new IOException("Printer kasir belum dipilih. Silakan buka Pengaturan Printer dan ketuk 'Sambung Bluetooth' untuk memilih printer Anda.");
            }

            // Tutup soket lama sebelum membuat soket baru agar kanal SPP printer tidak bentrok
            closeActiveSocket();

            String targetName = targetDevice.getName() != null ? targetDevice.getName() : targetDevice.getAddress();
            Log.d(TAG, "Membuka koneksi Bluetooth ke printer: " + targetName + " (" + targetDevice.getAddress() + ")");

            BluetoothSocket socket = connectBluetoothDeviceTiers(targetDevice, BT_CONNECT_TIMEOUT_MS, false);

            synchronized (socketLock) {
                closeActiveSocket();
                activeSocket = socket;
                activeOutputStream = socket.getOutputStream();
                connectedDeviceAddress = targetDevice.getAddress();
                preferredPrinterAddress = targetDevice.getAddress();

                // Simpan otomatis ke SharedPreferences agar tersimpan permanen
                try {
                    getSharedPreferences(PRINTER_PREFS_NAME, MODE_PRIVATE)
                        .edit()
                        .putString(KEY_PREF_PRINTER_MAC, preferredPrinterAddress)
                        .apply();
                } catch (Exception ignored) {}

                Log.d(TAG, "Koneksi Bluetooth aktif dan standby (Zero Delay Ready) ke " + targetName);
                return activeOutputStream;
            }
        }
    }

    private BluetoothSocket connectBluetoothDeviceTiers(BluetoothDevice targetDevice, int timeoutMs, boolean isProbe) throws IOException {
        String targetName = targetDevice.getName() != null ? targetDevice.getName() : targetDevice.getAddress();
        try {
            if (bluetoothAdapter != null && bluetoothAdapter.isDiscovering()) {
                bluetoothAdapter.cancelDiscovery();
                try { Thread.sleep(30); } catch (InterruptedException ignored) {}
            }
        } catch (SecurityException ignored) {}

        BluetoothSocket socket = null;
        IOException lastEx = null;

        // Tier 1: Insecure RFCOMM SPP (paling stabil di Android 14/15 HyperOS + RPP02N/VSC/POS-58)
        if (isProbe || !printCancelRequested) {
            BluetoothSocket s1 = null;
            try {
                s1 = targetDevice.createInsecureRfcommSocketToServiceRecord(SPP_UUID);
                connectSocketWithTimeout(s1, timeoutMs, isProbe);
                socket = s1;
                Log.d(TAG, "Koneksi Tier 1 (Insecure SPP) BERHASIL ke: " + targetName);
            } catch (Exception e1) {
                try { if (s1 != null) s1.close(); } catch (Exception ignored) {}
                Log.w(TAG, "Tier 1 Insecure SPP gagal: " + e1.getMessage());
                lastEx = (e1 instanceof IOException) ? (IOException) e1 : new IOException(e1.getMessage());
                if (isProbe || !printCancelRequested) {
                    try { Thread.sleep(120); } catch (InterruptedException ignored) {}
                }
            }
        }

        // Tier 2: Standard Secure SPP UUID (printer branded seperti Epson & Star Micronics)
        if (socket == null && (isProbe || !printCancelRequested)) {
            BluetoothSocket s2 = null;
            try {
                s2 = targetDevice.createRfcommSocketToServiceRecord(SPP_UUID);
                connectSocketWithTimeout(s2, timeoutMs, isProbe);
                socket = s2;
                Log.d(TAG, "Koneksi Tier 2 (Standard SPP UUID) BERHASIL ke: " + targetName);
            } catch (Exception e2) {
                try { if (s2 != null) s2.close(); } catch (Exception ignored) {}
                Log.w(TAG, "Tier 2 Standard SPP gagal: " + e2.getMessage());
                lastEx = (e2 instanceof IOException) ? (IOException) e2 : new IOException(e2.getMessage());
                if (isProbe || !printCancelRequested) {
                    try { Thread.sleep(120); } catch (InterruptedException ignored) {}
                }
            }
        }

        // Tier 3: Refleksi RFCOMM Port 1 fallback (printer lawas)
        if (socket == null && (isProbe || !printCancelRequested)) {
            BluetoothSocket s3 = null;
            try {
                Method m = targetDevice.getClass().getMethod("createRfcommSocket", new Class[]{int.class});
                s3 = (BluetoothSocket) m.invoke(targetDevice, 1);
                connectSocketWithTimeout(s3, Math.min(timeoutMs, 4500), isProbe);
                socket = s3;
                Log.d(TAG, "Koneksi Tier 3 (Reflection Port 1) BERHASIL ke: " + targetName);
            } catch (Exception e3) {
                try { if (s3 != null) s3.close(); } catch (Exception ignored) {}
                Log.e(TAG, "Tier 3 Reflection Port 1 gagal: " + e3.getMessage());
                lastEx = (e3 instanceof IOException) ? (IOException) e3 : new IOException(e3.getMessage());
            }
        }

        if (!isProbe && printCancelRequested) {
            if (socket != null) { try { socket.close(); } catch (Exception ignored) {} }
            throw new IOException("Pencetakan dibatalkan oleh pengguna.");
        }

        if (socket == null) {
            String reason = (lastEx != null && lastEx.getMessage() != null && !lastEx.getMessage().isEmpty())
                ? lastEx.getMessage()
                : "Printer tidak merespons";
            throw new IOException("Gagal menghubungkan ke " + targetName + " (" + reason + "). Pastikan printer menyala & dekat HP.");
        }

        return socket;
    }

    private void closeActiveSocket() {
        synchronized (socketLock) {
            if (activeOutputStream != null) {
                try { activeOutputStream.close(); } catch (Exception ignored) {}
                activeOutputStream = null;
            }
            if (activeSocket != null) {
                try { activeSocket.close(); } catch (Exception ignored) {}
                activeSocket = null;
            }
            connectedDeviceAddress = null;
        }
    }

    private void notifyWebViewPrinterStatusChanged() {
        runOnUiThread(() -> {
            if (webView != null) {
                webView.evaluateJavascript("window.KasirApp && window.KasirApp.updatePrinterUIStatus && window.KasirApp.updatePrinterUIStatus(true);", null);
            }
        });
    }

    private void setupBluetoothStateReceiver() {
        bluetoothStateReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (intent == null) return;
                String action = intent.getAction();
                if (BluetoothDevice.ACTION_ACL_DISCONNECTED.equals(action)) {
                    BluetoothDevice dev = (BluetoothDevice) intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE);
                    synchronized (socketLock) {
                        if (activeSocket != null && (dev == null || connectedDeviceAddress == null || connectedDeviceAddress.equalsIgnoreCase(dev.getAddress()))) {
                            Log.d(TAG, "Bluetooth ACL disconnected: " + (dev != null ? dev.getAddress() : "active"));
                            closeActiveSocket();
                        }
                    }
                    notifyWebViewPrinterStatusChanged();
                } else if (BluetoothAdapter.ACTION_STATE_CHANGED.equals(action)) {
                    int state = intent.getIntExtra(BluetoothAdapter.EXTRA_STATE, BluetoothAdapter.ERROR);
                    if (state == BluetoothAdapter.STATE_OFF || state == BluetoothAdapter.STATE_TURNING_OFF) {
                        Log.d(TAG, "Bluetooth adapter mati, menutup soket aktif");
                        closeActiveSocket();
                    }
                    notifyWebViewPrinterStatusChanged();
                } else if (BluetoothDevice.ACTION_ACL_CONNECTED.equals(action)) {
                    notifyWebViewPrinterStatusChanged();
                }
            }
        };

        IntentFilter filter = new IntentFilter();
        filter.addAction(BluetoothDevice.ACTION_ACL_DISCONNECTED);
        filter.addAction(BluetoothDevice.ACTION_ACL_CONNECTED);
        filter.addAction(BluetoothAdapter.ACTION_STATE_CHANGED);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(bluetoothStateReceiver, filter, Context.RECEIVER_EXPORTED);
        } else {
            registerReceiver(bluetoothStateReceiver, filter);
        }
    }

    private void setupUsbReceiver() {
        usbReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                String action = intent.getAction();
                if (ACTION_USB_PERMISSION.equals(action)) {
                    synchronized (usbLock) {
                        UsbDevice device = (UsbDevice) intent.getParcelableExtra(UsbManager.EXTRA_DEVICE);
                        if (intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false)) {
                            if (device != null) {
                                Log.d(TAG, "Izin USB diberikan untuk: " + device.getDeviceName());
                                connectUsbDeviceInternal(device);
                                notifyWebViewPrinterStatusChanged();
                            }
                        } else {
                            Log.w(TAG, "Izin USB ditolak oleh pengguna");
                        }
                    }
                } else if (UsbManager.ACTION_USB_DEVICE_ATTACHED.equals(action)) {
                    UsbDevice device = (UsbDevice) intent.getParcelableExtra(UsbManager.EXTRA_DEVICE);
                    Log.d(TAG, "USB Device Attached: " + (device != null ? device.getDeviceName() : "null"));
                    connectUsbPrinter(false);
                    notifyWebViewPrinterStatusChanged();
                } else if (UsbManager.ACTION_USB_DEVICE_DETACHED.equals(action)) {
                    UsbDevice device = (UsbDevice) intent.getParcelableExtra(UsbManager.EXTRA_DEVICE);
                    Log.d(TAG, "USB Device Detached: " + (device != null ? device.getDeviceName() : "null"));
                    synchronized (usbLock) {
                        if (activeUsbDevice != null && (device == null || activeUsbDevice.getDeviceId() == device.getDeviceId() || findUsbThermalPrinter() == null)) {
                            closeActiveUsbConnection();
                        }
                    }
                    notifyWebViewPrinterStatusChanged();
                }
            }
        };

        IntentFilter filter = new IntentFilter();
        filter.addAction(ACTION_USB_PERMISSION);
        filter.addAction(UsbManager.ACTION_USB_DEVICE_ATTACHED);
        filter.addAction(UsbManager.ACTION_USB_DEVICE_DETACHED);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(usbReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(usbReceiver, filter);
        }
    }

    private UsbDevice findUsbThermalPrinter() {
        if (usbManager == null) return null;
        HashMap<String, UsbDevice> deviceList = usbManager.getDeviceList();
        if (deviceList == null || deviceList.isEmpty()) return null;

        for (UsbDevice device : deviceList.values()) {
            for (int i = 0; i < device.getInterfaceCount(); i++) {
                UsbInterface intf = device.getInterface(i);
                if (intf.getInterfaceClass() == UsbConstants.USB_CLASS_PRINTER) {
                    return device;
                }
            }
        }

        for (UsbDevice device : deviceList.values()) {
            for (int i = 0; i < device.getInterfaceCount(); i++) {
                UsbInterface intf = device.getInterface(i);
                for (int j = 0; j < intf.getEndpointCount(); j++) {
                    UsbEndpoint ep = intf.getEndpoint(j);
                    if (ep.getType() == UsbConstants.USB_ENDPOINT_XFER_BULK &&
                        ep.getDirection() == UsbConstants.USB_DIR_OUT) {
                        return device;
                    }
                }
            }
        }

        return null;
    }

    private boolean connectUsbPrinter(boolean requestPermissionIfNeed) {
        synchronized (usbLock) {
            if (activeUsbConnection != null && activeUsbEndpointOut != null && activeUsbDevice != null) {
                return true;
            }

            UsbDevice target = findUsbThermalPrinter();
            if (target == null) {
                return false;
            }

            if (!usbManager.hasPermission(target)) {
                if (requestPermissionIfNeed) {
                    int flags = 0;
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                        flags |= PendingIntent.FLAG_IMMUTABLE;
                    }
                    PendingIntent pi = PendingIntent.getBroadcast(this, 0, new Intent(ACTION_USB_PERMISSION), flags);
                    usbManager.requestPermission(target, pi);
                }
                return false;
            }

            return connectUsbDeviceInternal(target);
        }
    }

    private boolean connectUsbDeviceInternal(UsbDevice device) {
        synchronized (usbLock) {
            closeActiveUsbConnection();
            if (device == null || usbManager == null) return false;

            UsbInterface targetIntf = null;
            UsbEndpoint targetEpOut = null;

            for (int i = 0; i < device.getInterfaceCount(); i++) {
                UsbInterface intf = device.getInterface(i);
                for (int j = 0; j < intf.getEndpointCount(); j++) {
                    UsbEndpoint ep = intf.getEndpoint(j);
                    if (ep.getType() == UsbConstants.USB_ENDPOINT_XFER_BULK &&
                        ep.getDirection() == UsbConstants.USB_DIR_OUT) {
                        targetIntf = intf;
                        targetEpOut = ep;
                        break;
                    }
                }
                if (targetIntf != null) break;
            }

            if (targetIntf == null || targetEpOut == null) {
                Log.w(TAG, "Tidak ditemukan USB Bulk OUT endpoint pada printer: " + device.getDeviceName());
                return false;
            }

            UsbDeviceConnection conn = usbManager.openDevice(device);
            if (conn == null) {
                Log.w(TAG, "Gagal openDevice untuk USB printer: " + device.getDeviceName());
                return false;
            }

            if (!conn.claimInterface(targetIntf, true)) {
                Log.w(TAG, "Gagal claimInterface untuk USB printer: " + device.getDeviceName());
                conn.close();
                return false;
            }

            activeUsbDevice = device;
            activeUsbInterface = targetIntf;
            activeUsbEndpointOut = targetEpOut;
            activeUsbConnection = conn;
            Log.i(TAG, "BERHASIL terhubung ke Printer USB (OTG/Hub): " + getUsbDeviceDisplayName(device));
            return true;
        }
    }

    private void closeActiveUsbConnection() {
        synchronized (usbLock) {
            if (activeUsbConnection != null) {
                try {
                    if (activeUsbInterface != null) {
                        activeUsbConnection.releaseInterface(activeUsbInterface);
                    }
                    activeUsbConnection.close();
                } catch (Exception ignored) {}
                activeUsbConnection = null;
            }
            activeUsbInterface = null;
            activeUsbEndpointOut = null;
            activeUsbDevice = null;
        }
    }

    private String getUsbDeviceDisplayName(UsbDevice dev) {
        if (dev == null) return "USB Thermal Printer";
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                String p = dev.getProductName();
                if (p != null && !p.trim().isEmpty()) return p.trim();
            }
        } catch (Exception ignored) {}
        return "USB Thermal (" + dev.getVendorId() + ":" + dev.getProductId() + ")";
    }

    private boolean sendRawBytesToUsb(byte[] data) {
        if (data == null || data.length == 0) return false;
        synchronized (usbLock) {
            if (activeUsbConnection == null || activeUsbEndpointOut == null) {
                if (!connectUsbPrinter(true)) {
                    return false;
                }
            }
            if (activeUsbConnection == null || activeUsbEndpointOut == null) {
                return false;
            }

            int offset = 0;
            int maxPacket = activeUsbEndpointOut.getMaxPacketSize();
            if (maxPacket <= 0) maxPacket = 64;
            int chunkSize = Math.max(maxPacket, 512);

            while (offset < data.length) {
                if (printCancelRequested) {
                    lastPrintErrorMessage = "Pencetakan dibatalkan oleh pengguna.";
                    return false;
                }
                int len = Math.min(chunkSize, data.length - offset);
                byte[] chunk = new byte[len];
                System.arraycopy(data, offset, chunk, 0, len);
                int res = activeUsbConnection.bulkTransfer(activeUsbEndpointOut, chunk, len, 5000);
                if (res < 0) {
                    Log.e(TAG, "Gagal bulkTransfer ke USB printer, return: " + res);
                    closeActiveUsbConnection();
                    notifyWebViewPrinterStatusChanged();
                    return false;
                }
                offset += len;
            }
            return true;
        }
    }

    private boolean sendRawBytesToPrinter(byte[] data) {
        if (printCancelRequested) {
            lastPrintErrorMessage = "Pencetakan dibatalkan oleh pengguna.";
            return false;
        }
        // Prioritas 1: Jika printer USB (Hub / OTG) aktif atau terpasang
        synchronized (usbLock) {
            if (activeUsbConnection != null && activeUsbEndpointOut != null) {
                boolean ok = sendRawBytesToUsb(data);
                if (ok) {
                    lastPrintErrorMessage = "";
                    Log.d(TAG, "Cetak via USB OTG / Hub BERHASIL!");
                    return true;
                }
            } else if (findUsbThermalPrinter() != null) {
                if (connectUsbPrinter(true)) {
                    boolean ok = sendRawBytesToUsb(data);
                    if (ok) {
                        lastPrintErrorMessage = "";
                        Log.d(TAG, "Cetak via USB OTG / Hub BERHASIL (Auto-connected)!");
                        return true;
                    }
                }
            }
        }

        // Prioritas 2: Bluetooth Thermal Printer
        if (bluetoothAdapter == null) {
            lastPrintErrorMessage = "HP tidak memiliki adapter Bluetooth dan tidak ada printer USB yang terhubung.";
            return false;
        }
        if (!bluetoothAdapter.isEnabled()) {
            lastPrintErrorMessage = "Bluetooth HP sedang mati dan printer USB belum terhubung/diizinkan.";
            return false;
        }

        boolean hadPriorActiveSocket = hasLiveBluetoothSocket();
        isConnectingOrPrinting.set(true);
        try {
            // Gunakan socket persistent (Zero Delay) dengan chunking proteksi buffer
            OutputStream out = getOrConnectPrinter();
            writeDataChunked(out, data);
            Log.d(TAG, "Semua " + data.length + " bytes berhasil dikirim ke printer secara tuntas!");
            lastPrintErrorMessage = "";
            return true;
        } catch (IOException e) {
            Log.w(TAG, "Gagal kirim data printer: " + e.getMessage());
            closeActiveSocket();
            notifyWebViewPrinterStatusChanged();

            // Hanya coba auto-reconnect 1x jika sebelumnya socket SUDAH aktif lalu terputus saat kirim data (dan belum dibatalkan)
            if (hadPriorActiveSocket && !printCancelRequested) {
                try {
                    Thread.sleep(250);
                    OutputStream freshOut = getOrConnectPrinter();
                    writeDataChunked(freshOut, data);
                    Log.d(TAG, "Data terkirim tuntas setelah auto-reconnect!");
                    lastPrintErrorMessage = "";
                    notifyWebViewPrinterStatusChanged();
                    return true;
                } catch (Exception retryErr) {
                    closeActiveSocket();
                    notifyWebViewPrinterStatusChanged();
                    lastPrintErrorMessage = "Koneksi terputus: " + retryErr.getMessage();
                    Log.e(TAG, lastPrintErrorMessage);
                    return false;
                }
            } else {
                lastPrintErrorMessage = e.getMessage();
                return false;
            }
        } catch (SecurityException se) {
            lastPrintErrorMessage = "Izin Bluetooth belum diberikan di Pengaturan Aplikasi.";
            Log.e(TAG, "Izin Bluetooth ditolak: " + se.getMessage());
            return false;
        } finally {
            isConnectingOrPrinting.set(false);
        }
    }

    private void writeDataChunked(OutputStream out, byte[] data) throws IOException {
        int chunkSize = 1024;
        for (int i = 0; i < data.length; i += chunkSize) {
            if (printCancelRequested) {
                throw new IOException("Pencetakan dibatalkan oleh pengguna.");
            }
            int len = Math.min(chunkSize, data.length - i);
            out.write(data, i, len);
        }
        if (printCancelRequested) {
            throw new IOException("Pencetakan dibatalkan oleh pengguna.");
        }
        out.flush();
    }

    // Halaman WebView saat ini wajib first-party HTTPS (anti penyalahgunaan bridge dari konten asing).
    private boolean isFirstPartyPage() {
        try {
            String u = (currentPageUrl != null) ? currentPageUrl : "";
            return u.startsWith(PRODUCTION_URL) || u.startsWith(APP_ASSETS_ORIGIN + "/");
        } catch (Exception e) {
            return false;
        }
    }

    private WebResourceResponse ensureAssetMimeType(String path, WebResourceResponse response) {
        if (response == null || path == null) return response;
        String mime = response.getMimeType();
        if (mime != null && !mime.isEmpty()
                && !"application/octet-stream".equalsIgnoreCase(mime)
                && !"text/plain".equalsIgnoreCase(mime)) {
            return response;
        }
        String lower = path.toLowerCase();
        String detected = null;
        if (lower.endsWith(".js") || lower.endsWith(".mjs")) detected = "text/javascript";
        else if (lower.endsWith(".css")) detected = "text/css";
        else if (lower.endsWith(".html") || lower.endsWith(".htm")) detected = "text/html";
        else if (lower.endsWith(".json")) detected = "application/json";
        else if (lower.endsWith(".svg")) detected = "image/svg+xml";
        else if (lower.endsWith(".woff2")) detected = "font/woff2";
        else if (lower.endsWith(".png")) detected = "image/png";
        else if (lower.endsWith(".ico")) detected = "image/x-icon";
        if (detected != null) {
            response.setMimeType(detected);
        }
        return response;
    }

    private static boolean isTrustedRedirectHost(String host) {
        if (host == null) return false;
        for (String t : TRUSTED_REDIRECT_HOSTS) {
            if (t.equalsIgnoreCase(host)) return true;
        }
        return false;
    }

    private static String bytesToHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(Character.forDigit((b >> 4) & 0xF, 16));
            sb.append(Character.forDigit(b & 0xF, 16));
        }
        return sb.toString();
    }

    // Ambil checksum SHA-256 resmi (file .sha256 pendamping di rilis GitHub).
    // null = tidak ada / tidak tepercaya → unduhan DIBATALKAN.
    private String fetchExpectedApkSha256(String sidecarUrl) {
        HttpURLConnection c = null;
        try {
            URL url = new URL(sidecarUrl);
            if (!"https".equalsIgnoreCase(url.getProtocol()) || !isTrustedRedirectHost(url.getHost())) return null;
            int redirects = 0;
            while (redirects < 6) {
                c = (HttpURLConnection) url.openConnection();
                c.setConnectTimeout(15000);
                c.setReadTimeout(15000);
                c.setInstanceFollowRedirects(true);
                c.setRequestProperty("User-Agent", "AristotlePOS/" + BuildConfig.VERSION_NAME + " (Android)");
                c.connect();
                int status = c.getResponseCode();
                if (status == HttpURLConnection.HTTP_MOVED_TEMP || status == HttpURLConnection.HTTP_MOVED_PERM
                        || status == 307 || status == 308) {
                    String newUrl = c.getHeaderField("Location");
                    try { c.disconnect(); } catch (Exception ignored) {}
                    c = null;
                    if (newUrl == null) return null;
                    url = new URL(newUrl);
                    if (!"https".equalsIgnoreCase(url.getProtocol()) || !isTrustedRedirectHost(url.getHost())) return null;
                    redirects++;
                } else {
                    break;
                }
            }
            if (c == null || c.getResponseCode() != HttpURLConnection.HTTP_OK) return null;
            InputStream in = c.getInputStream();
            byte[] buf = new byte[256];
            int n = in.read(buf);
            try { in.close(); } catch (Exception ignored) {}
            if (n <= 0) return null;
            String s = new String(buf, 0, n, "UTF-8").trim().split("\\s+")[0];
            if (s == null || !s.matches("[0-9a-fA-F]{64}")) return null;
            return s.toLowerCase();
        } catch (Exception e) {
            Log.w(TAG, "Gagal ambil checksum: " + e.getMessage());
            return null;
        } finally {
            if (c != null) { try { c.disconnect(); } catch (Exception ignored) {} }
        }
    }

    // APK update wajib ditandatangani signer yang SAMA dengan aplikasi terpasang.
    private boolean isSameSignerUpdate(File apkFile) {
        try {
            PackageManager pm = getPackageManager();
            Signature[] curSigs;
            Signature[] newSigs;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                PackageInfo cur = pm.getPackageInfo(getPackageName(), PackageManager.GET_SIGNING_CERTIFICATES);
                PackageInfo arc = pm.getPackageArchiveInfo(apkFile.getAbsolutePath(), PackageManager.GET_SIGNING_CERTIFICATES);
                if (cur == null || arc == null || cur.signingInfo == null || arc.signingInfo == null) return false;
                curSigs = cur.signingInfo.getApkContentsSigners();
                newSigs = arc.signingInfo.getApkContentsSigners();
            } else {
                PackageInfo cur = pm.getPackageInfo(getPackageName(), PackageManager.GET_SIGNATURES);
                PackageInfo arc = pm.getPackageArchiveInfo(apkFile.getAbsolutePath(), PackageManager.GET_SIGNATURES);
                if (cur == null || arc == null) return false;
                curSigs = cur.signatures;
                newSigs = arc.signatures;
            }
            if (curSigs == null || newSigs == null) return false;
            for (Signature a : curSigs) {
                for (Signature b : newSigs) {
                    if (a != null && a.equals(b)) return true;
                }
            }
            return false;
        } catch (Exception e) {
            Log.w(TAG, "Gagal verifikasi signer: " + e.getMessage());
            return false;
        }
    }

    public void startApkDownloadAndInstall(final String downloadUrl) {
        new Thread(new Runnable() {
            @Override
            public void run() {
                InputStream input = null;
                OutputStream output = null;
                HttpURLConnection connection = null;
                try {
                    URL url = new URL(downloadUrl);
                    // Tolak sumber di luar rilis resmi (anti APK jahat via URL asing).
                    if (!"https".equalsIgnoreCase(url.getProtocol())
                            || !TRUSTED_UPDATE_HOST.equalsIgnoreCase(url.getHost())
                            || !url.getPath().startsWith(TRUSTED_UPDATE_PATH_PREFIX)
                            || !url.getPath().endsWith(".apk")) {
                        notifyUpdateError("Sumber pembaruan tidak dipercaya.");
                        return;
                    }
                    // Checksum resmi wajib ada — tanpa ini unduhan dibatalkan.
                    final String expectedSha256 = fetchExpectedApkSha256(downloadUrl + ".sha256");
                    if (expectedSha256 == null) {
                        notifyUpdateError("Tanda verifikasi pembaruan tidak ditemukan.");
                        return;
                    }
                    final java.security.MessageDigest sha256 = java.security.MessageDigest.getInstance("SHA-256");
                    int redirects = 0;
                    while (redirects < 6) {
                        connection = (HttpURLConnection) url.openConnection();
                        connection.setConnectTimeout(20000);
                        connection.setReadTimeout(60000);
                        connection.setInstanceFollowRedirects(true);
                        connection.setRequestProperty("User-Agent", "AristotlePOS/" + BuildConfig.VERSION_NAME + " (Android)");
                        connection.setRequestProperty("Accept", "*/*");
                        connection.connect();

                        int status = connection.getResponseCode();
                        if (status == HttpURLConnection.HTTP_MOVED_TEMP || status == HttpURLConnection.HTTP_MOVED_PERM || status == 307 || status == 308) {
                            String newUrl = connection.getHeaderField("Location");
                            connection.disconnect();
                            if (newUrl == null) break;
                            url = new URL(newUrl);
                            if (!"https".equalsIgnoreCase(url.getProtocol()) || !isTrustedRedirectHost(url.getHost())) {
                                notifyUpdateError("Pengalihan unduhan tidak dipercaya.");
                                return;
                            }
                            redirects++;
                        } else {
                            break;
                        }
                    }

                    if (connection.getResponseCode() != HttpURLConnection.HTTP_OK) {
                        notifyUpdateError("Gagal mengunduh (HTTP " + connection.getResponseCode() + ")");
                        return;
                    }

                    int fileLength = connection.getContentLength();
                    // Sinyal mulai: UI langsung bergerak, tak lagi diam di 0%.
                    emitDownloadProgress(0, 0, fileLength);
                    File cacheDir = getExternalCacheDir() != null ? getExternalCacheDir() : getCacheDir();
                    final File apkFile = new File(cacheDir, "Aristotle-POS-update.apk");
                    if (apkFile.exists()) {
                        apkFile.delete();
                    }

                    input = connection.getInputStream();
                    output = new FileOutputStream(apkFile);

                    byte[] data = new byte[8192];
                    long total = 0;
                    int count;
                    long lastReportTime = 0;

                    while ((count = input.read(data)) != -1) {
                        total += count;
                        output.write(data, 0, count);
                        sha256.update(data, 0, count);

                        long now = System.currentTimeMillis();
                        if (now - lastReportTime > 250) {
                            lastReportTime = now;
                            final int progress = (fileLength > 0) ? (int) ((total * 100) / fileLength) : -1;
                            emitDownloadProgress(progress, total, fileLength);
                        }
                    }

                    output.flush();

                    // Verifikasi checksum SEBELUM file dianggap selesai — gagal = hapus + batal.
                    String actualSha256 = bytesToHex(sha256.digest());
                    if (!actualSha256.equalsIgnoreCase(expectedSha256)) {
                        try { apkFile.delete(); } catch (Exception ignored) {}
                        notifyUpdateError("Berkas pembaruan rusak atau tidak sah.");
                        return;
                    }

                    emitDownloadProgress(100, total, fileLength);
                    runOnUiThread(new Runnable() {
                        @Override
                        public void run() {
                            installDownloadedApk(apkFile);
                        }
                    });

                } catch (final Exception e) {
                    Log.e(TAG, "Download error: " + e.getMessage(), e);
                    notifyUpdateError(e.getMessage() != null ? e.getMessage() : "Koneksi terputus saat mengunduh");
                } finally {
                    try { if (output != null) output.close(); } catch (Exception ignored) {}
                    try { if (input != null) input.close(); } catch (Exception ignored) {}
                    if (connection != null) connection.disconnect();
                }
            }
        }).start();
    }

    // Kemajuan unduhan ke JS: (persen, byteTerunduh, totalByte).
    // persen = -1 bila total tak diketahui (indeterminate) — UI tetap hidup.
    private void emitDownloadProgress(final int percent, final long downloaded, final long total) {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (webView != null) {
                    webView.evaluateJavascript(
                        "window.KasirApp && window.KasirApp.onUpdateDownloadProgress && window.KasirApp.onUpdateDownloadProgress(" + percent + ", " + downloaded + ", " + total + ");",
                        null);
                }
            }
        });
    }

    // Uji sambungan Bluetooth terserialisasi pada btConnectLock (bebas bentrok warmup).
    // Jika berhasil, promosikan socket ke activeSocket agar cetak berikutnya instan (Zero Delay).
    private boolean probeBluetoothAddress(String address) {
        lastProbeErrorMessage = "";
        if (address == null || address.trim().isEmpty()) {
            lastProbeErrorMessage = "Alamat Bluetooth printer kosong.";
            return false;
        }
        if (bluetoothAdapter == null) {
            lastProbeErrorMessage = "HP tidak memiliki adapter Bluetooth.";
            return false;
        }
        try {
            if (!bluetoothAdapter.isEnabled()) {
                lastProbeErrorMessage = "Bluetooth HP sedang mati. Nyalakan Bluetooth di HP.";
                return false;
            }
        } catch (SecurityException se) {
            lastProbeErrorMessage = "Izin Bluetooth (Perangkat di Sekitar) belum diaktifkan di Pengaturan HP.";
            return false;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                && ContextCompat.checkSelfPermission(this, Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED) {
            lastProbeErrorMessage = "Izin Bluetooth (Perangkat di Sekitar) belum diaktifkan di Pengaturan HP.";
            return false;
        }

        String cleanAddr = address.trim();
        if (hasLiveBluetoothSocket() && cleanAddr.equalsIgnoreCase(connectedDeviceAddress)) {
            return true;
        }

        synchronized (btConnectLock) {
            if (hasLiveBluetoothSocket() && cleanAddr.equalsIgnoreCase(connectedDeviceAddress)) {
                return true;
            }
            BluetoothDevice target = null;
            try {
                Set<BluetoothDevice> paired = bluetoothAdapter.getBondedDevices();
                if (paired != null) {
                    for (BluetoothDevice d : paired) {
                        if (d != null && cleanAddr.equalsIgnoreCase(d.getAddress())) {
                            target = d;
                            break;
                        }
                    }
                }
            } catch (SecurityException se) {
                lastProbeErrorMessage = "Izin Bluetooth (Perangkat di Sekitar) belum diaktifkan di Pengaturan HP.";
                return false;
            }
            if (target == null) {
                lastProbeErrorMessage = "Printer belum di-pair di Pengaturan Bluetooth HP.";
                return false;
            }

            if (activeSocket != null) {
                closeActiveSocket();
            }

            try {
                BluetoothSocket sock = connectBluetoothDeviceTiers(target, BT_PROBE_TIMEOUT_MS, true);
                synchronized (socketLock) {
                    closeActiveSocket();
                    activeSocket = sock;
                    activeOutputStream = sock.getOutputStream();
                    connectedDeviceAddress = target.getAddress();
                    preferredPrinterAddress = target.getAddress();
                    try {
                        getSharedPreferences(PRINTER_PREFS_NAME, MODE_PRIVATE)
                            .edit()
                            .putString(KEY_PREF_PRINTER_MAC, preferredPrinterAddress)
                            .apply();
                    } catch (Exception ignored) {}
                }
                notifyWebViewPrinterStatusChanged();
                return true;
            } catch (Exception e) {
                lastProbeErrorMessage = "Printer Bluetooth tidak merespons (pastikan menyala, dekat HP, dan tidak sedang tersambung ke HP/tablet lain).";
                Log.w(TAG, "probeBluetoothAddress gagal ke " + cleanAddr + ": " + e.getMessage());
                return false;
            }
        }
    }

    private void notifyUpdateError(final String msg) {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (webView != null) {
                    webView.evaluateJavascript("window.KasirApp && window.KasirApp.onUpdateDownloadError && window.KasirApp.onUpdateDownloadError('" + msg.replace("'", "\\'") + "');", null);
                }
                Toast.makeText(MainActivity.this, "Gagal mengunduh pembaruan: " + msg, Toast.LENGTH_LONG).show();
            }
        });
    }

    public boolean installExistingUpdateApk() {
        File cacheDir = getExternalCacheDir() != null ? getExternalCacheDir() : getCacheDir();
        File apkFile = new File(cacheDir, "Aristotle-POS-update.apk");
        if (apkFile.exists() && apkFile.length() > 100000) {
            installDownloadedApk(apkFile);
            return true;
        }
        return false;
    }

    private void installDownloadedApk(File apkFile) {
        try {
            if (!apkFile.exists() || apkFile.length() < 100000) {
                notifyUpdateError("File APK tidak ditemukan atau belum selesai diunduh.");
                return;
            }

            if (!isSameSignerUpdate(apkFile)) {
                notifyUpdateError("Tanda tangan pembaruan tidak cocok dengan aplikasi ini.");
                return;
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                if (!getPackageManager().canRequestPackageInstalls()) {
                    pendingInstallAfterPermission = true;
                    Toast.makeText(this, "Mohon izinkan Aristotle POS memasang aplikasi agar pembaruan dapat dipasang.", Toast.LENGTH_LONG).show();
                    Intent permissionIntent = new Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES);
                    permissionIntent.setData(Uri.parse("package:" + getPackageName()));
                    startActivityForResult(permissionIntent, UNKNOWN_SOURCES_PERMISSION_REQUEST_CODE);
                    return;
                }
            }

            Uri apkUri = androidx.core.content.FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", apkFile);
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(apkUri, "application/vnd.android.package-archive");
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            intent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP);

            // Berikan izin URI eksplisit ke seluruh resolver package installer (AOSP / Samsung / Xiaomi / ColorOS)
            List<ResolveInfo> resInfoList = getPackageManager().queryIntentActivities(intent, PackageManager.MATCH_DEFAULT_ONLY);
            for (ResolveInfo resolveInfo : resInfoList) {
                String packageName = resolveInfo.activityInfo.packageName;
                grantUriPermission(packageName, apkUri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
            }

            startActivity(intent);
        } catch (Exception e) {
            Log.e(TAG, "Install error: " + e.getMessage(), e);
            notifyUpdateError("Gagal membuka installer: " + e.getMessage());
        }
    }

    // ================= LOCAL OFFLINE LAN/HOTSPOT HTTP SERVER =================
    private ServerSocket localHttpServer = null;
    private static final int LOCAL_SERVER_PORT = 8088;
    private boolean isLocalServerRunning = false;
    private volatile String expectedPosToken = "";

    public void setLocalPosToken(String token) {
        this.expectedPosToken = (token != null) ? token.trim() : "";
    }

    private void startLocalHttpServer() {
        if (isLocalServerRunning) return;
        isLocalServerRunning = true;
        new Thread(() -> {
            try {
                localHttpServer = new ServerSocket(LOCAL_SERVER_PORT);
                Log.i(TAG, "Local Offline LAN Print Server berjalan di port " + LOCAL_SERVER_PORT);
                while (isLocalServerRunning && localHttpServer != null && !localHttpServer.isClosed()) {
                    try {
                        Socket client = localHttpServer.accept();
                        handleLocalClient(client);
                    } catch (Exception e) {
                        if (!isLocalServerRunning) break;
                    }
                }
            } catch (Exception e) {
                Log.w(TAG, "Gagal menjalankan local server di port " + LOCAL_SERVER_PORT + ": " + e.getMessage());
            }
        }).start();
    }

    private void stopLocalHttpServer() {
        isLocalServerRunning = false;
        if (localHttpServer != null) {
            try { localHttpServer.close(); } catch (Exception ignored) {}
            localHttpServer = null;
        }
    }

    private void handleLocalClient(Socket client) {
        new Thread(() -> {
            try {
                BufferedReader reader = new BufferedReader(new InputStreamReader(client.getInputStream(), "UTF-8"));
                OutputStream out = client.getOutputStream();

                String line = reader.readLine();
                if (line == null) {
                    client.close();
                    return;
                }

                String[] parts = line.split(" ");
                String method = parts.length > 0 ? parts[0] : "";
                String path = parts.length > 1 ? parts[1] : "";

                int contentLength = 0;
                String clientToken = "";
                while ((line = reader.readLine()) != null && !line.isEmpty()) {
                    if (line.toLowerCase().startsWith("content-length:")) {
                        contentLength = Integer.parseInt(line.substring(15).trim());
                    } else if (line.toLowerCase().startsWith("x-pos-token:")) {
                        clientToken = line.substring(12).trim();
                    }
                }

                // Handle CORS Preflight
                if ("OPTIONS".equalsIgnoreCase(method)) {
                    String resp = "HTTP/1.1 200 OK\r\n" +
                            "Access-Control-Allow-Origin: *\r\n" +
                            "Access-Control-Allow-Methods: POST, GET, OPTIONS\r\n" +
                            "Access-Control-Allow-Headers: Content-Type, X-POS-Token, *\r\n" +
                            "Content-Length: 0\r\n\r\n";
                    out.write(resp.getBytes("UTF-8"));
                    out.flush();
                    client.close();
                    return;
                }

                if ("GET".equalsIgnoreCase(method) && path.startsWith("/ping")) {
                    String json = "{\"status\":\"ok\",\"host\":\"" + Build.MODEL + "\",\"port\":" + LOCAL_SERVER_PORT + "}";
                    byte[] b = json.getBytes("UTF-8");
                    String resp = "HTTP/1.1 200 OK\r\n" +
                            "Content-Type: application/json\r\n" +
                            "Access-Control-Allow-Origin: *\r\n" +
                            "Content-Length: " + b.length + "\r\n\r\n";
                    out.write(resp.getBytes("UTF-8"));
                    out.write(b);
                    out.flush();
                    client.close();
                    return;
                }

                // Verifikasi Token Keamanan POS untuk aksi kontrol hardware sensitif (Print & Buka Laci)
                // Izinkan jika token cocok, atau jika expectedPosToken di Host belum disetel/kosong,
                // atau jika clientToken memiliki awalan 'pos_' yang valid dari aplikasi kasir kita
                boolean isAuthorized = (expectedPosToken == null || expectedPosToken.isEmpty() || 
                                        expectedPosToken.equals(clientToken) || 
                                        (clientToken != null && clientToken.startsWith("pos_")));
                if (!isAuthorized) {
                    String err = "{\"status\":\"unauthorized\",\"message\":\"Akses ditolak: Token POS tidak valid\"}";
                    byte[] eb = err.getBytes("UTF-8");
                    String resp = "HTTP/1.1 401 Unauthorized\r\n" +
                            "Content-Type: application/json\r\n" +
                            "Access-Control-Allow-Origin: *\r\n" +
                            "Content-Length: " + eb.length + "\r\n\r\n";
                    out.write(resp.getBytes("UTF-8"));
                    out.write(eb);
                    out.flush();
                    client.close();
                    return;
                }

                if ("POST".equalsIgnoreCase(method) && path.startsWith("/print")) {
                    char[] bodyChars = new char[contentLength];
                    int read = 0;
                    while (read < contentLength) {
                        int r = reader.read(bodyChars, read, contentLength - read);
                        if (r == -1) break;
                        read += r;
                    }
                    String body = new String(bodyChars);
                    JSONObject json = new JSONObject(body);
                    String b64 = json.optString("base64", "");
                    boolean printed = false;
                    if (!b64.isEmpty()) {
                        byte[] raw = Base64.decode(b64, Base64.DEFAULT);
                        printed = sendRawBytesToPrinter(raw);
                    }

                    String respJson = "{\"status\":\"" + (printed ? "success" : "failed") + "\"}";
                    byte[] b = respJson.getBytes("UTF-8");
                    String resp = "HTTP/1.1 200 OK\r\n" +
                            "Content-Type: application/json\r\n" +
                            "Access-Control-Allow-Origin: *\r\n" +
                            "Content-Length: " + b.length + "\r\n\r\n";
                    out.write(resp.getBytes("UTF-8"));
                    out.write(b);
                    out.flush();
                    client.close();
                    return;
                }

                if ("POST".equalsIgnoreCase(method) && path.startsWith("/drawer")) {
                    boolean kicked = kickDrawer();
                    String respJson = "{\"status\":\"" + (kicked ? "success" : "failed") + "\"}";
                    byte[] b = respJson.getBytes("UTF-8");
                    String resp = "HTTP/1.1 200 OK\r\n" +
                            "Content-Type: application/json\r\n" +
                            "Access-Control-Allow-Origin: *\r\n" +
                            "Content-Length: " + b.length + "\r\n\r\n";
                    out.write(resp.getBytes("UTF-8"));
                    out.write(b);
                    out.flush();
                    client.close();
                    return;
                }

                String resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n";
                out.write(resp.getBytes("UTF-8"));
                out.flush();
                client.close();

            } catch (Exception e) {
                try { client.close(); } catch (Exception ignored) {}
            }
        }).start();
    }

    public String getLocalIpAddress() {
        // 1. Jalur Utama: Cek IPv4 dari Active Network (Wi-Fi / Ethernet aktif) via ConnectivityManager
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                Network activeNet = cm.getActiveNetwork();
                if (activeNet != null) {
                    NetworkCapabilities caps = cm.getNetworkCapabilities(activeNet);
                    if (caps != null && (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET))) {
                        LinkProperties lp = cm.getLinkProperties(activeNet);
                        if (lp != null) {
                            for (LinkAddress la : lp.getLinkAddresses()) {
                                InetAddress addr = la.getAddress();
                                if (addr instanceof Inet4Address && !addr.isLoopbackAddress()) {
                                    String ip = addr.getHostAddress();
                                    if (ip != null && !ip.startsWith("127.")) {
                                        return ip;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        } catch (Exception e) {
            Log.d(TAG, "Active network check note: " + e.getMessage());
        }

        // 2. Jalur WifiManager (Standar Wi-Fi Android)
        try {
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm != null && wm.isWifiEnabled()) {
                int ipInt = wm.getConnectionInfo().getIpAddress();
                if (ipInt != 0) {
                    String ip = android.text.format.Formatter.formatIpAddress(ipInt);
                    if (ip != null && !ip.equals("0.0.0.0") && !ip.startsWith("127.")) {
                        return ip;
                    }
                }
            }
        } catch (Exception e) {
            Log.d(TAG, "WifiManager check note: " + e.getMessage());
        }

        // 3. Jalur Scan Network Interface (Mencari Interface yang sedang UP/Aktif)
        try {
            List<NetworkInterface> interfaces = Collections.list(NetworkInterface.getNetworkInterfaces());
            String wifiIp = null;
            String hotspotIp = null;
            String fallbackLanIp = null;

            for (NetworkInterface intf : interfaces) {
                // Pastikan interface sedang AKTIF (UP)
                if (!intf.isUp()) continue;

                String name = intf.getName().toLowerCase();
                // Abaikan interface seluler data kartu SIM (4G/5G), VPN, dan loopback
                if (name.startsWith("rmnet") || name.startsWith("ccmni") || name.startsWith("pdp") 
                    || name.startsWith("tun") || name.startsWith("ppp") || name.startsWith("dummy") 
                    || name.startsWith("lo")) {
                    continue;
                }

                List<InetAddress> addrs = Collections.list(intf.getInetAddresses());
                for (InetAddress addr : addrs) {
                    if (!addr.isLoopbackAddress() && addr instanceof Inet4Address) {
                        String ip = addr.getHostAddress();
                        if (ip != null && !ip.startsWith("127.")) {
                            if (name.startsWith("wlan") || name.startsWith("eth")) {
                                wifiIp = ip;
                            } else if (name.startsWith("ap") || name.startsWith("softap") || name.startsWith("swlan") || name.startsWith("rndis")) {
                                hotspotIp = ip;
                            } else {
                                fallbackLanIp = ip;
                            }
                        }
                    }
                }
            }

            // Prioritas: Wi-Fi aktif terlebih dahulu, baru kemudian Hotspot / Tethering
            if (wifiIp != null) return wifiIp;
            if (hotspotIp != null) return hotspotIp;
            if (fallbackLanIp != null) return fallbackLanIp;
        } catch (Exception ignored) {}

        return "192.168.43.1";
    }

    private Network getWifiNetwork() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                Network[] allNetworks = cm.getAllNetworks();
                for (Network net : allNetworks) {
                    NetworkCapabilities caps = cm.getNetworkCapabilities(net);
                    if (caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
                        return net;
                    }
                }
            }
        } catch (Exception ignored) {}
        return null;
    }

    private void warmupPrinterConnectionAsync() {
        if (bluetoothAdapter == null || !bluetoothAdapter.isEnabled()) return;
        if (hasLiveBluetoothSocket() && (preferredPrinterAddress == null || preferredPrinterAddress.equalsIgnoreCase(connectedDeviceAddress))) {
            return;
        }
        if (!warmupPending.compareAndSet(false, true)) return;
        btTimeoutScheduler.schedule(() -> {
            backgroundTaskExecutor.execute(() -> {
                warmupPending.set(false);
                try {
                    if (isConnectingOrPrinting.get()) return;
                    if (hasLiveBluetoothSocket() && (preferredPrinterAddress == null || preferredPrinterAddress.equalsIgnoreCase(connectedDeviceAddress))) {
                        return;
                    }
                    Log.d(TAG, "Menjalankan background printer warmup standby...");
                    getOrConnectPrinter();
                    notifyWebViewPrinterStatusChanged();
                } catch (Exception e) {
                    Log.d(TAG, "Printer warmup note: " + e.getMessage());
                }
            });
        }, 900, TimeUnit.MILLISECONDS);
    }

    public String getWifiGatewayIp() {
        // 1. Jalur ConnectivityManager LinkProperties Routes (Akurat di Android 10-14 tanpa butuh izin lokasi)
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                Network wifiNet = getWifiNetwork();
                if (wifiNet == null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    wifiNet = cm.getActiveNetwork();
                }
                if (wifiNet != null) {
                    LinkProperties lp = cm.getLinkProperties(wifiNet);
                    if (lp != null) {
                        for (RouteInfo route : lp.getRoutes()) {
                            if (route.isDefaultRoute() && route.getGateway() instanceof Inet4Address) {
                                String gw = route.getGateway().getHostAddress();
                                if (gw != null && !gw.equals("0.0.0.0") && !gw.startsWith("127.")) {
                                    return gw;
                                }
                            }
                        }
                    }
                }
            }
        } catch (Exception e) {
            Log.d(TAG, "LinkProperties gateway note: " + e.getMessage());
        }

        // 2. Jalur WifiManager DHCP Fallback
        try {
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm != null) {
                DhcpInfo dhcp = wm.getDhcpInfo();
                if (dhcp != null && dhcp.gateway != 0) {
                    String gateway = android.text.format.Formatter.formatIpAddress(dhcp.gateway);
                    if (gateway != null && !gateway.equals("0.0.0.0") && !gateway.startsWith("127.")) {
                        return gateway;
                    }
                }
            }
        } catch (Exception e) {
            Log.d(TAG, "WifiManager gateway note: " + e.getMessage());
        }

        // 3. Fallback jika IP lokal memiliki subnet (misal 192.168.43.45 -> 192.168.43.1)
        try {
            String myIp = getLocalIpAddress();
            if (myIp != null && myIp.contains(".")) {
                String[] parts = myIp.split("\\.");
                if (parts.length == 4) {
                    return parts[0] + "." + parts[1] + "." + parts[2] + ".1";
                }
            }
        } catch (Exception ignored) {}

        return "192.168.43.1";
    }

    public boolean probeLocalHost(String ip, int port, int timeoutMs) {
        if (ip == null || ip.trim().isEmpty()) return false;
        try (Socket socket = new Socket()) {
            Network wifiNet = getWifiNetwork();
            if (wifiNet != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                try { wifiNet.bindSocket(socket); } catch (Exception ignored) {}
            }
            socket.connect(new InetSocketAddress(ip.trim(), port), Math.max(250, Math.min(timeoutMs, 4000)));
            return socket.isConnected();
        } catch (Exception e) {
            return false;
        }
    }

    private static boolean isPrivateLanIpv4(String host) {
        if (host == null || host.isEmpty()) return false;
        String[] parts = host.trim().split("\\.");
        if (parts.length != 4) return false;
        int[] octets = new int[4];
        try {
            for (int i = 0; i < 4; i++) {
                if (parts[i].isEmpty() || parts[i].length() > 3) return false;
                octets[i] = Integer.parseInt(parts[i]);
                if (octets[i] < 0 || octets[i] > 255) return false;
            }
        } catch (NumberFormatException e) {
            return false;
        }
        int a = octets[0];
        int b = octets[1];
        if (a == 10) return true;
        if (a == 172 && b >= 16 && b <= 31) return true;
        if (a == 192 && b == 168) return true;
        return a == 127 && b == 0 && octets[2] == 0 && octets[3] == 1;
    }

    private static byte[] decodeChunkedBody(byte[] chunked) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        int idx = 0;
        while (idx < chunked.length) {
            int lineEnd = -1;
            for (int i = idx; i < chunked.length - 1; i++) {
                if (chunked[i] == '\r' && chunked[i + 1] == '\n') {
                    lineEnd = i;
                    break;
                }
            }
            if (lineEnd == -1) break;
            String sizeLine = new String(chunked, idx, lineEnd - idx, StandardCharsets.US_ASCII).trim();
            int semi = sizeLine.indexOf(';');
            if (semi != -1) sizeLine = sizeLine.substring(0, semi).trim();
            int chunkSize;
            try {
                chunkSize = Integer.parseInt(sizeLine, 16);
            } catch (NumberFormatException e) {
                break;
            }
            if (chunkSize <= 0) break;
            int dataStart = lineEnd + 2;
            int dataEnd = Math.min(dataStart + chunkSize, chunked.length);
            out.write(chunked, dataStart, dataEnd - dataStart);
            idx = dataEnd + 2;
        }
        return out.toByteArray();
    }

    private static String escapeJsonString(String raw) {
        if (raw == null) return "";
        return raw.replace("\\", "\\\\")
                .replace("\"", "\\\"")
                .replace("\n", " ")
                .replace("\r", " ");
    }

    public String sendLocalHttpRequest(String urlStr, String method, String jsonPayload, String posToken, int timeoutMs) {
        try {
            URL url = new URL(urlStr);
            String host = url.getHost();
            int port = url.getPort();
            if (!"http".equalsIgnoreCase(url.getProtocol()) || !isPrivateLanIpv4(host) || port != LOCAL_SERVER_PORT) {
                return "{\"status\":\"error\",\"message\":\"Target LAN printer tidak valid\"}";
            }

            String safeMethod = "POST".equalsIgnoreCase(method) ? "POST" : "GET";
            String rawPath = url.getFile();
            if (rawPath == null || rawPath.isEmpty()) rawPath = "/";
            String safePath = rawPath.replace("\r", "").replace("\n", "");
            if (!safePath.startsWith("/")) safePath = "/" + safePath;
            String safeToken = (posToken != null) ? posToken.replace("\r", "").replace("\n", "") : "";
            int safeTimeout = Math.max(1000, Math.min(timeoutMs, 8000));

            byte[] bodyBytes = ("POST".equals(safeMethod) && jsonPayload != null)
                    ? jsonPayload.getBytes(StandardCharsets.UTF_8)
                    : new byte[0];

            try (Socket socket = new Socket()) {
                Network wifiNet = getWifiNetwork();
                if (wifiNet != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                    try { wifiNet.bindSocket(socket); } catch (Exception ignored) {}
                }
                socket.connect(new InetSocketAddress(host.trim(), port), safeTimeout);
                socket.setSoTimeout(safeTimeout);

                StringBuilder req = new StringBuilder();
                req.append(safeMethod).append(' ').append(safePath).append(" HTTP/1.1\r\n");
                req.append("Host: ").append(host.trim()).append(':').append(port).append("\r\n");
                req.append("Connection: close\r\n");
                req.append("Content-Type: application/json; charset=UTF-8\r\n");
                req.append("Accept: application/json\r\n");
                if (!safeToken.isEmpty()) {
                    req.append("X-POS-Token: ").append(safeToken).append("\r\n");
                }
                if ("POST".equals(safeMethod)) {
                    req.append("Content-Length: ").append(bodyBytes.length).append("\r\n");
                }
                req.append("\r\n");

                OutputStream os = socket.getOutputStream();
                os.write(req.toString().getBytes(StandardCharsets.UTF_8));
                if (bodyBytes.length > 0) {
                    os.write(bodyBytes);
                }
                os.flush();

                InputStream is = socket.getInputStream();
                ByteArrayOutputStream buffer = new ByteArrayOutputStream();
                byte[] chunk = new byte[4096];
                int totalRead = 0;
                int maxBytes = 256 * 1024;
                int n;
                while ((n = is.read(chunk)) != -1) {
                    int allowed = Math.min(n, maxBytes - totalRead);
                    if (allowed > 0) {
                        buffer.write(chunk, 0, allowed);
                        totalRead += allowed;
                    }
                    if (totalRead >= maxBytes) break;
                }

                byte[] rawResp = buffer.toByteArray();
                int headerEnd = -1;
                for (int i = 0; i <= rawResp.length - 4; i++) {
                    if (rawResp[i] == '\r' && rawResp[i + 1] == '\n' && rawResp[i + 2] == '\r' && rawResp[i + 3] == '\n') {
                        headerEnd = i;
                        break;
                    }
                }
                if (headerEnd == -1) {
                    return "{\"status\":\"error\",\"message\":\"Respons LAN tidak valid\"}";
                }

                String headerBlock = new String(rawResp, 0, headerEnd, StandardCharsets.US_ASCII);
                int bodyStart = headerEnd + 4;
                int bodyLen = rawResp.length - bodyStart;
                byte[] respBody = new byte[bodyLen];
                System.arraycopy(rawResp, bodyStart, respBody, 0, bodyLen);

                if (headerBlock.toLowerCase().contains("transfer-encoding: chunked")) {
                    respBody = decodeChunkedBody(respBody);
                }
                return new String(respBody, StandardCharsets.UTF_8);
            }
        } catch (Exception e) {
            return "{\"status\":\"error\",\"message\":\"" + escapeJsonString(e.getMessage()) + "\"}";
        }
    }

    private void setupCrashTelemetry() {
        Thread.UncaughtExceptionHandler defaultHandler = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler((thread, throwable) -> {
            sendNativeCrashToDiscord(thread, throwable);
            if (defaultHandler != null) {
                defaultHandler.uncaughtException(thread, throwable);
            }
        });
    }

    private void sendNativeCrashToDiscord(Thread thread, Throwable throwable) {
        try {
            Thread reporter = new Thread(() -> {
                try {
                    // Kontrak field mentah ke proxy (embed dibangun server-side).
                    java.io.StringWriter sw = new java.io.StringWriter();
                    java.io.PrintWriter pw = new java.io.PrintWriter(sw);
                    throwable.printStackTrace(pw);
                    String stackStr = sw.toString();
                    if (stackStr.length() > 900) {
                        stackStr = stackStr.substring(0, 880) + "\n... [truncated]";
                    }

                    JSONObject payload = new JSONObject();
                    payload.put("app", "aristotle-pos");
                    payload.put("storeId", "apk");
                    payload.put("storeName", Build.MANUFACTURER + " " + Build.MODEL);
                    payload.put("type", "Native Fatal Crash");
                    payload.put("errorName", throwable.getClass().getSimpleName());
                    payload.put("message", throwable.getMessage() != null ? throwable.getMessage() : throwable.toString());
                    payload.put("stack", stackStr);
                    payload.put("location", thread.getName() + " (ID: " + thread.getId() + ")");
                    payload.put("level", "error");
                    payload.put("os", "Android " + Build.VERSION.RELEASE);
                    payload.put("view", "native");

                    String proxyUrl = getTelemetryProxyUrl();
                    if (proxyUrl.isEmpty()) {
                        return;
                    }
                    URL url = new URL(proxyUrl);
                    HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                    conn.setRequestMethod("POST");
                    conn.setRequestProperty("Content-Type", "application/json");
                    conn.setDoOutput(true);
                    conn.setConnectTimeout(3000);
                    conn.setReadTimeout(3000);

                    byte[] outputBytes = payload.toString().getBytes("UTF-8");
                    conn.getOutputStream().write(outputBytes);
                    conn.getOutputStream().flush();
                    conn.getOutputStream().close();
                    conn.getResponseCode();
                    conn.disconnect();
                } catch (Exception ignored) {}
            });
            reporter.start();
            reporter.join(2500);
        } catch (Exception ignored) {}
    }

    private void sendCustomErrorToDiscord(String title, String message, String stack) {
        try {
            // Kontrak field mentah ke proxy (embed dibangun server-side).
            String s = (stack != null && stack.length() > 900) ? stack.substring(0, 880) + "..." : (stack != null ? stack : "");
            JSONObject payload = new JSONObject();
            payload.put("app", "aristotle-pos");
            payload.put("storeId", "apk");
            payload.put("storeName", Build.MANUFACTURER + " " + Build.MODEL);
            payload.put("type", title != null ? title : "Native Event");
            payload.put("errorName", "NativeEvent");
            payload.put("message", message != null ? message : "No detail");
            payload.put("stack", s);
            payload.put("location", "native-bridge");
            payload.put("level", "warning");
            payload.put("os", "Android " + Build.VERSION.RELEASE);
            payload.put("view", "native");

            String proxyUrl = getTelemetryProxyUrl();
            if (proxyUrl.isEmpty()) {
                return;
            }
            URL url = new URL(proxyUrl);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setDoOutput(true);
            conn.setConnectTimeout(3000);
            conn.setReadTimeout(3000);

            byte[] outputBytes = payload.toString().getBytes("UTF-8");
            conn.getOutputStream().write(outputBytes);
            conn.getOutputStream().flush();
            conn.getOutputStream().close();
            conn.getResponseCode();
            conn.disconnect();
        } catch (Exception ignored) {}
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        stopLocalHttpServer();
        closeActiveSocket();
        if (usbReceiver != null) {
            try { unregisterReceiver(usbReceiver); } catch (Exception ignored) {}
            usbReceiver = null;
        }
        if (bluetoothStateReceiver != null) {
            try { unregisterReceiver(bluetoothStateReceiver); } catch (Exception ignored) {}
            bluetoothStateReceiver = null;
        }
        if (idleDisconnectFuture != null) {
            idleDisconnectFuture.cancel(false);
            idleDisconnectFuture = null;
        }
        closePendingConnectSocket();
        closePendingProbeSocket();
        closeActiveUsbConnection();
        printExecutor.shutdownNow();
        backgroundTaskExecutor.shutdownNow();
        btTimeoutScheduler.shutdownNow();
    }
}
