using System.Buffers;
using System.Text;
using System.Windows.Automation;

namespace WhisperGod.Helper.Services;

/// <summary>
/// Post-paste observation: after text is inserted, watch the focused field for
/// edits and emit one <c>updateEditedText</c> event when the observation ends.
///
/// Tracks the pasted region via surrounding before/after anchors so dictating
/// into an already-populated field (email, Slack, editor) isolates only the
/// dictated span rather than diffing the entire document. Wakes on UIA focus and
/// text-change events with a bounded debounce fallback.
/// </summary>
internal sealed class EditObservationService : IDisposable
{
    private const int DefaultWindowMs = 60000;
    private const int DefaultPollMs = 200;
    private const int EventFallbackPollMs = 450;
    private const int DebounceMs = 120;
    private const int AnchorLength = 48;
    private const int MaxTextLength = 20000;
    private const double MaxDistance = 0.9;
    private const double SingleAnchorRecoveryMaxDistance = 0.55;
    private const string FlushReason = "next_dictation_started";

    private readonly Func<long> _keystrokes;
    private readonly Func<string> _lastKeystroke;
    private readonly Action<string, object?> _emit;
    private readonly object _gate = new();
    private readonly ManualResetEventSlim _wake = new(false);
    private readonly ManualResetEventSlim _cancelEvent = new(false);
    private readonly AutoResetEvent _uiaWake = new(false);

    private Thread? _worker;
    private Job? _pending;
    private Session? _current;
    private bool _disposed;

    public EditObservationService(
        Func<long> keystrokes,
        Action<string, object?> emit,
        Func<string>? lastKeystroke = null)
    {
        _keystrokes = keystrokes;
        _emit = emit;
        _lastKeystroke = lastKeystroke ?? (() => "none");
    }

    private void EnsureWorker()
    {
        if (_worker != null || _disposed) return;
        var thread = new Thread(WorkerLoop)
        {
            IsBackground = true,
            Name = "edit-observation",
        };
        thread.SetApartmentState(ApartmentState.STA);
        _worker = thread;
        thread.Start();
    }

    /// <summary>Begin observing; cancels any active observation first.</summary>
    public void Start(string pasteId, string expectedText, int? windowMs, int? pollMs,
        UiaService.ObservationSnapshot? pasted = null)
    {
        CancelActive("next_paste_started");

        int window = windowMs is > 0 ? windowMs.Value : DefaultWindowMs;
        int poll = pollMs is > 0 ? pollMs.Value : DefaultPollMs;

        lock (_gate)
        {
            if (_disposed) return;
            EnsureWorker();
            _cancelEvent.Reset();
            _pending = new Job(pasteId, expectedText, window, poll, pasted);
            _current = new Session();
        }
        _wake.Set();
    }

    /// <summary>Stop the active observation, if any.</summary>
    public void Stop() => CancelActive("listener_stopped");

    public Task Flush()
    {
        lock (_gate)
        {
            if (_current == null) return Task.CompletedTask;
            if (!_current.Completing)
            {
                _current.CancelReason ??= FlushReason;
                _cancelEvent.Set();
            }
            return _current.Published.Task;
        }
    }

    public void Dispose()
    {
        CancelActive("listener_stopped");
        Thread? worker;
        lock (_gate)
        {
            _disposed = true;
            worker = _worker;
            _worker = null;
        }
        _wake.Set();
        if (worker != null)
        {
            try { worker.Join(500); } catch { /* ignore */ }
        }
        _wake.Dispose();
        _cancelEvent.Dispose();
        _uiaWake.Dispose();
    }

    private void CancelActive(string reason)
    {
        Session? current;
        lock (_gate)
        {
            current = _current;
            if (current == null) return;
            if (_pending != null)
            {
                _pending = null;
                _current = null;
                current.Published.TrySetResult();
                return;
            }
            if (!current.Completing)
            {
                current.CancelReason ??= reason;
                _cancelEvent.Set();
            }
        }
        // Bounded wait so a session blocked in a UIA call does not pile up.
        current.Published.Task.Wait(500);
    }

