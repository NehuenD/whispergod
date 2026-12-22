/**
 * Language helpers for dictation.
 *
 * ASR has a *recognition* language (`settings.asr.language`, or `'auto'`), and
 * whisper can report the language it actually detected. Every downstream stage
 * (formatting, polish, command mode, meetings) must agree on one language, so
 * these helpers resolve it and map it to a default output locale.
 *
 * English is the default: `resolveEffectiveLanguage` falls back to `'en'`, and
 * the prompt builders only add language/locale lines for non-English output, so
 * the default English prompt is unchanged.
 */

/**
 * Language names → ISO 639-1 codes.
 *
 * OpenAI's verbose_json reports full names ("english"); whisper.cpp reports
 * codes ("en"). This covers the whisper language set plus a few common aliases,
 * so a detected name is never mistaken for a language code.
 */
const LANGUAGE_NAMES: Record<string, string> = {
  english: 'en',
  chinese: 'zh',
  mandarin: 'zh',
  cantonese: 'yue',
  german: 'de',
  spanish: 'es',
  castellano: 'es',
  russian: 'ru',
  korean: 'ko',
  french: 'fr',
  japanese: 'ja',
  portuguese: 'pt',
  turkish: 'tr',
  polish: 'pl',
  catalan: 'ca',
  dutch: 'nl',
  arabic: 'ar',
  swedish: 'sv',
  italian: 'it',
  indonesian: 'id',
  hindi: 'hi',
  finnish: 'fi',
  vietnamese: 'vi',
  hebrew: 'he',
  ukrainian: 'uk',
  greek: 'el',
  malay: 'ms',
  czech: 'cs',
  romanian: 'ro',
  danish: 'da',
  hungarian: 'hu',
  tamil: 'ta',
  norwegian: 'no',
  thai: 'th',
  urdu: 'ur',
  croatian: 'hr',
  bulgarian: 'bg',
  lithuanian: 'lt',
  latin: 'la',
  maori: 'mi',
  malayalam: 'ml',
  welsh: 'cy',
  slovak: 'sk',
  telugu: 'te',
  persian: 'fa',
  farsi: 'fa',
  latvian: 'lv',
  bengali: 'bn',
  serbian: 'sr',
  azerbaijani: 'az',
  slovenian: 'sl',
  kannada: 'kn',
  estonian: 'et',
  macedonian: 'mk',
  breton: 'br',
  basque: 'eu',
  icelandic: 'is',
  armenian: 'hy',
  nepali: 'ne',
  mongolian: 'mn',
  bosnian: 'bs',
  kazakh: 'kk',
  albanian: 'sq',
  swahili: 'sw',
  galician: 'gl',
  marathi: 'mr',
  punjabi: 'pa',
  sinhala: 'si',
  khmer: 'km',
  shona: 'sn',
  yoruba: 'yo',
  somali: 'so',
  afrikaans: 'af',
  occitan: 'oc',
  georgian: 'ka',
  belarusian: 'be',
  tajik: 'tg',
  sindhi: 'sd',
  gujarati: 'gu',
  amharic: 'am',
  yiddish: 'yi',
  lao: 'lo',
  uzbek: 'uz',
  faroese: 'fo',
  haitian: 'ht',
  pashto: 'ps',
  turkmen: 'tk',
  nynorsk: 'nn',
  maltese: 'mt',
  sanskrit: 'sa',
  luxembourgish: 'lb',
  myanmar: 'my',
  burmese: 'my',
  tibetan: 'bo',
  tagalog: 'tl',
  malagasy: 'mg',
  assamese: 'as',
  tatar: 'tt',
  hawaiian: 'haw',
  lingala: 'ln',
  hausa: 'ha',
  bashkir: 'ba',
  javanese: 'jw',
  sundanese: 'su',
};

/** Tokens that mean "no explicit language" rather than a language. */
const NON_LANGUAGES = new Set(['auto', 'none', 'unknown', 'und']);

/**
 * The languages the dictation can be held to.
 *
 * This is the list the status bar's Languages menu offers and the one the
 * Settings selector offers, so the two cannot drift apart.
 */
export const DICTATION_LANGUAGES: ReadonlyArray<{ code: string; label: string }> = [
  { code: 'auto', label: 'Auto-detect' },
  { code: 'en', label: 'English' },
  { code: 'es', label: 'Spanish' },
  { code: 'fr', label: 'French' },
  { code: 'de', label: 'German' },
  { code: 'pt', label: 'Portuguese' },
  { code: 'it', label: 'Italian' },
  { code: 'hi', label: 'Hindi' },
  { code: 'ja', label: 'Japanese' },
  { code: 'zh', label: 'Chinese' },
];

/** Reduce a BCP-47 code to its base language subtag (`es-419` → `es`, `en-US` → `en`). */
export function baseLanguage(code: string | null | undefined): string {
  const trimmed = (code ?? '').trim().toLowerCase();
  if (!trimmed) return '';
  return trimmed.split(/[-_]/)[0] ?? '';
}

/**
 * Normalize a language value to a base ISO 639-1 code.
 *
 * Accepts a code (`en`, `es-419`) or a full name (`english`, `norwegian`).
 * `'auto'`/`'none'`/`'unknown'` and unrecognized multi-letter tokens return `''`
 * so a stray value never becomes a bogus language hint.
 */
export function normalizeLanguage(value: string | null | undefined): string {
  const v = (value ?? '').trim().toLowerCase();
  if (!v || NON_LANGUAGES.has(v)) return '';
  const named = LANGUAGE_NAMES[v];
  if (named) return named;
  const base = baseLanguage(v);
  // Only accept tokens shaped like a language code (2–3 letters).
  return /^[a-z]{2,3}$/.test(base) ? base : '';
}

/** Default output locale for a base language, or `''` when unknown. */
export function defaultLocaleFor(code: string | null | undefined): string {
  switch (normalizeLanguage(code)) {
    case 'en':
      return 'en-US';
    case 'es':
      return 'es-419';
    case 'pt':
      return 'pt-BR';
    case 'fr':
      return 'fr-FR';
    case 'de':
      return 'de-DE';
    case 'it':
      return 'it-IT';
    case 'ja':
      return 'ja-JP';
    case 'zh':
      return 'zh-CN';
    case 'hi':
      return 'hi-IN';
    default:
      return '';
  }
}

/**
 * True when the configured whisper.cpp model can transcribe languages other
 * than English. English-only models carry an `.en`/`-en` token (including
 * quantized names like `ggml-base.en-q5_1.bin`); `distil*` models in the catalog
 * are English-only despite the name. An empty/unknown path returns `true` so we
 * never warn on a model we cannot identify.
 */
export function isMultilingualModel(modelPath: string | null | undefined): boolean {
  const file = (modelPath ?? '').split(/[\\/]/).pop()?.toLowerCase() ?? '';
  if (!file) return true;
  const stem = file.replace(/\.(bin|gguf)$/, '');
  if (/(^|[.\-_])en($|[.\-_])/.test(stem)) return false;
  if (stem.includes('distil')) return false;
  return true;
}

/**
 * The language downstream stages should use:
 *   1. the ASR-detected language when present (the `auto` case),
 *   2. otherwise the configured language when it is not `auto`,
 *   3. otherwise `en`.
 *
 * Always returns a base ISO 639-1 code.
 */
export function resolveEffectiveLanguage(
  configured: string | null | undefined,
  detected: string | null | undefined,
): string {
  const d = normalizeLanguage(detected);
  if (d) return d;
  const c = normalizeLanguage(configured);
  if (c) return c;
  return 'en';
}
