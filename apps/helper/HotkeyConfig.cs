namespace WhisperGod.Helper;

/// <summary>A single configured key chord (a primary key plus required modifiers).</summary>
internal sealed class HotkeyCombo
{
    public string Name { get; init; } = string.Empty;
    public ushort Key { get; init; }
    public HashSet<ushort> Modifiers { get; init; } = new();
}

internal sealed class HotkeyConfig
{
    public List<HotkeyCombo> Combos { get; } = new();

    public List<HotkeyCombo> All() => Combos;
}
