using System.Collections.Concurrent;
using System.Diagnostics;
using System.Runtime.InteropServices;
using WhisperGod.Helper.Win32;

namespace WhisperGod.Helper.Services;

/// <summary>
/// Per-application audio suppression during dictation: on suppress it snapshots
/// each render session's mute state and mutes it, keeps muting sessions created
/// while active, and restores exactly on release.
///
/// All COM work runs on a dedicated MTA thread so session-notification callbacks
/// are delivered without a message pump; requests are serialized through a queue.
///
/// Restore is retry-safe: sessions that could not be unmuted are kept and retried
/// on the next restore or by the safety timer — each attempt resolves the audio
/// endpoint again, so a retry can still find the session it has to unmute — and
/// a session the user already muted is never touched.
/// </summary>
internal sealed class AudioMuteService : IDisposable
{
    /// <summary>Backstop for a dictation the app never released (crash/stuck).</summary>
    private const long SafetyMaxMs = 30 * 60 * 1000;

    private readonly BlockingCollection<Action> _work = new();
    private readonly Thread _worker;
    private readonly object _gate = new();
    private readonly System.Threading.Timer _safety;

    /// <summary>Session id -> the mute state to restore (false = we muted it).</summary>
    private readonly Dictionary<string, bool> _muted = new(StringComparer.Ordinal);
    private HashSet<string> _excludeNames = new(StringComparer.OrdinalIgnoreCase);
    private HashSet<uint> _excludePids = new();
    private volatile IAudioSessionManager2? _manager;
    private SessionNotification? _notification;
    // _active/_desired/_manager are also read by the safety-timer thread and the
    // notification callback, so mark them volatile to avoid a data race.
    private volatile bool _active;
    private volatile bool _desired;
    /// <summary>True when a release could not unmute every session we muted.</summary>
    private volatile bool _restoreIncomplete;
    private long _suppressStartedAt;
    private volatile bool _disposed;

    public AudioMuteService()
    {
        _worker = new Thread(Loop) { IsBackground = true, Name = "audio-mute" };
        _worker.SetApartmentState(ApartmentState.MTA);
        _worker.Start();
        // Keep idle helper free of periodic timer wakeups until suppression starts.
        _safety = new System.Threading.Timer(_ => CheckSafetyTimeout(SafetyMaxMs), null, Timeout.Infinite, Timeout.Infinite);
    }

    /// <summary>Request suppression (true) or release (false). Idempotent; safe to call often.</summary>
    public void SetSuppressed(bool suppressed, string[]? excludeApps = null, uint[]? excludePids = null)
    {
        lock (_gate)
        {
            _desired = suppressed;
            if (suppressed)
            {
                _excludeNames.Clear();
                if (excludeApps != null)
                {
                    foreach (var n in excludeApps)
                    {
                        if (!string.IsNullOrWhiteSpace(n)) _excludeNames.Add(n.Trim());
                    }
                }
                _excludePids.Clear();
                if (excludePids != null)
                {
                    foreach (var pid in excludePids) _excludePids.Add(pid);
                }
            }
        }
        Post(Apply);
    }

    private void Loop()
    {
        foreach (var action in _work.GetConsumingEnumerable())
        {
            try { action(); }
            catch { /* audio device may be unavailable; never crash the helper */ }
        }
    }

    private void Post(Action action)
    {
        if (_disposed) return;
        try { _work.Add(action); } catch { /* queue completed */ }
    }

    private void Apply()
    {
        bool desired;
        lock (_gate) desired = _desired;
        if (desired) SuppressCore(); else RestoreCore();
    }

    private void SuppressCore()
    {
        if (_active) return;
        var manager = CreateManager();
        if (manager == null) return;
        _manager = manager;
        _active = true;
        lock (_gate) { if (_suppressStartedAt == 0) _suppressStartedAt = Environment.TickCount64; }
        UpdateSafetyTimer(armed: true);

        try
        {
            _notification ??= new SessionNotification(this);
            manager.RegisterSessionNotification(_notification);
        }
        catch { /* notifications are best-effort */ }

        MuteExisting(manager);
    }

