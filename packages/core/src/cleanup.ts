import { baseLanguage } from './language.js';

export interface LocalCleanupOptions {
  /** Resolved base ISO-639-1 language (e.g. 'en', 'es'). */
  language: string;
  /** Strip hesitation fillers and disfluencies. Default true. */
  removeFillers?: boolean;
  /** Apply capitalization, terminal punctuation, and spoken punctuation commands. Default true. */
  punctuate?: boolean;
  /** True when a neural cleanup tagger already ran on this text. */
  taggerApplied?: boolean;
}

export interface NeuralCleanupCheckOptions {
  /** Strip hesitation fillers and disfluencies. Default true. */
  removeFillers?: boolean;
  /** Apply capitalization and punctuation. Default true. */
  punctuate?: boolean;
}

/**
 * Ambiguous discourse fillers that require neural context disambiguation
 * (unlike unambiguous hesitation sounds such as "um"/"uh" which deterministic
 * cleanup strips in <0.1 ms).
 */
const NEURAL_DISCOURSE_FILLER_RE =
  /\b(?:like|basically|literally|actually|you\s+know|i\s+mean|kind\s+of|sort\s+of)\b|(?:^|[,;]\s*)(?:well|so)\s*,/i;

/** Self-correction cue phrases where neural tagging decides the discarded span. */
const NEURAL_CORRECTION_CUE_RE =
  /\b(?:no\s+wait|wait\s+no|sorry|never\s*mind|scratch\s+that|correction|i\s+meant)\b/i;

/** Hesitation / restart punctuation markers that often accompany false starts. */
const NEURAL_RESTART_PUNCT_RE = /\.{3}|--|—/;

/** Common stutter words already collapsed deterministically by STUTTER_WORD_RE. */
const DETERMINISTIC_STUTTER_WORDS = new Set([
  'i', 'the', 'a', 'an', 'to', 'of', 'in', 'on', 'at', 'for', 'from', 'with', 'by', 'as',
  'is', 'was', 'are', 'were', 'be', 'it', 'he', 'she', 'they', 'we', 'you', 'my', 'our',
  'your', 'his', 'their', 'this', 'but', 'and', 'or', 'if', 'not', 'will', 'would',
  'should', 'could', 'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'de', 'del',
  'en', 'al', 'con', 'por', 'para', 'sin', 'sobre', 'y', 'o', 'pero', 'si', 'se', 'me',
  'te', 'le', 'nos', 'lo', 'es', 'son', 'era', 'fue', 'yo', 'mi', 'tu', 'su',
]);

/** Maximum unpunctuated word span before neural punctuation is considered useful. */
const MAX_UNPUNCTUATED_SPAN_WORDS = 14;

/**
 * Fast-path classifier deciding whether a line/utterance actually benefits from
 * invoking the local neural cleanup tagger (`yapp-tidy` ModernBERT ONNX).
 *
 * Modern local ASR models (Parakeet TDT v3, Whisper Large v3 Turbo) emit
 * properly capitalized, punctuated, filler-free prose on most utterances.
 * Bypassing ONNX inference + helper IPC for clean text (and for utterances
 * containing only unambiguous hesitation fillers like "um"/"uh" that
 * {@link cleanDictationLocally} handles deterministically in <0.1 ms) removes
 * 100–300 ms from the end-of-speech-to-output critical path with no quality loss.
 */
