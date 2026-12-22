using System.Runtime.InteropServices;

namespace WhisperGod.Helper.Win32;

/// <summary>
/// Global low-level keyboard hook (WH_KEYBOARD_LL) that detects configured
/// key chords and raises down/up events. This is what makes true hold-to-talk
/// possible, which Electron's globalShortcut cannot provide.
/// </summary>
internal sealed class KeyboardHook
{
    /// <summary>(comboName, phase) where phase is "down" or "up".</summary>
    public event Action<string, string>? Hotkey;

    private IntPtr _handle = IntPtr.Zero;
    private NativeMethods.LowLevelKeyboardProc? _proc;
    private HotkeyConfig _config = new();
    private long _keystrokes;
    private int _lastKeyPacked;

    // Modifier state is a normalized-VK set (idempotent under key auto-repeat).
    private readonly HashSet<ushort> _modifiers = new();
    private readonly HashSet<ushort> _downKeys = new();
    private readonly HashSet<string> _active = new();
    private readonly HashSet<ushort> _suppressedKeys = new();
    private readonly object _gate = new();

    /// <summary>Total non-injected key-down events observed since startup.</summary>
    public long Keystrokes => System.Threading.Interlocked.Read(ref _keystrokes);

    /// <summary>Action category of the most recent non-injected key-down event.</summary>
    public string LastKeystroke
    {
        get
        {
            int packed = System.Threading.Volatile.Read(ref _lastKeyPacked);
            if (packed == 0) return "none";
            bool ctrl = (packed & 0x10000) != 0;
            ushort vk = (ushort)(packed & 0xFFFF);
            if (ctrl)
            {
                return vk switch
                {
                    0x58 => "cmd_x",
                    0x56 => "cmd_v",
                    0x5A => "cmd_z",
                    _ => "other",
                };
            }
            return vk switch
            {
                0x0D => "return",
                0x08 => "backspace",
                0x2E => "delete",
                0x09 => "tab",
                0x1B => "escape",
                _ => "other",
            };
        }
    }

    public void UpdateConfig(HotkeyConfig config)
    {
        lock (_gate)
        {
            _config = config;
            // Stale matches/suppressions from the previous config must not leak.
            _active.Clear();
            _suppressedKeys.Clear();
            // Drop held-key state too, so a modifier lost across a config update
            // cannot stay latched and spuriously match chords.
            _modifiers.Clear();
            _downKeys.Clear();
        }
    }

    public void Install()
    {
        _proc = HookProc;
        _handle = NativeMethods.SetWindowsHookEx(
            NativeMethods.WH_KEYBOARD_LL, _proc, NativeMethods.GetModuleHandle(null), 0);
        if (_handle == IntPtr.Zero)
            throw new InvalidOperationException($"SetWindowsHookEx failed (err {Marshal.GetLastWin32Error()}).");
    }

    public void Uninstall()
    {
        if (_handle != IntPtr.Zero)
        {
            NativeMethods.UnhookWindowsHookEx(_handle);
            _handle = IntPtr.Zero;
        }
    }

    private IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam)
    {
        try
        {
            if (nCode >= 0)
            {
                var data = Marshal.PtrToStructure<NativeMethods.KBDLLHOOKSTRUCT>(lParam);
                if ((data.flags & NativeMethods.LLKHF_INJECTED) == 0)
                {
                    int msg = wParam.ToInt32();
                    bool down = msg == NativeMethods.WM_KEYDOWN || msg == NativeMethods.WM_SYSKEYDOWN;
                    bool up = msg == NativeMethods.WM_KEYUP || msg == NativeMethods.WM_SYSKEYUP;
                    if (down || up)
                    {
                        bool swallow = HandleKey((ushort)data.vkCode, down);
                        if (swallow) return new IntPtr(1);
                    }
                }
            }
        }
        catch
        {
            // A hook callback must never let an exception cross the native
            // boundary; on error fall through to CallNextHookEx below.
        }
        return NativeMethods.CallNextHookEx(_handle, nCode, wParam, lParam);
    }

    /// <summary>Returns true when the keydown/keyup must be swallowed.</summary>
    private bool HandleKey(ushort rawVk, bool down)
    {
        List<(string Name, string Phase)>? events = null;
        bool swallow;
        try
        {
            ushort vk = NormalizeModifier(rawVk);
            bool isModifier = IsModifier(rawVk);

            lock (_gate)
            {
                if (down)
                {
                    if (isModifier)
                    {
                        _modifiers.Add(vk);
                    }
                    else
                    {
                        _downKeys.Add(vk);
                        System.Threading.Interlocked.Increment(ref _keystrokes);
                    }
                }
                else
                {
                    if (isModifier) _modifiers.Remove(vk);
                    else _downKeys.Remove(vk);
                }

                // Access _modifiers directly under _gate (and index Combos via concrete
                // List<HotkeyCombo> enumerator) to avoid per-keystroke heap allocations.
                foreach (var combo in _config.All())
                {
                    // A combo key may itself be a modifier, so it is satisfied
                    // by either the plain-key set or the active-modifier set.
                    bool keyDown = _downKeys.Contains(combo.Key) || _modifiers.Contains(combo.Key);
                    bool matches = keyDown && combo.Modifiers.IsSubsetOf(_modifiers);
                    bool active = _active.Contains(combo.Name);
                    if (matches && !active)
                    {
                        _active.Add(combo.Name);
                        (events ??= new List<(string, string)>()).Add((combo.Name, "down"));
                    }
                    else if (!matches && active)
                    {
                        _active.Remove(combo.Name);
                        (events ??= new List<(string, string)>()).Add((combo.Name, "up"));
                    }
                }

                // Swallow the primary key of a matched combo so it is never
                // typed into the foreground app (e.g. Ctrl+Shift+Space must not
                // insert a space). Modifiers themselves still pass through.
                if (down)
                {
                    if (!isModifier)
                    {
                        foreach (var combo in _config.All())
                        {
                            if (combo.Key == vk && combo.Modifiers.IsSubsetOf(_modifiers))
                            {
                                _suppressedKeys.Add(vk);
                                break;
                            }
                        }
                        swallow = _suppressedKeys.Contains(vk);
                        if (!swallow)
                        {
                            int ctrlBit = _modifiers.Contains(0x11) ? 0x10000 : 0;
                            System.Threading.Volatile.Write(ref _lastKeyPacked, vk | ctrlBit);
                        }
                    }
                    else
                    {
                        swallow = false;
                    }
                }
                else
                {
                    swallow = !isModifier && _suppressedKeys.Remove(vk);
                }
            }
        }
        catch
        {
            return false;
        }

        // Raise events outside the lock: a slow or re-entrant subscriber must not
        // stall the low-level hook (Windows silently drops hooks that overrun).
        if (events != null)
        {
            foreach (var (name, phase) in events) Hotkey?.Invoke(name, phase);
        }
        return swallow;
    }

    private static bool IsModifier(ushort vk) => vk is
        0x10 or 0x11 or 0x12 or 0xA0 or 0xA1 or 0xA2 or 0xA3 or 0xA4 or 0xA5 or 0x5B or 0x5C;

    private static ushort NormalizeModifier(ushort vk) => vk switch
    {
        0xA0 or 0xA1 or 0x10 => 0x10, // Shift
        0xA2 or 0xA3 or 0x11 => 0x11, // Control
        0xA4 or 0xA5 or 0x12 => 0x12, // Alt
        0x5C => 0x5B,                 // right Win collapses to left Win
        _ => vk,
    };
}
