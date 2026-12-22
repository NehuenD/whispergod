export interface ImportedMeeting {
  title: string;
  createdAt: string;
  transcript: string;
  summary: string | null;
  actionItems: string | null;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** Keys that hold the meeting title, in the order they are tried. */
const TITLE_KEYS = ['title', 'name', 'subject', 'meetingTitle'];
/** Keys that hold the transcript, in the order they are tried. */
const TRANSCRIPT_KEYS = ['transcript', 'text', 'content', 'body', 'segments', 'utterances', 'lines'];
/** Keys that hold the meeting date. */
const DATE_KEYS = ['createdAt', 'created_at', 'date', 'startTime', 'start_time', 'startedAt', 'timestamp'];
/** Keys that hold a summary. */
const SUMMARY_KEYS = ['summary', 'abstract', 'overview'];
/** Keys that hold action items. */
const ACTION_KEYS = ['actionItems', 'action_items', 'actions', 'todos', 'nextSteps', 'next_steps'];
/** Keys that hold the list of meetings. */
const CONTAINER_KEYS = ['meetings', 'transcripts', 'items', 'results', 'records', 'sessions'];
/** Keys that hold the meeting itself, when the entry wraps it. */
const WRAPPED_KEYS = ['meeting', 'meetingInfo', 'event'];

/** The first non-empty string under any of the given keys. */
function pick(entry: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = str(entry[key]).trim();
    if (value) return value;
  }
  return '';
}

/** The first non-empty list of items under any of the given keys. */
function pickItems(entry: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = readItems(entry[key]);
    if (value) return value;
  }
  return null;
}

/**
 * A list of short items (action items, todos): either a single string or a
 * list of strings / objects carrying the text.
 */
function readItems(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (!Array.isArray(value)) return '';
  const items = value
    .map((item) => {
      if (typeof item === 'string') return item.trim();
      if (!item || typeof item !== 'object') return '';
      const entry = item as Record<string, unknown>;
      return (str(entry.text) || str(entry.title) || str(entry.content) || str(entry.task)).trim();
    })
    .filter(Boolean);
  return items.join('\n');
}

/** One transcript segment: a plain string, or an object carrying the text. */
function readSegment(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (!value || typeof value !== 'object') return '';
  const segment = value as Record<string, unknown>;
  const text = str(segment.text) || str(segment.content) || str(segment.transcript) || str(segment.utterance);
  if (!text.trim()) return '';
  const speaker = str(segment.speaker) || str(segment.speakerName);
  return speaker ? `${speaker}: ${text.trim()}` : text.trim();
}

/**
 * Read a transcript from any of the shapes an export uses: a plain string, an
 * array of segments, or an object that wraps the segments.
 */
function readTranscript(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(readSegment).filter(Boolean).join('\n');
  if (!value || typeof value !== 'object') return '';
  const holder = value as Record<string, unknown>;
  for (const key of ['segments', 'lines', 'utterances', 'transcript', 'text', 'content']) {
    if (holder[key] === undefined) continue;
    const text = readTranscript(holder[key]);
    if (text.trim()) return text;
  }
  return '';
}

/**
 * The list of meeting entries in an export, or null when the export holds a
 * single meeting rather than a list.
 */
function findEntryList(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object') return null;
  const holder = value as Record<string, unknown>;
  for (const key of CONTAINER_KEYS) {
    const nested = holder[key];
    if (Array.isArray(nested)) return nested;
  }
  for (const key of CONTAINER_KEYS) {
    const nested = holder[key];
    if (nested && typeof nested === 'object') {
      const list = findEntryList(nested);
      if (list) return list;
    }
  }
  return null;
}

