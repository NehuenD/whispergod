using System.Text;
using System.Text.Json;
using WhisperGod.Helper.Models;
using WhisperGod.Helper.Services;
using WhisperGod.Helper.Win32;

namespace WhisperGod.Helper;

/// <summary>
/// whispergod native helper.
///
/// Owns the OS-level work the Electron main process cannot do reliably:
/// a global low-level keyboard hook (true hold-to-talk), foreground-app
/// inspection, UI Automation context, and clipboard-based text insertion.
///
/// Protocol: newline-delimited JSON over stdin/stdout.
///   request:  {"id":1,"method":"getFocusInfo","params":{...}}
///   response: {"id":1,"result":{...}} | {"id":1,"error":{"message":"..."}}
///   event:    {"event":"ready"|"hotkey"|"updateEditedText",...}
/// </summary>
internal static class Program
{
    private static ClipboardService _clipboard = null!;
    private static FocusService _focus = null!;
    private static SelectionService _selection = null!;
    private static UiaService _uia = null!;
    private static KeyboardHook _hook = null!;
    private static EditObservationService _observation = null!;
    private static (string PasteId, UiaService.ObservationSnapshot Snapshot)? _pasteBaseline;
    private static AudioMuteService _audioMute = null!;
    private static CleanupTaggerService _cleanup = null!;

    private static uint _mainThreadId;

    /// <summary>How long the clipboard is kept for a target that has not shown the text yet.</summary>
    private const int RestoreGraceMs = 600;
    /// <summary>First wait between the reads that look for the pasted text.</summary>
    private const int RestorePollMs = 40;
    /// <summary>Longest wait between the reads that look for the pasted text.</summary>
    private const int RestoreMaxPollMs = 160;

    private static void Main()
    {
        _mainThreadId = NativeMethods.GetCurrentThreadId();

        EventWriter.Init();

        _clipboard = new ClipboardService();
        _focus = new FocusService();
        _selection = new SelectionService(_clipboard);
        _uia = new UiaService();

        _hook = new KeyboardHook();
        _hook.Hotkey += OnHotkey;
        _hook.Install();

        _observation = new EditObservationService(
            () => _hook.Keystrokes,
            (name, data) => EventWriter.Event(name, data),
            () => _hook.LastKeystroke);

        _audioMute = new AudioMuteService();
        _cleanup = new CleanupTaggerService();
        // Best-effort restore on a graceful process exit (unhandled exception /
        // Environment.Exit); a hard kill cannot be covered from inside the process.
        AppDomain.CurrentDomain.ProcessExit += (_, _) => { try { _audioMute.SetSuppressed(false); } catch { /* ignore */ } };

        // Clipboard/UIA work must happen on an STA thread.
        var commandThread = new Thread(CommandLoop) { IsBackground = true, Name = "commands" };
        commandThread.SetApartmentState(ApartmentState.STA);
        commandThread.Start();

        EventWriter.Ready(
            Environment.ProcessId,
            typeof(Program).Assembly.GetName().Version?.ToString() ?? "0.0.0",
            "win32",
            // The protocol revision the app checks. Bump it with
            // HELPER_PROTOCOL_VERSION in packages/helper-protocol.
            3);

        // Message pump required by the low-level hook.
        while (NativeMethods.GetMessage(out var msg, IntPtr.Zero, 0, 0) > 0)
        {
            NativeMethods.TranslateMessage(ref msg);
            NativeMethods.DispatchMessage(ref msg);
        }

        _observation.Dispose();
        _audioMute.Dispose();
        _cleanup.Dispose();
        _hook.Uninstall();
        EventWriter.Shutdown();
    }

    private static void OnHotkey(string name, string phase)
        => EventWriter.Hotkey(name, phase);

    private static void CommandLoop()
    {
        string? line;
        while ((line = Console.In.ReadLine()) is not null)
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            JsonDocument doc;
            try { doc = JsonDocument.Parse(line); }
            catch { continue; }
            using (doc)
            {
                // A non-object root cannot carry a method or id; ignore it
                // rather than throwing out of the read loop.
                if (doc.RootElement.ValueKind != JsonValueKind.Object) continue;
                var root = doc.RootElement;

                var id = root.TryGetProperty("id", out var idEl) && idEl.TryGetInt32(out var n) ? n : 0;

                if (!root.TryGetProperty("method", out var methodEl) || methodEl.ValueKind != JsonValueKind.String)
                {
                    EventWriter.Error(id, "missing or invalid method");
                    continue;
                }
                var method = methodEl.GetString() ?? string.Empty;
                JsonElement? prms = root.TryGetProperty("params", out var p) && p.ValueKind == JsonValueKind.Object ? p : null;
                try { Dispatch(id, method, prms); }
                catch (Exception ex) { EventWriter.Error(id, ex.Message); }
            }
        }

