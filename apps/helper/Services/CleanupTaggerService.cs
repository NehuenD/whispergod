using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.ML.OnnxRuntime;
using Microsoft.ML.OnnxRuntime.Tensors;
using WhisperGod.Helper.Models;

namespace WhisperGod.Helper.Services;

/// <summary>
/// Runs the local ONNX cleanup tagger (<c>struan-assembly/yapp-tidy</c>) inside the
/// persistent helper process so ModernBERT session weights stay warm between dictations
/// without requiring Python or Ollama.
/// </summary>
internal sealed class CleanupTaggerService : IDisposable
{
    private const float DeleteConfidenceThreshold = 0.8f;
    private const int DefaultClsTokenId = 50281;
    private const int DefaultSepTokenId = 50282;
    private const int DefaultUnkTokenId = 50280;
    private const int MaxChunkTokens = 512;
    private const int ChunkOverlapWords = 24;
    private const int ShrinkArenaThresholdTokens = 384;
    private const int MaxCachedTokenLength = 64;
    private const int MaxBpeTokenLength = 128;

    private static readonly HashSet<string> Fillers = new(StringComparer.OrdinalIgnoreCase)
    {
        "um", "umm", "uh", "uhh", "uhm", "erm", "er", "ah", "ahh", "hmm", "hmmm",
        "mm", "mhm", "like", "basically", "literally", "actually", "you", "know",
        "i", "mean", "well", "so",
    };

    private static readonly string[] CorrectionCuePhrases =
    [
        "no wait", "wait no", "sorry", "i mean", "never mind", "nevermind",
        "scratch that", "correction", "actually",
    ];

    private static readonly HashSet<string> KeepStandaloneWords = new(StringComparer.OrdinalIgnoreCase)
    {
        "so", "well",
    };

    private static readonly string[] DefaultId2Label =
    [
        "D",
        "K|keep|keep", "K|keep|upper", "K|keep|lower",
        "K|none|keep", "K|none|upper", "K|none|lower",
        "K|,|keep", "K|,|upper", "K|,|lower",
        "K|.|keep", "K|.|upper", "K|.|lower",
        "K|?|keep", "K|?|upper", "K|?|lower",
    ];

    private readonly SemaphoreSlim _inferenceLock = new(1, 1);
    private volatile bool _disposed;
    private LoadedModel? _loaded;

    public CleanTextResult CleanText(string text, string modelDir, bool removeFillers = true, bool punctuate = true)
    {
        if (_disposed)
            return new CleanTextResult(text ?? string.Empty, false, 0, 0, "disposed");

        if (string.IsNullOrWhiteSpace(text))
            return new CleanTextResult(text ?? string.Empty, false, 0, 0, "empty");

        if (!removeFillers && !punctuate)
            return new CleanTextResult(text, false, 0, 0, "noop");

        var words = text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        if (words.Length == 0)
            return new CleanTextResult(text, false, 0, 0, "empty");

        _inferenceLock.Wait();
        try
        {
            if (_disposed)
                return new CleanTextResult(text, false, 0, 0, "disposed");

            LoadedModel model;
            try
            {
                model = EnsureLoaded(modelDir);
            }
            catch (Exception ex)
            {
                return new CleanTextResult(text, false, 0, 0, ex.Message);
            }

            var sw = Stopwatch.StartNew();
            var decisions = new WordDecision[words.Length];
            for (int i = 0; i < decisions.Length; i++)
                decisions[i] = new WordDecision(false, 1, ParsedLabel.Keep);

            int coveredWords = RunChunkedInference(model, words, decisions, removeFillers);
            if (coveredWords == 0)
                return new CleanTextResult(text, false, 0, 0, "tokenization-empty");

            ApplySafetyRules(words, decisions);

            var keptWords = new List<string>(words.Length);
            int deletedCount = 0;

            for (int w = 0; w < coveredWords; w++)
            {
                if (decisions[w].Delete)
                {
                    deletedCount++;
                    continue;
                }
                keptWords.Add(FormatKeptWord(words[w], decisions[w].KeepLabel, punctuate));
            }
            // Any words beyond the processed range are preserved verbatim.
            for (int w = coveredWords; w < words.Length; w++)
                keptWords.Add(words[w]);

            sw.Stop();
            return new CleanTextResult(string.Join(" ", keptWords), true, deletedCount, sw.ElapsedMilliseconds);
        }
        finally
        {
            _inferenceLock.Release();
        }
    }