    private void WorkerLoop()
    {
        var uia = new UiaService();
        while (true)
        {
            _wake.Wait();
            Job? job;
            Session? session;
            bool exit;
            lock (_gate)
            {
                exit = _disposed;
                job = _pending;
                session = _current;
                _pending = null;
                if (job == null) _wake.Reset();
            }
            if (exit) break;
            if (job == null || session == null) continue;

            try
            {
                Run(uia, session, job);
            }
            finally
            {
                lock (_gate)
                {
                    if (ReferenceEquals(_current, session)) _current = null;
                }
                session.Published.TrySetResult();
            }
        }
    }

    private void Run(UiaService uia, Session session, Job job)
    {
        long startedAt = Environment.TickCount64;
        long deadline = startedAt + job.WindowMs;
        long keystrokeStart = _keystrokes();

        string? lastSpan = null;
        double? lastDistance = null;
        string reason = "observation_window_elapsed";
        string endLastKeystroke = _lastKeystroke();
        bool anchored = false;
        AnchorContext? anchor = null;

        AutomationElement? targetElement = null;
        AutomationFocusChangedEventHandler? focusHandler = null;
        AutomationEventHandler? textHandler = null;
        AutomationEventHandler? selHandler = null;
        bool uiaEventsAttached = false;

        try
        {
            string expectedNormalized = NormalizeLineEndings(job.ExpectedText);
            var first = job.Pasted ?? uia.ReadObservationSnapshot();
            string? identity = first.Identity;
            targetElement = first.Element;

            if (session.CancelReason is { } stopped && stopped != FlushReason)
            {
                reason = stopped;
            }
            else if (string.IsNullOrEmpty(first.Contents))
            {
                reason = "dictated_text_not_found";
            }
            else if (!TryCreateAnchor(first.Contents, expectedNormalized, out var initialAnchor))
            {
                // Never store or learn from unrelated field text when the pasted span
                // cannot be located inside the initial snapshot.
                reason = "anchor_mismatch";
            }
            else
            {
                anchored = true;
                anchor = initialAnchor;
                lastSpan = initialAnchor.LastSpan;
                lastDistance = initialAnchor.LastDistance;
                if (!session.FlushRequested)
                {
                    uiaEventsAttached = AttachUiaHandlers(
                        first.Element, first.HasTextPattern,
                        out focusHandler, out textHandler, out selHandler);
                }
            }

            int waitSliceMs = uiaEventsAttached ? Math.Max(job.PollMs, EventFallbackPollMs) : job.PollMs;
            var waitHandles = new WaitHandle[] { _cancelEvent.WaitHandle, _uiaWake };

            while (anchored && anchor != null)
            {
                if (ShouldStopWaiting(session, Environment.TickCount64 >= deadline, out bool finalRead)) break;
                if (!finalRead)
                {
                    int remaining = (int)Math.Clamp(deadline - Environment.TickCount64, 1, waitSliceMs);
                    int signaled = WaitHandle.WaitAny(waitHandles, remaining);
                    if (signaled == 1)
                    {
                        // Debounce rapid keystrokes/UIA bursts so edits settle before reading.
                        _cancelEvent.Wait(DebounceMs);
                        _uiaWake.Reset();
                    }
                    if (ShouldStopWaiting(session, false, out finalRead)) break;
                }

                endLastKeystroke = _lastKeystroke();
                var snap = uia.ReadObservationSnapshot();
                string? contents = snap.Contents;

                // Focus moved to a different control: take one final guarded read of
                // the original anchored element, then terminate cleanly with our
                // last trustworthy span (never overwriting with the new window's text).
                if (snap.Identity != null && identity != null &&
                    !string.Equals(snap.Identity, identity, StringComparison.Ordinal))
                {
                    string? finalOriginal = uia.ReadElementText(targetElement);
                    if (!string.IsNullOrEmpty(finalOriginal))
                    {
                        var finalEval = EvaluateAnchoredUpdate(finalOriginal, anchor, endLastKeystroke);
                        if (IsExternalPaste(finalOriginal, anchor, finalEval, endLastKeystroke))
                        {
                            reason = "clipboard_paste";
                            break;
                        }
                        if (finalEval.AnchoredStillValid && finalEval.Span != null &&
                            finalEval.Distance <= MaxDistance)
                        {
                            lastSpan = finalEval.Span;
                            lastDistance = finalEval.Distance;
                        }
                    }
                    reason = "focus_changed";
                    break;
                }

                if (contents == null)
                {
                    if (finalRead) break;
                    continue;
                }

                // Manual Ctrl+V during observation inserts arbitrary external clipboard text;
                // stop safely without attributing pasted third-party content as an edit.
                var eval = EvaluateAnchoredUpdate(contents, anchor, endLastKeystroke);
                if (IsExternalPaste(contents, anchor, eval, endLastKeystroke))
                {
                    reason = "clipboard_paste";
                    break;
                }

                if (!eval.AnchoredStillValid)
                {
                    reason = eval.Reason ?? "anchor_mismatch";
                    if (reason == "textbox_emptied")
                    {
                        // Preserve last valid span on Enter-to-send (textbox cleared after edits);
                        // mark untrusted if deleted to empty without Enter/prior edits.
                        if (eval.Span != null && !string.Equals(eval.Span, expectedNormalized, StringComparison.Ordinal))
                        {
                            lastSpan = eval.Span;
                            lastDistance = NormalizedDistance(expectedNormalized, lastSpan);
                        }
                        else if (endLastKeystroke != "return")
                        {
                            lastSpan = null;
                            anchored = false;
                        }
                    }
                    else if (reason != "anchor_mismatch_transcript_intact")
                    {
                        // Surrounding text lost and transcript region itself vanished or failed.
                        lastSpan = null;
                        anchored = false;
                    }
                    break;
                }

                anchor = eval.UpdatedAnchor;
                if (eval.Span != null && !string.Equals(eval.Span, lastSpan, StringComparison.Ordinal))
                {
                    lastSpan = eval.Span;
                    lastDistance = eval.Distance;
                    if (lastDistance > MaxDistance)
                    {
                        reason = "edit_distance_exceeded";
                        break;
                    }
                }

                if (eval.Reason == "trailing_newline_added")
                {
                    reason = "trailing_newline_added";
                    break;
                }
                if (finalRead) break;
            }
        }
        catch
        {
            reason = "internal_error";
        }

        lock (_gate)
        {
            session.Completing = true;
            if (reason == "observation_window_elapsed" && session.CancelReason is { } ended) reason = ended;
        }

        double? distance = anchored && lastSpan != null
            ? (lastDistance ?? NormalizedDistance(NormalizeLineEndings(job.ExpectedText), lastSpan))
            : (double?)null;

        _emit("updateEditedText", new EventWriter.EditedTextEvent(
            "updateEditedText",
            job.PasteId,
            anchored ? lastSpan : null,
            distance,
            (int)(_keystrokes() - keystrokeStart),
            reason,
            Environment.TickCount64 - startedAt,
            endLastKeystroke));
        session.Published.TrySetResult();

        // Unhook UIA listeners after emitting so external COM shutdown never delays
        // event delivery back to the desktop coordinator.
        DetachUiaHandlers(targetElement, focusHandler, textHandler, selHandler);
    }

