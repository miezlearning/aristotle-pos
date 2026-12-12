using System.Diagnostics;
using System.Reflection;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace AristotlePOS.Windows;

internal sealed class MainForm : Form
{
    private const string ProductionUrl = "https://miezlearning.github.io/aristotle-pos/";

    private readonly string _dataDir;
    private readonly WebView2 _webView;
    private readonly Panel _splashPanel;
    private readonly Label _splashStatusLabel;
    private readonly Button _retryButton;
    private WindowsBridgeHost? _bridge;
    private volatile string _currentUrl = string.Empty;

    public MainForm()
    {
        _dataDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "AristotlePOS");

        Text = "Aristotle POS - Kasir UMKM Pintar";
        Width = 1280;
        Height = 820;
        MinimumSize = new Size(920, 620);
        StartPosition = FormStartPosition.CenterScreen;
        WindowState = FormWindowState.Maximized;
        BackColor = Color.FromArgb(245, 245, 244);

        try
        {
            using Stream? iconStream = Assembly.GetExecutingAssembly().GetManifestResourceStream("AristotlePOS.Windows.app.ico");
            if (iconStream != null)
            {
                Icon = new Icon(iconStream);
            }
        }
        catch { }

        _webView = new WebView2
        {
            Dock = DockStyle.Fill,
            Visible = true
        };

        _splashPanel = new Panel
        {
            Dock = DockStyle.Fill,
            BackColor = Color.FromArgb(250, 250, 249)
        };

        var titleLabel = new Label
        {
            Text = "Aristotle POS",
            Font = new Font("Segoe UI", 22F, FontStyle.Bold),
            ForeColor = Color.FromArgb(6, 78, 59),
            AutoSize = true
        };

        _splashStatusLabel = new Label
        {
            Text = "Menyiapkan aplikasi kasir...",
            Font = new Font("Segoe UI", 11F, FontStyle.Regular),
            ForeColor = Color.FromArgb(87, 83, 78),
            AutoSize = true
        };

        _retryButton = new Button
        {
            Text = "Muat Ulang",
            Font = new Font("Segoe UI", 10F, FontStyle.Bold),
            BackColor = Color.FromArgb(4, 120, 87),
            ForeColor = Color.White,
            FlatStyle = FlatStyle.Flat,
            Size = new Size(140, 38),
            Visible = false,
            Cursor = Cursors.Hand
        };
        _retryButton.FlatAppearance.BorderSize = 0;
        _retryButton.Click += (_, _) => LoadProductionUrl();

        void LayoutSplash()
        {
            int cx = _splashPanel.Width / 2;
            int cy = _splashPanel.Height / 2;
            titleLabel.Location = new Point(cx - titleLabel.Width / 2, cy - 48);
            _splashStatusLabel.Location = new Point(cx - _splashStatusLabel.Width / 2, cy);
            _retryButton.Location = new Point(cx - _retryButton.Width / 2, cy + 36);
        }

        _splashPanel.Resize += (_, _) => LayoutSplash();
        _splashPanel.Controls.Add(titleLabel);
        _splashPanel.Controls.Add(_splashStatusLabel);
        _splashPanel.Controls.Add(_retryButton);

        Controls.Add(_webView);
        Controls.Add(_splashPanel);
        _splashPanel.BringToFront();

        Load += async (_, _) =>
        {
            LayoutSplash();
            await InitializeWebViewAsync();
        };