export function needsNeuralCleanup(text: string, opts: NeuralCleanupCheckOptions = {}): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('```')) return false;

  const removeFillers = opts.removeFillers !== false;
  const punctuate = opts.punctuate !== false;
  if (!removeFillers && !punctuate) return false;

  // Bare email or URL needs no neural tagging.
  if (/^\S+@\S+\.\S+$/.test(trimmed) || /^https?:\/\/\S+$/i.test(trimmed)) return false;

  if (removeFillers) {
    if (NEURAL_DISCOURSE_FILLER_RE.test(trimmed)) return true;
    if (NEURAL_CORRECTION_CUE_RE.test(trimmed)) return true;
    if (NEURAL_RESTART_PUNCT_RE.test(trimmed)) return true;
  }

  const rawWords = trimmed.split(/\s+/);
  const wordCount = rawWords.length;

  // Check for false-start restarts (non-stutter adjacent duplicates or repeated
  // 2-word bigrams within a short 4-word lookback window).
  if (removeFillers && wordCount >= 2) {
    const normWords = new Array<string>(wordCount);
    for (let i = 0; i < wordCount; i++) {
      normWords[i] = rawWords[i]!.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').toLowerCase();
    }
    for (let i = 1; i < wordCount; i++) {
      const cur = normWords[i]!;
      const prev = normWords[i - 1]!;
      if (!cur) continue;
      if (cur === prev && !DETERMINISTIC_STUTTER_WORDS.has(cur)) {
        return true;
      }
      // Repeated 2-word bigram within a short window ("I was going I was ...").
      if (i >= 3 && prev) {
        const minJ = Math.max(1, i - 4);
        for (let j = minJ; j <= i - 2; j++) {
          if (normWords[j] === cur && normWords[j - 1] === prev) {
            return true;
          }
        }
      }
    }
  }

  if (punctuate) {
    const hasTerminalPunct = TERMINAL_PUNCT_RE.test(trimmed);
    const firstWord = /^[\p{L}'’]+/u.exec(trimmed)?.[0] ?? '';
    const startsLowercase = firstWord.length > 0 && firstWord === firstWord.toLowerCase();

    // Unpunctuated + lowercase prose (typical of raw/non-punctuating ASR):
    // let the neural tagger restore sentence boundaries and casing.
    if (!hasTerminalPunct) {
      if (startsLowercase || wordCount > 6) return true;
    } else if (startsLowercase && wordCount > 3) {
      return true;
    }

    // Long run-on span with no internal punctuation (> 14 words): neural tagger
    // can insert commas or sentence breaks.
    if (wordCount > MAX_UNPUNCTUATED_SPAN_WORDS) {
      let span = 0;
      for (let i = 0; i < wordCount; i++) {
        span += 1;
        if (span > MAX_UNPUNCTUATED_SPAN_WORDS) return true;
        if (/[,.;:!?…—]$/.test(rawWords[i]!)) span = 0;
      }
    }
  }

  return false;
}

const ENGLISH_NUMBER_WORDS: Record<string, number> = {
  zero: 0, oh: 0, o: 0,
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};

const SPANISH_NUMBER_WORDS: Record<string, number> = {
  cero: 0,
  uno: 1, una: 1, un: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10,
  once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, dieciseis: 16, dieciséis: 16,
  diecisiete: 17, dieciocho: 18, diecinueve: 19,
  veinte: 20, veintiuno: 21, veintidos: 22, veintidós: 22, veintitres: 23, veintitrés: 23,
  veinticuatro: 24, veinticinco: 25, veintiseis: 26, veintiséis: 26, veintisiete: 27,
  veintiocho: 28, veintinueve: 29,
  treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90,
  cien: 100, ciento: 100, doscientos: 200, trescientos: 300, cuatrocientos: 400,
  quinientos: 500, seiscientos: 600, setecientos: 700, ochocientos: 800, novecientos: 900,
};

const EMAIL_TLDS = new Set([
  'com', 'org', 'net', 'io', 'co', 'edu', 'gov', 'ai', 'dev', 'app', 'me',
  'us', 'uk', 'es', 'ar', 'mx', 'cl', 'br', 'de', 'fr', 'it', 'ca', 'au',
  'info', 'biz', 'xyz', 'tech', 'cloud',
]);

const EMAIL_PROVIDERS = new Set([
  'gmail', 'outlook', 'hotmail', 'yahoo', 'icloud', 'proton', 'protonmail', 'live', 'msn', 'aol',
]);

const HESITATION_FILLER_RE =
  /(?:,[ \t]+)?(?:^|(?<=[\s,;(]))(?:um+|uh+m*|erm+|err+|ahh+|h+m+|mm+|mhm+|emm+|ehh+|(?<=^|,\s*|\s)(?:um|uh|erm|eh))\b[ \t]*,?[ \t]*/giu;

const STUTTER_WORD_RE =
  /\b(i|the|a|an|to|of|in|on|at|for|from|with|by|as|is|was|are|were|be|it|he|she|they|we|you|my|our|your|his|their|this|but|and|or|if|not|will|would|should|could|el|la|los|las|un|una|unos|unas|de|del|en|al|con|por|para|sin|sobre|y|o|pero|si|se|me|te|le|nos|lo|es|son|era|fue|yo|mi|tu|su)(?:[ \t]+\1\b)+/giu;

const EN_CORRECTION_RE =
  /(^|[.!?\n]\s*|,\s*|\b(?:on|at|in|to|from|for|with|by|about|is|are|was|were)\s+)([\p{L}\p{N}'’-]+(?:\s+[\p{L}\p{N}'’-]+){0,1})\s*,?\s*(?:no wait|wait no|scratch that|sorry,?\s*i mean|actually no)\s*[,:\s]+/giu;