    private bool ShouldStopWaiting(Session session, bool expired, out bool finalRead)
    {
        lock (_gate)
        {
            string? cancellation = session.CancelReason;
            finalRead = cancellation == FlushReason;
            if (cancellation != null || expired) session.Completing = true;
            return !finalRead && session.Completing;
        }
    }

    private static bool IsExternalPaste(string contents, AnchorContext anchor, SpanEvaluation eval, string lastKeystroke)
        => lastKeystroke == "cmd_v" &&
           (!eval.AnchoredStillValid || eval.Distance > 0.45) &&
           !string.Equals(NormalizeLineEndings(contents), anchor.LastFull, StringComparison.Ordinal);

    private bool AttachUiaHandlers(
        AutomationElement? element,
        bool hasTextPattern,
        out AutomationFocusChangedEventHandler? focusHandler,
        out AutomationEventHandler? textHandler,
        out AutomationEventHandler? selHandler)
    {
        focusHandler = null;
        textHandler = null;
        selHandler = null;
        try
        {
            focusHandler = (_, _) => _uiaWake.Set();
            Automation.AddAutomationFocusChangedEventHandler(focusHandler);
        }
        catch
        {
            focusHandler = null;
        }

        if (element != null && hasTextPattern)
        {
            try
            {
                textHandler = (_, _) => _uiaWake.Set();
                Automation.AddAutomationEventHandler(
                    TextPattern.TextChangedEvent, element, TreeScope.Element, textHandler);
            }
            catch
            {
                textHandler = null;
            }
            try
            {
                selHandler = (_, _) => _uiaWake.Set();
                Automation.AddAutomationEventHandler(
                    TextPattern.TextSelectionChangedEvent, element, TreeScope.Element, selHandler);
            }
            catch
            {
                selHandler = null;
            }
        }

        return focusHandler != null || textHandler != null || selHandler != null;
    }