    /// <summary>
    /// Runs bounded overlapping ModernBERT passes (at most <see cref="MaxChunkTokens"/>
    /// tokens each) so attention memory stays small instead of scaling O(N^2) on long
    /// transcripts. Reclaims CPU arena memory after any larger-than-typical chunk.
    /// </summary>
    private static int RunChunkedInference(LoadedModel model, string[] words, WordDecision[] decisions, bool removeFillers)
    {
        var ids = new List<long>(MaxChunkTokens);
        var chunkFirstToken = new List<int>(MaxChunkTokens);
        var tokenBuf = new long[MaxChunkTokens];
        var maskBuf = new long[MaxChunkTokens];
        var probsBuf = new float[Math.Max(64, model.ParsedLabels.Length)];
        int totalCovered = 0;
        int coreStart = 0;
        int leftOverlap = ChunkOverlapWords;

        while (coreStart < words.Length)
        {
            int ctxStart = Math.Max(0, coreStart - leftOverlap);
            ids.Clear();
            chunkFirstToken.Clear();
            ids.Add(model.Tokenizer.ClsId);

            int ctxEnd = ctxStart;
            int coreOffsetInChunk = -1;

            while (ctxEnd < words.Length)
            {
                int[] wordTokenIds = model.Tokenizer.EncodeSingleWord(words[ctxEnd]);
                if (ids.Count + wordTokenIds.Length + 1 > MaxChunkTokens)
                {
                    if (ctxEnd == ctxStart)
                    {
                        if (ctxEnd == coreStart)
                        {
                            // Single oversized word at coreStart: keep verbatim and advance.
                            coreStart++;
                            totalCovered = Math.Max(totalCovered, coreStart);
                            ctxEnd++;
                        }
                        break;
                    }
                    break;
                }

                if (ctxEnd == coreStart)
                    coreOffsetInChunk = chunkFirstToken.Count;

                chunkFirstToken.Add(ids.Count);
                for (int t = 0; t < wordTokenIds.Length; t++)
                    ids.Add(wordTokenIds[t]);
                ctxEnd++;
            }

            if (coreOffsetInChunk < 0)
            {
                if (leftOverlap > 0)
                {
                    // Left context filled the chunk budget before reaching coreStart; shrink and retry.
                    leftOverlap = 0;
                    continue;
                }
                leftOverlap = ChunkOverlapWords;
                coreStart = Math.Max(coreStart + 1, ctxEnd);
                totalCovered = Math.Max(totalCovered, coreStart);
                continue;
            }
            leftOverlap = ChunkOverlapWords;

            ids.Add(model.Tokenizer.SepId);
            int seqLen = ids.Count;
            if (seqLen <= 2)
                break;

            int emitEnd = ctxEnd == words.Length
                ? ctxEnd
                : Math.Max(coreStart + 1, ctxEnd - ChunkOverlapWords);
            int emitCount = emitEnd - coreStart;

            long[] inputIds = seqLen == MaxChunkTokens ? tokenBuf : new long[seqLen];
            long[] attentionMask = seqLen == MaxChunkTokens ? maskBuf : new long[seqLen];
            ids.CopyTo(inputIds);
            Array.Fill(attentionMask, 1L);

            var idTensor = new DenseTensor<long>(inputIds, new[] { 1, seqLen });
            var maskTensor = new DenseTensor<long>(attentionMask, new[] { 1, seqLen });

            var inputs = new NamedOnnxValue[]
            {
                NamedOnnxValue.CreateFromTensor("input_ids", idTensor),
                NamedOnnxValue.CreateFromTensor("attention_mask", maskTensor),
            };

            IDisposableReadOnlyCollection<DisposableNamedOnnxValue> results;
            if (seqLen > ShrinkArenaThresholdTokens)
            {
                using var runOpts = new RunOptions();
                runOpts.AddRunConfigEntry("memory.enable_memory_arena_shrinkage", "cpu:0");
                results = model.Session.Run(inputs, model.Session.OutputNames, runOpts);
            }
            else
            {
                results = model.Session.Run(inputs);
            }

            using (results)
            {
                var logitsTensor = results[0].AsTensor<float>();
                var denseLogits = logitsTensor as DenseTensor<float>;
                ReadOnlySpan<float> denseSpan = denseLogits is not null ? denseLogits.Buffer.Span : ReadOnlySpan<float>.Empty;
                int numLabels = logitsTensor.Dimensions.Length >= 3 ? logitsTensor.Dimensions[2] : model.ParsedLabels.Length;

                if (probsBuf.Length < numLabels)
                    probsBuf = new float[numLabels];
                Span<float> probs = probsBuf.AsSpan(0, numLabels);

                for (int offset = 0; offset < emitCount; offset++)
                {
                    int w = coreStart + offset;
                    int localIdx = coreOffsetInChunk + offset;
                    if (localIdx < 0 || localIdx >= chunkFirstToken.Count) continue;
                    int tokIdx = chunkFirstToken[localIdx];
                    if (tokIdx < 0 || tokIdx >= seqLen) continue;

                    int flatStart = tokIdx * numLabels;
                    if (!denseSpan.IsEmpty && flatStart >= 0 && flatStart + numLabels <= denseSpan.Length)
                    {
                        ComputeSoftmaxSpan(denseSpan.Slice(flatStart, numLabels), probs);
                    }
                    else
                    {
                        ComputeSoftmax(logitsTensor, tokIdx, numLabels, probs);
                    }

                    int bestNonDelete = 1;
                    float bestNonDeleteProb = probs.Length > 1 ? probs[1] : 0f;
                    for (int l = 2; l < numLabels; l++)
                    {
                        if (probs[l] > bestNonDeleteProb)
                        {
                            bestNonDeleteProb = probs[l];
                            bestNonDelete = l;
                        }
                    }

                    float deleteProb = probs[0];
                    bool wantsDelete = removeFillers && deleteProb >= DeleteConfidenceThreshold && deleteProb > bestNonDeleteProb;
                    var keepLabel = bestNonDelete < model.ParsedLabels.Length ? model.ParsedLabels[bestNonDelete] : ParsedLabel.Keep;
                    decisions[w] = new WordDecision(wantsDelete, bestNonDelete, keepLabel);
                }
            }

            totalCovered = Math.Max(totalCovered, emitEnd);
            coreStart = emitEnd;
        }

        return totalCovered;
    }