/** Read one meeting entry from an export, or null when it has no transcript. */
function readMeeting(raw: unknown, fallbackTitle: string, now: string): ImportedMeeting | null {
  if (!raw || typeof raw !== 'object') return null;
  const holder = raw as Record<string, unknown>;
  // Some exports wrap the meeting itself in a nested object.
  const wrapped = WRAPPED_KEYS.map((key) => holder[key]).find((v) => v && typeof v === 'object');
  const entry: Record<string, unknown> = wrapped
    ? { ...holder, ...(wrapped as Record<string, unknown>) }
    : holder;

  let transcript = '';
  for (const key of TRANSCRIPT_KEYS) {
    transcript = readTranscript(entry[key]);
    if (transcript.trim()) break;
  }
  if (!transcript.trim()) return null;

  return {
    title: pick(entry, TITLE_KEYS) || fallbackTitle,
    createdAt: pick(entry, DATE_KEYS) || now,
    transcript,
    summary: pick(entry, SUMMARY_KEYS) || null,
    actionItems: pickItems(entry, ACTION_KEYS),
  };
}

/**
 * Parse a JSON or Markdown meeting export into meetings. Accepts a JSON array, a
 * `{ meetings: [...] }` object, a single JSON object, or plain markdown/text
 * (an optional leading `# Title` becomes the meeting title).
 *
 * The shapes a real export uses are read as well: the transcript may be an
 * array of segments, and the meetings may sit under a wrapper key. A file that
 * parses as JSON but yields no meeting is reported instead of being silently
 * dropped, so an import that imports nothing says why.
 */
export function parseImport(content: string, filename: string): ImportedMeeting[] {
  const fallbackTitle = filename.replace(/\.[^.]+$/, '').trim() || 'Imported meeting';
  const now = new Date().toISOString();
  const trimmed = content.trim();

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsed: unknown;
    let parsedOk = true;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      parsedOk = false;
    }
    if (parsedOk) {
      const entries = findEntryList(parsed) ?? [parsed];
      const out: ImportedMeeting[] = [];
      for (const raw of entries) {
        const meeting = readMeeting(raw, fallbackTitle, now);
        if (meeting) out.push(meeting);
      }
      if (out.length === 0) {
        // The list under the wrapper key held no meeting; the file may be a
        // single meeting that happens to carry a list-shaped field.
        const single = readMeeting(parsed, fallbackTitle, now);
        if (single) return [single];
      }
      // Successfully parsed JSON is authoritative: return its meetings even when
      // empty, so the raw JSON is never re-parsed as plain text.
      if (out.length === 0 && entries.length > 0) {
        const count = entries.length;
        throw new Error(
          `No transcript could be read from "${filename}": ${count} ${count === 1 ? 'entry' : 'entries'} found, none with a readable transcript.`,
        );
      }
      return out;
    }
    /* fall through to text parsing */
  }

  const lines = content.split(/\r?\n/);
  let title = fallbackTitle;
  let body = content.trim();
  if (lines[0]?.startsWith('# ')) {
    title = lines[0].slice(2).trim() || fallbackTitle;
    body = lines.slice(1).join('\n').trim();
  }
  return body ? [{ title, createdAt: now, transcript: body, summary: null, actionItems: null }] : [];
}

// ---------------------------------------------------------------------------
// Dictionary import
// ---------------------------------------------------------------------------

/** One dictionary row read from a file. */
export interface ImportedDictionaryEntry {
  /** The spoken form ("btw"). */
  phrase: string;
  /** The written form, or null when the phrase is always correct as it is. */
  replacement: string | null;
  /** True when the entry is a snippet (the expansion is inserted verbatim). */
  isSnippet: boolean;
}

/** Keys that hold the spoken form of a dictionary row. */
const PHRASE_KEYS = ['phrase', 'spoken', 'from', 'term', 'word', 'heard', 'input'];
/** Keys that hold the written form of a dictionary row. */
const REPLACEMENT_KEYS = ['replacement', 'written', 'to', 'correction', 'expansion', 'output'];
/** Keys that hold the list of dictionary rows. */
const DICTIONARY_CONTAINER_KEYS = ['terms', 'entries', 'words', 'dictionary', 'items', 'vocabulary', 'corrections'];
/** Keys that mark a row as a snippet. */
const SNIPPET_KEYS = ['isSnippet', 'snippet', 'verbatim'];

function pickFirst(entry: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = str(entry[key]).trim();
    if (value) return value;
  }
  return '';
}

function pickFlag(entry: Record<string, unknown>, keys: string[]): boolean {
  for (const key of keys) {
    const value = entry[key];
    if (value === true) return true;
    if (typeof value === 'string' && ['true', 'yes', '1'].includes(value.trim().toLowerCase())) return true;
  }
  return false;
}

