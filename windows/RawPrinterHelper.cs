using System.ComponentModel;
using System.Drawing.Printing;
using System.Runtime.InteropServices;

namespace AristotlePOS.Windows;

internal sealed record InstalledPrinterInfo(
    string Name,
    string Address,
    string Transport,
    bool IsDefault,
    bool IsThermalCandidate);

internal static class RawPrinterHelper
{
    private static readonly string[] ThermalKeywords =
    [
        "rpp02", "pos-58", "pos58", "pos-80", "pos80", "58mm", "80mm",
        "thermal", "xprinter", "xp-", "epson", "tm-", "vsc", "panda",
        "bixolon", "putian", "zonerich", "rongta", "gprinter", "star"
    ];

    private static readonly string[] VirtualPrinterKeywords =
    [
        "print to pdf", "xps document writer", "onenote", "fax", "send to onenote"
    ];

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DOCINFOW
    {
        [MarshalAs(UnmanagedType.LPWStr)]
        public string pDocName;
        [MarshalAs(UnmanagedType.LPWStr)]
        public string? pOutputFile;
        [MarshalAs(UnmanagedType.LPWStr)]
        public string pDataType;
    }

    [DllImport("winspool.drv", EntryPoint = "OpenPrinterW", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool OpenPrinter(string szPrinter, out IntPtr hPrinter, IntPtr pd);

    [DllImport("winspool.drv", EntryPoint = "ClosePrinter", SetLastError = true, ExactSpelling = true)]
    private static extern bool ClosePrinter(IntPtr hPrinter);

    [DllImport("winspool.drv", EntryPoint = "StartDocPrinterW", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int StartDocPrinter(IntPtr hPrinter, int level, [In] ref DOCINFOW di);

    [DllImport("winspool.drv", EntryPoint = "EndDocPrinter", SetLastError = true, ExactSpelling = true)]
    private static extern bool EndDocPrinter(IntPtr hPrinter);

    [DllImport("winspool.drv", EntryPoint = "StartPagePrinter", SetLastError = true, ExactSpelling = true)]
    private static extern bool StartPagePrinter(IntPtr hPrinter);

    [DllImport("winspool.drv", EntryPoint = "EndPagePrinter", SetLastError = true, ExactSpelling = true)]
    private static extern bool EndPagePrinter(IntPtr hPrinter);

    [DllImport("winspool.drv", EntryPoint = "WritePrinter", SetLastError = true, ExactSpelling = true)]
    private static extern bool WritePrinter(IntPtr hPrinter, IntPtr pBytes, int dwCount, out int dwWritten);

    public static bool IsThermalName(string? name)
    {
        if (string.IsNullOrWhiteSpace(name)) return false;
        string lower = name.ToLowerInvariant();
        foreach (string kw in ThermalKeywords)
        {
            if (lower.Contains(kw, StringComparison.Ordinal)) return true;
        }
        return false;
    }

    public static bool IsVirtualPrinter(string? name)
    {
        if (string.IsNullOrWhiteSpace(name)) return true;
        string lower = name.ToLowerInvariant();
        foreach (string kw in VirtualPrinterKeywords)
        {
            if (lower.Contains(kw, StringComparison.Ordinal)) return true;
        }
        return false;
    }

    public static List<InstalledPrinterInfo> GetInstalledPrinters()
    {
        var list = new List<InstalledPrinterInfo>();
        string defaultName = string.Empty;
        try
        {
            defaultName = new PrinterSettings().PrinterName ?? string.Empty;
        }
        catch { }

        try
        {
            foreach (string rawName in PrinterSettings.InstalledPrinters)
            {
                if (string.IsNullOrWhiteSpace(rawName)) continue;
                bool isDefault = string.Equals(rawName, defaultName, StringComparison.OrdinalIgnoreCase);
                bool isThermal = IsThermalName(rawName);
                list.Add(new InstalledPrinterInfo(
                    Name: rawName,
                    Address: $"winspool:{rawName}",
                    Transport: "winspool",
                    IsDefault: isDefault,
                    IsThermalCandidate: isThermal));
            }
        }
        catch { }

        return list
            .OrderByDescending(p => p.IsThermalCandidate)
            .ThenByDescending(p => !IsVirtualPrinter(p.Name))
            .ThenByDescending(p => p.IsDefault)
            .ThenBy(p => p.Name, StringComparer.OrdinalIgnoreCase)
            .ToList();
    }

    public static string? ResolveTargetPrinter(string? requestedPrinter, string? preferredPrinter)
    {
        List<InstalledPrinterInfo> installed = GetInstalledPrinters();
        if (installed.Count == 0) return null;

        static string Normalize(string s)
        {
            string trimmed = s.Trim();
            return trimmed.StartsWith("winspool:", StringComparison.OrdinalIgnoreCase)
                ? trimmed["winspool:".Length..].Trim()
                : trimmed;
        }

        if (!string.IsNullOrWhiteSpace(requestedPrinter))
        {
            string req = Normalize(requestedPrinter);
            InstalledPrinterInfo? match = installed.FirstOrDefault(p => string.Equals(p.Name, req, StringComparison.OrdinalIgnoreCase));
            if (match != null) return match.Name;
        }

        if (!string.IsNullOrWhiteSpace(preferredPrinter))
        {
            string pref = Normalize(preferredPrinter);
            InstalledPrinterInfo? match = installed.FirstOrDefault(p => string.Equals(p.Name, pref, StringComparison.OrdinalIgnoreCase));
            if (match != null) return match.Name;
        }

        InstalledPrinterInfo? thermal = installed.FirstOrDefault(p => p.IsThermalCandidate);
        if (thermal != null) return thermal.Name;

        InstalledPrinterInfo? defaultReal = installed.FirstOrDefault(p => p.IsDefault && !IsVirtualPrinter(p.Name));
        if (defaultReal != null) return defaultReal.Name;

        InstalledPrinterInfo? anyReal = installed.FirstOrDefault(p => !IsVirtualPrinter(p.Name));
        return anyReal?.Name;
    }

    public static bool SendRawBytes(string printerName, byte[] data, Func<bool> isCancelRequested, out string errorMessage)
    {
        errorMessage = string.Empty;
        if (string.IsNullOrWhiteSpace(printerName))
        {
            errorMessage = "Printer USB Windows belum dipilih atau belum terpasang.";
            return false;
        }
        if (data == null || data.Length == 0)
        {
            errorMessage = "Data struk kosong.";
            return false;
        }
        if (isCancelRequested())
        {
            errorMessage = "Pencetakan dibatalkan.";
            return false;
        }

        IntPtr hPrinter = IntPtr.Zero;
        IntPtr unmanagedBuf = IntPtr.Zero;
        bool docStarted = false;
        bool pageStarted = false;

        try
        {
            if (!OpenPrinter(printerName, out hPrinter, IntPtr.Zero) || hPrinter == IntPtr.Zero)
            {
                int err = Marshal.GetLastWin32Error();
                errorMessage = $"Printer {printerName} tidak dapat dibuka ({new Win32Exception(err).Message}).";
                return false;
            }

            var di = new DOCINFOW
            {
                pDocName = "Aristotle POS Struk",
                pOutputFile = null,
                pDataType = "RAW"
            };

            int jobId = StartDocPrinter(hPrinter, 1, ref di);
            if (jobId <= 0)
            {
                int err = Marshal.GetLastWin32Error();
                errorMessage = $"Gagal memulai antrean cetak ke {printerName} ({new Win32Exception(err).Message}).";
                return false;
            }
            docStarted = true;

            if (!StartPagePrinter(hPrinter))
            {
                int err = Marshal.GetLastWin32Error();
                errorMessage = $"Gagal membuka halaman cetak di {printerName} ({new Win32Exception(err).Message}).";
                return false;
            }
            pageStarted = true;

            const int chunkSize = 4096;
            unmanagedBuf = Marshal.AllocHGlobal(chunkSize);
            int offset = 0;

            while (offset < data.Length)
            {
                if (isCancelRequested())
                {
                    errorMessage = "Pencetakan dibatalkan oleh pengguna.";
                    return false;
                }

                int len = Math.Min(chunkSize, data.Length - offset);
                Marshal.Copy(data, offset, unmanagedBuf, len);
                if (!WritePrinter(hPrinter, unmanagedBuf, len, out int written) || written <= 0)
                {
                    int err = Marshal.GetLastWin32Error();
                    errorMessage = $"Gagal mengirim data ke {printerName} ({new Win32Exception(err).Message}).";
                    return false;
                }
                offset += len;
            }

            return true;
        }
        catch (Exception ex)
        {
            errorMessage = ex.Message;
            return false;
        }
        finally
        {
            if (unmanagedBuf != IntPtr.Zero)
            {
                Marshal.FreeHGlobal(unmanagedBuf);
            }
            if (hPrinter != IntPtr.Zero)
            {
                if (pageStarted)
                {
                    try { EndPagePrinter(hPrinter); } catch { }
                }
                if (docStarted)
                {
                    try { EndDocPrinter(hPrinter); } catch { }
                }
                try { ClosePrinter(hPrinter); } catch { }
            }
        }
    }
}