    /// <summary>
    /// Pre-loads the ONNX session + tokenizer and runs a tiny 3-token warmup
    /// pass so ONNX Runtime kernels and CPU arenas are primed before end-of-speech.
    /// </summary>
    public void Warm(string modelDir)
    {
        if (_disposed) return;
        _inferenceLock.Wait();
        try
        {
            if (_disposed) return;
            var model = EnsureLoaded(modelDir);
            if (model.Warmed) return;
            var ids = new long[] { model.Tokenizer.ClsId, 1, model.Tokenizer.SepId };
            var mask = new long[] { 1L, 1L, 1L };
            var inputs = new NamedOnnxValue[]
            {
                NamedOnnxValue.CreateFromTensor("input_ids", new DenseTensor<long>(ids, new[] { 1, ids.Length })),
                NamedOnnxValue.CreateFromTensor("attention_mask", new DenseTensor<long>(mask, new[] { 1, mask.Length })),
            };
            using var _ = model.Session.Run(inputs);
            if (ReferenceEquals(_loaded, model))
                _loaded = model with { Warmed = true };
        }
        finally
        {
            _inferenceLock.Release();
        }
    }

    public void Unload()
    {
        _inferenceLock.Wait();
        try
        {
            _loaded?.Session.Dispose();
            _loaded = null;
        }
        finally
        {
            _inferenceLock.Release();
        }
    }

    public void Dispose()
    {
        _disposed = true;
        Unload();
    }

