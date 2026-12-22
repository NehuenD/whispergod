using WhisperGod.Helper.Models;
using WhisperGod.Helper.Win32;

namespace WhisperGod.Helper.Services;

/// <summary>
/// The insertion point of the focused control, in screen coordinates.
///
/// The UI Automation element rectangle is the whole field, which puts the
/// overlay under the field instead of at the caret. A control that owns a real
/// caret (a Win32 edit) reports it, and the overlay can sit on the insertion
/// point. Controls that draw their own caret (Chromium, Electron) report
/// none, and the caller falls back to the element rectangle.
/// </summary>
internal static class CaretService
{
    /// <summary>The caret's screen rect, or null when it cannot be resolved.</summary>
    public static RectInfo? GetCaretRect()
    {
        try
        {
            var foreground = NativeMethods.GetForegroundWindow();
            if (foreground == IntPtr.Zero) return null;

            var threadId = NativeMethods.GetWindowThreadProcessId(foreground, out _);
            if (threadId == 0) return null;
            var info = new NativeMethods.GUITHREADINFO
            {
                cbSize = System.Runtime.InteropServices.Marshal.SizeOf<NativeMethods.GUITHREADINFO>(),
            };
            if (!NativeMethods.GetGUIThreadInfo(threadId, ref info)) return null;
            if (info.hwndCaret == IntPtr.Zero) return null;

            var caret = info.rcCaret;
            var width = caret.Right - caret.Left;
            var height = caret.Bottom - caret.Top;
            if (width <= 0 && height <= 0) return null;

            var point = new NativeMethods.POINT { X = caret.Left, Y = caret.Top };
            if (!NativeMethods.ClientToScreen(info.hwndCaret, ref point)) return null;

            return new RectInfo(point.X, point.Y, Math.Max(1, width), Math.Max(1, height));
        }
        catch
        {
            return null;
        }
    }
}