    private static void DetachUiaHandlers(
        AutomationElement? element,
        AutomationFocusChangedEventHandler? focusHandler,
        AutomationEventHandler? textHandler,
        AutomationEventHandler? selHandler)
    {
        if (focusHandler != null)
        {
            try { Automation.RemoveAutomationFocusChangedEventHandler(focusHandler); } catch { }
        }
        if (element != null)
        {
            if (textHandler != null)
            {
                try { Automation.RemoveAutomationEventHandler(TextPattern.TextChangedEvent, element, textHandler); } catch { }
            }
            if (selHandler != null)
            {
                try { Automation.RemoveAutomationEventHandler(TextPattern.TextSelectionChangedEvent, element, selHandler); } catch { }
            }
        }
    }

    // ---- Pure anchoring & span extraction (deterministic, unit-testable) ----

    internal sealed record AnchorContext(
        string BeforeAnchor,
        string AfterAnchor,
        string ExpectedNormalized,
        string LastSpan,
        string LastFull,
        bool RecoveredFromShift = false,
        double LastDistance = 0);

    internal readonly record struct SpanEvaluation(
        string? Span,
        string? Reason,
        double Distance,
        bool AnchoredStillValid,
        AnchorContext UpdatedAnchor);

    public static string NormalizeLineEndings(string value)
    {
        if (value.Length == 0) return string.Empty;
        string s = NormalizeUnicode(value);
        return s.IndexOf('\r') >= 0 ? s.Replace("\r\n", "\n").Replace('\r', '\n') : s;
    }

    internal static bool TryCreateAnchor(string rawFullText, string expectedNormalized, out AnchorContext anchor)
    {
        anchor = null!;
        string full = NormalizeLineEndings(rawFullText);
        if (full.Length == 0 || expectedNormalized.Length == 0) return false;

        if (!TryLocateNeedleSpan(full, expectedNormalized, out int start, out int end) ||
            end - start > MaxTextLength)
            return false;

        int beforeLen = Math.Min(AnchorLength, start);
        int afterLen = Math.Min(AnchorLength, full.Length - end);
        string before = full.Substring(start - beforeLen, beforeLen);
        string after = full.Substring(end, afterLen);
        string span = full.Substring(start, end - start);

        anchor = new AnchorContext(before, after, expectedNormalized, span, full,
            LastDistance: NormalizedDistance(expectedNormalized, span));
        return true;
    }

