import { DatabaseSync } from 'node:sqlite';

export interface MeetingSummary {
  id: string;
  title: string;
  createdAt: string;
  endedAt: string | null;
  status: string;
  durationMs: number;
  hasSummary: boolean;
  folderId: string | null;
}

export interface TranscriptLine {
  startMs: number;
  endMs: number;
  speaker: string | null;
  text: string;
}

export interface MeetingDetail extends MeetingSummary {
  transcript: string;
  summary: string | null;
  actionItems: string | null;
  notes: string | null;
  segments: TranscriptLine[];
}

export interface NoteDto {
  id: string;
  title: string;
  content: string;
  pinned: boolean;
  createdAt: string;
  modifiedAt: string;
}

export interface TodoDto {
  id: string;
  title: string;
  status: string;
  meetingId: string | null;
  createdAt: string;
}

export interface FolderDto {
  id: string;
  name: string;
}

export interface DictationDto {
  id: string;
  createdAt: string;
  app: string | null;
  text: string;
  numWords: number;
}

export interface SearchHit {
  kind: 'meeting' | 'note';
  id: string;
  title: string;
  snippet: string;
}

export interface StoreCounts {
  meetings: number;
  notes: number;
  todos: number;
  dictations: number;
}

/** Read-only view over the whispergod SQLite database. */
export interface McpStore {
  listMeetings(limit: number): MeetingSummary[];
  getMeeting(id: string): MeetingDetail | null;
  listNotes(limit: number): NoteDto[];
  getNote(id: string): NoteDto | null;
  listTodos(limit: number): TodoDto[];
  listFolders(limit: number): FolderDto[];
  listDictations(limit: number): DictationDto[];
  search(query: string, limit: number): SearchHit[];
  counts(): StoreCounts;
  close(): void;
}

const SNIPPET_RADIUS = 90;

/** Output caps so an external agent can never be handed an unbounded payload. */
export const MAX_TRANSCRIPT_CHARS = 20_000;
export const MAX_SEGMENTS = 500;
export const MAX_NOTE_CHARS = 20_000;

function makeSnippet(text: string, query: string): string {
  const idx = text.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) return text.slice(0, SNIPPET_RADIUS * 2).trim();
  const start = Math.max(0, idx - SNIPPET_RADIUS);
  const end = idx + query.length + SNIPPET_RADIUS;
  return `${start > 0 ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`;
}

/** Escape SQL LIKE metacharacters so a query matches literally. Pair with `ESCAPE '\'`. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

/** Build a snippet from whichever field actually contains the query (fall back to the first non-empty field). */
function snippetFor(query: string, fields: Array<string | null>): string {
  const needle = query.toLowerCase();
  for (const field of fields) {
    if (field && field.toLowerCase().includes(needle)) return makeSnippet(field, query);
  }
  for (const field of fields) {
    if (field && field.length > 0) return makeSnippet(field, query);
  }
  return '';
}