    private LoadedModel EnsureLoaded(string modelDir)
    {
        if (string.IsNullOrWhiteSpace(modelDir))
            throw new InvalidOperationException("modelDir is required");

        string fullDir = Path.GetFullPath(modelDir);
        if (_loaded is not null && string.Equals(_loaded.ModelDir, fullDir, StringComparison.OrdinalIgnoreCase))
            return _loaded;

        string onnxPath = Path.Combine(fullDir, "tagger.onnx");
        string tokPath = Path.Combine(fullDir, "tokenizer.json");
        string cfgPath = Path.Combine(fullDir, "config.json");

        if (!File.Exists(onnxPath))
            throw new FileNotFoundException("Cleanup tagger model file not found.", onnxPath);
        if (!File.Exists(tokPath))
            throw new FileNotFoundException("Cleanup tokenizer file not found.", tokPath);

        var id2Label = LoadId2Label(cfgPath);
        var parsedLabels = ParseLabels(id2Label);
        var tokenizer = ByteLevelBpeTokenizer.FromFile(tokPath);

        using var opts = new SessionOptions
        {
            GraphOptimizationLevel = GraphOptimizationLevel.ORT_ENABLE_ALL,
            ExecutionMode = ExecutionMode.ORT_SEQUENTIAL,
            InterOpNumThreads = 1,
            IntraOpNumThreads = Math.Clamp(Environment.ProcessorCount / 2, 1, 6),
            // Dynamic chunk lengths fragment memory patterns; disable to keep steady-state RAM bounded.
            EnableMemoryPattern = false,
            EnableCpuMemArena = true,
        };
        var session = new InferenceSession(onnxPath, opts);

        _loaded?.Session.Dispose();
        _loaded = new LoadedModel(fullDir, session, tokenizer, parsedLabels, false);
        return _loaded;
    }

    private static string[] LoadId2Label(string cfgPath)
    {
        if (!File.Exists(cfgPath)) return DefaultId2Label;
        using var doc = JsonDocument.Parse(File.ReadAllText(cfgPath, Encoding.UTF8));
        if (!doc.RootElement.TryGetProperty("id2label", out var map) || map.ValueKind != JsonValueKind.Object)
            return DefaultId2Label;

        var items = new SortedDictionary<int, string>();
        foreach (var prop in map.EnumerateObject())
        {
            if (int.TryParse(prop.Name, out int idx) && prop.Value.ValueKind == JsonValueKind.String)
                items[idx] = prop.Value.GetString() ?? "K|keep|keep";
        }
        if (items.Count == 0) return DefaultId2Label;
        int max = items.Keys.Max();
        var arr = new string[max + 1];
        for (int i = 0; i < arr.Length; i++)
            arr[i] = items.TryGetValue(i, out var val) ? val : (i == 0 ? "D" : "K|keep|keep");
        return arr;
    }

    private static void ComputeSoftmaxSpan(ReadOnlySpan<float> row, Span<float> probs)
    {
        float max = float.NegativeInfinity;
        for (int i = 0; i < row.Length; i++)
        {
            float v = row[i];
            if (v > max) max = v;
        }
        double sum = 0.0;
        for (int i = 0; i < row.Length; i++)
        {
            float e = MathF.Exp(row[i] - max);
            probs[i] = e;
            sum += e;
        }
        float inv = sum > 0.0 ? (float)(1.0 / sum) : 1f;
        for (int i = 0; i < row.Length; i++) probs[i] *= inv;
    }

    private static void ComputeSoftmax(Tensor<float> logits, int tokenIndex, int numLabels, Span<float> probs)
    {
        float max = float.NegativeInfinity;
        for (int i = 0; i < numLabels; i++)
        {
            float v = logits[0, tokenIndex, i];
            if (v > max) max = v;
        }
        double sum = 0.0;
        for (int i = 0; i < numLabels; i++)
        {
            float e = MathF.Exp(logits[0, tokenIndex, i] - max);
            probs[i] = e;
            sum += e;
        }
        float inv = sum > 0.0 ? (float)(1.0 / sum) : 1f;
        for (int i = 0; i < numLabels; i++) probs[i] *= inv;
    }