    private void RestoreCore()
    {
        Dictionary<string, bool>? pending = null;
        lock (_gate)
        {
            if (_muted.Count > 0)
            {
                pending = new Dictionary<string, bool>(_muted, StringComparer.Ordinal);
            }
        }
        var manager = _manager;
        // The notification belongs to the manager that registered it; a manager
        // created below for a retry never registered anything.
        bool ownsNotification = manager != null && _notification != null;
        if (manager == null && pending is { Count: > 0 })
        {
            // A previous release could not unmute every session. The retry
            // needs a live manager to resolve a session id, so resolve the
            // endpoint again instead of leaving the retry with nothing to
            // work with.
            manager = CreateManager();
        }
        if ((pending == null || pending.Count == 0) && manager == null)
        {
            lock (_gate) { _active = false; _suppressStartedAt = 0; _restoreIncomplete = false; }
            UpdateSafetyTimer(armed: false);
            return;
        }

        try
        {
            if (ownsNotification && manager != null && _notification != null) manager.UnregisterSessionNotification(_notification);
        }
        catch { /* ignore */ }

        if (pending is { Count: > 0 })
        {
            try
            {
                RestoreMutedInPlace(manager, pending);
            }
            catch
            {
                // The endpoint could not be reached at all: keep every entry, so
                // the next attempt can try again instead of leaving audio muted.
            }
        }
        _manager = null;
        if (manager != null) { try { Marshal.ReleaseComObject(manager); } catch { /* ignore */ } }

        bool stillPending;
        lock (_gate)
        {
            _muted.Clear();
            if (pending is { Count: > 0 })
            {
                foreach (var kv in pending) _muted[kv.Key] = kv.Value;
            }
            _active = false;
            if (_muted.Count == 0) _suppressStartedAt = 0;
            // The sessions that are still muted are what a later attempt has to
            // resolve; the safety timer retries them until they are unmuted.
            _restoreIncomplete = _muted.Count > 0;
            stillPending = _restoreIncomplete;
        }
        UpdateSafetyTimer(armed: stillPending);
    }

    private void UpdateSafetyTimer(bool armed)
    {
        if (_disposed) return;
        try
        {
            if (armed) _safety.Change(60_000, 60_000);
            else _safety.Change(Timeout.Infinite, Timeout.Infinite);
        }
        catch { /* disposed */ }
    }

    /// <summary>Always resolves the current default render endpoint (never cached).</summary>
    private static IAudioSessionManager2? CreateManager()
    {
        IMMDeviceEnumerator? enumerator = null;
        IMMDevice? device = null;
        try
        {
            var type = Type.GetTypeFromCLSID(CoreAudio.CLSID_MMDeviceEnumerator);
            if (type == null || Activator.CreateInstance(type) is not IMMDeviceEnumerator e) return null;
            enumerator = e;
            if (enumerator.GetDefaultAudioEndpoint(CoreAudio.EDataFlow_Render, CoreAudio.ERole_Multimedia, out var d) != 0) return null;
            device = d;
            var iid = CoreAudio.IID_IAudioSessionManager2;
            if (device.Activate(ref iid, CoreAudio.CLSCTX_ALL, IntPtr.Zero, out var obj) != 0) return null;
            return obj as IAudioSessionManager2;
        }
        catch { return null; }
        finally
        {
            if (device != null) { try { Marshal.ReleaseComObject(device); } catch { /* ignore */ } }
            if (enumerator != null) { try { Marshal.ReleaseComObject(enumerator); } catch { /* ignore */ } }
        }
    }

    private void MuteExisting(IAudioSessionManager2 manager)
    {
        if (manager.GetSessionEnumerator(out var enumerator) != 0) return;
        try
        {
            if (enumerator.GetCount(out var count) != 0) return;
            for (var i = 0; i < count; i++)
            {
                IAudioSessionControl2? session = null;
                try
                {
                    if (enumerator.GetSession(i, out session) == 0 && session != null) MuteSession(session);
                }
                finally
                {
                    if (session != null) { try { Marshal.ReleaseComObject(session); } catch { /* ignore */ } }
                }
            }
        }
        finally
        {
            try { Marshal.ReleaseComObject(enumerator); } catch { /* ignore */ }
        }
    }