class SqliteStore implements McpStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path, { readOnly: true });
  }

  listMeetings(limit: number): MeetingSummary[] {
    const rows = this.db
      .prepare(
        'SELECT id, title, createdAt, endedAt, status, durationMs, summary, folderId FROM Meetings ORDER BY createdAt DESC LIMIT ?',
      )
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      title: String(r.title ?? ''),
      createdAt: String(r.createdAt ?? ''),
      endedAt: r.endedAt == null ? null : String(r.endedAt),
      status: String(r.status ?? 'idle'),
      durationMs: Number(r.durationMs ?? 0),
      hasSummary: !!r.summary,
      folderId: r.folderId == null ? null : String(r.folderId),
    }));
  }

  getMeeting(id: string): MeetingDetail | null {
    const r = this.db
      .prepare(
        'SELECT id, title, createdAt, endedAt, status, durationMs, summary, actionItems, notes, folderId, transcript FROM Meetings WHERE id = ?',
      )
      .get(id) as Record<string, unknown> | undefined;
    if (!r) return null;
    const segments = (
      this.db
        .prepare(
          'SELECT startMs, endMs, speaker, text FROM TranscriptSegments WHERE meetingId = ? ORDER BY startMs ASC LIMIT ?',
        )
        .all(id, MAX_SEGMENTS) as Record<string, unknown>[]
    ).map((s) => ({
      startMs: Number(s.startMs ?? 0),
      endMs: Number(s.endMs ?? 0),
      speaker: s.speaker == null ? null : String(s.speaker),
      text: String(s.text ?? ''),
    }));
    return {
      id: String(r.id),
      title: String(r.title ?? ''),
      createdAt: String(r.createdAt ?? ''),
      endedAt: r.endedAt == null ? null : String(r.endedAt),
      status: String(r.status ?? 'idle'),
      durationMs: Number(r.durationMs ?? 0),
      hasSummary: !!r.summary,
      folderId: r.folderId == null ? null : String(r.folderId),
      transcript: String(r.transcript ?? '').slice(0, MAX_TRANSCRIPT_CHARS),
      summary: r.summary == null ? null : String(r.summary),
      actionItems: r.actionItems == null ? null : String(r.actionItems),
      notes: r.notes == null ? null : String(r.notes),
      segments,
    };
  }

  listNotes(limit: number): NoteDto[] {
    const rows = this.db
      .prepare(
        'SELECT id, title, content, pinned, createdAt, modifiedAt FROM Notes ORDER BY pinned DESC, modifiedAt DESC LIMIT ?',
      )
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      title: String(r.title ?? ''),
      content: String(r.content ?? '').slice(0, MAX_NOTE_CHARS),
      pinned: Number(r.pinned) === 1,
      createdAt: String(r.createdAt ?? ''),
      modifiedAt: String(r.modifiedAt ?? ''),
    }));
  }

  getNote(id: string): NoteDto | null {
    const r = this.db.prepare('SELECT id, title, content, pinned, createdAt, modifiedAt FROM Notes WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!r) return null;
    return {
      id: String(r.id),
      title: String(r.title ?? ''),
      content: String(r.content ?? '').slice(0, MAX_NOTE_CHARS),
      pinned: Number(r.pinned) === 1,
      createdAt: String(r.createdAt ?? ''),
      modifiedAt: String(r.modifiedAt ?? ''),
    };
  }

  listTodos(limit: number): TodoDto[] {
    const rows = this.db
      .prepare(
        'SELECT id, title, status, meetingId, createdAt FROM Todos ORDER BY status ASC, sortOrder ASC, createdAt ASC LIMIT ?',
      )
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      title: String(r.title ?? ''),
      status: String(r.status ?? 'open'),
      meetingId: r.meetingId == null ? null : String(r.meetingId),
      createdAt: String(r.createdAt ?? ''),
    }));
  }

  listFolders(limit: number): FolderDto[] {
    const rows = this.db.prepare('SELECT id, name FROM Folders ORDER BY name ASC LIMIT ?').all(limit) as Record<
      string,
      unknown
    >[];
    return rows.map((r) => ({ id: String(r.id), name: String(r.name ?? '') }));
  }

  listDictations(limit: number): DictationDto[] {
    const rows = this.db
      .prepare(
        `SELECT id, createdAt, app, numWords,
                COALESCE(NULLIF(editedText, ''), NULLIF(formattedText, ''), asrText, '') AS text
         FROM History ORDER BY createdAt DESC LIMIT ?`,
      )
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      createdAt: String(r.createdAt ?? ''),
      app: r.app == null ? null : String(r.app),
      text: String(r.text ?? ''),
      numWords: Number(r.numWords ?? 0),
    }));
  }

  search(query: string, limit: number): SearchHit[] {
    const like = `%${escapeLike(query)}%`;
    const hits: SearchHit[] = [];

    const meetings = this.db
      .prepare(
        `SELECT id, title, summary, transcript, notes FROM Meetings
         WHERE transcript LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\'
            OR notes LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\'
         ORDER BY createdAt DESC LIMIT ?`,
      )
      .all(like, like, like, like, limit) as Record<string, unknown>[];
    for (const m of meetings) {
      const fields = [
        m.transcript == null ? null : String(m.transcript),
        m.summary == null ? null : String(m.summary),
        m.notes == null ? null : String(m.notes),
        m.title == null ? null : String(m.title),
      ];
      hits.push({
        kind: 'meeting',
        id: String(m.id),
        title: String(m.title ?? ''),
        snippet: snippetFor(query, fields),
      });
    }

    const notes = this.db
      .prepare(
        `SELECT id, title, content FROM Notes
         WHERE content LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\'
         ORDER BY modifiedAt DESC LIMIT ?`,
      )
      .all(like, like, limit) as Record<string, unknown>[];
    for (const n of notes) {
      const fields = [n.content == null ? null : String(n.content), n.title == null ? null : String(n.title)];
      hits.push({
        kind: 'note',
        id: String(n.id),
        title: String(n.title ?? ''),
        snippet: snippetFor(query, fields),
      });
    }

    return hits.slice(0, limit);
  }

  counts(): StoreCounts {
    const one = (sql: string): number => {
      const row = this.db.prepare(sql).get() as Record<string, unknown> | undefined;
      return Number(row?.n ?? 0);
    };
    return {
      meetings: one('SELECT COUNT(*) AS n FROM Meetings'),
      notes: one('SELECT COUNT(*) AS n FROM Notes'),
      todos: one('SELECT COUNT(*) AS n FROM Todos'),
      dictations: one('SELECT COUNT(*) AS n FROM History'),
    };
  }

  close(): void {
    this.db.close();
  }
}

export function openStore(path: string): McpStore {
  return new SqliteStore(path);
}
