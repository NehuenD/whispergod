using System.Windows.Automation;
using WhisperGod.Helper.Models;

namespace WhisperGod.Helper.Services;

/// <summary>
/// Best-effort focused-textbox context via UI Automation. Every call is
/// individually guarded because provider support varies wildly across apps.
/// </summary>
internal sealed class UiaService
{
    private const int MaxTextRead = 20000;
    // Paste verification and observation can search a longer field without
    // fetching an unbounded UIA document or exposing it as desktop context.
    private const int MaxObservationRead = 128_000;
    private const int MaxSelectionRead = 20000;

    /// <summary>
    /// A read of the focused control in the shape the paste verifier needs:
    /// the text it holds, whether it can take text at all, and an identity
    /// that stays the same while the focus stays on the same control.
    /// </summary>
    internal sealed record FocusedControl(
        ObservationSnapshot Snapshot, bool IsTextTarget, bool RejectsText, bool Truncated)
    {
        public string? Contents => Snapshot.Contents;
        public string? Identity => Snapshot.Identity;
    }

    /// <summary>Everything one read of the focused control tells us.</summary>
    private sealed record FocusedRead(
        string? Contents, string? SelectedText, string? Role, bool Editable,
        bool IsTextTarget, bool RejectsText, bool Truncated, string? Identity, RectInfo? Rect,
        AutomationElement Element, bool HasTextPattern);

    /// <summary>
    /// Control types that never take pasted text. A focused element of one of
    /// these types is positive evidence that a paste went nowhere. A control
    /// that merely fails to advertise a value/text pattern (Chromium content
    /// editables, terminal panes) proves nothing and stays unknown.
    /// </summary>
    private static bool RejectsText(string? role) => role is
        "ControlType.Button" or
        "ControlType.CheckBox" or
        "ControlType.RadioButton" or
        "ControlType.Image" or
        "ControlType.ListItem" or
        "ControlType.Menu" or
        "ControlType.MenuItem" or
        "ControlType.TreeItem" or
        "ControlType.TabItem" or
        "ControlType.HeaderItem" or
        "ControlType.Hyperlink" or
        "ControlType.Separator" or
        "ControlType.ScrollBar" or
        "ControlType.Slider" or
        "ControlType.ProgressBar" or
        "ControlType.StatusBar" or
        "ControlType.DataItem" or
        "ControlType.SplitButton" or
        "ControlType.ToolBar";

    public TextBoxInfo? GetFocused()
    {
        var read = ReadFocused(includeSelection: true);
        if (read == null) return null;
        // The caret is the insertion point; the element rect is the whole
        // field. The caller prefers the caret and falls back to the field.
        var caret = CaretService.GetCaretRect();
        return new TextBoxInfo(read.Contents, read.SelectedText, read.Role, read.Editable, read.IsTextTarget, read.Rect, caret);
    }

    /// <summary>
    /// The focused control, read for paste verification. Unlike
    /// <see cref="GetFocused"/> this also reports whether the control is known
    /// to refuse text and whether its text was read in full.
    /// </summary>
    public FocusedControl GetFocusedControl()
    {
        var read = ReadFocused(includeSelection: false);
        if (read == null) return new FocusedControl(default, false, false, false);
        // A control that refuses text is never a text target, even when the
        // provider happens to expose a text pattern on it.
        bool isTextTarget = read.IsTextTarget && !read.RejectsText;
        return new FocusedControl(
            new ObservationSnapshot(read.Contents, read.Identity, read.Element, read.HasTextPattern),
            isTextTarget, read.RejectsText, read.Truncated);
    }