    internal static SpanEvaluation EvaluateAnchoredUpdate(
        string rawCurrentFull,
        AnchorContext anchor,
        string lastKeystroke)
    {
        string full = NormalizeLineEndings(rawCurrentFull);
        if (string.Equals(full, anchor.LastFull, StringComparison.Ordinal))
        {
            return new SpanEvaluation(anchor.LastSpan, null, anchor.LastDistance, true, anchor);
        }
        if (full.Length == 0)
        {
            return new SpanEvaluation(anchor.LastSpan, "textbox_emptied", 0, false, anchor);
        }

        string? extracted = null;
        var nextAnchor = anchor;
        bool recoveredShift = false;

        bool hasBefore = anchor.BeforeAnchor.Length > 0;
        bool hasAfter = anchor.AfterAnchor.Length > 0;
        int maxSpanWindow = Math.Max(256, anchor.ExpectedNormalized.Length * 4 + 256);

        if (!hasBefore && !hasAfter)
        {
            extracted = full;
        }
        else if (hasBefore && hasAfter)
        {
            if (TrySliceBetweenAnchors(full, anchor.BeforeAnchor, anchor.AfterAnchor, anchor.LastSpan.Length, maxSpanWindow, out string? sliced))
            {
                extracted = sliced;
            }
        }
        else if (hasBefore)
        {
            int bIdx = full.LastIndexOf(anchor.BeforeAnchor, StringComparison.Ordinal);
            if (bIdx >= 0)
            {
                int spanStart = bIdx + anchor.BeforeAnchor.Length;
                if (full.Length - spanStart <= maxSpanWindow)
                {
                    extracted = full.Substring(spanStart);
                }
            }
        }
        else // hasAfter only (pasted at index 0)
        {
            int aIdx = full.IndexOf(anchor.AfterAnchor, StringComparison.Ordinal);
            if (aIdx >= 0 && aIdx <= maxSpanWindow)
            {
                extracted = full.Substring(0, aIdx);
            }
        }

        // Surrounding context shifted while our dictated text remained intact:
        // recover anchors cleanly instead of dropping the whole session.
        if (extracted == null)
        {
            if (TryCreateAnchor(full, anchor.ExpectedNormalized, out var reanchored))
            {
                extracted = reanchored.LastSpan;
                nextAnchor = reanchored with { RecoveredFromShift = true };
                recoveredShift = true;
            }
            else if (TryRecoverWithSingleAnchor(full, anchor, maxSpanWindow, out string? partialSpan, out var refreshed))
            {
                extracted = partialSpan;
                nextAnchor = refreshed;
                recoveredShift = true;
            }
            else
            {
                string reason = ContainsPreNormalized(full, NormalizeWhitespace(anchor.ExpectedNormalized))
                    ? "anchor_mismatch_transcript_intact"
                    : "transcript_region_removed";
                return new SpanEvaluation(null, reason, 1.0, false, anchor);
            }
        }

        string? termReason = null;
        if (extracted != null && lastKeystroke == "return" &&
            extracted.EndsWith('\n') &&
            !anchor.ExpectedNormalized.EndsWith('\n'))
        {
            extracted = extracted.TrimEnd('\n');
            termReason = "trailing_newline_added";
        }

        if (extracted is null || (extracted.Length == 0 && anchor.ExpectedNormalized.Length > 0))
        {
            return new SpanEvaluation(null, "transcript_region_removed", 1.0, false, anchor);
        }

        if (extracted.Length > MaxTextLength)
            return new SpanEvaluation(null, "textbox_too_long", 1.0, false, anchor);

        double dist = NormalizedDistance(anchor.ExpectedNormalized, extracted);
        nextAnchor = nextAnchor with
        {
            LastSpan = extracted,
            LastFull = full,
            LastDistance = dist,
            RecoveredFromShift = nextAnchor.RecoveredFromShift || recoveredShift,
        };

        return new SpanEvaluation(extracted, termReason, dist, true, nextAnchor);
    }

    private static bool TrySliceBetweenAnchors(
        string full,
        string before,
        string after,
        int targetLen,
        int maxSpanWindow,
        out string? span)
    {
        span = null;
        int bestDelta = int.MaxValue;
        int searchFrom = 0;
        while (true)
        {
            int bIdx = full.IndexOf(before, searchFrom, StringComparison.Ordinal);
            if (bIdx < 0) break;
            int spanStart = bIdx + before.Length;
            int aIdx = full.IndexOf(after, spanStart, StringComparison.Ordinal);
            if (aIdx >= 0)
            {
                int len = aIdx - spanStart;
                if (len <= maxSpanWindow)
                {
                    int delta = Math.Abs(len - targetLen);
                    if (delta < bestDelta)
                    {
                        bestDelta = delta;
                        span = full.Substring(spanStart, len);
                    }
                }
            }
            searchFrom = bIdx + 1;
        }
        return span != null;
    }

    private static bool TryRecoverWithSingleAnchor(
        string full,
        AnchorContext anchor,
        int maxSpanWindow,
        out string? span,
        out AnchorContext refreshed)
    {
        span = null;
        refreshed = anchor;

        if (anchor.BeforeAnchor.Length > 0)
        {
            int bIdx = full.LastIndexOf(anchor.BeforeAnchor, StringComparison.Ordinal);
            if (bIdx >= 0)
            {
                int start = bIdx + anchor.BeforeAnchor.Length;
                int remaining = full.Length - start;
                if (remaining >= 0 && remaining <= maxSpanWindow)
                {
                    string candidate = full.Substring(start);
                    if (NormalizedDistance(anchor.ExpectedNormalized, candidate) <= SingleAnchorRecoveryMaxDistance)
                    {
                        span = candidate;
                        refreshed = anchor with { AfterAnchor = string.Empty, RecoveredFromShift = true };
                        return true;
                    }
                }
            }
        }

        if (anchor.AfterAnchor.Length > 0)
        {
            int aIdx = full.IndexOf(anchor.AfterAnchor, StringComparison.Ordinal);
            if (aIdx >= 0 && aIdx <= maxSpanWindow)
            {
                string candidate = full.Substring(0, aIdx);
                if (NormalizedDistance(anchor.ExpectedNormalized, candidate) <= SingleAnchorRecoveryMaxDistance)
                {
                    span = candidate;
                    refreshed = anchor with { BeforeAnchor = string.Empty, RecoveredFromShift = true };
                    return true;
                }
            }
        }

        return false;
    }

