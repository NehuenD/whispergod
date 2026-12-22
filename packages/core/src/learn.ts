import { learnCandidates, type WordCandidate } from './diff.js';
import { dictionaryKey, vocabularyOf } from './dictionary.js';
import { levenshtein } from './distance.js';
import { retrieveShortlist } from './retrieval.js';
import { baseLanguage } from './language.js';
import { isPhoneticallyClose, stripAccents } from './phonetics.js';
import { isCommonWord } from './common-words.js';
import { DecisionError, type DecisionAnswer, type DecisionProvider, type DecisionQuestion, type NoulQuestion } from './decisions.js';
import type { DictionaryEntry } from './types.js';

/**
 * The learn gate: turn a user's edit (dictated -> edited) into dictionary
 * candidates, then decide which are genuine, durable vocabulary corrections.
 *
 * Candidate extraction is deterministic ({@link learnCandidates}). The decision
 * provider (when supplied) is asked one `noul` question per candidate; a
 * candidate is accepted when its probability reaches `threshold`. With no
 * provider, or when the provider fails, an offline bilingual (EN/ES) phonetic +
 * orthographic + code-shape gate decides instead — see {@link localGate}.
 */

export interface LearnedPair {
  /** The corrected vocabulary term. */
  phrase: string;
  /** The misheard source that preceded it. */
  observedSource: string;
}

export type LearnSource = 'gate' | 'heuristic' | 'gate-fallback';

export interface LearnResult {
  pairs: LearnedPair[];
  /** Filtered candidates before the local/remote gate ran (useful for repeat tracking). */
  candidates?: LearnedPair[];
  /** How the pairs were decided (for logging/telemetry). */
  source: LearnSource;
}

