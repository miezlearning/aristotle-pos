using System.Collections.Concurrent;
using System.Diagnostics;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.Json;

namespace AristotlePOS.Windows;

[ClassInterface(ClassInterfaceType.AutoDual)]
[ComVisible(true)]
public sealed class WindowsBridgeHost : IDisposable
{
    private sealed record PrintWorkItem(string Base64Data, string PrinterName, string CallbackId);

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase
    };

    private readonly string _prefsPath;
    private readonly Func<bool> _isFirstPartyPage;
    private readonly Action<string, bool, string> _notifyResult;
    private readonly BlockingCollection<PrintWorkItem> _printQueue = new();
    private readonly Thread _workerThread;
    private readonly object _prefsLock = new();
    private volatile bool _cancelRequested;
    private string _preferredPrinter = string.Empty;

    public WindowsBridgeHost(
        string dataDirectory,
        Func<bool> isFirstPartyPage,
        Action<string, bool, string> notifyResult)
    {
        Directory.CreateDirectory(dataDirectory);
        _prefsPath = Path.Combine(dataDirectory, "printer-prefs.json");
        _isFirstPartyPage = isFirstPartyPage;
        _notifyResult = notifyResult;
        LoadPrefs();

        _workerThread = new Thread(ProcessPrintQueue)
        {
            IsBackground = true,
            Name = "AristotleWindowsPrintWorker"
        };
        _workerThread.Start();
    }

    public string GetAppVersionName()
    {
        Version? v = Assembly.GetExecutingAssembly().GetName().Version;
        if (v == null) return "1.2.109";
        return $"{v.Major}.{v.Minor}.{v.Build}";
    }

    public int GetAppVersionCode() => 159;

    public string GetInstalledPrinters()
    {
        if (!_isFirstPartyPage()) return "[]";
        List<InstalledPrinterInfo> printers = RawPrinterHelper.GetInstalledPrinters();
        return JsonSerializer.Serialize(printers, JsonOpts);
    }

    public string GetPreferredPrinter()
    {
        if (!_isFirstPartyPage()) return string.Empty;
        lock (_prefsLock)
        {
            return _preferredPrinter;
        }
    }

    public bool SetPreferredPrinter(string? printerName)
    {
        if (!_isFirstPartyPage()) return false;
        string clean = (printerName ?? string.Empty).Trim();
        if (clean.StartsWith("winspool:", StringComparison.OrdinalIgnoreCase))
        {
            clean = clean["winspool:".Length..].Trim();
        }
        lock (_prefsLock)
        {
            _preferredPrinter = clean;
            SavePrefsLocked();
        }
        return true;
    }

    public bool IsPrinterReady()
    {
        if (!_isFirstPartyPage()) return false;
        string? resolved = RawPrinterHelper.ResolveTargetPrinter(null, GetPreferredPrinterSafe());
        return !string.IsNullOrWhiteSpace(resolved);
    }

    public string GetConnectedPrinterInfo()
    {
        if (!_isFirstPartyPage()) return string.Empty;
        return RawPrinterHelper.ResolveTargetPrinter(null, GetPreferredPrinterSafe()) ?? string.Empty;
    }

    public void PrintRawAsync(string? base64Data, string? printerName, string? callbackId)
    {
        string cbId = callbackId ?? string.Empty;
        if (!_isFirstPartyPage())
        {
            _notifyResult(cbId, false, "Akses printer hanya diizinkan dari halaman resmi Aristotle POS.");
            return;
        }
        if (string.IsNullOrWhiteSpace(base64Data))
        {
            _notifyResult(cbId, false, "Data struk kosong.");
            return;
        }

        _cancelRequested = false;
        _printQueue.Add(new PrintWorkItem(base64Data, printerName ?? string.Empty, cbId));
    }

    public void CancelActivePrint()
    {
        if (!_isFirstPartyPage()) return;
        _cancelRequested = true;
        while (_printQueue.TryTake(out PrintWorkItem? queued))
        {
            _notifyResult(queued.CallbackId, false, "Pencetakan dibatalkan oleh pengguna.");
        }
    }

    public void OpenPrintersSettings()
    {
        if (!_isFirstPartyPage()) return;
        try
        {
            Process.Start(new ProcessStartInfo("ms-settings:printers") { UseShellExecute = true });
        }
        catch { }
    }

    private void ProcessPrintQueue()
    {
        foreach (PrintWorkItem job in _printQueue.GetConsumingEnumerable())
        {
            if (_cancelRequested)
            {
                _notifyResult(job.CallbackId, false, "Pencetakan dibatalkan oleh pengguna.");
                continue;
            }

            try
            {
                byte[] bytes = Convert.FromBase64String(job.Base64Data);
                string? target = RawPrinterHelper.ResolveTargetPrinter(job.PrinterName, GetPreferredPrinterSafe());
                if (string.IsNullOrWhiteSpace(target))
                {
                    _notifyResult(job.CallbackId, false, "Belum ada printer Windows yang terpasang. Colok kabel USB atau instal driver printer.");
                    continue;
                }

                bool ok = RawPrinterHelper.SendRawBytes(target, bytes, () => _cancelRequested, out string err);
                _notifyResult(job.CallbackId, ok, ok ? string.Empty : err);
            }
            catch (Exception ex)
            {
                _notifyResult(job.CallbackId, false, ex.Message);
            }
        }
    }

    private string GetPreferredPrinterSafe()
    {
        lock (_prefsLock)
        {
            return _preferredPrinter;
        }
    }

    private void LoadPrefs()
    {
        try
        {
            if (!File.Exists(_prefsPath)) return;
            using JsonDocument doc = JsonDocument.Parse(File.ReadAllText(_prefsPath));
            if (doc.RootElement.TryGetProperty("preferredPrinter", out JsonElement prop))
            {
                _preferredPrinter = prop.GetString() ?? string.Empty;
            }
        }
        catch { }
    }

    private void SavePrefsLocked()
    {
        try
        {
            string json = JsonSerializer.Serialize(new { preferredPrinter = _preferredPrinter });
            File.WriteAllText(_prefsPath, json);
        }
        catch { }
    }

    public void Dispose()
    {
        _printQueue.CompleteAdding();
    }
}