        // stdin closed (parent died) — wake the message pump so the process
        // exits through the normal shutdown path.
        NativeMethods.PostThreadMessage(_mainThreadId, NativeMethods.WM_QUIT, IntPtr.Zero, IntPtr.Zero);
    }

    private static void Dispatch(int id, string method, JsonElement? p)
    {
        switch (method)
        {
            case "ping":
                EventWriter.ResultPong(id);
                break;

            case "getFocusInfo":
                EventWriter.Result(id, _focus.Get());
                break;

            case "getTextBoxInfo":
                EventWriter.Result(id, _uia.GetFocused());
                break;

            case "getSelectedText":
                EventWriter.ResultText(id, _selection.GetSelectedText());
                break;

            case "startEditObservation":
            {
                var pasteId = GetString(p, "pasteId") ?? string.Empty;
                var expected = GetString(p, "expectedText") ?? string.Empty;
                var pasted = _pasteBaseline is { } baseline && baseline.PasteId == pasteId
                    ? baseline.Snapshot : (UiaService.ObservationSnapshot?)null;
                _pasteBaseline = null;
                _observation.Start(pasteId, expected, GetInt(p, "windowMs"), GetInt(p, "pollMs"), pasted);
                EventWriter.ResultOk(id);
                break;
            }

            case "stopEditObservation":
                _pasteBaseline = null;
                _observation.Stop();
                EventWriter.ResultOk(id);
                break;

            case "flushEditObservation":
                _ = FlushEditObservation(id);
                break;

            case "suppressSystemAudio":
                _audioMute.SetSuppressed(true, ParseStringArray(p, "excludeApps"), ParseUintArray(p, "excludePids"));
                EventWriter.ResultOk(id);
                break;

            case "restoreSystemAudio":
                _audioMute.SetSuppressed(false);
                EventWriter.ResultOk(id);
                break;

            case "pasteText":
            {
                var text = p is { } pe && pe.TryGetProperty("text", out var t) ? (t.GetString() ?? string.Empty) : string.Empty;
                var restore = !(p is { } pr && pr.TryGetProperty("restoreClipboard", out var r) && r.ValueKind == JsonValueKind.False);
                var keepOnMiss = p is { } pk && pk.TryGetProperty("keepClipboardOnMiss", out var k) && k.ValueKind == JsonValueKind.True;
                var ownerPid = (uint)(p is { } po && po.TryGetProperty("ownerPid", out var op) && op.TryGetUInt32(out var opid) ? opid : 0u);
                EventWriter.Result(id, Paste(text, restore, keepOnMiss, ownerPid, GetString(p, "pasteId")));
                break;
            }

            case "setHotkeys":
                _hook.UpdateConfig(ParseHotkeys(p));
                EventWriter.ResultOk(id);
                break;

            case "cleanText":
            {
                var text = GetString(p, "text") ?? string.Empty;
                var modelDir = GetString(p, "modelDir") ?? string.Empty;
                var removeFillers = GetBool(p, "removeFillers", true);
                var punctuate = GetBool(p, "punctuate", true);
                // Offload CPU-bound ONNX inference from the STA command thread so
                // focus, audio-restore, and paste requests are never blocked behind it.
                _ = Task.Run(() =>
                {
                    try { EventWriter.Result(id, _cleanup.CleanText(text, modelDir, removeFillers, punctuate)); }
                    catch (Exception ex) { EventWriter.Error(id, ex.Message); }
                });
                break;
            }

            case "warmCleanup":
            {
                var modelDir = GetString(p, "modelDir") ?? string.Empty;
                _ = Task.Run(() =>
                {
                    try
                    {
                        _cleanup.Warm(modelDir);
                        EventWriter.ResultOk(id);
                    }
                    catch (Exception ex) { EventWriter.Error(id, ex.Message); }
                });
                break;
            }

            case "unloadCleanup":
                _ = Task.Run(() =>
                {
                    try
                    {
                        _cleanup.Unload();
                        EventWriter.ResultOk(id);
                    }
                    catch (Exception ex) { EventWriter.Error(id, ex.Message); }
                });
                break;

            case "shutdown":
                _observation.Stop();
                _audioMute.SetSuppressed(false);
                EventWriter.ResultOk(id);
                // Wake the message pump so GetMessage returns and the hook is
                // uninstalled cleanly instead of exiting abruptly.
                NativeMethods.PostThreadMessage(_mainThreadId, NativeMethods.WM_QUIT, IntPtr.Zero, IntPtr.Zero);
                break;

            default:
                EventWriter.Error(id, $"unknown method: {method}");
                break;
        }
    }

    private static string? GetString(JsonElement? p, string key)
        => p is { } pe && pe.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.String
            ? v.GetString()
            : null;

    private static int? GetInt(JsonElement? p, string key)
        => p is { } pe && pe.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt32(out var n)
            ? n
            : null;

    private static bool GetBool(JsonElement? p, string key, bool fallback)
    {
        if (p is not { } pe || !pe.TryGetProperty(key, out var v)) return fallback;
        if (v.ValueKind == JsonValueKind.True) return true;
        if (v.ValueKind == JsonValueKind.False) return false;
        return fallback;
    }

    private static string[] ParseStringArray(JsonElement? p, string key)
    {
        if (p is not { } pe || !pe.TryGetProperty(key, out var el) || el.ValueKind != JsonValueKind.Array)
            return Array.Empty<string>();
        var list = new List<string>();
        foreach (var item in el.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String) continue;
            var s = item.GetString();
            if (!string.IsNullOrWhiteSpace(s)) list.Add(s);
        }
        return list.ToArray();
    }

    private static uint[] ParseUintArray(JsonElement? p, string key)
    {
        if (p is not { } pe || !pe.TryGetProperty(key, out var el) || el.ValueKind != JsonValueKind.Array)
            return Array.Empty<uint>();
        var list = new List<uint>();
        foreach (var item in el.EnumerateArray())
        {
            if (item.ValueKind == JsonValueKind.Number && item.TryGetUInt32(out var n) && n != 0) list.Add(n);
        }
        return list.ToArray();
    }

    private static async Task FlushEditObservation(int id)
    {
        await _observation.Flush().ConfigureAwait(false);
        EventWriter.ResultOk(id);
    }

    private static PasteResult Paste(string text, bool restore, bool keepOnMiss, uint ownerPid, string? pasteId)
    {
        _pasteBaseline = null;
        ClipboardSnapshot? snapshot = null;
        if (ownerPid != 0) _focus.SetOwnerPid(ownerPid);
        if (restore)
        {
            snapshot = _clipboard.Snapshot();
            // We could not read what the user had, so we cannot put it back.
            // Pasting now would destroy their clipboard contents for good, so
            // refuse instead of silently overwriting them.
            if (snapshot.Status == SnapshotStatus.Failed)
            {
                snapshot.Dispose();
                return new PasteResult(false, "clipboard", false, false);
            }
        }
        bool ok = false;
        bool clipboardWritten = false;
        var verdict = PasteVerdict.Unknown;
        PasteEvidence? evidence = null;
        try
        {
            // If the clipboard write fails (another app holds it open), pasting
            // would insert whatever was already there. Fail instead.
            if (!_clipboard.SetText(text))
            {
                return new PasteResult(false, "clipboard", false, false);
            }
            clipboardWritten = true;
            Thread.Sleep(25);
            // If one of our own windows is holding the keyboard focus, give it
            // back to the app the user was typing in: otherwise the transcript
            // would be inserted into our own window.
            _focus.RestoreForeignFocus();
            // Remember what was focused when the chord goes out: a focus that
            // moves afterwards cannot be used to judge where the paste went.
            var before = SafeFocusedControl();
            string needle = EditObservationService.NormalizeWhitespace(text);
            evidence = new PasteEvidence(before?.Identity, needle, CountOccurrences(before?.Contents, needle));
            if (pasteId != null && evidence.PreviousOccurrences > 0)
            {
                // A new occurrence can prove delivery without identifying which
                // copy was pasted. Do not fall back to anchoring an old copy.
                _pasteBaseline = (pasteId, default);
            }
            ok = NativeMethods.SendChord(new[] { NativeMethods.VK_CONTROL }, NativeMethods.VK_V);
            if (ok) verdict = VerifyPasteLanded(evidence, pasteId);
        }
        finally
        {
            try
            {
                bool missed = verdict == PasteVerdict.Missed;
                // On a verified miss, leave the transcript on the clipboard so the user
                // can paste it somewhere; otherwise restore what they had before.
                if (restore && clipboardWritten && !(missed && keepOnMiss))
                {
                    // The clipboard may only be overwritten once the target app has
                    // taken the text from it. When the paste was observed it has;
                    // otherwise wait for the target to show the text before putting
                    // the old contents back, so a slow app cannot read the restored
                    // clipboard instead of the transcript.
                    if (ok && evidence != null && verdict != PasteVerdict.Landed)
                        WaitForPasteToLand(evidence, verdict == PasteVerdict.Unknown ? pasteId : null);
                    _clipboard.Restore(snapshot?.Data);
                }
            }
            finally
            {
                snapshot?.Dispose();
            }
        }
        return new PasteResult(ok, "clipboard", verdict == PasteVerdict.Landed, verdict == PasteVerdict.Missed);
    }

    /// <summary>
    /// Waits for the target to show the pasted text, so the clipboard is only
    /// restored once the target app has read it. Bounded: gives up when the
    /// grace window ends, and returns at once when the focused control cannot
    /// take text (it will never read the clipboard).
    /// </summary>
    private static bool WaitForPasteToLand(PasteEvidence evidence, string? pasteId)
    {
        if (evidence.Needle.Length == 0) return false;
        long deadline = Environment.TickCount64 + RestoreGraceMs;
        int delay = RestorePollMs;
        while (Environment.TickCount64 < deadline)
        {
            Thread.Sleep(delay);
            // Back off while waiting: the first moments are when a paste lands,
            // later reads only have to confirm it.
            delay = Math.Min(delay * 2, RestoreMaxPollMs);
            var control = SafeFocusedControl();
            if (control == null) continue;
            // A control that cannot take text never consumes the clipboard.
            if (control.RejectsText) return false;
            if (evidence.ShowsNewText(control))
            {
                RememberVerifiedPaste(pasteId, evidence, control);
                return true;
            }
        }
        return false;
    }

    private enum PasteVerdict
    {
        Landed,
        Missed,
        Unknown,
    }

    /// <summary>
    /// Polls the focused control after Ctrl+V to confirm the pasted text landed.
    /// Reports Missed only on positive evidence: a control that is known to be
    /// unable to accept text and keeps that shape across the warm-up, or a
    /// readable text target that never received the text. Everything else — a
    /// control that cannot be read, one that is merely unclassified, a focus
    /// that moved — is Unknown, so a paste that landed is never reported as a
    /// miss and the clipboard is not clobbered on a guess.
    /// </summary>
    private static PasteVerdict VerifyPasteLanded(PasteEvidence evidence, string? pasteId)
    {
        if (evidence.Needle.Length == 0) return PasteVerdict.Unknown;
        const int timeoutMs = 400;
        const int pollMs = 70;
        // The target app needs a moment to act on the chord: the first reads
        // can still show a stale element. A rejection therefore only counts
        // after the warm-up, and only when two consecutive reads agree.
        const int warmupMs = 100;
        const int rejectReads = 2;
        long startedAt = Environment.TickCount64;
        long deadline = startedAt + timeoutMs;
        bool sawTextTarget = false;
        bool sawUnreadableTextTarget = false;
        int consecutiveRejects = 0;
        // The control that was focused when the chord went out; a different
        // control later on means the focus moved and the paste cannot be
        // attributed to what is focused now.
        string? firstIdentity = evidence.FocusIdentity;
        bool focusMoved = false;

        for (; ; )
        {
            var control = SafeFocusedControl();
            if (control != null)
            {
                // A readable identity that changed means the focus is elsewhere
                // now, so the paste cannot be attributed to what is focused.
                if (control.Identity != null)
                {
                    if (firstIdentity == null) firstIdentity = control.Identity;
                    else if (!string.Equals(control.Identity, firstIdentity, StringComparison.Ordinal)) focusMoved = true;
                }

                if (control.RejectsText)
                {
                    // A control that cannot receive pasted text: the keystroke
                    // went nowhere. Only conclusive once it repeats.
                    consecutiveRejects++;
                }
                else if (control.IsTextTarget)
                {
                    consecutiveRejects = 0;
                    sawTextTarget = true;
                    if (evidence.ShowsNewText(control))
                    {
                        if (!focusMoved) RememberVerifiedPaste(pasteId, evidence, control);
                        return PasteVerdict.Landed;
                    }
                    // An empty or truncated read cannot prove the text is absent.
                    if (string.IsNullOrEmpty(control.Contents) || control.Truncated) sawUnreadableTextTarget = true;
                }
                else
                {
                    // Not a text target, but nothing proves it cannot take text.
                    consecutiveRejects = 0;
                }
            }
            else
            {
                // The focused control could not be read: unknown, never a miss.
                consecutiveRejects = 0;
            }

            if (!focusMoved && Environment.TickCount64 - startedAt >= warmupMs && consecutiveRejects >= rejectReads)
                return PasteVerdict.Missed;

            if (Environment.TickCount64 >= deadline) break;
            Thread.Sleep(pollMs);
        }

        // The focus moved to another control: the paste may well have landed
        // there, so there is no evidence of a miss.
        if (focusMoved) return PasteVerdict.Unknown;
        // Never saw a text target at all, or its contents were unreadable: no
        // positive evidence either way.
        if (!sawTextTarget || sawUnreadableTextTarget || evidence.PreviousOccurrences > 0) return PasteVerdict.Unknown;
        // A readable text target never received our text within the window.
        return PasteVerdict.Missed;
    }

    private static void RememberVerifiedPaste(string? pasteId, PasteEvidence evidence, UiaService.FocusedControl control)
    {
        if (pasteId != null && evidence.PreviousOccurrences == 0 &&
            evidence.FocusIdentity != null && control.Identity == evidence.FocusIdentity)
            _pasteBaseline = (pasteId, control.Snapshot);
    }

    private sealed record PasteEvidence(string? FocusIdentity, string Needle, int PreviousOccurrences)
    {
        public bool ShowsNewText(UiaService.FocusedControl control) => PreviousOccurrences == 0
            ? EditObservationService.ContainsPreNormalized(control.Contents, Needle)
            : FocusIdentity != null && FocusIdentity == control.Identity &&
                CountOccurrences(control.Contents, Needle) > PreviousOccurrences;
    }

    private static int CountOccurrences(string? text, string needle)
    {
        if (string.IsNullOrEmpty(text) || needle.Length == 0) return 0;
        string normalized = EditObservationService.NormalizeWhitespace(text);
        int count = 0;
        int start = 0;
        while ((start = normalized.IndexOf(needle, start, StringComparison.Ordinal)) >= 0)
        {
            count++;
            start += needle.Length;
        }
        return count;
    }

    private static UiaService.FocusedControl? SafeFocusedControl()
    {
        try { return _uia.GetFocusedControl(); }
        catch { return null; }
    }

    private static HotkeyConfig ParseHotkeys(JsonElement? p)
    {
        var config = new HotkeyConfig();
        if (p is not { } element) return config;
        if (!element.TryGetProperty("bindings", out var bindingsEl) || bindingsEl.ValueKind != JsonValueKind.Array)
            return config;

        foreach (var binding in bindingsEl.EnumerateArray())
        {
            var combo = ParseCombo(binding);
            if (combo is null) continue;
            config.Combos.Add(combo);
        }
        return config;
    }

    private static HotkeyCombo? ParseCombo(JsonElement element)
    {
        if (element.ValueKind != JsonValueKind.Object) return null;
        if (!element.TryGetProperty("name", out var nameEl) || nameEl.ValueKind != JsonValueKind.String) return null;
        var name = nameEl.GetString() ?? string.Empty;
        if (!element.TryGetProperty("key", out var keyEl) || !keyEl.TryGetInt32(out var key)) return null;

        var modifiers = new HashSet<ushort>();
        if (element.TryGetProperty("modifiers", out var modsEl) && modsEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var m in modsEl.EnumerateArray())
            {
                ushort? vk = (m.GetString() ?? string.Empty).ToLowerInvariant() switch
                {
                    "control" or "ctrl" => (ushort)0x11,
                    "shift" => (ushort)0x10,
                    "alt" or "option" => (ushort)0x12,
                    "win" or "super" or "meta" or "command" or "cmd" => (ushort)0x5B,
                    _ => (ushort?)null,
                };
                if (vk is not null) modifiers.Add(vk.Value);
            }
        }

        return new HotkeyCombo { Name = name, Key = (ushort)key, Modifiers = modifiers };
    }
}
