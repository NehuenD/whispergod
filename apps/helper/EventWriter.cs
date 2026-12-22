using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace WhisperGod.Helper;

/// <summary>
/// Thread-safe writer for newline-delimited JSON on stdout.
///
/// Hotkey events are raised on the low-level hook thread, so writes are handed
/// to a single background consumer through an unbounded queue. Enqueueing never
/// blocks the hook, and the single consumer preserves FIFO ordering.
/// </summary>
internal static class EventWriter
{
    public static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    private static readonly BlockingCollection<object> Queue = new();
    private static Thread? _writer;

    private sealed record HotkeyEvent(string Event, string Name, string Phase);
    private sealed record ReadyEvent(string Event, int Pid, string Version, string Platform, int ProtocolVersion);
    internal sealed record EditedTextEvent(
        string Event,
        string PasteId,
        string? EditedText,
        double? EditDistanceToDictated,
        int KeystrokeCount,
        string EndReason,
        long AtMs,
        string? LastKeystroke = null);
    private sealed record OkResult(bool Ok) { public static readonly OkResult Instance = new(true); }
    private sealed record PongResult(bool Pong) { public static readonly PongResult Instance = new(true); }
    private sealed record TextResult(string? Text);
    private sealed record RpcResult<T>(int Id, T Result);
    private sealed record RpcErrorPayload(string Message);
    private sealed record RpcErrorEnvelope(int Id, RpcErrorPayload Error);

    /// <summary>Enqueue a payload for the background writer. Never blocks.</summary>
    public static void Write(object payload)
    {
        try { Queue.Add(payload); }
        catch (InvalidOperationException) { /* writer has been completed; dropping */ }
    }

    public static void Event(string name, object? data = null)
    {
        if (data is EditedTextEvent edited)
        {
            Write(edited);
            return;
        }
        var dict = new Dictionary<string, object?> { ["event"] = name };
        if (data is IDictionary<string, object?> map)
        {
            foreach (var kv in map) dict[kv.Key] = kv.Value;
        }
        Write(dict);
    }

    public static void Hotkey(string name, string phase)
        => Write(new HotkeyEvent("hotkey", name, phase));

    public static void Ready(int pid, string version, string platform, int protocolVersion)
        => Write(new ReadyEvent("ready", pid, version, platform, protocolVersion));

    public static void Result(int id, object? result)
        => Write(new RpcResult<object?>(id, result));

    public static void ResultOk(int id)
        => Write(new RpcResult<OkResult>(id, OkResult.Instance));

    public static void ResultPong(int id)
        => Write(new RpcResult<PongResult>(id, PongResult.Instance));

    public static void ResultText(int id, string? text)
        => Write(new RpcResult<TextResult>(id, new TextResult(text)));

    public static void Error(int id, string message)
        => Write(new RpcErrorEnvelope(id, new RpcErrorPayload(message)));

    public static void Init()
    {
        Console.InputEncoding = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);
        Console.OutputEncoding = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);

        _writer = new Thread(WriterLoop) { IsBackground = true, Name = "event-writer" };
        _writer.Start();
    }

    /// <summary>Drain queued payloads and stop the writer.</summary>
    public static void Shutdown()
    {
        try { Queue.CompleteAdding(); } catch { /* already completed */ }
        _writer?.Join(2000);
    }

    private static void WriterLoop()
    {
        foreach (var payload in Queue.GetConsumingEnumerable())
        {
            var json = JsonSerializer.Serialize(payload, JsonOptions);
            try
            {
                Console.Out.Write(json);
                Console.Out.Write('\n');
                Console.Out.Flush();
            }
            catch { /* stdout is gone; nothing more we can do */ }
        }
    }
}
