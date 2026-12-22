using WhisperGod.Helper.Win32;

namespace WhisperGod.Helper.Services;

/// <summary>
/// Reads the current selection using the copy-based technique (Ctrl+C into a
/// sentinel-tagged clipboard) and restores the clipboard afterwards. This is
/// reliable across apps where UI Automation's TextPattern is unavailable.
/// </summary>
internal sealed class SelectionService
{
    private readonly ClipboardService _clipboard;

    public SelectionService(ClipboardService clipboard) => _clipboard = clipboard;

    public string GetSelectedText()
    {
        using var snapshot = _clipboard.Snapshot();
        // The sentinel write below replaces the clipboard. If it could not be
        // read we cannot put it back, so abort rather than destroy it.
        if (snapshot.Status == SnapshotStatus.Failed) return string.Empty;
        var sentinel = $"__whispergod_{Guid.NewGuid():N}__";
        bool clipboardWritten = false;
        try
        {
            // If the sentinel write fails, the clipboard still holds the user's
            // earlier text and the poll would return that stale content as the
            // "selection". Abort instead.
            if (!_clipboard.SetText(sentinel)) return string.Empty;
            clipboardWritten = true;
            NativeMethods.SendChord(new[] { NativeMethods.VK_CONTROL }, NativeMethods.VK_C);

            // Poll instead of sleeping a fixed interval: return as soon as the
            // clipboard changes, but never wait longer than the bound.
            const int stepMs = 20;
            const int maxMs = 600;
            var text = sentinel;
            for (int waited = 0; waited < maxMs; waited += stepMs)
            {
                Thread.Sleep(stepMs);
                text = _clipboard.GetText();
                if (text != sentinel) break;
            }
            return text == sentinel ? string.Empty : text;
        }
        finally
        {
            if (clipboardWritten) _clipboard.Restore(snapshot.Data);
        }
    }
}