    private static void ApplySafetyRules(string[] words, WordDecision[] decisions)
    {
        int n = decisions.Length;
        int i = 0;
        while (i < n)
        {
            if (!decisions[i].Delete)
            {
                i++;
                continue;
            }
            int runStart = i;
            while (i < n && decisions[i].Delete) i++;
            int runEnd = i - 1;
            int runLen = runEnd - runStart + 1;

            // Rule 3: Never delete standalone "so" or "well" on their own.
            if (runLen == 1 && KeepStandaloneWords.Contains(StripTrailingPunct(words[runStart])))
            {
                decisions[runStart] = decisions[runStart] with { Delete = false };
                continue;
            }

            // Rule 2: A deleted run must end in punctuation or a correction cue,
            // consist purely of fillers, or be immediately repeated afterward.
            bool endsInPunct = EndsInPunctuation(words[runEnd]);
            bool hasCorrectionCue = ContainsCorrectionCue(words, runStart, runEnd);
            bool allFillers = AllWordsAreFillers(words, runStart, runEnd);
            bool repeatedAfter = RepeatsRightAfter(words, runStart, runEnd, n);

            if (!endsInPunct && !hasCorrectionCue && !allFillers && !repeatedAfter)
            {
                for (int k = runStart; k <= runEnd; k++)
                    decisions[k] = decisions[k] with { Delete = false };
            }
        }
    }

    private static bool EndsInPunctuation(string word)
    {
        if (string.IsNullOrEmpty(word)) return false;
        char c = word[^1];
        return c is ',' or '.' or '?' or '!' or ';' or ':';
    }

    private static string StripTrailingPunct(string word)
        => word.TrimEnd(',', '.', '?', '!', ';', ':');

    private static bool AllWordsAreFillers(string[] words, int start, int end)
    {
        for (int i = start; i <= end; i++)
        {
            if (!Fillers.Contains(StripTrailingPunct(words[i])))
                return false;
        }
        return true;
    }

    private static bool ContainsCorrectionCue(string[] words, int start, int end)
    {
        var sb = new StringBuilder();
        for (int i = start; i <= end; i++)
        {
            if (sb.Length > 0) sb.Append(' ');
            sb.Append(StripTrailingPunct(words[i]).ToLowerInvariant());
        }
        string phrase = sb.ToString();
        foreach (string cue in CorrectionCuePhrases)
        {
            if (phrase.Contains(cue, StringComparison.Ordinal))
                return true;
        }
        return false;
    }

    private static bool RepeatsRightAfter(string[] words, int start, int end, int total)
    {
        int len = end - start + 1;
        int nextStart = end + 1;
        if (nextStart >= total) return false;
        // Single or paired token repeat ("the, the" or "I was ... I wanted").
        string firstRun = StripTrailingPunct(words[start]);
        string firstNext = StripTrailingPunct(words[nextStart]);
        if (string.Equals(firstRun, firstNext, StringComparison.OrdinalIgnoreCase))
            return true;
        if (len >= 2 && nextStart + 1 < total)
        {
            string lastRun = StripTrailingPunct(words[end]);
            if (string.Equals(lastRun, firstNext, StringComparison.OrdinalIgnoreCase))
                return true;
        }
        return false;
    }

    private static ParsedLabel[] ParseLabels(string[] id2Label)
    {
        var arr = new ParsedLabel[id2Label.Length];
        for (int i = 0; i < id2Label.Length; i++)
        {
            string raw = id2Label[i];
            if (!raw.StartsWith("K|", StringComparison.Ordinal))
            {
                arr[i] = ParsedLabel.NonKeep;
                continue;
            }
            var parts = raw.Split('|');
            if (parts.Length != 3)
            {
                arr[i] = ParsedLabel.Keep;
                continue;
            }
            string punct = parts[1];
            CaseAction cAction = parts[2] switch
            {
                "upper" => CaseAction.Upper,
                "lower" => CaseAction.Lower,
                _ => CaseAction.Keep,
            };
            arr[i] = new ParsedLabel(true, punct, cAction);
        }
        return arr;
    }

    private static string FormatKeptWord(string word, ParsedLabel label, bool punctuate)
    {
        if (!punctuate || !label.IsKeep)
            return word;

        if (label.PunctAction == "keep" && label.CaseAction == CaseAction.Keep)
            return word;

        string core = StripTrailingPunct(word);
        string trail = word[core.Length..];

        if (core.Length > 0)
        {
            if (label.CaseAction == CaseAction.Upper)
            {
                core = char.ToUpperInvariant(core[0]) + core[1..];
            }
            else if (label.CaseAction == CaseAction.Lower && !IsProtectedAcronym(core))
            {
                core = char.ToLowerInvariant(core[0]) + core[1..];
            }
        }

        if (label.PunctAction != "keep")
            trail = label.PunctAction == "none" ? string.Empty : label.PunctAction;

        return core + trail;
    }