    /// <summary>Mute one session if eligible; records what it changed for restore.</summary>
    internal void MuteSession(IAudioSessionControl2 session)
    {
        try
        {
            if (!_active) return;
            // S_OK (0) => this IS the system-sounds session; keep it audible.
            if (session.IsSystemSoundsSession() == 0) return;
            session.GetProcessId(out var pid); // 0 when unavailable
            if (pid != 0 && pid == (uint)Environment.ProcessId) return;
            if (IsExcluded(pid)) return;
            if (session.GetSessionIdentifier(out var id) != 0 || string.IsNullOrEmpty(id)) return;
            if (session is not ISimpleAudioVolume volume) return;
            if (volume.GetMute(out var wasMuted) != 0 || wasMuted) return; // already muted by the user
            if (volume.SetMute(true, IntPtr.Zero) != 0) return;
            lock (_gate) _muted[id] = false;
        }
        catch { /* ignore individual session failures */ }
    }

    private bool IsExcluded(uint pid)
    {
        bool byPid;
        bool hasNames;
        lock (_gate)
        {
            byPid = pid != 0 && _excludePids.Contains(pid);
            hasNames = _excludeNames.Count > 0;
        }
        if (byPid) return true;
        if (!hasNames || pid == 0) return false;
        try
        {
            using var process = Process.GetProcessById((int)pid);
            lock (_gate) return _excludeNames.Contains(process.ProcessName);
        }
        catch { return false; }
    }

    /// <summary>Restore the given sessions in place; entries that remain could not be unmuted.</summary>
    private static void RestoreMutedInPlace(IAudioSessionManager2? manager, Dictionary<string, bool> remaining)
    {
        if (manager == null || remaining.Count == 0) return;
        if (manager.GetSessionEnumerator(out var enumerator) != 0) return;
        try
        {
            if (enumerator.GetCount(out var count) != 0) return;
            for (var i = 0; i < count && remaining.Count > 0; i++)
            {
                IAudioSessionControl2? session = null;
                try
                {
                    if (enumerator.GetSession(i, out session) != 0 || session == null) continue;
                    if (session.GetSessionIdentifier(out var id) != 0 || !remaining.TryGetValue(id, out var prior)) continue;
                    if (session is ISimpleAudioVolume volume && volume.SetMute(prior, IntPtr.Zero) == 0) remaining.Remove(id);
                }
                catch { /* keep this id for a later retry */ }
                finally
                {
                    if (session != null) { try { Marshal.ReleaseComObject(session); } catch { /* ignore */ } }
                }
            }
        }
        finally
        {
            try { Marshal.ReleaseComObject(enumerator); } catch { /* ignore */ }
        }
    }

    /// <summary>
    /// Auto-release backstop for a dictation the app never released, and the
    /// retry for a release that could not unmute every session.
    /// </summary>
    public void CheckSafetyTimeout(long maxActiveMs)
    {
        bool fire;
        lock (_gate)
        {
            var elapsed = _suppressStartedAt != 0 ? Environment.TickCount64 - _suppressStartedAt : 0;
            // A release that left sessions muted is retried on the next tick.
            // The retry never runs while a suppression is active, so it can
            // never unmute a dictation that is still going.
            bool retryPending = _restoreIncomplete && !_desired && !_active;
            bool stuck = _suppressStartedAt != 0 && elapsed > maxActiveMs && (_desired || _active);
            fire = retryPending || stuck;
        }
        if (fire) SetSuppressed(false);
    }

    public void Dispose()
    {
        _disposed = true;
        try { _safety.Dispose(); } catch { /* ignore */ }
        try { _work.Add(RestoreCore); } catch { /* ignore */ }
        try { _work.CompleteAdding(); } catch { /* ignore */ }
        // Give the worker room to finish the restore before the process exits; the
        // mute lives on other processes' sessions, so it must be undone here.
        try { _worker.Join(5000); } catch { /* ignore */ }
    }

    /// <summary>Managed CCW for session-created notifications; mutes new sessions while active.</summary>
    private sealed class SessionNotification : IAudioSessionNotification
    {
        private readonly AudioMuteService _owner;
        public SessionNotification(AudioMuteService owner) => _owner = owner;

        public int OnSessionCreated(IAudioSessionControl2 newSession)
        {
            // Delivered on an MTA/RPC thread; hand off to the single COM worker only when active.
            if (newSession != null)
            {
                if (!_owner._active)
                {
                    try { Marshal.ReleaseComObject(newSession); } catch { /* ignore */ }
                    return 0;
                }
                _owner.Post(() =>
                {
                    try { _owner.MuteSession(newSession); }
                    finally { try { Marshal.ReleaseComObject(newSession); } catch { /* ignore */ } }
                });
            }
            return 0;
        }
    }
}
