using System.Diagnostics;
using System.Text;
using WhisperGod.Helper.Models;
using WhisperGod.Helper.Win32;

namespace WhisperGod.Helper.Services;

/// <summary>Reads the foreground window's app name, window title and exe path.</summary>
internal sealed class FocusService
{
    /// <summary>
    /// The last window that was in the foreground and was not one of ours.
    /// </summary>
    /// <remarks>
    /// Zero when our own window held the focus the last time we looked, which
    /// means the paste belongs here and must not be sent elsewhere.
    /// </remarks>
    private IntPtr _lastForeign = IntPtr.Zero;

    /// <summary>The process that owns our own windows (the app's browser process).</summary>
    private uint _ownerPid;

    /// <summary>Tell the service which process owns our own windows.</summary>
    public void SetOwnerPid(uint pid) => _ownerPid = pid;

    public FocusInfo Get()
    {
        var hwnd = NativeMethods.GetForegroundWindow();
        if (hwnd == IntPtr.Zero)
            return new FocusInfo("unknown", null, null, null);

        int length = NativeMethods.GetWindowTextLength(hwnd);
        var sb = new StringBuilder(length + 1);
        _ = NativeMethods.GetWindowText(hwnd, sb, sb.Capacity);

        _ = NativeMethods.GetWindowThreadProcessId(hwnd, out uint pid);

        // Remember where the user was, so a paste can be sent back to that app
        // if one of our own windows ever takes the focus. When one of our own
        // windows is in front, the paste belongs here: forget the old target.
        if (_ownerPid != 0 && pid == _ownerPid) _lastForeign = IntPtr.Zero;
        else _lastForeign = hwnd;

        string appName = "unknown";
        string? path = null;
        try
        {
            using var proc = Process.GetProcessById((int)pid);
            appName = proc.ProcessName;
            try { path = proc.MainModule?.FileName; } catch { /* access denied is fine */ }
        }
        catch { /* process may have exited */ }

        return new FocusInfo(appName, path, sb.ToString(), null);
    }

    /// <summary>
    /// Give the keyboard focus back to the app the user was in, when one of our
    /// own windows is holding it.
    /// </summary>
    /// <remarks>
    /// The status bar and the dictation overlay float over the app the user is
    /// typing in. If one of them ever holds the focus, the paste would land in
    /// our own window instead of the user's field. A failure here is not fatal:
    /// the paste then behaves as it did before.
    /// </remarks>
    public bool RestoreForeignFocus()
    {
        if (_ownerPid == 0) return false;
        var current = NativeMethods.GetForegroundWindow();
        if (current == IntPtr.Zero) return false;
        _ = NativeMethods.GetWindowThreadProcessId(current, out uint pid);
        // The user is in another app: that is where the text belongs.
        if (pid != _ownerPid) return false;
        var target = _lastForeign;
        if (target == IntPtr.Zero) return false;
        if (!NativeMethods.IsWindow(target) || !NativeMethods.IsWindowVisible(target)) return false;
        try
        {
            return NativeMethods.RestoreForeground(target);
        }
        catch
        {
            return false;
        }
    }
}