    private static bool IsProtectedAcronym(string core)
    {
        if (core.Length <= 1 || string.Equals(core, "I", StringComparison.Ordinal))
            return false;
        bool hasLetter = false;
        foreach (char ch in core)
        {
            if (!char.IsLetter(ch)) continue;
            hasLetter = true;
            if (!char.IsUpper(ch)) return false;
        }
        return hasLetter;
    }

    private enum CaseAction : byte { Keep = 0, Upper = 1, Lower = 2 }
    private readonly record struct ParsedLabel(bool IsKeep, string PunctAction, CaseAction CaseAction)
    {
        public static readonly ParsedLabel Keep = new(true, "keep", CaseAction.Keep);
        public static readonly ParsedLabel NonKeep = new(false, "keep", CaseAction.Keep);
    }

    private readonly record struct WordDecision(bool Delete, int FallbackLabelId, ParsedLabel KeepLabel);
    private sealed record LoadedModel(string ModelDir, InferenceSession Session, ByteLevelBpeTokenizer Tokenizer, ParsedLabel[] ParsedLabels, bool Warmed);

    /// <summary>
    /// Minimal exact HuggingFace ByteLevel BPE tokenizer compatible with ModernBERT <c>tokenizer.json</c>
    /// when encoding pre-tokenized words (<c>is_pretokenized=true</c>).
    /// </summary>
    private sealed class ByteLevelBpeTokenizer
    {
        private static readonly Regex Gpt2WordPattern = new(
            @"'(?:s|t|re|ve|m|ll|d)| ?\p{L}+| ?\p{N}+| ?[^\s\p{L}\p{N}]+",
            RegexOptions.Compiled);

        private static readonly string[] ByteToUnicode = BuildByteToUnicode();

        private readonly Dictionary<string, int> _vocab;
        private readonly Dictionary<(string, string), int> _merges;
        private readonly int _clsId;
        private readonly int _sepId;
        private readonly int _unkId;
        private readonly ConcurrentDictionary<string, string[]> _bpeCache = new(StringComparer.Ordinal);
        private readonly ConcurrentDictionary<string, int[]> _wordTokenCache = new(StringComparer.Ordinal);

        public int ClsId => _clsId;
        public int SepId => _sepId;

        private ByteLevelBpeTokenizer(
            Dictionary<string, int> vocab,
            Dictionary<(string, string), int> merges,
            int clsId,
            int sepId,
            int unkId)
        {
            _vocab = vocab;
            _merges = merges;
            _clsId = clsId;
            _sepId = sepId;
            _unkId = unkId;
        }

        public static ByteLevelBpeTokenizer FromFile(string path)
        {
            using var fs = File.OpenRead(path);
            using var doc = JsonDocument.Parse(fs);
            var root = doc.RootElement;
            var model = root.GetProperty("model");

            var vocab = new Dictionary<string, int>(50400, StringComparer.Ordinal);
            foreach (var kv in model.GetProperty("vocab").EnumerateObject())
                vocab[kv.Name] = kv.Value.GetInt32();

            int clsId = DefaultClsTokenId;
            int sepId = DefaultSepTokenId;
            int unkId = DefaultUnkTokenId;

            if (root.TryGetProperty("added_tokens", out var added) && added.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in added.EnumerateArray())
                {
                    if (!item.TryGetProperty("content", out var cEl) || !item.TryGetProperty("id", out var idEl))
                        continue;
                    string? content = cEl.GetString();
                    int id = idEl.GetInt32();
                    if (content == "[CLS]") clsId = id;
                    else if (content == "[SEP]") sepId = id;
                    else if (content == "[UNK]") unkId = id;
                }
            }

            var mergesEl = model.GetProperty("merges");
            var merges = new Dictionary<(string, string), int>(mergesEl.GetArrayLength());
            int rank = 0;
            foreach (var m in mergesEl.EnumerateArray())
            {
                if (m.ValueKind == JsonValueKind.Array && m.GetArrayLength() >= 2)
                {
                    string a = m[0].GetString() ?? string.Empty;
                    string b = m[1].GetString() ?? string.Empty;
                    merges[(a, b)] = rank++;
                }
                else if (m.ValueKind == JsonValueKind.String)
                {
                    string s = m.GetString() ?? string.Empty;
                    int sp = s.IndexOf(' ');
                    if (sp > 0)
                        merges[(s[..sp], s[(sp + 1)..])] = rank++;
                }
            }