    private static bool TryLocateNeedleSpan(string haystack, string needle, out int start, out int end)
    {
        int exact = haystack.LastIndexOf(needle, StringComparison.Ordinal);
        if (exact >= 0)
        {
            start = exact;
            end = exact + needle.Length;
            return true;
        }

        // Fall back to whitespace-collapsed mapping when an editor wrapped lines
        // or normalized spaces inside the pasted text.
        string normNeedle = NormalizeWhitespace(needle);
        if (normNeedle.Length == 0)
        {
            start = end = 0;
            return false;
        }

        var normBuilder = new StringBuilder(haystack.Length);
        var origStarts = new List<int>(haystack.Length);
        bool inSpace = true;
        for (int i = 0; i < haystack.Length; i++)
        {
            char c = haystack[i];
            if (char.IsWhiteSpace(c))
            {
                if (!inSpace)
                {
                    origStarts.Add(i);
                    normBuilder.Append(' ');
                    inSpace = true;
                }
            }
            else
            {
                origStarts.Add(i);
                normBuilder.Append(c);
                inSpace = false;
            }
        }
        if (normBuilder.Length > 0 && normBuilder[^1] == ' ')
        {
            normBuilder.Length--;
            origStarts.RemoveAt(origStarts.Count - 1);
        }

        string normHay = normBuilder.ToString();
        int matchIdx = normHay.LastIndexOf(normNeedle, StringComparison.Ordinal);
        if (matchIdx < 0)
        {
            start = end = 0;
            return false;
        }

        int lastNormIdx = matchIdx + normNeedle.Length - 1;
        start = origStarts[matchIdx];
        int lastCharStart = origStarts[lastNormIdx];
        end = lastCharStart + 1;
        return true;
    }

    /// <summary>
    /// True when `haystack` contains `needle` after NFC normalization and
    /// whitespace collapsing — the same comparison the paste verifier uses, so a
    /// field that reflows whitespace/newlines still anchors.
    /// </summary>
    public static bool ContainsNormalized(string? haystack, string needle)
    {
        if (string.IsNullOrEmpty(haystack) || string.IsNullOrEmpty(needle)) return false;
        string n = NormalizeWhitespace(needle);
        return ContainsPreNormalized(haystack, n);
    }

    /// <summary>Variant when caller already normalized `needle` via <see cref="NormalizeWhitespace"/>.</summary>
    public static bool ContainsPreNormalized(string? haystack, string normalizedNeedle)
    {
        if (string.IsNullOrEmpty(haystack) || normalizedNeedle.Length == 0) return false;
        return NormalizeWhitespace(haystack).Contains(normalizedNeedle, StringComparison.Ordinal);
    }

    /// <summary>NFC + trim + collapse whitespace runs so line-break/space differences do not matter.</summary>
    public static string NormalizeWhitespace(string value)
    {
        if (value.Length == 0) return string.Empty;
        string s = NormalizeUnicode(value);

        // Fast-path: already trimmed with only single ASCII space separators.
        if (IsCleanSingleSpaced(s)) return s;

        var sb = new StringBuilder(s.Length);
        bool inSpace = true; // suppresses leading whitespace
        foreach (char c in s)
        {
            if (char.IsWhiteSpace(c))
            {
                if (!inSpace)
                {
                    sb.Append(' ');
                    inSpace = true;
                }
            }
            else
            {
                sb.Append(c);
                inSpace = false;
            }
        }
        if (sb.Length > 0 && sb[^1] == ' ') sb.Length--;
        return sb.ToString();
    }

    private static string NormalizeUnicode(string value)
    {
        if (Ascii.IsValid(value)) return value;
        try { return value.Normalize(NormalizationForm.FormC); }
        catch (ArgumentException) { return value; } // A UIA provider can return malformed UTF-16.
    }