export interface LearnInput {
  dictated: string;
  edited: string;
  /** Active dictionary used to skip already-known terms and shortlist context. */
  dictionary?: DictionaryEntry[];
  /** Decision provider; omit to use the local offline gate. */
  provider?: DecisionProvider;
  /** Minimum `noul` probability to accept. Default 0.8. */
  threshold?: number;
  /** Foreground app, passed to the gate for context. */
  app?: string;
  /** BCP-47 language of the dictation, used to pick the stopword list. */
  language?: string;
  /** Cap on candidates passed to the gate. Default 4. */
  maxCandidates?: number;
  /**
   * Normalized `"phraseKey=>observedKey"` pairs previously observed in recent
   * edits; repeating an exact non-stopword correction promotes it on 2nd sight.
   */
  repeatPairs?: ReadonlySet<string>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

const DEFAULT_THRESHOLD = 0.8;
/** Cap on candidates per dictation. */
const MAX_GATE_CANDIDATES = 4;

const SHORT_ACRONYM_RE = /^[\p{Lu}\d]{2,8}s?$/u;
const HAS_UPPER_RE = /\p{Lu}/u;
const HAS_LOWER_RE = /\p{Ll}/u;

export function candidatePairKey(phrase: string, observedSource: string): string {
  return `${dictionaryKey(phrase)}=>${dictionaryKey(observedSource)}`;
}

export async function learn(input: LearnInput): Promise<LearnResult> {
  const dictionary = input.dictionary ?? [];
  const limit = input.provider ? MAX_GATE_CANDIDATES : (input.maxCandidates ?? MAX_GATE_CANDIDATES);
  const stop = stopwordsFor(input.language);
  const candidates = filterCandidates(learnCandidates(input.dictated, input.edited), dictionary, limit, stop);
  if (candidates.length === 0) {
    return { pairs: [], source: input.provider ? 'gate' : 'heuristic' };
  }

  if (!input.provider) {
    return {
      pairs: toPairs(localGate(candidates, input.repeatPairs)),
      source: 'heuristic',
    };
  }

  try {
    return { pairs: await runGate(candidates, input, dictionary), source: 'gate' };
  } catch (err) {
    // A validation/auth/protocol error (bad key, unexpected response) must not
    // mass-learn: fail closed. Fall back to the local gate only for transient
    // transport failures.
    if (err instanceof DecisionError && !err.retryable) {
      return { pairs: [], source: 'gate' };
    }
    return {
      pairs: toPairs(localGate(candidates, input.repeatPairs)),
      source: 'gate-fallback',
    };
  }
}

/** Expose filtered candidates deterministically (used by coordinator repeat-tracking). */
export function extractLearnCandidates(input: Pick<LearnInput, 'dictated' | 'edited' | 'dictionary' | 'language' | 'maxCandidates'>): LearnedPair[] {
  const dictionary = input.dictionary ?? [];
  const stop = stopwordsFor(input.language);
  return toPairs(filterCandidates(learnCandidates(input.dictated, input.edited), dictionary, input.maxCandidates ?? MAX_GATE_CANDIDATES, stop));
}

function localGate(candidates: WordCandidate[], repeatPairs?: ReadonlySet<string>): WordCandidate[] {
  return candidates.filter((c) => isRecognitionError(c, repeatPairs));
}

function isDistinctiveShape(phrase: string): boolean {
  if (HAS_UPPER_RE.test(phrase) || /\d/.test(phrase)) return true;
  if (/[.\-_/+#@]/.test(phrase)) return true;
  if (phrase.includes(' ')) return true;
  return !isCommonWord(phrase);
}

/** True when the edit looks like a misrecognition rather than an ordinary rewrite. */
function isRecognitionError(candidate: WordCandidate, repeatPairs?: ReadonlySet<string>): boolean {
  const phrase = candidate.phrase.trim();
  const heard = candidate.observedSource.trim();
  if (!phrase || !heard) return false;

  const written = stripAccents(phrase).toLowerCase();
  const spoken = stripAccents(heard).toLowerCase();
  if (written === spoken) return false;

  // Guard against unrelated common-word swaps / lowercase homophones ("meat" -> "meet", "cat" -> "dog").
  const bothPlainCommonLowercase =
    !HAS_UPPER_RE.test(phrase) &&
    !/\d/.test(phrase) &&
    isCommonWord(phrase) &&
    isCommonWord(heard);
  if (bothPlainCommonLowercase) return false;

  // Repeated identical edit observed across separate dictations promotes cleanly.
  if (repeatPairs && repeatPairs.has(candidatePairKey(phrase, heard))) return true;

  // Compare with internal spaces/hyphens collapsed so compound splits/merges
  // ("Make Day" -> "MayDay", "whispergod" -> "Whisper God") measure accurately.
  const writtenCompact = written.replace(/[\s'-]+/g, '');
  const spokenCompact = spoken.replace(/[\s'-]+/g, '');
  const budget = Math.max(2, Math.round(writtenCompact.length * 0.34));
  if (levenshtein(writtenCompact, spokenCompact) <= budget) return true;

  // Deliberate abbreviations / acronyms / pluralized acronyms ("PR" <- "perro",
  // "PRs" <- "perros", "JEV" <- "GPT", "k8s" <- "kates").
  const phraseIsAcronym = SHORT_ACRONYM_RE.test(phrase);
  const heardIsAcronym = SHORT_ACRONYM_RE.test(heard);
  const hasDigit = /\d/.test(phrase);
  const allCaps = HAS_UPPER_RE.test(phrase) && !HAS_LOWER_RE.test(phrase);

  if ((phraseIsAcronym || allCaps || hasDigit) && phrase.length < heard.length) {
    return true;
  }
  if (phraseIsAcronym && heardIsAcronym) {
    return true;
  }

  // Bilingual (EN/ES) phonetic + consonant-skeleton similarity for distinctive terms
  // ("Pydpy" -> "PewDiePie", "Audios" -> "Odysseus").
  if (isDistinctiveShape(phrase) && isPhoneticallyClose(phrase, heard)) {
    return true;
  }

  return false;
}

function toPairs(candidates: WordCandidate[]): LearnedPair[] {
  return candidates.map((c) => ({ phrase: c.phrase, observedSource: c.observedSource }));
}

/** Rank proper nouns, acronyms, CamelCase, and codes ahead of plain lowercase words. */
function candidatePriority(candidate: WordCandidate): number {
  const p = candidate.phrase;
  if (SHORT_ACRONYM_RE.test(p) || (HAS_UPPER_RE.test(p) && /\d/.test(p))) return 4;
  if (HAS_UPPER_RE.test(p) && HAS_LOWER_RE.test(p.slice(1))) return 3; // CamelCase / PascalCase
  if (HAS_UPPER_RE.test(p) || /\d/.test(p) || p.includes(' ')) return 2;
  if (!isCommonWord(p)) return 1;
  return 0;
}

/**
 * Drop empty, duplicate (by punctuation/case-stripped key), stopword, and
 * already-known candidates; prioritize distinctive terms before capping.
 */
function filterCandidates(
  raw: WordCandidate[],
  dictionary: DictionaryEntry[],
  limit: number,
  stop: ReadonlySet<string>,
): WordCandidate[] {
  const existing = new Set<string>();
  for (const entry of dictionary) {
    // Previously learned terms remain eligible so persistence can bump their
    // usage / promote scoped rewrites instead of dropping repeat signals.
    if (entry.source === 'learned') continue;
    for (const term of [vocabularyOf(entry), entry.phrase]) {
      const key = dictionaryKey(term);
      if (key) existing.add(key);
    }
  }
  const seen = new Set<string>();
  const filtered: WordCandidate[] = [];
  for (const candidate of raw) {
    const phrase = candidate.phrase.trim();
    const observedSource = candidate.observedSource.trim();
    if (!phrase || !observedSource) continue;
    const key = dictionaryKey(phrase);
    if (!key || key === dictionaryKey(observedSource)) continue;
    if (seen.has(key) || existing.has(key)) continue;
    if (isStopword(phrase, stop) || isStopword(observedSource, stop)) continue;
    seen.add(key);
    filtered.push({ phrase, observedSource });
  }

  // Stable priority sort (high-signal proper nouns/codes first) before truncation.
  return filtered
    .map((item, idx) => ({ item, idx, score: candidatePriority(item) }))
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .slice(0, limit)
    .map((x) => x.item);
}

async function runGate(
  candidates: WordCandidate[],
  input: LearnInput,
  dictionary: DictionaryEntry[],
): Promise<LearnedPair[]> {
  const provider = input.provider!;
  const questions: Record<string, DecisionQuestion> = {};
  const stateCandidates = candidates.map((candidate, i) => {
    const id = `c${i}`;
    const question: NoulQuestion = { type: 'noul', instructions: gateInstruction(candidate) };
    questions[id] = question;
    const near = retrieveShortlist(candidate.observedSource, dictionary)
      .map((e) => vocabularyOf(e))
      .filter((v) => v.length > 0)
      .slice(0, 5);
    return {
      id,
      phrase: candidate.phrase,
      observedSource: candidate.observedSource,
      context: contextFor(candidate.phrase, input.edited),
      near,
    };
  });

  const result = await provider.decide({
    state: {
      app: input.app ?? null,
      dictated: input.dictated,
      edited: input.edited,
      candidates: stateCandidates,
    },
    questions,
    signal: input.signal,
    timeoutMs: input.timeoutMs,
  });

  const threshold = input.threshold ?? DEFAULT_THRESHOLD;
  const accepted: LearnedPair[] = [];
  candidates.forEach((candidate, i) => {
    const answer: DecisionAnswer | undefined = result.answers[`c${i}`];
    if (answer && answer.type === 'noul' && answer.probability >= threshold) {
      accepted.push({ phrase: candidate.phrase, observedSource: candidate.observedSource });
    }
  });
  return accepted;
}

function gateInstruction(candidate: WordCandidate): string {
  return (
    `Did the user correct a mis-recognized word to "${candidate.phrase}" ` +
    `(heard as "${candidate.observedSource}")? Learn it only if this is a durable ` +
    `vocabulary term, not a typo or a rewrite.`
  );
}

/** A +-40-character window around the first occurrence of `phrase` in `text`. */
function contextFor(phrase: string, text: string): string {
  const index = text.toLowerCase().indexOf(phrase.toLowerCase());
  if (index < 0) return '';
  return text.slice(Math.max(0, index - 40), Math.min(text.length, index + phrase.length + 40)).trim();
}

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'can', 'could', 'did', 'do', 'does',
  'for', 'from', 'had', 'has', 'have', 'he', 'her', 'here', 'him', 'his', 'how', 'i', 'if', 'in', 'into',
  'is', 'it', 'its', 'just', 'me', 'my', 'no', 'not', 'of', 'on', 'or', 'our', 'out', 'she', 'should',
  'so', 'some', 'than', 'that', 'the', 'their', 'them', 'then', 'there', 'these', 'they', 'this', 'those',
  'to', 'too', 'up', 'us', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'who', 'why', 'will',
  'with', 'would', 'you', 'your',
]);

const STOPWORDS_ES = new Set([
  'a', 'al', 'algo', 'algun', 'alguna', 'algunas', 'alguno', 'algunos', 'ante', 'antes', 'aquel', 'aquella',
  'aquellas', 'aquello', 'aquellos', 'aqui', 'asi', 'aun', 'aunque', 'bajo', 'bien', 'cada', 'como', 'con',
  'contra', 'cual', 'cuales', 'cuando', 'cuanto', 'de', 'del', 'desde', 'donde', 'dos', 'el', 'ella', 'ellas',
  'ello', 'ellos', 'en', 'entre', 'era', 'eran', 'eres', 'es', 'esa', 'esas', 'ese', 'eso', 'esos', 'esta',
  'estas', 'este', 'esto', 'estos', 'fue', 'ha', 'han', 'hasta', 'hay', 'la', 'las', 'le', 'les', 'lo', 'los',
  'mas', 'me', 'mi', 'mis', 'mucho', 'muchos', 'muy', 'nada', 'ni', 'no', 'nos', 'nosotros', 'o', 'os', 'otra',
  'otras', 'otro', 'otros', 'para', 'pero', 'poco', 'por', 'porque', 'que', 'quien', 'quienes', 'se', 'sea',
  'ser', 'si', 'sin', 'sobre', 'son', 'su', 'sus', 'tal', 'tambien', 'te', 'tiene', 'tienen', 'todo', 'todos',
  'tu', 'tus', 'un', 'una', 'uno', 'unos', 'u', 'y', 'ya', 'yo',
]);

function stopwordsFor(language: string | undefined): ReadonlySet<string> {
  return baseLanguage(language ?? '') === 'es' ? STOPWORDS_ES : STOPWORDS;
}

function isStopword(word: string, stop: ReadonlySet<string>): boolean {
  return stop.has(stripAccents(word).toLowerCase());
}