            return new ByteLevelBpeTokenizer(vocab, merges, clsId, sepId, unkId);
        }

        public int[] EncodeSingleWord(string rawWord)
        {
            if (rawWord.Length <= MaxCachedTokenLength && _wordTokenCache.TryGetValue(rawWord, out var cached))
                return cached;

            if (rawWord.Length > MaxBpeTokenLength)
                return new[] { _unkId };

            // Pure ASCII is already Unicode FormC; skip Normalize() on the common path.
            string norm = Ascii.IsValid(rawWord) ? rawWord : rawWord.Normalize(NormalizationForm.FormC);
            var matches = Gpt2WordPattern.Matches(norm);
            int[] result;
            if (matches.Count == 0)
            {
                result = new[] { _unkId };
            }
            else
            {
                var wordTokenIds = new List<int>(matches.Count * 2);
                foreach (Match match in matches)
                {
                    string byteMapped = ToByteLevelString(match.Value);
                    foreach (string piece in Bpe(byteMapped))
                    {
                        wordTokenIds.Add(_vocab.TryGetValue(piece, out int tid) ? tid : _unkId);
                    }
                }
                result = wordTokenIds.ToArray();
            }

            if (rawWord.Length <= MaxCachedTokenLength)
            {
                if (_wordTokenCache.Count > 16384) _wordTokenCache.Clear();
                _wordTokenCache[rawWord] = result;
            }
            return result;
        }

        private string[] Bpe(string token)
        {
            if (token.Length <= MaxCachedTokenLength && _bpeCache.TryGetValue(token, out var cached))
                return cached;

            if (token.Length <= 1)
            {
                var single = new[] { token };
                _bpeCache[token] = single;
                return single;
            }

            if (token.Length > MaxBpeTokenLength)
                return new[] { token };

            var word = new List<string>(token.Length);
            foreach (char ch in token)
                word.Add(ch.ToString());

            while (word.Count > 1)
            {
                int bestRank = int.MaxValue;
                (string, string) bestPair = default;
                for (int i = 0; i < word.Count - 1; i++)
                {
                    var pair = (word[i], word[i + 1]);
                    if (_merges.TryGetValue(pair, out int rank) && rank < bestRank)
                    {
                        bestRank = rank;
                        bestPair = pair;
                    }
                }
                if (bestRank == int.MaxValue) break;

                var merged = new List<string>(word.Count);
                int idx = 0;
                while (idx < word.Count)
                {
                    if (idx < word.Count - 1 && word[idx] == bestPair.Item1 && word[idx + 1] == bestPair.Item2)
                    {
                        merged.Add(bestPair.Item1 + bestPair.Item2);
                        idx += 2;
                    }
                    else
                    {
                        merged.Add(word[idx]);
                        idx += 1;
                    }
                }
                word = merged;
            }

            var result = word.ToArray();
            if (token.Length <= MaxCachedTokenLength)
            {
                if (_bpeCache.Count > 16384) _bpeCache.Clear();
                _bpeCache[token] = result;
            }
            return result;
        }

        private static string ToByteLevelString(string s)
        {
            byte[] utf8 = Encoding.UTF8.GetBytes(s);
            var sb = new StringBuilder(utf8.Length);
            foreach (byte b in utf8)
                sb.Append(ByteToUnicode[b]);
            return sb.ToString();
        }

        private static string[] BuildByteToUnicode()
        {
            var table = new string[256];
            var keep = new bool[256];
            for (int b = '!'; b <= '~'; b++) keep[b] = true;
            for (int b = 161; b <= 172; b++) keep[b] = true;
            for (int b = 174; b <= 255; b++) keep[b] = true;

            int extra = 256;
            for (int b = 0; b < 256; b++)
            {
                int code = keep[b] ? b : extra++;
                table[b] = ((char)code).ToString();
            }
            return table;
        }
    }
}