    /// <summary>
    /// One guarded read of the focused element. Null when nothing at all could
    /// be read: the focus is unknown, not empty.
    /// </summary>
    private static FocusedRead? ReadFocused(bool includeSelection)
    {
        try
        {
            var element = AutomationElement.FocusedElement;
            if (element is null) return null;
            int maxRead = includeSelection ? MaxTextRead : MaxObservationRead;

            string? role = null;
            try { role = element.Current.ControlType?.ProgrammaticName; } catch { }

            string? contents = null;
            string? selected = null;
            bool editable = false;
            bool hasValue = false;
            bool hasText = false;
            bool truncated = false;

            // Prefer TextPattern first (more accurate on Chromium/Electron/rich
            // editors), then fall back to ValuePattern when missing or empty.
            try
            {
                if (element.TryGetCurrentPattern(TextPattern.Pattern, out var textObj))
                {
                    hasText = true;
                    var text = (TextPattern)textObj;
                    if (includeSelection)
                    {
                        try
                        {
                            var selection = text.GetSelection();
                            if (selection.Length > 0) selected = selection[0].GetText(MaxSelectionRead);
                        }
                        catch { }
                    }
                    try
                    {
                        var read = text.DocumentRange.GetText(maxRead);
                        truncated = read.Length >= maxRead;
                        contents = read;
                    }
                    catch { }
                }
            }
            catch { }

            try
            {
                if (element.TryGetCurrentPattern(ValuePattern.Pattern, out var valueObj))
                {
                    hasValue = true;
                    var value = (ValuePattern)valueObj;
                    editable = !value.Current.IsReadOnly;
                    if (!hasText && string.IsNullOrEmpty(contents))
                    {
                        var val = value.Current.Value;
                        if (val != null)
                        {
                            if (val.Length > maxRead)
                            {
                                contents = val[..maxRead];
                                truncated = true;
                            }
                            else
                            {
                                contents = val;
                                truncated = false;
                            }
                        }
                    }
                }
            }
            catch { }

            RectInfo? rect = null;
            try
            {
                var r = element.Current.BoundingRectangle;
                if (!r.IsEmpty) rect = new RectInfo((int)r.X, (int)r.Y, (int)r.Width, (int)r.Height);
            }
            catch { }

            if (contents is null && selected is null && role is null) return null;

            string? identity = IdentityOf(element);

            // A value/text pattern or an edit-like role marks a control that can
            // receive pasted text; anything else ("missed the text box") cannot.
            bool isTextTarget = hasValue || hasText || IsEditRole(role);
            return new FocusedRead(contents, selected, role, editable, isTextTarget,
                RejectsText(role), truncated, identity, rect, element, hasText);
        }
        catch
        {
            return null;
        }
    }

    private static bool IsEditRole(string? role)
        => role is "ControlType.Edit" or "ControlType.Document" or "ControlType.ComboBox";

    /// <summary>
    /// A stable-ish identity for an element (native window handle plus runtime
    /// id), compared across polls to detect a focus change. Null when it cannot
    /// be read.
    /// </summary>
    private static string? IdentityOf(AutomationElement element)
    {
        try
        {
            int handle = 0;
            try { handle = element.Current.NativeWindowHandle; } catch { }

            int[] runtimeId;
            try { runtimeId = element.GetRuntimeId() ?? System.Array.Empty<int>(); }
            catch { runtimeId = System.Array.Empty<int>(); }

            return handle + ":" + string.Join(".", runtimeId);
        }
        catch
        {
            return null;
        }
    }

    internal readonly record struct ObservationSnapshot(
        string? Contents, string? Identity, AutomationElement? Element, bool HasTextPattern);

    /// <summary>
    /// Lightweight UIA read for edit observation: prefers TextPattern then
    /// ValuePattern, extracting only text contents and element identity in one
    /// focused-element lookup.
    /// </summary>
    public ObservationSnapshot ReadObservationSnapshot()
    {
        try
        {
            var element = AutomationElement.FocusedElement;
            if (element is null) return default;
            var (contents, hasText) = ReadElementContents(element);
            return new ObservationSnapshot(contents, IdentityOf(element), element, hasText);
        }
        catch
        {
            return default;
        }
    }

    /// <summary>
    /// Best-effort read of a previously anchored element (e.g. when focus moves
    /// away right after a final edit).
    /// </summary>
    public string? ReadElementText(AutomationElement? element)
    {
        if (element is null) return null;
        try
        {
            return ReadElementContents(element).Contents;
        }
        catch
        {
            return null;
        }
    }

    private static (string? Contents, bool HasTextPattern) ReadElementContents(AutomationElement element)
    {
        string? contents = null;
        bool hasText = false;
        try
        {
            if (element.TryGetCurrentPattern(TextPattern.Pattern, out var textObj))
            {
                hasText = true;
                contents = ((TextPattern)textObj).DocumentRange.GetText(MaxObservationRead);
            }
        }
        catch { }

        if (!hasText && string.IsNullOrEmpty(contents))
        {
            try
            {
                if (element.TryGetCurrentPattern(ValuePattern.Pattern, out var valueObj))
                {
                    var val = ((ValuePattern)valueObj).Current.Value;
                    if (val != null)
                    {
                        contents = val.Length > MaxObservationRead ? val[..MaxObservationRead] : val;
                    }
                }
            }
            catch { }
        }

        return (contents, hasText);
    }

    /// <summary>
    /// A stable-ish identity for the focused element (native window handle plus
    /// runtime id), compared across polls to detect a focus change. Null when it
    /// cannot be read.
    /// </summary>
    public string? GetFocusedIdentity()
    {
        try
        {
            var element = AutomationElement.FocusedElement;
            if (element is null) return null;
            return IdentityOf(element);
        }
        catch
        {
            return null;
        }
    }
}
