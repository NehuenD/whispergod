using System.Windows.Forms;

namespace WhisperGod.Helper.Services;

/// <summary>
/// Outcome of a clipboard snapshot. "Empty" and "Failed" are very different:
/// an empty clipboard has nothing to restore, while a failed snapshot means the
/// clipboard could not be read at all and its contents would be lost for good
/// if they were overwritten.
/// </summary>
internal enum SnapshotStatus
{
    /// <summary>The clipboard was read successfully (it may have been empty).</summary>
    Ok,
    /// <summary>The clipboard held nothing to capture.</summary>
    Empty,
    /// <summary>The clipboard could not be read (another process held it open).</summary>
    Failed,
}

/// <summary>A captured clipboard, together with the reason there is none.</summary>
internal sealed class ClipboardSnapshot : IDisposable
{
    public SnapshotStatus Status { get; }
    public DataObject? Data { get; }
    private readonly List<IDisposable>? _disposables;
    private bool _disposed;

    private ClipboardSnapshot(SnapshotStatus status, DataObject? data, List<IDisposable>? disposables = null)
    {
        Status = status;
        Data = data;
        _disposables = disposables;
    }

    public static ClipboardSnapshot Captured(DataObject? data, List<IDisposable>? disposables = null)
        => new(SnapshotStatus.Ok, data, disposables);
    public static ClipboardSnapshot Nothing() => new(SnapshotStatus.Empty, null);
    public static ClipboardSnapshot Unreadable() => new(SnapshotStatus.Failed, null);

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        if (_disposables is null) return;
        foreach (var item in _disposables)
        {
            try { item.Dispose(); } catch { }
        }
        _disposables.Clear();
    }
}

/// <summary>
/// Clipboard operations. Must run on an STA thread. Snapshots copy formats
/// within strict memory budgets so oversized images or binary blobs never spike
/// RSS, and track captured IDisposables for deterministic cleanup after restore.
/// </summary>
internal sealed class ClipboardService
{
    private const long MaxFormatBytes = 4L * 1024 * 1024;
    private const long MaxTotalSnapshotBytes = 8L * 1024 * 1024;

    private static readonly HashSet<string> SkippedHeavyFormats = new(StringComparer.OrdinalIgnoreCase)
    {
        "DeviceIndependentBitmap",
        "Format17",
        "CF_DIB",
        "CF_DIBV5",
        "EnhancedMetafile",
        "MetafilePict",
        "TIFF",
        "image/tiff",
    };

    public ClipboardSnapshot Snapshot()
    {
        // Another process can hold the clipboard open (CLIPBRD_E_CANT_OPEN);
        // retry briefly instead of silently returning "nothing to restore".
        for (int attempt = 0; attempt < 8; attempt++)
        {
            List<IDisposable>? disposables = null;
            try
            {
                var source = Clipboard.GetDataObject();
                if (source is null) return ClipboardSnapshot.Nothing();
                var formats = source.GetFormats();
                bool hasCompressedImage = false;
                foreach (var fmt in formats)
                {
                    if (string.Equals(fmt, "PNG", StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(fmt, "image/png", StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(fmt, "JPEG", StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(fmt, "image/jpeg", StringComparison.OrdinalIgnoreCase))
                    {
                        hasCompressedImage = true;
                        break;
                    }
                }

                var copy = new DataObject();
                bool any = false;
                long totalBytes = 0;
                foreach (var format in formats)
                {
                    if (totalBytes >= MaxTotalSnapshotBytes) break;
                    if (SkippedHeavyFormats.Contains(format)) continue;
                    // Avoid materializing a duplicate uncompressed Bitmap when PNG/JPEG is already present.
                    if (hasCompressedImage &&
                        (string.Equals(format, "Bitmap", StringComparison.OrdinalIgnoreCase) ||
                         string.Equals(format, "System.Drawing.Bitmap", StringComparison.OrdinalIgnoreCase)))
                    {
                        continue;
                    }

                    object? data = null;
                    try
                    {
                        // autoConvert:false keeps the exact native formats instead
                        // of fabricating conversions the source never provided.
                        data = source.GetData(format, autoConvert: false);
                        if (data is null) continue;

                        long bytes = EstimateObjectBytes(data);
                        if (bytes < 0 || bytes > MaxFormatBytes || totalBytes + bytes > MaxTotalSnapshotBytes)
                        {
                            if (data is IDisposable oversized)
                            {
                                try { oversized.Dispose(); } catch { }
                            }
                            continue;
                        }

                        copy.SetData(format, data);
                        if (data is IDisposable disp)
                        {
                            disposables ??= new List<IDisposable>();
                            disposables.Add(disp);
                        }
                        totalBytes += bytes;
                        any = true;
                    }
                    catch
                    {
                        if (data is IDisposable failed)
                        {
                            try { failed.Dispose(); } catch { }
                        }
                    }
                }
                // Restoring an empty DataObject would clear the clipboard, so treat
                // "nothing captured" as "nothing to restore".
                if (!any)
                {
                    DisposeList(disposables);
                    return ClipboardSnapshot.Nothing();
                }
                return ClipboardSnapshot.Captured(copy, disposables);
            }
            catch
            {
                DisposeList(disposables);
                Thread.Sleep(30);
            }
        }
        // Every attempt failed: another process is holding the clipboard open.
        // The contents are unknown, so a caller that would overwrite them must
        // not proceed.
        return ClipboardSnapshot.Unreadable();
    }

    private static long EstimateObjectBytes(object data) => data switch
    {
        string s => (long)s.Length * 2,
        string[] arr => EstimateStringArrayBytes(arr),
        byte[] bytes => bytes.LongLength,
        System.IO.MemoryStream ms => ms.Length,
        System.IO.Stream stream => stream.CanSeek ? stream.Length : -1,
        System.Drawing.Image img => (long)img.Width * img.Height * 4,
        System.Windows.Media.Imaging.BitmapSource bs => (long)bs.PixelWidth * bs.PixelHeight * 4,
        _ => 0,
    };

    private static long EstimateStringArrayBytes(string[] arr)
    {
        long total = 0;
        for (int i = 0; i < arr.Length; i++)
        {
            if (arr[i] is { } s) total += (long)s.Length * 2;
        }
        return total;
    }

    private static void DisposeList(List<IDisposable>? list)
    {
        if (list is null) return;
        foreach (var item in list)
        {
            try { item.Dispose(); } catch { }
        }
        list.Clear();
    }

    public void Restore(DataObject? snapshot)
    {
        if (snapshot is null) return;
        for (int attempt = 0; attempt < 8; attempt++)
        {
            try { Clipboard.SetDataObject(snapshot, copy: true); return; }
            catch { Thread.Sleep(30); }
        }
    }

    /// <summary>
    /// Put text on the clipboard, retrying while another process holds it open.
    /// Returns false when every attempt failed so callers do not paste stale
    /// clipboard contents as if the write succeeded.
    /// </summary>
    public bool SetText(string text)
    {
        for (int attempt = 0; attempt < 8; attempt++)
        {
            try { Clipboard.SetDataObject(text, copy: true); return true; }
            catch
            {
                try { Clipboard.SetText(text); return true; }
                catch { Thread.Sleep(30); }
            }
        }
        return false;
    }

    public string GetText()
    {
        try { return Clipboard.ContainsText() ? Clipboard.GetText() : string.Empty; }
        catch { return string.Empty; }
    }
}