        FormClosed += (_, _) =>
        {
            _bridge?.Dispose();
            _webView.Dispose();
        };
    }

    private static bool IsFirstPartyUrl(string? url)
    {
        if (string.IsNullOrWhiteSpace(url)) return false;
        if (!Uri.TryCreate(url, UriKind.Absolute, out Uri? uri)) return false;
        if (uri.Scheme == Uri.UriSchemeHttps &&
            string.Equals(uri.Host, "miezlearning.github.io", StringComparison.OrdinalIgnoreCase) &&
            uri.AbsolutePath.StartsWith("/aristotle-pos", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }
        return false;
    }

    private async Task InitializeWebViewAsync()
    {
        try
        {
            string webDataFolder = Path.Combine(_dataDir, "WebView2");
            Directory.CreateDirectory(webDataFolder);
            CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, webDataFolder);
            await _webView.EnsureCoreWebView2Async(env);

            CoreWebView2 core = _webView.CoreWebView2;
            core.Settings.AreDefaultContextMenusEnabled = true;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.AreHostObjectsAllowed = true;
            core.Settings.IsWebMessageEnabled = true;
#if !DEBUG
            core.Settings.AreDevToolsEnabled = false;
#endif

            _bridge = new WindowsBridgeHost(
                _dataDir,
                () => IsFirstPartyUrl(_currentUrl),
                NotifyPrintResultToJs);

            core.AddHostObjectToScript("windowsNativeBridge", _bridge);

            await core.AddScriptToExecuteOnDocumentCreatedAsync(@"
(() => {
  try {
    const allowed = location.protocol === 'https:' && location.hostname === 'miezlearning.github.io' && location.pathname.startsWith('/aristotle-pos');
    if (!allowed) return;
    const host = window.chrome && window.chrome.webview && window.chrome.webview.hostObjects && window.chrome.webview.hostObjects.sync;
    const native = host && host.windowsNativeBridge;
    if (!native) return;
    window.WindowsBridge = {
      getAppVersionName: () => String(native.GetAppVersionName() || ''),
      getAppVersionCode: () => Number(native.GetAppVersionCode() || 0),
      getInstalledPrinters: () => String(native.GetInstalledPrinters() || '[]'),
      getPreferredPrinter: () => String(native.GetPreferredPrinter() || ''),
      setPreferredPrinter: (name) => Boolean(native.SetPreferredPrinter(String(name || ''))),
      isPrinterReady: () => Boolean(native.IsPrinterReady()),
      getConnectedPrinterInfo: () => String(native.GetConnectedPrinterInfo() || ''),
      printRawAsync: (base64Data, printerName, callbackId) => native.PrintRawAsync(String(base64Data || ''), String(printerName || ''), String(callbackId || '')),
      cancelActivePrint: () => native.CancelActivePrint(),
      openPrintersSettings: () => native.OpenPrintersSettings()
    };
  } catch (err) {
    console.warn('WindowsBridge init note:', err);
  }
})();
");

            core.NavigationStarting += (_, e) =>
            {
                _currentUrl = e.Uri ?? string.Empty;
            };

            core.SourceChanged += (_, _) =>
            {
                _currentUrl = _webView.Source?.ToString() ?? string.Empty;
            };

            core.NavigationCompleted += (_, e) =>
            {
                _currentUrl = _webView.Source?.ToString() ?? string.Empty;
                if (e.IsSuccess)
                {
                    _splashPanel.Visible = false;
                }
                else
                {
                    _splashStatusLabel.Text = "Gagal memuat halaman. Pastikan koneksi internet aktif saat pembukaan pertama.";
                    _retryButton.Visible = true;
                }
            };

            core.NewWindowRequested += (_, e) =>
            {
                if (!IsFirstPartyUrl(e.Uri))
                {
                    e.Handled = true;
                    try
                    {
                        if (Uri.TryCreate(e.Uri, UriKind.Absolute, out Uri? extUri) &&
                            (extUri.Scheme == Uri.UriSchemeHttps || extUri.Scheme == Uri.UriSchemeHttp))
                        {
                            Process.Start(new ProcessStartInfo(extUri.AbsoluteUri) { UseShellExecute = true });
                        }
                    }
                    catch { }
                }
            };

            LoadProductionUrl();
        }
        catch (WebView2RuntimeNotFoundException)
        {
            MessageBox.Show(
                "Komponen Microsoft Edge WebView2 belum terpasang di komputer ini. Unduh WebView2 Runtime dari situs resmi Microsoft.",
                "Komponen Windows Diperlukan",
                MessageBoxButtons.OK,
                MessageBoxIcon.Warning);
        }
        catch (Exception ex)
        {
            _splashStatusLabel.Text = $"Gagal menyiapkan aplikasi: {ex.Message}";
            _retryButton.Visible = true;
        }
    }

    private void LoadProductionUrl()
    {
        _retryButton.Visible = false;
        _splashStatusLabel.Text = "Menghubungkan ke Aristotle POS...";
        _webView.Source = new Uri(ProductionUrl);
    }

    private void NotifyPrintResultToJs(string callbackId, bool success, string errorMessage)
    {
        if (string.IsNullOrWhiteSpace(callbackId) || IsDisposed) return;

        void InvokeScript()
        {
            if (IsDisposed || _webView.CoreWebView2 == null) return;
            string cbJson = JsonSerializer.Serialize(callbackId);
            string okLiteral = success ? "true" : "false";
            string msgJson = JsonSerializer.Serialize(errorMessage ?? string.Empty);
            string js = $"if(window.__nativePrintCallbacks&&window.__nativePrintCallbacks[{cbJson}]){{window.__nativePrintCallbacks[{cbJson}]({okLiteral},{msgJson});}}";
            _ = _webView.CoreWebView2.ExecuteScriptAsync(js);
        }

        if (InvokeRequired)
        {
            try { BeginInvoke(InvokeScript); } catch { }
        }
        else
        {
            InvokeScript();
        }
    }
}