    private static bool IsCleanSingleSpaced(string s)
    {
        if (char.IsWhiteSpace(s[0]) || char.IsWhiteSpace(s[^1])) return false;
        bool prevSpace = false;
        foreach (char c in s)
        {
            if (c == ' ')
            {
                if (prevSpace) return false;
                prevSpace = true;
            }
            else if (char.IsWhiteSpace(c))
            {
                return false;
            }
            else
            {
                prevSpace = false;
            }
        }
        return true;
    }

    /// <summary>
    /// Normalized Levenshtein distance in [0, 1], with a shared prefix/suffix
    /// stripped so only the edited region is measured. The denominator is the
    /// longer of the two full texts so appending to the field cannot push the
    /// value above 1. Mirrored by <c>editDistanceToDictated</c> in @whispergod/core.
    /// </summary>
    public static double NormalizedDistance(string dictated, string current)
    {
        // Canonicalize only when non-ASCII; ASCII is already in NFC form.
        if (dictated.Length > 0 && !Ascii.IsValid(dictated)) dictated = dictated.Normalize(NormalizationForm.FormC);
        if (current.Length > 0 && !Ascii.IsValid(current)) current = current.Normalize(NormalizationForm.FormC);

        if (dictated.Length == 0 && current.Length == 0) return 0;
        if (current.Contains(dictated, StringComparison.Ordinal)) return 0;

        ReadOnlySpan<char> dSpan = dictated.AsSpan();
        ReadOnlySpan<char> cSpan = current.AsSpan();
        int pre = dSpan.CommonPrefixLength(cSpan);
        ReadOnlySpan<char> dRem = dSpan.Slice(pre);
        ReadOnlySpan<char> cRem = cSpan.Slice(pre);
        int suf = CommonSuffix(dRem, cRem);
        ReadOnlySpan<char> a = dRem.Slice(0, dRem.Length - suf);
        ReadOnlySpan<char> b = cRem.Slice(0, cRem.Length - suf);
        int denom = Math.Max(1, Math.Max(dSpan.Length, cSpan.Length));
        return (double)Levenshtein(a, b) / denom;
    }

    private static int CommonSuffix(ReadOnlySpan<char> a, ReadOnlySpan<char> b)
    {
        int n = Math.Min(a.Length, b.Length);
        int i = 0;
        while (i < n && a[a.Length - 1 - i] == b[b.Length - 1 - i]) i++;
        return i;
    }

    private static int Levenshtein(ReadOnlySpan<char> a, ReadOnlySpan<char> b)
    {
        if (a.SequenceEqual(b)) return 0;
        if (a.Length == 0) return b.Length;
        if (b.Length == 0) return a.Length;

        if (a.Length < b.Length)
        {
            var tmp = a;
            a = b;
            b = tmp;
        }

        int len = b.Length + 1;
        int[]? rented = len > 256 ? ArrayPool<int>.Shared.Rent(len * 2) : null;
        try
        {
            Span<int> buf = rented != null ? rented.AsSpan(0, len * 2) : stackalloc int[len * 2];
            Span<int> prev = buf.Slice(0, len);
            Span<int> curr = buf.Slice(len, len);

            for (int j = 0; j <= b.Length; j++) prev[j] = j;

            for (int i = 1; i <= a.Length; i++)
            {
                curr[0] = i;
                char ai = a[i - 1];
                for (int j = 1; j <= b.Length; j++)
                {
                    int cost = ai == b[j - 1] ? 0 : 1;
                    int del = prev[j] + 1;
                    int ins = curr[j - 1] + 1;
                    int sub = prev[j - 1] + cost;
                    curr[j] = Math.Min(Math.Min(del, ins), sub);
                }
                curr.CopyTo(prev);
            }
            return prev[b.Length];
        }
        finally
        {
            if (rented != null) ArrayPool<int>.Shared.Return(rented);
        }
    }

    private sealed record Job(string PasteId, string ExpectedText, int WindowMs, int PollMs,
        UiaService.ObservationSnapshot? Pasted);

    private sealed class Session
    {
        public volatile string? CancelReason;
        public bool FlushRequested => CancelReason == FlushReason;
        public bool Completing;
        public TaskCompletionSource Published { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }
}
