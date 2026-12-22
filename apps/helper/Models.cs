namespace WhisperGod.Helper.Models;

internal sealed record FocusInfo(string AppName, string? Identifier, string? WindowTitle, string? Url);

internal sealed record RectInfo(int X, int Y, int Width, int Height);

internal sealed record TextBoxInfo(string? Contents, string? SelectedText, string? Role, bool IsEditable, bool IsTextTarget, RectInfo? Rect, RectInfo? CaretRect);

internal sealed record PasteResult(bool Ok, string Strategy, bool Verified, bool Missed);

internal sealed record CleanTextResult(string Text, bool Applied, int DeletedWords, long InferenceMs, string? Reason = null);