const ES_CORRECTION_RE =
  /(^|[.!?\n]\s*|,\s*|\b(?:a|al|en|de|el|la|los|las|con|por|para)\s+)((?:el\s+|la\s+)?[\p{L}\p{N}'’-]+)\s*,?\s*(?:no,?\s*perdón|perdón,|mejor dicho,|no,?\s*mejor)\s*[,:\s]*/giu;

const NO_CORRECTION_PRECEDER = /\b(?:said|say|saying|wrote|write|mean|asked|ask|dijo|decir|digo|escribió)\s*$/i;

/** Parse a small cardinal number phrase ("twenty five", "treinta y cinco", "50") into a number. */
function parseSpokenNumber(raw: string, lang: string): number | null {
  const cleaned = raw.trim().toLowerCase().replace(/-/g, ' ');
  if (!cleaned) return null;
  if (/^\d+(?:\.\d+)?$/.test(cleaned)) {
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }

  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;

  if (lang === 'es') {
    let total = 0;
    let current = 0;
    let matched = false;
    for (const part of parts) {
      if (part === 'y' && matched) continue;
      if (part === 'mil') {
        total += (current || 1) * 1000;
        current = 0;
        matched = true;
        continue;
      }
      const val = SPANISH_NUMBER_WORDS[part];
      if (val === undefined) return null;
      current += val;
      matched = true;
    }
    return matched ? total + current : null;
  }

  let total = 0;
  let current = 0;
  let matched = false;
  for (const part of parts) {
    if (part === 'and' && matched) continue;
    if (part === 'hundred') {
      current = (current || 1) * 100;
      matched = true;
      continue;
    }
    if (part === 'thousand') {
      total += (current || 1) * 1000;
      current = 0;
      matched = true;
      continue;
    }
    const val = ENGLISH_NUMBER_WORDS[part];
    if (val === undefined) return null;
    current += val;
    matched = true;
  }
  return matched ? total + current : null;
}

function parseSpokenHourMinutes(parts: string[]): { hour: number; minute: number } | null {
  if (parts.length === 0) return null;
  const h = /^\d{1,2}$/.test(parts[0]!) ? Number(parts[0]) : ENGLISH_NUMBER_WORDS[parts[0]!.toLowerCase()] ?? -1;
  if (h < 1 || h > 12) return null;

  if (parts.length === 1) return { hour: h, minute: 0 };

  if (parts.length === 2 && (parts[1]!.toLowerCase() === 'oh' || parts[1] === '0')) {
    return null;
  }

  if (parts.length === 2 && /^\d{1,2}$/.test(parts[1]!)) {
    const m = Number(parts[1]);
    return m >= 0 && m <= 59 ? { hour: h, minute: m } : null;
  }

  // "two oh five"
  if (parts.length === 3 && (parts[1]!.toLowerCase() === 'oh' || parts[1]!.toLowerCase() === 'o')) {
    const ones = /^\d$/.test(parts[2]!) ? Number(parts[2]) : ENGLISH_NUMBER_WORDS[parts[2]!.toLowerCase()] ?? -1;
    return ones >= 1 && ones <= 9 ? { hour: h, minute: ones } : null;
  }

  const m = parseSpokenNumber(parts.slice(1).join(' '), 'en');
  if (m === null || m < 1 || m > 59 || !Number.isInteger(m)) return null;
  return { hour: h, minute: m };
}

function formatClock(hour: number, minute: number, meridiem?: string): string {
  const mm = String(minute).padStart(2, '0');
  if (!meridiem) return `${hour}:${mm}`;
  const clean = meridiem.replace(/[\s.]/g, '').toUpperCase();
  return `${hour}:${mm} ${clean}`;
}

const CORRECTION_GUARD_EN_RE = /\b(?:wait|scratch|sorry|actually)\b/i;
const CORRECTION_GUARD_ES_RE = /\b(?:perd[oó]n|mejor)\b/i;
const EMAIL_URL_GUARD_RE = /\b(?:at|arroba|https?|www)\b/i;
const TIME_GUARD_EN_RE = /\b(?:a\.?m\.?|p\.?m\.?|o['’]?clock)\b/i;
const TIME_GUARD_ES_RE = /\b(?:a\.?m\.?|p\.?m\.?|o['’]?clock|la|las)\b/i;
const PERCENT_CURRENCY_GUARD_EN_RE = /\b(?:percent|dollars?|bucks|euros?|pounds?)\b/i;
const PERCENT_CURRENCY_GUARD_ES_RE = /\b(?:percent|por\s+ciento|dollars?|bucks|euros?|pounds?|d[oó]lares?|pesos?)\b/i;
const SPOKEN_COMMAND_GUARD_RE =
  /\b(?:new|newline|nuevo|nueva|punto|comma|coma|period|full\s+stop|question|exclamation|semicolon|parenthesis|signo|par[ée]ntesis)\b/i;

function stripFillersAndCorrections(text: string, lang: string, removeFillers: boolean, taggerApplied: boolean): string {
  let out = text;

  if (removeFillers) {
    // Strip unambiguous hesitation sounds ("um", "uh", "erm", "emm", "ehh", "mmm") and Spanish "este...".
    out = out.replace(HESITATION_FILLER_RE, (full, offset: number, src: string) => {
      const before = src.slice(0, offset);
      const after = src.slice(offset + full.length);
      if (/^[.!?]/.test(after)) return '';
      if (offset === 0 || /[.!?\n]\s*$/.test(before)) return '';
      if (full.startsWith(',')) return ', ';
      if (before.endsWith(', ') || before.endsWith(',')) return '';
      return full.startsWith(' ') ? ' ' : '';
    });
    if (lang === 'es' && out.includes('...')) {
      out = out.replace(/(?:^|(?<=[\s,;]))este\.\.\.[ \t]*/giu, '');
    }
  }

  // Skip aggressive lexical self-correction regexes when yapp-tidy already processed English,
  // or when no correction cue keyword is present at all.
  if (!taggerApplied) {
    const guard = lang === 'es' ? CORRECTION_GUARD_ES_RE : CORRECTION_GUARD_EN_RE;
    if (guard.test(out)) {
      const re = lang === 'es' ? ES_CORRECTION_RE : EN_CORRECTION_RE;
      out = out.replace(re, (full, prefix: string, discarded: string, offset: number, src: string) => {
        const preceding = src.slice(0, offset);
        if (NO_CORRECTION_PRECEDER.test(preceding)) return full;
        // Only discard when something plausible actually follows the cue.
        const tail = src.slice(offset + full.length).trim();
        if (!tail) return full;
        void discarded;
        return prefix || '';
      });
    }
  }

  if (removeFillers) {
    // Run stutter collapse after self-corrections so any duplicate seam article ("el el") collapses cleanly.
    out = out.replace(STUTTER_WORD_RE, '$1');
  }

  return out;
}

const SPOKEN_EMAIL_LOCAL_PART =
  '(?:[a-z0-9-]+(?:\\s+(?:dot|punto|dash|hyphen|guion|underscore|guion\\s+bajo)\\s+[a-z0-9-]+){0,4})';
const SPOKEN_EMAIL_HOST_PART =
  '(?:[a-z0-9-]+(?:\\s+(?:dot|punto|dash|hyphen|guion)\\s+[a-z0-9-]+){0,2})';

const SPOKEN_EMAIL_RE = new RegExp(
  `\\b(${SPOKEN_EMAIL_LOCAL_PART})\\s+(?:at|arroba)\\s+(${SPOKEN_EMAIL_HOST_PART})\\s+(?:dot|punto)\\s+([a-z]{2,10})(?:\\s+(?:dot|punto)\\s+([a-z]{2,4}))?\\b`,
  'giu',
);

const SPOKEN_URL_SCHEME_RE =
  /\b(https?)\s+(?:colon|:)\s+(?:slash|barra)\s+(?:slash|barra)\s+([a-z0-9-]+(?:\s+(?:dot|punto|slash|barra|dash|hyphen|guion)\s+[a-z0-9_-]+)+)\b/giu;

const SPOKEN_WWW_RE =
  /\bwww\s+(?:dot|punto)\s+([a-z0-9-]+(?:\s+(?:dot|punto|dash|hyphen|guion)\s+[a-z0-9-]+)*)\s+(?:dot|punto)\s+([a-z]{2,10})\b/giu;

function collapseSpokenTokens(raw: string, mapUnderscore = true): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\s+(?:guion\s+bajo|underscore)\s+/giu, mapUnderscore ? '_' : '-')
    .replace(/\s+(?:dot|punto)\s+/giu, '.')
    .replace(/\s+(?:dash|hyphen|guion)\s+/giu, '-')
    .replace(/\s+(?:slash|barra)\s+/giu, '/')
    .replace(/\s+/g, '');
}

function normalizeEmailsAndUrls(text: string): string {
  if (!EMAIL_URL_GUARD_RE.test(text)) return text;
  let out = text.replace(SPOKEN_EMAIL_RE, (full, local: string, host: string, tld1: string, tld2?: string) => {
    const cleanTld1 = tld1.toLowerCase();
    const cleanTld2 = tld2?.toLowerCase();
    const cleanHost = collapseSpokenTokens(host);
    // Guard against ordinary phrases ("meet me at work dot ...") by validating TLD or known mail host.
    if (!EMAIL_TLDS.has(cleanTld1) && !EMAIL_PROVIDERS.has(cleanHost)) return full;
    if (cleanTld2 && !EMAIL_TLDS.has(cleanTld2)) return full;
    const cleanLocal = collapseSpokenTokens(local);
    return `${cleanLocal}@${cleanHost}.${cleanTld1}${cleanTld2 ? `.${cleanTld2}` : ''}`;
  });

  out = out.replace(SPOKEN_URL_SCHEME_RE, (_full, scheme: string, rest: string) => {
    return `${scheme.toLowerCase()}://${collapseSpokenTokens(rest)}`;
  });

  out = out.replace(SPOKEN_WWW_RE, (full, host: string, tld: string) => {
    const cleanTld = tld.toLowerCase();
    if (!EMAIL_TLDS.has(cleanTld)) return full;
    return `www.${collapseSpokenTokens(host)}.${cleanTld}`;
  });

  return out;
}

const EN_TIME_NUM =
  '(?:\\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|oh|o|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty(?:[-\\s](?:one|two|three|four|five|six|seven|eight|nine))?|thirty(?:[-\\s](?:one|two|three|four|five|six|seven|eight|nine))?|forty(?:[-\\s](?:one|two|three|four|five|six|seven|eight|nine))?|fifty(?:[-\\s](?:one|two|three|four|five|six|seven|eight|nine))?)';

const EN_TIME_AMPM_RE = new RegExp(
  `\\b(${EN_TIME_NUM}(?:\\s+${EN_TIME_NUM}){0,2})\\s*(a\\.?m\\.?|p\\.?m\\.?)\\b(?![a-z])`,
  'giu',
);

const EN_OCLOCK_RE = /\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\d{1,2})\s+o['’]?clock\b/giu;

const ES_TIME_WORD = '(?:una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|\\d{1,2})';
const ES_TIME_RE = new RegExp(
  `\\b(a\\s+)?(la|las)\\s+(${ES_TIME_WORD})(?:\\s+(?:y\\s+(media|cuarto|veinte|veinticinco|diez|cinco|\\d{1,2})|menos\\s+(cuarto|veinte|diez|cinco)|en\\s+punto))?(?:\\s+(?:de\\s+la\\s+(mañana|tarde|noche)|([ap]\\.?m\\.?)))?\\b`,
  'giu',
);

function parseSpanishHour(token: string): number | null {
  const lower = token.toLowerCase();
  if (/^\d{1,2}$/.test(lower)) {
    const n = Number(lower);
    return n >= 1 && n <= 12 ? n : null;
  }
  const n = SPANISH_NUMBER_WORDS[lower];
  return n !== undefined && n >= 1 && n <= 12 ? n : null;
}

function normalizeTimes(text: string, lang: string): string {
  if (!(lang === 'es' ? TIME_GUARD_ES_RE : TIME_GUARD_EN_RE).test(text)) return text;
  let out = text.replace(EN_TIME_AMPM_RE, (full, numExpr: string, meridiem: string) => {
    const tokens = numExpr.trim().split(/[\s-]+/).filter(Boolean);
    const parsed = parseSpokenHourMinutes(tokens);
    if (!parsed) return full;
    return formatClock(parsed.hour, parsed.minute, meridiem);
  });

  out = out.replace(EN_OCLOCK_RE, (full, hourTok: string) => {
    const parsed = parseSpokenHourMinutes([hourTok]);
    if (!parsed) return full;
    return formatClock(parsed.hour, 0);
  });

  if (lang === 'es') {
    out = out.replace(
      ES_TIME_RE,
      (full, prefixA: string | undefined, article: string, hourTok: string, plusPart?: string, minusPart?: string, periodWord?: string, ampm?: string) => {
        const hour = parseSpanishHour(hourTok);
        if (hour === null) return full;
        const lowerArticle = article.toLowerCase();
        if (hour === 1 && lowerArticle !== 'la') return full;
        if (hour > 1 && lowerArticle !== 'las') return full;

        // Require explicit time modifier ("y media", "de la tarde", "en punto", "menos cuarto", or explicit am/pm)
        // so "a las dos personas" is never rewritten as a clock time.
        const hasEnPunto = /\ben\s+punto\b/i.test(full);
        if (!plusPart && !minusPart && !periodWord && !ampm && !hasEnPunto) {
          return full;
        }

        let finalHour = hour;
        let minute = 0;
        if (plusPart) {
          const p = plusPart.toLowerCase();
          if (p === 'media') minute = 30;
          else if (p === 'cuarto') minute = 15;
          else {
            const m = parseSpokenNumber(p, 'es');
            if (m === null || m < 1 || m > 59) return full;
            minute = m;
          }
        } else if (minusPart) {
          const mWord = minusPart.toLowerCase();
          const minusMin = mWord === 'cuarto' ? 15 : parseSpokenNumber(mWord, 'es');
          if (minusMin === null || minusMin < 1 || minusMin > 59) return full;
          minute = 60 - minusMin;
          finalHour = hour === 1 ? 12 : hour - 1;
        }

        let meridiem = ampm ? ampm.replace(/[\s.]/g, '').toUpperCase() : undefined;
        if (!meridiem && periodWord) {
          const p = periodWord.toLowerCase();
          if (p === 'mañana') meridiem = 'AM';
          else if (p === 'tarde' || p === 'noche') meridiem = 'PM';
        }

        return `${prefixA ?? ''}${article} ${formatClock(finalHour, minute, meridiem)}`;
      },
    );
  }

  return out;
}

const NUMBER_TOKEN_EN =
  '(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|\\d+(?:\\.\\d+)?)';
const NUMBER_CONT_EN = `(?:(?:[-\\s]+and[-\\s]+|[-\\s]+)${NUMBER_TOKEN_EN})`;
const NUMBER_TOKEN_ES =
  '(?:cero|un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|diecis[eé]is|diecisiete|dieciocho|diecinueve|veinte|veinti\\p{L}+|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa|cien|ciento|doscientos|trescientos|cuatrocientos|quinientos|seiscientos|setecientos|ochocientos|novecientos|mil|\\d+(?:\\.\\d+)?)';
const NUMBER_CONT_ES = `(?:(?:\\s+y\\s+|\\s+)${NUMBER_TOKEN_ES})`;

const EN_PERCENT_RE = new RegExp(`\\b(${NUMBER_TOKEN_EN}${NUMBER_CONT_EN}{0,3})\\s+percent\\b`, 'giu');
const ES_PERCENT_RE = new RegExp(`\\b(${NUMBER_TOKEN_ES}${NUMBER_CONT_ES}{0,3})\\s+por\\s+ciento\\b`, 'giu');

const EN_CURRENCY_RE = new RegExp(
  `\\b(${NUMBER_TOKEN_EN}${NUMBER_CONT_EN}{0,4})\\s+(dollars?|bucks|euros?|pounds?)\\b`,
  'giu',
);
const ES_CURRENCY_RE = new RegExp(
  `\\b(${NUMBER_TOKEN_ES}${NUMBER_CONT_ES}{0,4})\\s+(d[oó]lares?|euros?|pesos?)\\b`,
  'giu',
);

function currencySymbol(unit: string): string {
  const u = unit.toLowerCase();
  if (u.startsWith('euro')) return '€';
  if (u.startsWith('pound')) return '£';
  return '$';
}

function normalizePercentagesAndCurrency(text: string, lang: string): string {
  if (!(lang === 'es' ? PERCENT_CURRENCY_GUARD_ES_RE : PERCENT_CURRENCY_GUARD_EN_RE).test(text)) return text;
  let out = text.replace(EN_PERCENT_RE, (full, numExpr: string) => {
    const n = parseSpokenNumber(numExpr, 'en');
    return n !== null ? `${n}%` : full;
  });

  out = out.replace(EN_CURRENCY_RE, (full, numExpr: string, unit: string) => {
    const n = parseSpokenNumber(numExpr, 'en');
    return n !== null ? `${currencySymbol(unit)}${n}` : full;
  });

  if (lang === 'es') {
    out = out.replace(ES_PERCENT_RE, (full, numExpr: string) => {
      const n = parseSpokenNumber(numExpr, 'es');
      return n !== null ? `${n}%` : full;
    });
    out = out.replace(ES_CURRENCY_RE, (full, numExpr: string, unit: string) => {
      const n = parseSpokenNumber(numExpr, 'es');
      return n !== null ? `${currencySymbol(unit)}${n}` : full;
    });
  }

  return out;
}

function normalizeSpokenCommands(text: string, lang: string, punctuate: boolean): string {
  if (!SPOKEN_COMMAND_GUARD_RE.test(text)) return text;
  let out = text;

  // Explicit structural breaks always run regardless of punctuate setting.
  out = out
    .replace(/\s*\b(?:new\s+paragraph|nuevo\s+p[áa]rrafo|punto\s+y\s+aparte)\b\s*/giu, '\n\n')
    .replace(/\s*\b(?:new\s+line|newline|nueva\s+l[íi]nea)\b\s*/giu, '\n');

  if (!punctuate) return out;

  // Unambiguous spoken punctuation symbols (use horizontal whitespace only to preserve newlines).
  out = out
    .replace(/[ \t]*\b(?:question\s+mark|signo\s+de\s+interrogaci[óo]n)\b[ \t]*/giu, '? ')
    .replace(/[ \t]*\b(?:exclamation\s+(?:mark|point)|signo\s+de\s+exclamaci[óo]n)\b[ \t]*/giu, '! ')
    .replace(/[ \t]*\b(?:semicolon|punto\s+y\s+coma)\b[ \t]*/giu, '; ')
    .replace(/[ \t]*\b(?:open\s+parenthesis|abre\s+par[ée]ntesis)\b[ \t]*/giu, ' (')
    .replace(/[ \t]*\b(?:close\s+parenthesis|cierra\s+par[ée]ntesis)\b[ \t]*/giu, ') ');

  // Context-guarded "comma" / "coma" and "period" / "full stop" / "punto final" / trailing "punto".
  out = out.replace(/(?<!\b(?:a|the|one|this|una|la|esta)\s+)[ \t]*\b(?:comma|coma)\b[ \t]*/giu, (full, offset: number, src: string) => {
    const after = src.slice(offset + full.length);
    if (/^(?:of|is|was|s)\b/i.test(after)) return full;
    return ', ';
  });

  out = out.replace(
    /(?<!\b(?:a|the|this|that|for|during|one|un|el|este)\s+)[ \t]*\b(?:full\s+stop|punto\s+final|period)\b[ \t]*/giu,
    (full, offset: number, src: string) => {
      const after = src.slice(offset + full.length);
      if (/^(?:of|in|between|from|to|de)\b/i.test(after)) return full;
      return '. ';
    },
  );

  if (lang === 'es') {
    out = out.replace(/(?<!\b(?:a|al|el|un|este|ese|hasta|en|de)\s+)[ \t]*\bpunto\b(?=$|\n|[ \t]+[\p{Lu}])/gu, '. ');
  }

  return out;
}

const LATIN_SCRIPT_LANGUAGES = new Set(['en', 'es', 'fr', 'de', 'pt', 'it']);
const TERMINAL_PUNCT_RE = /[.!?…]["'”’)\]]*$/u;

const CLEAN_SINGLE_LINE_DISQUALIFIER_RE =
  /[ \t]{2,}|\t|[ \t]+[,.;:!?)]|\(\s|[,;][^\s"'”’)\]}.,!?;:\d/]|:(?!\/\/)[^\s"'”’)\]}.,!?;:\d/]|[.!?]\p{Lu}|^[,;\s]|[.!?]\s+\p{Ll}/u;

function tidyWhitespaceAndSeamCasing(text: string, lang: string, punctuate: boolean): string {
  // Fast-path: single-line text that already has clean spacing, proper initial
  // casing, and terminal punctuation needs zero regex allocations.
  if (
    !text.includes('\n') &&
    text.length > 0 &&
    !CLEAN_SINGLE_LINE_DISQUALIFIER_RE.test(text) &&
    text[0] !== ' ' &&
    text[text.length - 1] !== ' '
  ) {
    if (!punctuate || !LATIN_SCRIPT_LANGUAGES.has(lang)) {
      return text;
    }
    const firstWord = /^[\p{L}'’]+/u.exec(text)?.[0] ?? '';
    const needsInitialCap = firstWord.length > 0 && firstWord === firstWord.toLowerCase();
    const hasTerminal = TERMINAL_PUNCT_RE.test(text);
    if (!needsInitialCap && hasTerminal) {
      return text;
    }
  }

  const lines = text.split('\n');
  const cleanedLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    line = line
      .replace(/[ \t]+/g, ' ')
      .replace(/\s+([,.;:!?])/g, '$1')
      .replace(/\(\s+/g, '(')
      .replace(/\s+\)/g, ')')
      .replace(/([,;]|:(?!\/\/))([^\s"'”’)\]}.,!?;:\d/])/g, '$1 $2')
      .replace(/([.!?])([^\s"'”’)\]}.,!?;:/\d])/g, (m, p: string, next: string, offset: number, s: string) => {
        // Keep domain names/emails like "gmail.com" or decimals intact: a prose seam
        // has a letter before '.' ONLY when '.' ends an earlier capitalized/word phrase AND next starts uppercase,
        // so only insert a space before an uppercase sentence starter if not preceded by single letter/domain.
        void s;
        void offset;
        return /\p{Lu}/u.test(next) ? `${p} ${next}` : m;
      })
      .replace(/^[,;\s]+/, '')
      .trim();

    if (punctuate && line.length > 0 && LATIN_SCRIPT_LANGUAGES.has(lang)) {
      const chars = Array.from(line);
      const firstWord = /^[\p{L}'’]+/u.exec(line)?.[0] ?? '';
      // Preserve intentional camelCase/mixed case like "iPhone", "eBay", "API".
      if (firstWord && firstWord === firstWord.toLowerCase()) {
        line = (chars[0] ?? '').toUpperCase() + chars.slice(1).join('');
      }
      // Capitalize lowercase sentence starts after ". ", "? ", "! ".
      line = line.replace(/([.!?]\s+)(\p{Ll})/gu, (_m, lead: string, ch: string) => `${lead}${ch.toUpperCase()}`);
    }

    cleanedLines.push(line);
  }

  let joined = cleanedLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (
    punctuate &&
    joined.length > 0 &&
    LATIN_SCRIPT_LANGUAGES.has(lang) &&
    !TERMINAL_PUNCT_RE.test(joined) &&
    // Don't append a period after a bare email or URL on its own.
    !/^\S+@\S+\.\S+$/.test(joined) &&
    !/^https?:\/\/\S+$/.test(joined)
  ) {
    joined += '.';
  }
  return joined;
}

/**
 * Fast, deterministic dictation cleanup + Inverse Text Normalization (ITN).
 *
 * Designed for English and Spanish dictations alongside Parakeet TDT / Whisper:
 * strips hesitation fillers and stutters, converts spoken emails, URLs, times,
 * currencies, percentages, and explicit punctuation/line-break commands, and
 * repairs spacing and casing seams without any generative LLM.
 */
export function cleanDictationLocally(text: string, opts: LocalCleanupOptions): string {
  const trimmed = text.trim();
  if (!trimmed) return '';

  const lang = baseLanguage(opts.language) || 'en';
  const removeFillers = opts.removeFillers !== false;
  const punctuate = opts.punctuate !== false;
  const taggerApplied = opts.taggerApplied === true;

  // Preserve inline/fenced code verbatim if any pre-expanded snippet introduced backticks.
  const hasBacktick = trimmed.includes('`');
  const codeSegments: string[] = [];
  let work = hasBacktick
    ? trimmed.replace(/```[\s\S]*?```|`[^`\n]+`/g, (match) => {
        const idx = codeSegments.push(match) - 1;
        return `\uE000CODE${idx}\uE001`;
      })
    : trimmed;

  work = stripFillersAndCorrections(work, lang, removeFillers, taggerApplied);
  work = normalizeEmailsAndUrls(work);
  work = normalizeTimes(work, lang);
  work = normalizePercentagesAndCurrency(work, lang);
  work = normalizeSpokenCommands(work, lang, punctuate);
  work = tidyWhitespaceAndSeamCasing(work, lang, punctuate);

  if (codeSegments.length > 0) {
    work = work.replace(/\uE000CODE(\d+)\uE001/g, (_m, idxStr: string) => codeSegments[Number(idxStr)] ?? '');
  }

  return work;
}