/** Read one dictionary row from an object, or null when it has no phrase. */
function readDictionaryEntry(raw: unknown): ImportedDictionaryEntry | null {
  if (typeof raw === 'string') {
    const phrase = raw.trim();
    return phrase ? { phrase, replacement: null, isSnippet: false } : null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;
  const phrase = pickFirst(entry, PHRASE_KEYS);
  if (!phrase) return null;
  const replacement = pickFirst(entry, REPLACEMENT_KEYS);
  return { phrase, replacement: replacement || null, isSnippet: pickFlag(entry, SNIPPET_KEYS) };
}

/** The list of dictionary rows in a parsed JSON document, or null. */
function findDictionaryList(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object') return null;
  const holder = value as Record<string, unknown>;
  for (const key of DICTIONARY_CONTAINER_KEYS) {
    const nested = holder[key];
    if (Array.isArray(nested)) return nested;
  }
  for (const key of DICTIONARY_CONTAINER_KEYS) {
    const nested = holder[key];
    if (nested && typeof nested === 'object') {
      const list = findDictionaryList(nested);
      if (list) return list;
    }
  }
  return null;
}

/** True when the first line of a text file is a column header, not a row. */
function isHeaderLine(line: string): boolean {
  const first = line.split(/[,\t]/)[0]?.trim().toLowerCase() ?? '';
  return ['phrase', 'term', 'word', 'spoken', 'from', 'wrong', 'heard'].includes(first);
}

/**
 * Read one line of a text or CSV dictionary file.
 *
 * The shapes that are read: `phrase`, `phrase, replacement`, `phrase -> replacement`
 * and `phrase = replacement`, with an optional third column marking a snippet.
 */
function readDictionaryLine(line: string): ImportedDictionaryEntry | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;

  const arrow = trimmed.split(/\s*(?:->|=>)\s*/);
  if (arrow.length >= 2 && arrow[0]?.trim()) {
    return { phrase: arrow[0].trim(), replacement: arrow.slice(1).join(' ').trim() || null, isSnippet: false };
  }

  const cells = trimmed.split(/\t|,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((c) => c.trim());
  if (cells.length >= 2 && cells[0]) {
    const flag = cells.slice(2).join(',').trim().toLowerCase();
    return {
      phrase: cells[0],
      replacement: cells[1] || null,
      isSnippet: ['snippet', 'true', 'yes', '1'].includes(flag),
    };
  }
  return { phrase: trimmed, replacement: null, isSnippet: false };
}

/**
 * Parse a dictionary file into rows.
 *
 * Accepted: a JSON array of rows (objects or strings), a JSON object holding
 * the rows under a list key, a single JSON row, CSV/TSV (with or without a
 * header row) and plain text (one term per line, optionally `term -> written`).
 * Rows without a phrase are dropped, and duplicates are collapsed on the
 * spoken form.
 */
export function parseDictionaryImport(content: string, filename: string): ImportedDictionaryEntry[] {
  const trimmed = content.trim();
  const out: ImportedDictionaryEntry[] = [];
  const seen = new Set<string>();

  const add = (entry: ImportedDictionaryEntry | null): void => {
    if (!entry) return;
    const key = entry.phrase.toLowerCase();
    if (!entry.phrase || seen.has(key)) return;
    seen.add(key);
    out.push(entry);
  };

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsed: unknown;
    let parsedOk = true;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      parsedOk = false;
    }
    if (parsedOk) {
      const list = findDictionaryList(parsed);
      const rows = list ?? [parsed];
      for (const raw of rows) add(readDictionaryEntry(raw));
      if (out.length === 0 && rows.length > 0) {
        throw new Error(
          `No dictionary entries could be read from "${filename}": ${rows.length} ${rows.length === 1 ? 'row' : 'rows'} found, none with a phrase.`,
        );
      }
      return out;
    }
    /* fall through to text parsing */
  }

  const lines = trimmed.split(/\r?\n/);
  const body = isHeaderLine(lines[0] ?? '') ? lines.slice(1) : lines;
  for (const line of body) add(readDictionaryLine(line));
  return out;
}
