import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  MAX_SCRATCHPAD_LENGTH,
  computeStreaks,
  countWords,
  dictionaryKey,
  normalizeTodoPriority,
  parseScratchpadDoc,
  sanitizeAutomationCondition,
  scratchpadImageIds,
  serializeScratchpadDoc,
} from '@whispergod/core';
import type { MeetingListItem } from '../shared/ipc.js';
import type {
  AuditEvent,
  AuditFilter,
  Automation,
  AutomationRuns,
  ChatThread,
  ChatTurn,
  Citation,
  Contact,
  DictionaryEntry,
  CalendarEvent,
  CalendarPreread,
  LensContext,
  LensEntry,
  Folder,
  HistoryRecord,
  Insights,
  Meeting,
  MeetingSegment,
  MeetingStatus,
  Note,
  LocalStats,
  ScratchpadImage,
  SearchDoc,
  Style,
  Todo,
  TodoStatus,
} from '@whispergod/core';

/**
 * Local SQLite store for history + dictionary.
 *
 * Uses Node's built-in `node:sqlite` so there is no native build step. Audio
 * blobs are intentionally not stored.
 */
/** Mutable observation fields written back onto a History row. */
export interface HistoryObservationPatch {
  editedText?: string | null;
  editedTextUnbounded?: string | null;
  editDistanceToDictated?: number | null;
  numWordsCorrected?: number;
  userEditMetaData?: string | null;
  contentObservationEndReason?: string | null;
  pasteId?: string | null;
}

/** How much `prune()` deleted from each table. */
export interface PruneResult {
  history: number;
  audit: number;
  segments: number;
  lens: number;
}

/** A note row for a list: the metadata plus the start of the body. */
export interface NotePreview {
  id: string;
  title: string;
  pinned: boolean;
  folderId: string | null;
  createdAt: string;
  modifiedAt: string;
  /** The first ~200 characters of the body, not the whole markdown. */
  preview: string;
}

/** Rows deleted per statement by `prune()`, so one delete stays bounded. */
const PRUNE_BATCH = 5000;

/**
 * The History columns a list row needs.
 *
 * `context` is deliberately absent: it held the focused text box and its
 * selection (up to tens of kB per dictation) and nothing ever rendered it.
 */
const HISTORY_LIST_COLUMNS = [
  'id', 'createdAt', 'asrText', 'formattedText', 'editedText', 'editedTextUnbounded',
  'editDistanceToDictated', 'userEditMetaData', 'contentObservationEndReason', 'pasteId',
  'app', 'url', 'title', 'durationMs', 'speechDurationMs', 'numWords', 'numWordsCorrected',
  'numDictionaryReplacements', 'e2eLatencyMs', 'status', 'language', 'detectedLanguage',
  'cancelReason', 'micDevice', 'trigger', 'mode', 'provider', 'model',
].join(', ');

/**
 * The columns the meeting list needs: never the transcript.
 *
 * `wordCount` is the stored count (see `migrateMeetingWordCount`), written by
 * the same `countWords()` the old `countWords(m.transcript)` mapping called,
 * so the number in the Hub is identical.
 */
const MEETING_SUMMARY_COLUMNS = `id, title, createdAt, endedAt, status, durationMs, folderId,
  (summary IS NOT NULL AND summary <> '') AS hasSummary, wordCount`;

/**
 * The same projection plus the transcript.
 *
 * Used only when the stored word count cannot be trusted (a backfill that did
 * not complete), so the number stays right at the cost of reading the text.
 */
const MEETING_SUMMARY_FALLBACK_COLUMNS = `id, title, createdAt, endedAt, status, durationMs, folderId,
  (summary IS NOT NULL AND summary <> '') AS hasSummary, transcript`;

const MEETING_SUMMARY_ORDER = 'ORDER BY createdAt DESC LIMIT ?';

/** The most characters of one document the chat index will tokenize. */
const CHAT_DOC_CHARS = 20_000;
/** The most characters of the whole chat corpus the chat index will tokenize. */
const CHAT_CORPUS_CHARS = 2_000_000;
/** How many of each kind the corpus looks at (the same page as before). */
const CHAT_CORPUS_MEETINGS = 200;
const CHAT_CORPUS_NOTES = 500;

export class Db {
  private readonly db: DatabaseSync;
  /**
   * Prepared statements keyed by their exact SQL text.
   *
   * `node:sqlite` has no statement cache: `prepare()` re-parses the SQL and
   * allocates a native statement on every call. The fixed-SQL call sites here
   * are a small static set, so compiling each one once is bounded. The
   * patch-shaped statements (updateMeeting, auditWhere, …) stay on `prepare()`.
   */
  private readonly stmts = new Map<string, StatementSync>();
  /** Each table's column names, read once: migrations are the only DDL. */
  private readonly tableColumns = new Map<string, Set<string>>();
  /**
   * Whether `Meetings.wordCount` exists and was backfilled in this session.
   *
   * When it is false (a migration that failed to complete, see
   * `migrateMeetingWordCount`), the meeting queries fall back to counting the
   * transcript, so the Hub never shows a wrong number.
   */
  private meetingWordCountReady = false;
  /** Nesting depth of `withTransaction`, so nested calls join the outer one. */
  private txDepth = 0;
  private dictionaryCache: DictionaryEntry[] | null = null;
  private contactsCache: Contact[] | null = null;
  private stylesCache: Style[] | null = null;
  private storeEpoch = 0;

  getStoreEpoch(): number {
    return this.storeEpoch;
  }

  constructor(filePath: string) {
    mkdirSync(dirname(filePath), { recursive: true });
    this.db = new DatabaseSync(filePath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    // Enforce declared foreign keys (none today, but this keeps future cascades
    // honest) and wait rather than fail when the external MCP process holds a
    // write lock on the shared database file.
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    // WAL still fsyncs on every commit while `synchronous` keeps its `FULL`
    // default. The store is local-first and single-writer, so `NORMAL` trades
    // only a power-loss of the last transaction for a much cheaper commit.
    this.db.exec('PRAGMA synchronous = NORMAL;');
    // Bound the WAL between checkpoints (1000 pages, the SQLite default, made
    // explicit) and stop a long write burst from leaving a huge WAL on disk
    // after the checkpoint that follows it.
    this.db.exec('PRAGMA wal_autocheckpoint = 1000;');
    this.db.exec('PRAGMA journal_size_limit = 67108864;'); // 64 MiB
    // Deleted rows are overwritten instead of lingering in free pages: "delete
    // every local artefact" has to mean the text is gone from the file too.
    // `wipe()` vacuums afterwards to give the space back.
    this.db.exec('PRAGMA secure_delete = ON;');
    this.migrate();
    this.ensureIndexes();
  }

  /**
   * The prepared statement for `sql`, compiled once and reused.
   *
   * Only pass SQL whose text is fixed: the map is keyed by the SQL itself.
   */
  private stmt(sql: string): StatementSync {
    let statement = this.stmts.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.stmts.set(sql, statement);
    }
    return statement;
  }

  /**
   * Run `fn` in one transaction.
   *
   * A call made while a transaction is already open joins it, so this composes
   * with every other write path (a nested BEGIN would throw). `txDepth` makes
   * that work even on a runtime without `DatabaseSync.isTransaction`; the
   * latter also catches a transaction opened outside this helper.
   */
  withTransaction<T>(fn: () => T, immediate = false): T {
    if (this.txDepth > 0 || this.db.isTransaction) return fn();
    this.db.exec(immediate ? 'BEGIN IMMEDIATE' : 'BEGIN');
    this.txDepth += 1;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* the transaction was already rolled back by SQLite */
      }
      throw err;
    } finally {
      this.txDepth = 0;
    }
  }

  /**
   * Hot-path indexes that are safe to (re)create on every open.
   *
   * Each is created separately so a column a very old schema lacks cannot stop
   * the others from being built; the rebuild adds the column first.
   */
  private ensureIndexes(): void {
    const indexes = [
      'CREATE INDEX IF NOT EXISTS idx_history_app ON History(app);',
      // historyStats() aggregates numWords/durationMs over the whole table: a
      // covering index keeps that scan off the (large) text pages.
      'CREATE INDEX IF NOT EXISTS idx_history_stats ON History(numWords, durationMs);',
      // Automations count their runs and the Audit page filters by type; both
      // order by time, and `type` alone could not use idx_audit_at.
      'CREATE INDEX IF NOT EXISTS idx_audit_type_at ON AuditLog(type, at DESC);',
    ];
    for (const sql of indexes) {
      try {
        this.db.exec(sql);
      } catch {
        /* table/column may not exist on a very old schema; rebuild will add it */
      }
    }
  }

  private migrate(): void {
    const row = this.stmt('PRAGMA user_version').get() as { user_version?: number } | undefined;
    const version = Number(row?.user_version ?? 0);
    if (version < 1) {
      this.createSchema();
      this.db.exec('PRAGMA user_version = 1');
    }
    if (version < 2) {
      this.createMeetingSchema();
      this.db.exec('PRAGMA user_version = 2');
    }
    if (version < 3) {
      this.ensureSegmentColumns();
      this.db.exec('PRAGMA user_version = 3');
    }
    if (version < 4) {
      this.createStyleSchema();
      this.db.exec('PRAGMA user_version = 4');
    }
    if (version < 5) {
      this.createTodoFolderSchema();
      this.db.exec('PRAGMA user_version = 5');
    }
    if (version < 6) {
      this.createNoteSchema();
      this.db.exec('PRAGMA user_version = 6');
    }
    if (version < 7) {
      this.createChatSchema();
      this.db.exec('PRAGMA user_version = 7');
    }
    if (version < 8) {
      this.createContactScratchpadSchema();
      this.db.exec('PRAGMA user_version = 8');
    }
    if (version < 9) {
      this.ensureDictionaryColumns();
      this.db.exec('PRAGMA user_version = 9');
    }
    if (version < 10) {
      this.createAuditSchema();
      this.db.exec('PRAGMA user_version = 10');
    }
    if (version < 11) {
      this.createAutomationSchema();
      this.db.exec('PRAGMA user_version = 11');
    }
    if (version < 12) {
      this.ensureColumn('Dictionary', 'observedSource', 'observedSource TEXT');
      this.db.exec('PRAGMA user_version = 12');
    }
    if (version < 13) {
      this.ensureHistoryObservationColumns();
      this.db.exec('PRAGMA user_version = 13');
    }
    if (version < 14) {
      this.createCalendarSchema();
      this.db.exec('PRAGMA user_version = 14');
    }
    if (version < 15) {
      this.ensureColumn('Meetings', 'speakerMap', 'speakerMap TEXT');
      this.db.exec('PRAGMA user_version = 15');
    }
    if (version < 16) {
      this.createLensSchema();
      this.db.exec('PRAGMA user_version = 16');
    }
    if (version < 17) {
      this.ensureTodoColumns();
      this.db.exec('PRAGMA user_version = 17');
    }
    if (version < 18) {
      this.ensureNoteColumns();
      this.db.exec('PRAGMA user_version = 18');
    }
    if (version < 19) {
      this.ensureColumn('Automations', 'condition', "condition TEXT NOT NULL DEFAULT ''");
      this.db.exec('PRAGMA user_version = 19');
    }
    if (version < 20) {
      this.fixContactsNameIndex();
      this.db.exec('PRAGMA user_version = 20');
    }
    if (version < 21) {
      // The language the ASR reported for a segment, so the refine and
      // summary passes can speak the meeting's language.
      this.ensureColumn('TranscriptSegments', 'language', 'language TEXT');
      this.db.exec('PRAGMA user_version = 21');
    }
    if (version < 22) {
      // What the ASR actually heard, next to the language the pipeline used,
      // and why a dictation was cancelled.
      this.ensureColumn('History', 'detectedLanguage', 'detectedLanguage TEXT');
      this.ensureColumn('History', 'cancelReason', 'cancelReason TEXT');
      this.db.exec('PRAGMA user_version = 22');
    }
    if (version < 23) {
      // The Styles category is appended last, so a fresh database and a
      // migrated one end up with the same columns in the same order.
      this.ensureColumn('Styles', 'category', 'category TEXT');
      this.db.exec('PRAGMA user_version = 23');
    }
    if (version < 24) {
      this.createScratchpadImageSchema();
      this.db.exec('PRAGMA user_version = 24');
    }
    if (version < 25) {
      // The meeting list showed a word count for every meeting, and producing
      // it meant reading every transcript on every list refresh. The count is
      // stored now; the backfill runs once and the version only moves once it
      // has completed, so a failure is retried on the next open instead of
      // leaving a wrong number behind.
      if (this.migrateMeetingWordCount()) this.db.exec('PRAGMA user_version = 25');
    }
    if (version < 26) {
      this.ensureDictionaryColumns();
      this.db.exec('PRAGMA user_version = 26');
    }
    // Bring an older DB (created before a column existed) up to the current shape.
    this.ensureDictionaryColumns();
    this.ensureHistoryColumns();
    this.ensureHistoryObservationColumns();
    this.ensureMeetingColumns();
    this.ensureSegmentColumns();
    // Whether the stored count can be trusted for the rest of this session.
    const currentVersion = Number(
      (this.stmt('PRAGMA user_version').get() as { user_version?: number } | undefined)?.user_version ?? 0,
    );
    this.meetingWordCountReady = currentVersion >= 25 && this.hasColumn('Meetings', 'wordCount');
  }

  /**
   * Store `Meetings.wordCount` and backfill it once.
   *
   * Returns whether the backfill completed; a failure leaves the user_version
   * behind so the next open retries, and this session keeps computing the
   * count from the transcript. A failed migration must not brick an existing
   * database.
   */
  private migrateMeetingWordCount(): boolean {
    try {
      // Older DBs can be missing `transcript` itself; the backfill reads it.
      this.ensureMeetingColumns();
      this.ensureColumn('Meetings', 'wordCount', 'wordCount INTEGER NOT NULL DEFAULT 0');
    } catch {
      return false;
    }
    try {
      this.backfillMeetingWordCounts();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Recompute `Meetings.wordCount` for every meeting.
   *
   * Paged by rowid so the one-off backfill never holds a whole vault of
   * transcripts in memory, and run in one transaction so it does not cost one
   * fsync per meeting.
   */
  private backfillMeetingWordCounts(): void {
    const page = this.stmt(
      'SELECT rowid AS rowid, transcript FROM Meetings WHERE rowid > ? ORDER BY rowid ASC LIMIT 50',
    );
    const update = this.stmt('UPDATE Meetings SET wordCount = ? WHERE rowid = ?');
    this.withTransaction(() => {
      let after = 0;
      for (;;) {
        const rows = page.all(after) as Array<{ rowid: number | bigint; transcript?: string | null }>;
        if (rows.length === 0) return;
        for (const row of rows) {
          update.run(countWords(String(row.transcript ?? '')), row.rowid);
        }
        const last = rows[rows.length - 1];
        if (!last) return;
        after = Number(last.rowid);
      }
    });
  }

  /** The Lens: the questions asked about the screen, and their answers. */
  private createLensSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS FlowLensHistory (
        id TEXT PRIMARY KEY,
        question TEXT NOT NULL,
        answer TEXT NOT NULL DEFAULT '',
        context TEXT NOT NULL DEFAULT '{}',
        createdAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_lens_createdAt ON FlowLensHistory(createdAt DESC);
    `);
  }

  /** The read-only calendar subscription: events parsed from an `.ics` feed. */
  private createCalendarSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS CalendarEvents (
        uid TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        start TEXT NOT NULL,
        end TEXT,
        location TEXT,
        conferenceUrl TEXT,
        organizer TEXT,
        timeZone TEXT,
        source TEXT,
        fetchedAt TEXT,
        prereadTitle TEXT,
        prereadSummary TEXT,
        prereadContent TEXT,
        prereadDispatchedAt TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_calendar_start ON CalendarEvents(start);
    `);
  }

  private createSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS History (
        id TEXT PRIMARY KEY,
        createdAt TEXT NOT NULL,
        asrText TEXT NOT NULL,
        formattedText TEXT NOT NULL,
        editedText TEXT,
        app TEXT,
        url TEXT,
        title TEXT,
        durationMs REAL DEFAULT 0,
        speechDurationMs REAL DEFAULT 0,
        numWords INTEGER DEFAULT 0,
        numWordsCorrected INTEGER DEFAULT 0,
        numDictionaryReplacements INTEGER DEFAULT 0,
        e2eLatencyMs REAL DEFAULT 0,
        status TEXT,
        language TEXT,
        micDevice TEXT,
        trigger TEXT,
        mode TEXT,
        provider TEXT,
        model TEXT,
        context TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_history_createdAt ON History(createdAt DESC);

      CREATE TABLE IF NOT EXISTS Dictionary (
        id TEXT PRIMARY KEY,
        phrase TEXT NOT NULL,
        replacement TEXT,
        isSnippet INTEGER NOT NULL DEFAULT 0,
        isStarred INTEGER NOT NULL DEFAULT 0,
        manualEntry INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'manual',
        observedSource TEXT,
        frequencyUsed INTEGER NOT NULL DEFAULT 0,
        createdAt TEXT NOT NULL,
        modifiedAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_dictionary_phrase ON Dictionary(phrase);
    `);
  }

  private createMeetingSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS Meetings (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        createdAt TEXT NOT NULL,
        endedAt TEXT,
        status TEXT NOT NULL DEFAULT 'idle',
        durationMs INTEGER DEFAULT 0,
        provider TEXT,
        model TEXT,
        audioPath TEXT,
        transcript TEXT NOT NULL DEFAULT '',
        summary TEXT,
        actionItems TEXT,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_meetings_createdAt ON Meetings(createdAt DESC);

      CREATE TABLE IF NOT EXISTS TranscriptSegments (
        id TEXT PRIMARY KEY,
        meetingId TEXT NOT NULL,
        startMs INTEGER NOT NULL DEFAULT 0,
        endMs INTEGER NOT NULL DEFAULT 0,
        text TEXT NOT NULL DEFAULT '',
        isFinal INTEGER NOT NULL DEFAULT 0,
        speaker TEXT,
        language TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_segments_meeting ON TranscriptSegments(meetingId, startMs);
    `);
  }

  /** Add a column via ALTER TABLE when an older DB is missing it. */
  private ensureColumn(table: string, column: string, ddl: string): void {
    const cols = this.tableColumns.get(table) ?? this.readTableColumns(table);
    if (cols.has(column)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    cols.add(column);
  }

  /**
   * The column names of one table.
   *
   * Read once per table per session: migrations are the only DDL, so the old
   * pass of ~40 `PRAGMA table_info` probes on every open becomes a handful.
   * Not memoised as a statement, because the table name is part of the SQL.
   */
  private readTableColumns(table: string): Set<string> {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    const cols = new Set(rows.map((row) => String(row.name ?? '')));
    this.tableColumns.set(table, cols);
    return cols;
  }

  /** Whether a table has a column, without re-reading `PRAGMA table_info`. */
  private hasColumn(table: string, column: string): boolean {
    return this.tableColumns.get(table)?.has(column) ?? this.readTableColumns(table).has(column);
  }

  private ensureHistoryColumns(): void {
    // Only nullable / defaulted columns can be added to a populated table.
    this.ensureColumn('History', 'editedText', 'editedText TEXT');
    this.ensureColumn('History', 'app', 'app TEXT');
    this.ensureColumn('History', 'url', 'url TEXT');
    this.ensureColumn('History', 'title', 'title TEXT');
    this.ensureColumn('History', 'durationMs', 'durationMs REAL DEFAULT 0');
    this.ensureColumn('History', 'speechDurationMs', 'speechDurationMs REAL DEFAULT 0');
    this.ensureColumn('History', 'numWords', 'numWords INTEGER DEFAULT 0');
    this.ensureColumn('History', 'numWordsCorrected', 'numWordsCorrected INTEGER DEFAULT 0');
    this.ensureColumn('History', 'numDictionaryReplacements', 'numDictionaryReplacements INTEGER DEFAULT 0');
    this.ensureColumn('History', 'e2eLatencyMs', 'e2eLatencyMs REAL DEFAULT 0');
    this.ensureColumn('History', 'status', 'status TEXT');
    this.ensureColumn('History', 'language', 'language TEXT');
    this.ensureColumn('History', 'detectedLanguage', 'detectedLanguage TEXT');
    this.ensureColumn('History', 'cancelReason', 'cancelReason TEXT');
    this.ensureColumn('History', 'micDevice', 'micDevice TEXT');
    this.ensureColumn('History', 'trigger', 'trigger TEXT');
    this.ensureColumn('History', 'mode', 'mode TEXT');
    this.ensureColumn('History', 'provider', 'provider TEXT');
    this.ensureColumn('History', 'model', 'model TEXT');
    this.ensureColumn('History', 'context', 'context TEXT');
  }

  private ensureHistoryObservationColumns(): void {
    // Post-paste observation columns (all nullable / defaulted).
    this.ensureColumn('History', 'editedTextUnbounded', 'editedTextUnbounded TEXT');
    this.ensureColumn('History', 'editDistanceToDictated', 'editDistanceToDictated REAL');
    this.ensureColumn('History', 'userEditMetaData', 'userEditMetaData TEXT');
    this.ensureColumn('History', 'contentObservationEndReason', 'contentObservationEndReason TEXT');
    this.ensureColumn('History', 'pasteId', 'pasteId TEXT');
  }

  private ensureMeetingColumns(): void {
    // Only nullable / defaulted columns can be added to a populated table.
    this.ensureColumn('Meetings', 'title', "title TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('Meetings', 'transcript', "transcript TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('Meetings', 'status', "status TEXT NOT NULL DEFAULT 'idle'");
    this.ensureColumn('Meetings', 'error', 'error TEXT');
    this.ensureColumn('Meetings', 'notes', 'notes TEXT');
    this.ensureColumn('Meetings', 'folderId', 'folderId TEXT');
  }

  private createStyleSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS Styles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        isDefault INTEGER NOT NULL DEFAULT 0,
        createdAt TEXT NOT NULL,
        modifiedAt TEXT NOT NULL,
        category TEXT
      );
    `);
  }

  private createTodoFolderSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS Todos (
        id TEXT PRIMARY KEY,
        meetingId TEXT,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        sortOrder REAL NOT NULL DEFAULT 0,
        createdAt TEXT NOT NULL,
        modifiedAt TEXT NOT NULL,
        dueDate TEXT,
        priority TEXT NOT NULL DEFAULT 'normal'
      );
      CREATE INDEX IF NOT EXISTS idx_todos_status ON Todos(status);
      CREATE INDEX IF NOT EXISTS idx_todos_meeting ON Todos(meetingId);

      CREATE TABLE IF NOT EXISTS Folders (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        modifiedAt TEXT NOT NULL
      );
    `);
  }

  /** The columns a task gained after the table was first created. */
  private ensureTodoColumns(): void {
    // Only nullable / defaulted columns can be added to a populated table.
    this.ensureColumn('Todos', 'dueDate', 'dueDate TEXT');
    this.ensureColumn('Todos', 'priority', "priority TEXT NOT NULL DEFAULT 'normal'");
  }

  private createContactScratchpadSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS Contacts (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT '',
        aliases TEXT NOT NULL DEFAULT '[]',
        notes TEXT NOT NULL DEFAULT '',
        createdAt TEXT NOT NULL,
        modifiedAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_contacts_name ON Contacts(name COLLATE NOCASE);
      CREATE TABLE IF NOT EXISTS Scratchpad (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        content TEXT NOT NULL DEFAULT '',
        updatedAt TEXT NOT NULL
      );
    `);
  }

  /**
   * The contacts list is ordered `name COLLATE NOCASE ASC`, so its index has
   * to use the same collation: with SQLite's default BINARY collation the
   * index cannot serve the ordering and every list sorts the whole table.
   */
  private fixContactsNameIndex(): void {
    this.db.exec('DROP INDEX IF EXISTS idx_contacts_name;');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_contacts_name ON Contacts(name COLLATE NOCASE);');
  }

  /**
   * The scratchpad images, stored on their own.
   *
   * The text keeps a marker where an image was, so the document that is saved
   * stays small however many pictures are attached to it.
   */
  private createScratchpadImageSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ScratchpadImages (
        id TEXT PRIMARY KEY,
        dataUrl TEXT NOT NULL
      );
    `);
  }

  private createChatSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ChatThreads (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        createdAt TEXT NOT NULL,
        modifiedAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chatthreads_modifiedAt ON ChatThreads(modifiedAt);
      CREATE TABLE IF NOT EXISTS ChatTurns (
        id TEXT PRIMARY KEY,
        threadId TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        citations TEXT NOT NULL DEFAULT '[]',
        createdAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chatturns_thread ON ChatTurns(threadId, createdAt);
    `);
  }

  private createNoteSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS Notes (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        pinned INTEGER NOT NULL DEFAULT 0,
        createdAt TEXT NOT NULL,
        modifiedAt TEXT NOT NULL,
        folderId TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_notes_modifiedAt ON Notes(modifiedAt DESC);
    `);
  }

  /** The columns a note gained after the table was first created. */
  private ensureNoteColumns(): void {
    // Only nullable / defaulted columns can be added to a populated table.
    this.ensureColumn('Notes', 'folderId', 'folderId TEXT');
  }

  private ensureSegmentColumns(): void {
    this.ensureColumn('TranscriptSegments', 'speaker', 'speaker TEXT');
    this.ensureColumn('TranscriptSegments', 'language', 'language TEXT');
  }

  private ensureDictionaryColumns(): void {
    this.ensureColumn('Dictionary', 'scope', "scope TEXT NOT NULL DEFAULT 'personal'");
    this.ensureColumn('Dictionary', 'scopeId', 'scopeId TEXT');
    this.ensureColumn('Dictionary', 'lastUsed', 'lastUsed TEXT');
    this.ensureColumn('Dictionary', 'rewriteMode', 'rewriteMode TEXT');
    this.ensureColumn('Dictionary', 'rewriteApp', 'rewriteApp TEXT');
    this.ensureColumn('Dictionary', 'rewriteLanguage', 'rewriteLanguage TEXT');
  }

  private createAuditSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS AuditLog (
        id TEXT PRIMARY KEY,
        at TEXT NOT NULL,
        type TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        metadata TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_audit_at ON AuditLog(at DESC);
    `);
  }

  private createAutomationSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS Automations (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        trigger TEXT NOT NULL,
        action TEXT NOT NULL,
        targetId TEXT,
        condition TEXT NOT NULL DEFAULT '',
        template TEXT NOT NULL DEFAULT '',
        createdAt TEXT NOT NULL,
        modifiedAt TEXT NOT NULL
      );
    `);
  }

  // ---- History -----------------------------------------------------------

  insertHistory(rec: HistoryRecord): void {
    this.stmt(
      `INSERT INTO History (
        id, createdAt, asrText, formattedText, editedText, app, url, title,
        durationMs, speechDurationMs, numWords, numWordsCorrected,
        numDictionaryReplacements, e2eLatencyMs, status, language, micDevice,
        trigger, mode, provider, model, context, detectedLanguage, cancelReason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .run(
        rec.id,
        rec.createdAt,
        rec.asrText,
        rec.formattedText,
        rec.editedText,
        rec.app,
        rec.url,
        rec.title,
        rec.durationMs,
        rec.speechDurationMs,
        rec.numWords,
        rec.numWordsCorrected,
        rec.numDictionaryReplacements,
        rec.e2eLatencyMs,
        rec.status,
        rec.language,
        rec.micDevice,
        rec.trigger,
        rec.mode,
        rec.provider,
        rec.model,
        // `captureContext` used to JSON-encode the focused text box here. It
        // was never read back, so it is no longer written; the column stays
        // for rows written before this change. `insertHistory` keeps its
        // signature, so callers (and their settings) are unchanged.
        null,
        rec.detectedLanguage ?? null,
        rec.cancelReason ?? null,
      );
  }

  updateHistoryEditedText(id: string, editedText: string): void {
    this.stmt('UPDATE History SET editedText = ? WHERE id = ?').run(editedText, id);
  }

  /** Persist the outcome of a post-paste observation for one History row. */
  updateHistoryObservation(id: string, patch: HistoryObservationPatch): void {
    const allowed: Array<keyof HistoryObservationPatch> = [
      'editedText', 'editedTextUnbounded', 'editDistanceToDictated', 'numWordsCorrected',
      'userEditMetaData', 'contentObservationEndReason', 'pasteId',
    ];
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    for (const key of allowed) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      const value = patch[key];
      if (value === undefined) continue;
      sets.push(`${key} = ?`);
      vals.push(value as string | number | null);
    }
    if (sets.length === 0) return;
    vals.push(id);
    // The column set is built per patch, so this one is not memoised: the
    // variants are unbounded and a statement cache keyed on them would grow.
    this.db.prepare(`UPDATE History SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }

  getHistory(id: string): HistoryRecord | null {
    const row = this.stmt('SELECT * FROM History WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? rowToHistory(row) : null;
  }

  /**
   * Remove one dictation record.
   *
   * The record is the user's own dictation and nothing else refers to it, so
   * the row and its text go away together.
   */
  deleteHistory(id: string): void {
    this.stmt('DELETE FROM History WHERE id = ?').run(id);
  }

  /**
   * The newest dictations.
   *
   * The projection leaves out `context` (the focused text box + selection,
   * up to tens of kB per row) which nothing renders; see
   * `HISTORY_LIST_COLUMNS`. `rowToHistory` maps the absent column to `null`,
   * so the returned shape is the same.
   */
  listHistory(limit = 100, offset = 0): HistoryRecord[] {
    const rows = this.stmt(`SELECT ${HISTORY_LIST_COLUMNS} FROM History ORDER BY createdAt DESC LIMIT ? OFFSET ?`)
      .all(limit, offset) as Record<string, unknown>[];
    return rows.map(rowToHistory);
  }

  historyStats(): { total: number; totalWords: number; avgWpm: number } {
    // The covering index `idx_history_stats` lets this scan only the two
    // numeric columns instead of every row's text (see ensureIndexes).
    const row = this.stmt('SELECT COUNT(*) as total, COALESCE(SUM(numWords),0) as totalWords, COALESCE(SUM(durationMs),0) as totalMs FROM History')
      .get() as { total: number; totalWords: number; totalMs: number };
    const minutes = row.totalMs / 60000;
    return { total: row.total, totalWords: row.totalWords, avgWpm: minutes > 0 ? Math.round(row.totalWords / minutes) : 0 };
  }

  /**
   * Search the whole history, not the page the renderer happens to hold.
   *
   * The raw ASR text is searched as well as the formatted one: a word that was
   * misheard and later corrected is only findable in the raw text. The
   * projection is the same as `listHistory`, so `context` is not read.
   */
  searchHistory(query: string, limit = 100, offset = 0): HistoryRecord[] {
    const needle = `%${query.trim().replace(/[%_]/g, (c) => `\\${c}`)}%`;
    const rows = this.stmt(
      `SELECT ${HISTORY_LIST_COLUMNS} FROM History
       WHERE formattedText LIKE ? ESCAPE '\\'
          OR asrText LIKE ? ESCAPE '\\'
          OR IFNULL(editedText, '') LIKE ? ESCAPE '\\'
          OR IFNULL(title, '') LIKE ? ESCAPE '\\'
       ORDER BY createdAt DESC LIMIT ? OFFSET ?`,
    )
      .all(needle, needle, needle, needle, limit, offset) as Record<string, unknown>[];
    return rows.map(rowToHistory);
  }

  /**
   * The consecutive days ending today that contain a dictation.
   *
   * Computed over the whole history, not over the page the renderer loaded.
   * The `DISTINCT date(...)` used to scan every row; the range predicate bounds
   * it to the 400 days the loop below can reach, which `idx_history_createdAt`
   * serves as an index range scan.
   */
  historyDayStreak(): number {
    const rows = this.stmt(
      `SELECT DISTINCT date(createdAt, 'localtime') AS day FROM History
       WHERE createdAt >= ? ORDER BY day DESC`,
    )
      .all(localDayStartIso(new Date(Date.now() - 401 * 86_400_000))) as { day: string }[];
    const days = new Set(rows.map((r) => r.day));
    const today = new Date();
    let streak = 0;
    for (let i = 0; i < 400; i++) {
      const d = new Date(today);
      d.setDate(d.getDate() - i);
      if (days.has(d.toDateString())) streak += 1;
      else if (i === 0) continue;
      else break;
    }
    return streak;
  }

  /** Search meetings by title or transcript text. */
  searchMeetings(query: string, limit = 100): Meeting[] {
    const needle = `%${query.trim().replace(/[%_]/g, (c) => `\\${c}`)}%`;
    const rows = this.stmt(
      `SELECT * FROM Meetings
       WHERE title LIKE ? ESCAPE '\\' OR transcript LIKE ? ESCAPE '\\' OR IFNULL(summary, '') LIKE ? ESCAPE '\\'
       ORDER BY createdAt DESC LIMIT ?`,
    )
      .all(needle, needle, needle, limit) as Record<string, unknown>[];
    return rows.map(rowToMeeting);
  }

  // ---- Dictionary --------------------------------------------------------

  listDictionary(): DictionaryEntry[] {
    if (!this.dictionaryCache) {
      const rows = this.stmt('SELECT * FROM Dictionary ORDER BY phrase ASC').all() as Record<string, unknown>[];
      this.dictionaryCache = rows.map(rowToDictionary);
    }
    return this.dictionaryCache.slice();
  }

  upsertDictionary(entry: DictionaryEntry): void {
    // The scope columns are left at their default: whispergod is local-first
    // and single-user, so every entry is the user's own.
    this.stmt(
      `INSERT INTO Dictionary (
         id, phrase, replacement, isSnippet, isStarred, manualEntry, source, observedSource,
         frequencyUsed, lastUsed, rewriteMode, rewriteApp, rewriteLanguage, createdAt, modifiedAt
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         phrase=excluded.phrase, replacement=excluded.replacement, isSnippet=excluded.isSnippet,
         isStarred=excluded.isStarred, manualEntry=excluded.manualEntry, source=excluded.source,
         observedSource=excluded.observedSource, frequencyUsed=excluded.frequencyUsed,
         lastUsed=excluded.lastUsed, rewriteMode=excluded.rewriteMode,
         rewriteApp=excluded.rewriteApp, rewriteLanguage=excluded.rewriteLanguage,
         modifiedAt=excluded.modifiedAt`,
    )
      .run(
        entry.id,
        entry.phrase,
        entry.replacement,
        entry.isSnippet ? 1 : 0,
        entry.isStarred ? 1 : 0,
        entry.manualEntry ? 1 : 0,
        entry.source,
        entry.observedSource ?? null,
        entry.frequencyUsed,
        entry.lastUsed ?? null,
        entry.rewriteMode ?? null,
        entry.rewriteApp ?? null,
        entry.rewriteLanguage ?? null,
        entry.createdAt,
        entry.modifiedAt,
      );
    this.dictionaryCache = null;
  }

  /**
   * Insert auto-learned vocabulary entries inside an IMMEDIATE transaction.
   *
   * Deduplicates by punctuation/whitespace/case-stripped `dictionaryKey`:
   * never overwrites snippets or manual/default entries, bumps usage on
   * repeated sightings of existing learned entries, and promotes app-scoped
   * entries to global when confirmed across multiple apps.
   */
  insertLearnedBatch(entries: DictionaryEntry[]): {
    created: DictionaryEntry[];
    updated: DictionaryEntry[];
  } {
    if (entries.length === 0) return { created: [], updated: [] };
    return this.withTransaction(() => {
      const existing = this.listDictionary();
      const snippets = new Set<string>();
      const byKey = new Map<string, DictionaryEntry>();
      for (const row of existing) {
        const k = dictionaryKey(row.phrase);
        if (!k) continue;
        if (row.isSnippet) snippets.add(k);
        if (!byKey.has(k)) byKey.set(k, row);
      }

      const created: DictionaryEntry[] = [];
      const updated: DictionaryEntry[] = [];

      for (const candidate of entries) {
        const key = dictionaryKey(candidate.phrase);
        if (!key || snippets.has(key)) continue;

        const match = byKey.get(key);
        if (match) {
          if (match.source === 'learned') {
            const nextFreq = match.frequencyUsed + 1;
            const seenFromDifferentApp =
              Boolean(match.rewriteApp && candidate.rewriteApp) &&
              match.rewriteApp!.trim().toLowerCase() !== candidate.rewriteApp!.trim().toLowerCase();
            // Option A: 2nd confirmation from another app promotes an app-scoped
            // collision to global rewrite (cross-language collisions stay scoped).
            const shouldPromoteGlobal =
              match.rewriteMode === 'scoped' &&
              nextFreq >= 2 &&
              ((Boolean(match.rewriteApp) && seenFromDifferentApp) || candidate.rewriteMode === 'global');

            const bumped: DictionaryEntry = {
              ...match,
              observedSource: candidate.observedSource || match.observedSource,
              frequencyUsed: nextFreq,
              lastUsed: candidate.lastUsed ?? candidate.modifiedAt,
              rewriteMode: shouldPromoteGlobal ? 'global' : match.rewriteMode,
              rewriteApp: shouldPromoteGlobal ? null : match.rewriteApp,
              rewriteLanguage: shouldPromoteGlobal ? null : match.rewriteLanguage,
              modifiedAt: candidate.modifiedAt,
            };
            this.upsertDictionary(bumped);
            byKey.set(key, bumped);
            updated.push(bumped);
          }
          continue;
        }

        const inserted: DictionaryEntry = {
          ...candidate,
          frequencyUsed: Math.max(1, candidate.frequencyUsed),
          lastUsed: candidate.lastUsed ?? candidate.createdAt,
        };
        this.upsertDictionary(inserted);
        byKey.set(key, inserted);
        created.push(inserted);
      }

      return { created, updated };
    }, true);
  }

  /** Increment `frequencyUsed` and stamp `lastUsed` on active dictionary hits. */
  bumpDictionaryUsage(ids: ReadonlyArray<string>, usedAt: string): number {
    if (ids.length === 0) return 0;
    const stmt = this.stmt('UPDATE Dictionary SET frequencyUsed = frequencyUsed + 1, lastUsed = ? WHERE id = ?');
    return this.withTransaction(() => {
      let changed = 0;
      for (const id of ids) {
        const res = stmt.run(usedAt, id);
        if (Number(res.changes) > 0) changed += 1;
      }
      if (changed > 0) this.dictionaryCache = null;
      return changed;
    }, true);
  }

  /**
   * Content-addressed undo for an auto-learned batch: only removes rows that are
   * still untouched (not starred, not edited, not converted to a manual/snippet
   * entry, and unchanged `modifiedAt`).
   */
  deleteLearnedIfUntouched(
    records: ReadonlyArray<{ id: string; modifiedAt: string }>,
    expectedEpoch?: number,
  ): number {
    if (records.length === 0) return 0;
    if (expectedEpoch !== undefined && expectedEpoch !== this.storeEpoch) return 0;
    const stmt = this.stmt(
      `DELETE FROM Dictionary
       WHERE id = ?
         AND manualEntry = 0
         AND isStarred = 0
         AND isSnippet = 0
         AND replacement IS NULL
         AND source = 'learned'
         AND modifiedAt = ?`,
    );
    return this.withTransaction(() => {
      let deleted = 0;
      for (const rec of records) {
        const res = stmt.run(rec.id, rec.modifiedAt);
        deleted += Number(res.changes);
      }
      if (deleted > 0) this.dictionaryCache = null;
      return deleted;
    }, true);
  }

  deleteDictionary(id: string): void {
    this.stmt('DELETE FROM Dictionary WHERE id = ?').run(id);
    this.dictionaryCache = null;
  }

  // ---- Meetings ----------------------------------------------------------

  insertMeeting(m: Meeting): void {
    // The SQL has exactly two shapes — with the stored word count, or without
    // it when the backfill never completed and the column may be absent — so
    // the statement cache stays bounded.
    if (this.meetingWordCountReady) {
      this.stmt(
        `INSERT INTO Meetings (id, title, createdAt, endedAt, status, durationMs, provider, model, audioPath, transcript, summary, actionItems, error, wordCount)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .run(
          m.id, m.title, m.createdAt, m.endedAt, m.status, m.durationMs, m.provider, m.model,
          m.audioPath, m.transcript, m.summary, m.actionItems, m.error, countWords(m.transcript),
        );
      return;
    }
    this.stmt(
      `INSERT INTO Meetings (id, title, createdAt, endedAt, status, durationMs, provider, model, audioPath, transcript, summary, actionItems, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .run(m.id, m.title, m.createdAt, m.endedAt, m.status, m.durationMs, m.provider, m.model, m.audioPath, m.transcript, m.summary, m.actionItems, m.error);
  }

  updateMeeting(id: string, patch: Partial<Meeting>): void {
    const allowed: (keyof Meeting)[] = [
      'title', 'endedAt', 'status', 'durationMs', 'provider', 'model', 'audioPath', 'transcript', 'summary', 'actionItems', 'notes', 'folderId', 'error',
    ];
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    for (const key of allowed) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      const value = (patch as Record<string, unknown>)[key];
      if (value === undefined) continue;
      if (key === 'status' && !MEETING_STATUSES.has(value as MeetingStatus)) continue;
      sets.push(`${key} = ?`);
      vals.push(value as string | number | null);
    }
    if (sets.length === 0) return;
    // A replaced transcript changes the stored count. The column and its value
    // must be written together or the meeting list would show a stale number.
    if (this.meetingWordCountReady && typeof patch.transcript === 'string') {
      sets.push('wordCount = ?');
      vals.push(countWords(patch.transcript));
    }
    vals.push(id);
    // Patch-shaped SQL, not memoised (see updateHistoryObservation).
    this.db.prepare(`UPDATE Meetings SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }

  getMeeting(id: string): Meeting | null {
    const row = this.stmt('SELECT * FROM Meetings WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? rowToMeeting(row) : null;
  }

  /**
   * Give a detected speaker a name.
   *
   * The name is stored on the meeting and applied to the segments that are
   * already labelled, so a rename fixes the whole transcript, not just what
   * comes after it.
   */
  renameMeetingSpeaker(meetingId: string, label: string, name: string): void {
    const row = this.stmt('SELECT speakerMap FROM Meetings WHERE id = ?').get(meetingId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return;
    const map = parseSpeakerMap(row.speakerMap);
    const trimmed = name.trim();
    if (trimmed === '') delete map[label];
    else map[label] = trimmed;
    // Two rows change together: the meeting's speaker map and the segments
    // already labelled. One commit instead of two.
    this.withTransaction(() => {
      this.stmt('UPDATE Meetings SET speakerMap = ? WHERE id = ?')
        .run(JSON.stringify(map), meetingId);
      const applied = trimmed === '' ? label : trimmed;
      this.stmt('UPDATE TranscriptSegments SET speaker = ? WHERE meetingId = ? AND speaker = ?')
        .run(applied, meetingId, label);
    });
  }

  /** The names the user gave the detected speakers of a meeting. */
  meetingSpeakerMap(meetingId: string): Record<string, string> {
    const row = this.stmt('SELECT speakerMap FROM Meetings WHERE id = ?').get(meetingId) as
      | Record<string, unknown>
      | undefined;
    return row ? parseSpeakerMap(row.speakerMap) : {};
  }

  // ---- Screen Lens -----------------------------------------------------------

  /** Record a question the user asked the Lens, and the answer. */
  insertLensEntry(entry: LensEntry): void {
    this.stmt(
      'INSERT INTO FlowLensHistory (id, question, answer, context, createdAt) VALUES (?, ?, ?, ?, ?)',
    )
      .run(
        entry.id,
        entry.question,
        entry.answer,
        JSON.stringify(entry.context),
        entry.createdAt,
      );
  }

  /** The Lens exchanges, newest first. */
  listLensEntries(limit = 50): LensEntry[] {
    const rows = this.stmt('SELECT * FROM FlowLensHistory ORDER BY createdAt DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row.id),
      question: String(row.question ?? ''),
      answer: String(row.answer ?? ''),
      createdAt: String(row.createdAt),
      context: parseLensContext(row.context),
    }));
  }

  listMeetings(limit = 100): Meeting[] {
    const rows = this.stmt('SELECT * FROM Meetings ORDER BY createdAt DESC LIMIT ?').all(limit) as Record<string, unknown>[];
    return rows.map(rowToMeeting);
  }

  /**
   * A page of full meeting rows, newest first.
   *
   * The Hub list uses `listMeetingSummaries` (no transcripts); this exists for
   * the streamed data export, which needs each meeting's transcript but must not
   * hold every transcript in memory at once. `listMeetings()` has no offset, so
   * the export used to materialise the whole table.
   */
  listMeetingsPaged(limit = 100, offset = 0): Meeting[] {
    const rows = this.stmt('SELECT * FROM Meetings ORDER BY createdAt DESC LIMIT ? OFFSET ?').all(limit, offset) as Record<string, unknown>[];
    return rows.map(rowToMeeting);
  }

  /**
   * The meetings the Hub lists, without reading a single transcript.
   *
   * The list only needs the id/title/dates/status/duration/word count/summary
   * presence. `listMeetings()` reads every transcript (the largest column in
   * the database) so the caller can count its words and drop it; this projects
   * the stored count instead. It is the count `countWords(transcript)` would
   * produce for the same row, so the number the Hub shows is unchanged.
   *
   * Falls back to counting the transcript when the word-count backfill did not
   * complete (see `migrateMeetingWordCount`), so the number is never wrong.
   */
  listMeetingSummaries(limit = 100): MeetingListItem[] {
    const rows = (this.meetingWordCountReady
      ? this.stmt(`SELECT ${MEETING_SUMMARY_COLUMNS} FROM Meetings ${MEETING_SUMMARY_ORDER}`)
      : this.stmt(`SELECT ${MEETING_SUMMARY_FALLBACK_COLUMNS} FROM Meetings ${MEETING_SUMMARY_ORDER}`)
    ).all(limit) as Record<string, unknown>[];
    return rows.map((row) => rowToMeetingListItem(row, this.meetingWordCountReady));
  }

  /**
   * `searchMeetings()` in the list shape.
   *
   * The match runs against the transcript on the SQL side (as before), but the
   * transcript is never materialized as a JS string: the row keeps the stored
   * word count instead.
   */
  searchMeetingSummaries(query: string, limit = 100): MeetingListItem[] {
    const needle = `%${query.trim().replace(/[%_]/g, (c) => `\\${c}`)}%`;
    const where = `WHERE title LIKE ? ESCAPE '\\' OR transcript LIKE ? ESCAPE '\\' OR IFNULL(summary, '') LIKE ? ESCAPE '\\'`;
    const rows = (this.meetingWordCountReady
      ? this.stmt(`SELECT ${MEETING_SUMMARY_COLUMNS} FROM Meetings ${where} ${MEETING_SUMMARY_ORDER}`)
      : this.stmt(`SELECT ${MEETING_SUMMARY_FALLBACK_COLUMNS} FROM Meetings ${where} ${MEETING_SUMMARY_ORDER}`)
    ).all(needle, needle, needle, limit) as Record<string, unknown>[];
    return rows.map((row) => rowToMeetingListItem(row, this.meetingWordCountReady));
  }

  /**
   * Reconcile the meetings a crash left mid-flight.
   *
   * A meeting that was recording when the app died can never be resumed: the
   * capture is gone. Leaving the row at `recording` kept its Delete button
   * disabled forever ("Stop the meeting before deleting it") with no way to
   * stop it, and a `finalizing` row was deletable even though the finalize
   * pass would throw. Both become `error`, which says what happened and can
   * be deleted.
   */
  reconcileStaleMeetings(): number {
    const rows = this.stmt("SELECT id FROM Meetings WHERE status = 'recording' OR status = 'finalizing'")
      .all() as Array<{ id: string }>;
    // One transaction for the whole repair: it is a startup pass and each
    // updateMeeting would otherwise be its own commit.
    this.withTransaction(() => {
      for (const row of rows) {
        this.updateMeeting(row.id, {
          status: 'error',
          error: 'The app closed while this meeting was recording.',
        });
      }
    });
    return rows.length;
  }

  // ---- Calendar (read-only ICS subscription) --------------------------------

  /**
   * Store an event from the feed. The preread columns are left alone, so a
   * refresh does not discard a brief that was already produced.
   */
  upsertCalendarEvent(event: CalendarEvent & { source?: string | null; fetchedAt?: string | null }): void {
    this.stmt(
      `INSERT INTO CalendarEvents (uid, title, start, end, location, conferenceUrl, organizer, timeZone, source, fetchedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(uid) DO UPDATE SET
         title=excluded.title, start=excluded.start, end=excluded.end,
         location=excluded.location, conferenceUrl=excluded.conferenceUrl,
         organizer=excluded.organizer, timeZone=excluded.timeZone,
         source=excluded.source, fetchedAt=excluded.fetchedAt`,
    )
      .run(
        event.uid,
        event.title,
        event.start,
        event.end ?? null,
        event.location ?? null,
        event.conferenceUrl ?? null,
        event.organizer ?? null,
        event.timeZone ?? null,
        event.source ?? null,
        event.fetchedAt ?? null,
      );
  }

  /**
   * Calendar events, soonest first.
   *
   * The pre-read columns are not part of this projection: each one can carry a
   * couple of kB of LLM-written brief that `rowToCalendarEvent` drops anyway,
   * and both long-lived renderers poll this list every minute.
   */
  listCalendarEvents(limit = 200): CalendarEvent[] {
    const rows = this.stmt(
      `SELECT uid, title, start, end, location, conferenceUrl, organizer, timeZone
       FROM CalendarEvents ORDER BY start ASC LIMIT ?`,
    )
      .all(limit) as Record<string, unknown>[];
    return rows.map(rowToCalendarEvent);
  }

  /** The pre-read already produced for an event, if any. */
  calendarPreread(uid: string): CalendarPreread | null {
    const row = this.stmt(
      `SELECT prereadTitle, prereadSummary, prereadContent, prereadDispatchedAt
       FROM CalendarEvents WHERE uid = ?`,
    )
      .get(uid) as Record<string, unknown> | undefined;
    if (!row) return null;
    const title = (row.prereadTitle as string | null) ?? null;
    const summary = (row.prereadSummary as string | null) ?? null;
    const content = (row.prereadContent as string | null) ?? null;
    if (!title && !summary && !content) return null;
    return {
      title: title ?? '',
      summary: summary ?? '',
      content: content ?? '',
      dispatchedAt: (row.prereadDispatchedAt as string | null) ?? null,
    };
  }

  /**
   * Which events already have a pre-read, and when it was produced.
   *
   * The bodies are the expensive part of the row, and a caller that only needs
   * to know "is this event done, and when" (the calendar poll, the pre-read
   * dispatcher) must not read them.
   */
  calendarPrereadMeta(): Array<{ uid: string; dispatchedAt: string | null }> {
    const rows = this.stmt(
      `SELECT uid, prereadDispatchedAt AS dispatchedAt FROM CalendarEvents
       WHERE prereadTitle IS NOT NULL OR prereadSummary IS NOT NULL OR prereadContent IS NOT NULL
       ORDER BY start ASC`,
    )
      .all() as Array<{ uid?: string; dispatchedAt?: string | null }>;
    return rows.map((row) => ({
      uid: String(row.uid ?? ''),
      dispatchedAt: (row.dispatchedAt as string | null) ?? null,
    }));
  }

  /** Record the pre-read produced for an event. */
  setCalendarPreread(uid: string, preread: CalendarPreread): void {
    this.stmt(
      'UPDATE CalendarEvents SET prereadTitle = ?, prereadSummary = ?, prereadContent = ?, prereadDispatchedAt = ? WHERE uid = ?',
    )
      .run(preread.title, preread.summary, preread.content, preread.dispatchedAt, uid);
  }

  /** Remove every event from the feed that is no longer in it. */
  pruneCalendarEvents(keepUids: readonly string[]): void {
    if (keepUids.length === 0) {
      this.db.exec('DELETE FROM CalendarEvents');
      return;
    }
    const placeholders = keepUids.map(() => '?').join(',');
    // The placeholder list is data-dependent, so this one is not memoised.
    this.db
      .prepare(`DELETE FROM CalendarEvents WHERE uid NOT IN (${placeholders})`)
      .run(...keepUids);
  }

  deleteMeeting(id: string): void {
    this.withTransaction(() => {
      this.stmt('DELETE FROM TranscriptSegments WHERE meetingId = ?').run(id);
      // Auto-extracted action items point at the meeting; clear them too so no
      // orphaned Todos survive (deleteFolder/deleteChatThread cascade as well).
      this.stmt('DELETE FROM Todos WHERE meetingId = ?').run(id);
      this.stmt('DELETE FROM Meetings WHERE id = ?').run(id);
    });
  }

  insertSegment(s: MeetingSegment): void {
    this.stmt(
      'INSERT INTO TranscriptSegments (id, meetingId, startMs, endMs, text, isFinal, speaker, language) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
      .run(s.id, s.meetingId, s.startMs, s.endMs, s.text, s.isFinal ? 1 : 0, s.speaker, s.language);
  }

  /**
   * Update a segment in place.
   *
   * A segment is inserted before the recognition of its window is finished
   * (so the window shows as pending) and is then updated with the text and
   * flipped to final when the provider answers.
   */
  updateSegment(id: string, patch: { text?: string; isFinal?: boolean; speaker?: string | null }): void {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    if (patch.text !== undefined) {
      sets.push('text = ?');
      values.push(patch.text);
    }
    if (patch.isFinal !== undefined) {
      sets.push('isFinal = ?');
      values.push(patch.isFinal ? 1 : 0);
    }
    if (patch.speaker !== undefined) {
      sets.push('speaker = ?');
      values.push(patch.speaker);
    }
    if (sets.length === 0) return;
    values.push(id);
    // Patch-shaped SQL, not memoised (see updateHistoryObservation).
    this.db.prepare(`UPDATE TranscriptSegments SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  }

  /** Remove a segment (a pending one that never produced any text). */
  deleteSegment(id: string): void {
    this.stmt('DELETE FROM TranscriptSegments WHERE id = ?').run(id);
  }

  /**
   * The live transcript of one meeting, oldest first.
   *
   * `limit` lets a caller that only displays a bounded window (the MCP bridge's
   * `get_meeting`) stop the read in SQLite instead of loading every segment and
   * throwing the tail away after the query.
   */
  listSegments(meetingId: string, limit?: number): MeetingSegment[] {
    const rows = (limit != null
      ? this.stmt('SELECT * FROM TranscriptSegments WHERE meetingId = ? ORDER BY startMs ASC LIMIT ?').all(meetingId, limit)
      : this.stmt('SELECT * FROM TranscriptSegments WHERE meetingId = ? ORDER BY startMs ASC').all(meetingId)) as Record<string, unknown>[];
    return rows.map(rowToSegment);
  }

  // ---- Styles (My Voice) -------------------------------------------------

  listStyles(): Style[] {
    if (!this.stylesCache) {
      const rows = this.stmt('SELECT * FROM Styles ORDER BY name ASC').all() as Record<string, unknown>[];
      this.stylesCache = rows.map(rowToStyle);
    }
    return this.stylesCache.slice();
  }

  getStyle(id: string): Style | null {
    const row = this.stmt('SELECT * FROM Styles WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? rowToStyle(row) : null;
  }

  upsertStyle(s: Style): void {
    this.withTransaction(() => {
      // Only one style may be the default.
      if (s.isDefault) this.stmt('UPDATE Styles SET isDefault = 0').run();
      this.stmt(
        `INSERT INTO Styles (id, name, prompt, isDefault, createdAt, modifiedAt, category)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name, prompt = excluded.prompt, isDefault = excluded.isDefault,
           modifiedAt = excluded.modifiedAt, category = excluded.category`,
      )
        .run(s.id, s.name, s.prompt, s.isDefault ? 1 : 0, s.createdAt, s.modifiedAt, s.category ?? null);
    });
    this.stylesCache = null;
  }

  deleteStyle(id: string): void {
    this.stmt('DELETE FROM Styles WHERE id = ?').run(id);
    this.stylesCache = null;
  }

  // ---- Todos -------------------------------------------------------------

  listTodos(): Todo[] {
    const rows = this.stmt(
      `SELECT * FROM Todos
       ORDER BY (status = 'done') ASC,
                CASE priority WHEN 'high' THEN 3 WHEN 'normal' THEN 2 WHEN 'low' THEN 1 ELSE 0 END DESC,
                sortOrder ASC, createdAt ASC`,
    )
      .all() as Record<string, unknown>[];
    return rows.map(rowToTodo);
  }

  listTodosForMeeting(meetingId: string): Todo[] {
    const rows = this.stmt('SELECT * FROM Todos WHERE meetingId = ? ORDER BY sortOrder ASC, createdAt ASC')
      .all(meetingId) as Record<string, unknown>[];
    return rows.map(rowToTodo);
  }

  upsertTodo(t: Todo): void {
    this.stmt(
      `INSERT INTO Todos (id, meetingId, title, status, sortOrder, dueDate, priority, createdAt, modifiedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         meetingId = excluded.meetingId, title = excluded.title, status = excluded.status,
         sortOrder = excluded.sortOrder, dueDate = excluded.dueDate, priority = excluded.priority,
         modifiedAt = excluded.modifiedAt`,
    )
      .run(
        t.id,
        t.meetingId,
        t.title,
        t.status,
        t.sortOrder,
        t.dueDate ?? null,
        t.priority ?? 'normal',
        t.createdAt,
        t.modifiedAt,
      );
  }

  deleteTodo(id: string): void {
    this.stmt('DELETE FROM Todos WHERE id = ?').run(id);
  }

  // ---- Folders -----------------------------------------------------------

  listFolders(): Folder[] {
    const rows = this.stmt('SELECT * FROM Folders ORDER BY name ASC').all() as Record<string, unknown>[];
    return rows.map(rowToFolder);
  }

  upsertFolder(f: Folder): void {
    this.stmt(
      `INSERT INTO Folders (id, name, createdAt, modifiedAt) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, modifiedAt = excluded.modifiedAt`,
    )
      .run(f.id, f.name, f.createdAt, f.modifiedAt);
  }

  deleteFolder(id: string): void {
    this.withTransaction(() => {
      this.stmt('UPDATE Meetings SET folderId = NULL WHERE folderId = ?').run(id);
      // Notes are filed in folders too, so they must not be left pointing at a
      // folder that is about to disappear.
      this.stmt('UPDATE Notes SET folderId = NULL WHERE folderId = ?').run(id);
      this.stmt('DELETE FROM Folders WHERE id = ?').run(id);
    });
  }

  // ---- Notes -------------------------------------------------------------

  listNotes(limit = 500, offset = 0, folderId?: string | null): Note[] {
    // The note bodies are large, so the vault is a page rather than the whole
    // thing: meetings, audit and history all cap, notes was the outlier.
    const order = 'ORDER BY pinned DESC, modifiedAt DESC LIMIT ? OFFSET ?';
    let rows: Record<string, unknown>[];
    if (folderId === undefined) {
      rows = this.stmt(`SELECT * FROM Notes ${order}`).all(limit, offset) as Record<string, unknown>[];
    } else if (folderId === null) {
      rows = this.stmt(`SELECT * FROM Notes WHERE folderId IS NULL ${order}`).all(limit, offset) as Record<
        string,
        unknown
      >[];
    } else {
      rows = this.stmt(`SELECT * FROM Notes WHERE folderId = ? ${order}`).all(folderId, limit, offset) as Record<
        string,
        unknown
      >[];
    }
    return rows.map(rowToNote);
  }

  /** The total number of notes, so the page can say how many there are. */
  noteCount(): number {
    const row = this.stmt('SELECT COUNT(*) AS n FROM Notes').get() as { n?: number } | undefined;
    return row?.n ?? 0;
  }

  /**
   * The notes list, without the bodies.
   *
   * The page renders a one-line preview per note, and only the note that is
   * open needs its markdown (`getNote`). Reading the whole vault's bodies per
   * open — and again on every autosave — moved megabytes through IPC for text
   * that was immediately reduced to a preview.
   *
   * `preview` is the first 200 characters of the body (`substr` counts
   * characters, not bytes), so it is a real excerpt of the content, never
   * synthesized text. Callers that want today's exact one-line preview can
   * pass it through `notePreview()` from `@whispergod/core`.
   *
   * The folder variants are a fixed set of three SQL shapes, so the statement
   * cache stays bounded.
   */
  listNotePreviews(limit = 500, offset = 0, folderId?: string | null): NotePreview[] {
    const columns = 'id, title, pinned, folderId, createdAt, modifiedAt, substr(content, 1, 200) AS preview';
    const order = 'ORDER BY pinned DESC, modifiedAt DESC LIMIT ? OFFSET ?';
    let rows: Record<string, unknown>[];
    if (folderId === undefined) {
      rows = this.stmt(`SELECT ${columns} FROM Notes ${order}`).all(limit, offset) as Record<string, unknown>[];
    } else if (folderId === null) {
      rows = this.stmt(`SELECT ${columns} FROM Notes WHERE folderId IS NULL ${order}`)
        .all(limit, offset) as Record<string, unknown>[];
    } else {
      rows = this.stmt(`SELECT ${columns} FROM Notes WHERE folderId = ? ${order}`)
        .all(folderId, limit, offset) as Record<string, unknown>[];
    }
    return rows.map(rowToNotePreview);
  }

  /** Search the notes, including their bodies. */
  searchNotes(query: string, limit = 500, offset = 0, folderId?: string | null): Note[] {
    const needle = `%${query.trim().replace(/[%_]/g, (c) => `\\${c}`)}%`;
    const baseWhere = "(title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\')";
    const order = 'ORDER BY pinned DESC, modifiedAt DESC LIMIT ? OFFSET ?';
    let rows: Record<string, unknown>[];
    if (folderId === undefined) {
      rows = this.stmt(`SELECT * FROM Notes WHERE ${baseWhere} ${order}`).all(needle, needle, limit, offset) as Record<
        string,
        unknown
      >[];
    } else if (folderId === null) {
      rows = this.stmt(`SELECT * FROM Notes WHERE ${baseWhere} AND folderId IS NULL ${order}`).all(
        needle,
        needle,
        limit,
        offset,
      ) as Record<string, unknown>[];
    } else {
      rows = this.stmt(`SELECT * FROM Notes WHERE ${baseWhere} AND folderId = ? ${order}`).all(
        needle,
        needle,
        folderId,
        limit,
        offset,
      ) as Record<string, unknown>[];
    }
    return rows.map(rowToNote);
  }

  getNote(id: string): Note | null {
    const row = this.stmt('SELECT * FROM Notes WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? rowToNote(row) : null;
  }

  upsertNote(n: Note): void {
    this.stmt(
      `INSERT INTO Notes (id, title, content, pinned, folderId, createdAt, modifiedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         title = excluded.title, content = excluded.content, pinned = excluded.pinned,
         folderId = excluded.folderId, modifiedAt = excluded.modifiedAt`,
    )
      .run(n.id, n.title, n.content, n.pinned ? 1 : 0, n.folderId ?? null, n.createdAt, n.modifiedAt);
  }

  deleteNote(id: string): void {
    this.stmt('DELETE FROM Notes WHERE id = ?').run(id);
  }

  // ---- Insights ----------------------------------------------------------

  insights(): Insights {
    const totals = this.stmt('SELECT COUNT(*) AS c, COALESCE(SUM(numWords), 0) AS w, COALESCE(SUM(durationMs), 0) AS ms FROM History')
      .get() as { c: number; w: number; ms: number };
    // The predicates below used `date(createdAt, 'localtime')`, which cannot
    // use `idx_history_createdAt` and made each of these a full table scan with
    // a per-row function call — paid again after every dictation. The same
    // local-calendar windows are computed here as half-open ISO ranges, so the
    // index serves them. `createdAt` is always stored as `toISOString()`.
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
    const tomorrowStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).toISOString();
    // `date('now','localtime','weekday 1','-7 days')`: the Monday the current
    // week starts on (or the previous one when today is a Monday).
    const daysToMonday = (1 - now.getDay() + 7) % 7;
    const weekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysToMonday - 7).toISOString();
    const today = this.stmt('SELECT COALESCE(SUM(numWords), 0) AS w FROM History WHERE createdAt >= ? AND createdAt < ?')
      .get(todayStart, tomorrowStart) as { w: number };
    const week = this.stmt('SELECT COALESCE(SUM(numWords), 0) AS w FROM History WHERE createdAt >= ?')
      .get(weekStart) as { w: number };
    const apps = this.stmt(
      'SELECT app, COALESCE(SUM(numWords), 0) AS words, COUNT(*) AS count FROM History GROUP BY app ORDER BY words DESC LIMIT 10',
    )
      .all() as { app: string | null; words: number; count: number }[];
    const daily = this.stmt(
      `SELECT date(createdAt, 'localtime') AS day, COALESCE(SUM(numWords), 0) AS words
       FROM History WHERE createdAt >= ? GROUP BY day ORDER BY day ASC`,
    )
      .all(localDayAgoIso(29)) as { day: string; words: number }[];
    // 60 weeks back is the furthest `computeStreaks` looks, so older days can
    // never affect the answer.
    const activeDays = (
      this.stmt("SELECT DISTINCT date(createdAt, 'localtime') AS day FROM History WHERE createdAt >= ?")
        .all(localDayAgoIso(421)) as { day: string }[]
    ).map((r) => String(r.day));

    const totalMs = Number(totals.ms);
    const minutes = totalMs / 60_000;
    const todayLocal = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
    const { dayStreak, weekStreak } = computeStreaks(activeDays, todayLocal);

    return {
      total: Number(totals.c),
      totalWords: Number(totals.w),
      totalMs,
      avgWpm: minutes > 0 ? Math.round(Number(totals.w) / minutes) : 0,
      wordsToday: Number(today.w),
      wordsThisWeek: Number(week.w),
      dayStreak,
      weekStreak,
      apps: apps.map((r) => ({ app: r.app ?? 'unknown', words: Number(r.words), count: Number(r.count) })),
      daily: daily.map((r) => ({ day: String(r.day), words: Number(r.words) })),
    };
  }

  // ---- Chat --------------------------------------------------------------

  listChatThreads(): ChatThread[] {
    const rows = this.stmt('SELECT * FROM ChatThreads ORDER BY modifiedAt DESC')
      .all() as Record<string, unknown>[];
    return rows.map(rowToChatThread);
  }

  getChatThread(id: string): ChatThread | null {
    const row = this.stmt('SELECT * FROM ChatThreads WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToChatThread(row) : null;
  }

  upsertChatThread(t: ChatThread): void {
    this.stmt(
      `INSERT INTO ChatThreads (id, title, createdAt, modifiedAt)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET title = excluded.title, modifiedAt = excluded.modifiedAt`,
    )
      .run(t.id, deriveChatTitle(t.title), t.createdAt, t.modifiedAt);
  }

  /**
   * Give a thread the title the user chose.
   *
   * The title is stored as typed: a rename is a name the user picked, not a
   * derived preview, so it is not shortened. `modifiedAt` is left alone, so
   * the sidebar order keeps following the conversation and not the title.
   */
  renameChatThread(id: string, title: string): void {
    const result = this.stmt('UPDATE ChatThreads SET title = ? WHERE id = ?').run(title.trim(), id);
    if (result.changes === 0) throw new Error(`Chat thread not found: ${id}`);
  }

  deleteChatThread(id: string): void {
    this.withTransaction(() => {
      this.stmt('DELETE FROM ChatTurns WHERE threadId = ?').run(id);
      this.stmt('DELETE FROM ChatThreads WHERE id = ?').run(id);
    });
  }

  /**
   * The newest turns with only the columns a prompt replay reads.
   *
   * `listChatTurns` selects `*` and parses each turn's citations JSON; the
   * replay builder uses `role` and `content` only (it strips citation markers
   * anyway). A thread with 25 recent assistant answers carries ~120 kB of
   * citation JSON per question; this projection does not read it. Returned in
   * chronological order like `listChatTurns`.
   */
  listChatPromptTurns(threadId: string, limit = 20): ChatTurn[] {
    const rows = this.stmt(
      'SELECT id, threadId, role, content, createdAt FROM ChatTurns WHERE threadId = ? ORDER BY createdAt DESC, rowid DESC LIMIT ?',
    ).all(threadId, limit) as Record<string, unknown>[];
    return rows.reverse().map((r) => ({
      id: String(r.id),
      threadId: String(r.threadId),
      role: r.role === 'assistant' ? 'assistant' : 'user',
      content: String(r.content ?? ''),
      citations: [],
      createdAt: String(r.createdAt),
    }));
  }

  listChatTurns(threadId: string, limit?: number): ChatTurn[] {
    // The chat only ever shows the last few turns, so loading every turn of a
    // long thread only makes the query slower.
    const bounded = typeof limit === 'number' && limit > 0;
    const rows = this.stmt(
      bounded
        ? 'SELECT * FROM ChatTurns WHERE threadId = ? ORDER BY createdAt DESC, rowid DESC LIMIT ?'
        : 'SELECT * FROM ChatTurns WHERE threadId = ? ORDER BY createdAt ASC, rowid ASC',
    )
      .all(...(bounded ? [threadId, limit] : [threadId])) as Record<string, unknown>[];
    const turns = rows.map(rowToChatTurn);
    return bounded ? turns.reverse() : turns;
  }

  addChatTurn(turn: ChatTurn): void {
    this.stmt('INSERT INTO ChatTurns (id, threadId, role, content, citations, createdAt) VALUES (?, ?, ?, ?, ?, ?)')
      .run(turn.id, turn.threadId, turn.role, turn.content, JSON.stringify(turn.citations), turn.createdAt);
  }

  /**
   * Build the searchable corpus from meetings and notes.
   *
   * The index re-tokenizes the whole corpus whenever it changes, and only the
   * head of a document fits a prompt anyway, so each document's text is capped
   * (`CHAT_DOC_CHARS`) and the corpus stops once it reaches its total budget
   * (`CHAT_CORPUS_CHARS`). Newest first, so the budget is spent on what the
   * user is most likely to ask about. Snippets are taken from the text that was
   * indexed, so a citation is always a real substring of the document.
   *
   * The SQL projects a truncated transcript/body: a long meeting is never read
   * as a whole multi-hundred-kB string just to keep 20 kB of it.
   */
  chatCorpus(): SearchDoc[] {
    const docs: SearchDoc[] = [];
    let used = 0;
    const meetings = this.stmt(
      `SELECT id, title, summary, notes, substr(transcript, 1, ?) AS transcript
       FROM Meetings ORDER BY createdAt DESC LIMIT ?`,
    )
      .all(CHAT_DOC_CHARS, CHAT_CORPUS_MEETINGS) as Array<{
      id?: string;
      title?: string | null;
      summary?: string | null;
      notes?: string | null;
      transcript?: string | null;
    }>;
    for (const m of meetings) {
      if (used >= CHAT_CORPUS_CHARS) break;
      const text = [m.summary ?? '', String(m.transcript ?? ''), m.notes ?? '']
        .filter((part) => part && part.trim())
        .join('\n\n');
      if (!text.trim()) continue;
      const capped = capCorpusText(text, CHAT_CORPUS_CHARS - used);
      if (!capped) continue;
      docs.push({ id: String(m.id ?? ''), kind: 'meeting', title: String(m.title || 'Untitled meeting'), text: capped });
      used += capped.length;
    }
    const notes = this.stmt(
      `SELECT id, title, substr(content, 1, ?) AS content FROM Notes
       ORDER BY pinned DESC, modifiedAt DESC LIMIT ?`,
    )
      .all(CHAT_DOC_CHARS, CHAT_CORPUS_NOTES) as Array<{
      id?: string;
      title?: string | null;
      content?: string | null;
    }>;
    for (const n of notes) {
      if (used >= CHAT_CORPUS_CHARS) break;
      const title = String(n.title ?? '');
      const content = String(n.content ?? '');
      if (!content.trim() && !title.trim()) continue;
      const capped = capCorpusText(content, CHAT_CORPUS_CHARS - used);
      if (!capped) continue;
      docs.push({ id: String(n.id ?? ''), kind: 'note', title: title || 'Untitled note', text: capped });
      used += capped.length;
    }
    return docs;
  }

  /**
   * A cheap fingerprint of the chat corpus.
   *
   * The corpus is every transcript and every note, so rebuilding it (and
   * re-tokenizing it) for every question made each question cost the whole
   * corpus. The fingerprint says whether the corpus changed, without reading
   * it.
   *
   * `wordCount` is in it because a meeting is **finalized in place**: the
   * transcript and summary are written by an UPDATE and `createdAt` never
   * moves, so COUNT(*) + MAX(createdAt) considered a just-recorded meeting
   * unchanged and chat answered from the pre-finalize corpus (finding M4).
   * `wordCount` is the stored `countWords(transcript)` from migration v25, so a
   * finalize always changes it. The summary/notes lengths cover in-place edits
   * to the other two text columns the corpus uses. All three are sums over one
   * row per meeting, i.e. no transcript is read. `Notes.modifiedAt` is set to
   * "now" by every write, so MAX(modifiedAt) catches every note edit (COUNT
   * catches create/delete).
   */
  chatCorpusFingerprint(): string {
    // A failed word-count backfill can leave the column absent (see
    // migrateMeetingWordCount); fall back to the transcript lengths then, so
    // chat still works on a degraded database.
    const meetings = this.stmt(
      this.meetingWordCountReady
        ? `SELECT COUNT(*) AS c,
                  COALESCE(SUM(wordCount), 0) AS words,
                  COALESCE(SUM(LENGTH(IFNULL(summary, '')) + LENGTH(IFNULL(notes, ''))), 0) AS meta,
                  COALESCE(MAX(createdAt), 0) AS m
             FROM Meetings`
        : `SELECT COUNT(*) AS c,
                  COALESCE(SUM(LENGTH(transcript)), 0) AS words,
                  COALESCE(SUM(LENGTH(IFNULL(summary, '')) + LENGTH(IFNULL(notes, ''))), 0) AS meta,
                  COALESCE(MAX(createdAt), 0) AS m
             FROM Meetings`,
    ).get() as { c?: number; words?: number; meta?: number; m?: string | number } | undefined;
    const notes = this.stmt('SELECT COUNT(*) AS c, COALESCE(MAX(modifiedAt), 0) AS m FROM Notes')
      .get() as { c?: number; m?: string | number } | undefined;
    return `meetings:${meetings?.c ?? 0}:${meetings?.m ?? 0}:${meetings?.words ?? 0}:${meetings?.meta ?? 0};notes:${notes?.c ?? 0}:${notes?.m ?? 0}`;
  }

  // ---- Contacts & Scratchpad --------------------------------------------

  listContacts(): Contact[] {
    if (!this.contactsCache) {
      const rows = this.stmt('SELECT * FROM Contacts ORDER BY name COLLATE NOCASE ASC').all() as Record<
        string,
        unknown
      >[];
      this.contactsCache = rows.map(rowToContact);
    }
    return this.contactsCache.slice();
  }

  upsertContact(c: Contact): void {
    this.stmt(
      `INSERT INTO Contacts (id, name, aliases, notes, createdAt, modifiedAt)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, aliases = excluded.aliases, notes = excluded.notes, modifiedAt = excluded.modifiedAt`,
    )
      .run(c.id, c.name, JSON.stringify(c.aliases), c.notes, c.createdAt, c.modifiedAt);
    this.contactsCache = null;
  }

  deleteContact(id: string): void {
    this.stmt('DELETE FROM Contacts WHERE id = ?').run(id);
    this.contactsCache = null;
  }

  getScratchpad(): { content: string; updatedAt: string } {
    const row = this.stmt('SELECT content, updatedAt FROM Scratchpad WHERE id = 1').get() as
      | { content: string; updatedAt: string }
      | undefined;
    return { content: row?.content ?? '', updatedAt: row?.updatedAt ?? '' };
  }

  setScratchpad(content: string, images: ScratchpadImage[] = []): void {
    if (content.length > MAX_SCRATCHPAD_LENGTH) {
      throw new Error(`scratchpad content exceeds ${MAX_SCRATCHPAD_LENGTH} characters`);
    }
    this.withTransaction(() => {
      this.stmt(
        `INSERT INTO Scratchpad (id, content, updatedAt) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET content = excluded.content, updatedAt = excluded.updatedAt`,
      ).run(content, new Date().toISOString());
      this.syncScratchpadImages(images, scratchpadImageIds(content));
    });
  }

  setScratchpadTab(id: string, content: string, images: ScratchpadImage[]): void {
    this.withTransaction(() => {
      const doc = parseScratchpadDoc(this.getScratchpad().content);
      const tab = doc.tabs.find((t) => t.id === id);
      if (!tab) throw new Error('Scratchpad tab not found.');
      tab.content = content;
      tab.updatedAt = new Date().toISOString();
      this.setScratchpad(serializeScratchpadDoc(doc), images);
    }, true);
  }

  /** The stored scratchpad images, keyed by id. */
  listScratchpadImages(): Record<string, string> {
    const rows = this.stmt('SELECT id, dataUrl FROM ScratchpadImages').all() as Array<{
      id: string;
      dataUrl: string;
    }>;
    const out: Record<string, string> = {};
    for (const row of rows) out[row.id] = row.dataUrl;
    return out;
  }

  /**
   * Store the given scratchpad images and drop the ones nothing refers to.
   *
   * `referenced` is the set of ids the stored text mentions, so an image the
   * user deleted does not stay in the database for ever.
   */
  private syncScratchpadImages(images: ScratchpadImage[], referenced: string[]): void {
    const keep = new Set(referenced);
    const rows = this.stmt('SELECT id FROM ScratchpadImages').all() as Array<{ id: string }>;
    const del = this.stmt('DELETE FROM ScratchpadImages WHERE id = ?');
    const up = this.stmt(
      `INSERT INTO ScratchpadImages (id, dataUrl) VALUES (?, ?)
       ON CONFLICT(id) DO UPDATE SET dataUrl = excluded.dataUrl`,
    );
    for (const row of rows) {
      if (!keep.has(row.id)) del.run(row.id);
    }
    for (const image of images) {
      if (keep.has(image.id)) up.run(image.id, image.dataUrl);
    }
  }

  // ---- Audit log ---------------------------------------------------------

  listAudit(limit = 200, offset = 0, filter?: AuditFilter): AuditEvent[] {
    const where = this.auditWhere(filter);
    const sql = `SELECT * FROM AuditLog${where.sql} ORDER BY at DESC, rowid DESC LIMIT ? OFFSET ?`;
    const rows = (where.sql ? this.db.prepare(sql) : this.stmt(sql)).all(
      ...where.params,
      limit,
      offset,
    ) as Record<string, unknown>[];
    return rows.map(rowToAudit);
  }

  /** Every audit event, oldest first — used for the full CSV export. */
  listAllAudit(): AuditEvent[] {
    const rows = this.stmt('SELECT * FROM AuditLog ORDER BY at ASC, rowid ASC')
      .all() as Record<string, unknown>[];
    return rows.map(rowToAudit);
  }

  /**
   * Total number of audit events, independent of any page limit.
   *
   * The Audit page showed the length of its own page as the total, so past the
   * page size the product reported two different numbers for the same fact.
   * With a filter, the count is the number of events the filter matches.
   */
  auditCount(filter?: AuditFilter): number {
    const where = this.auditWhere(filter);
    const sql = `SELECT COUNT(*) AS n FROM AuditLog${where.sql}`;
    const row = (where.sql ? this.db.prepare(sql) : this.stmt(sql)).get(...where.params) as
      | { n?: number }
      | undefined;
    return row?.n ?? 0;
  }

  /**
   * The WHERE clause for a filtered audit query.
   *
   * The log is queried by free text as well as by type and date, so the
   * predicate is built here once and used by both the page and the count.
   */
  private auditWhere(filter?: AuditFilter): { sql: string; params: Array<string | number> } {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    const query = (filter?.query ?? '').trim();
    if (query) {
      clauses.push('(type LIKE ? OR detail LIKE ? OR metadata LIKE ?)');
      const like = `%${query}%`;
      params.push(like, like, like);
    }
    const type = (filter?.type ?? '').trim();
    if (type) {
      clauses.push('type = ?');
      params.push(type);
    }
    const from = (filter?.from ?? '').trim();
    if (from) {
      clauses.push('at >= ?');
      params.push(from);
    }
    const to = (filter?.to ?? '').trim();
    if (to) {
      clauses.push('at <= ?');
      params.push(to);
    }
    return { sql: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '', params };
  }

  /**
   * Delete every row in every table.
   *
   * The "delete all local data" action: the app keeps running with an empty
   * history, dictionary, notes, meetings and audit log.
   */
  wipe(): void {
    const tables = [
      'History',
      'Dictionary',
      'TranscriptSegments',
      'Meetings',
      'Styles',
      'Todos',
      'Folders',
      'Contacts',
      'Scratchpad',
      // Stored apart from the scratchpad text; "delete every local artefact"
      // has to take the images too, or the base64 payloads survive the wipe.
      'ScratchpadImages',
      'ChatTurns',
      'ChatThreads',
      'Notes',
      'AuditLog',
      'Automations',
      'CalendarEvents',
      'FlowLensHistory',
    ];
    this.dictionaryCache = null;
    this.contactsCache = null;
    this.stylesCache = null;
    this.storeEpoch += 1;
    this.withTransaction(() => {
      for (const table of tables) this.db.exec(`DELETE FROM ${table}`);
    });
    // `DELETE` only unlinks pages: with `secure_delete = ON` the text was
    // overwritten as it was freed, and VACUUM hands the space back to the file
    // system. Both are best-effort — the rows are gone either way, and a busy
    // MCP reader must not make the wipe fail.
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      /* a reader holds the WAL; the delete is still durable */
    }
    try {
      this.db.exec('VACUUM;');
    } catch {
      /* nowhere to reclaim right now; the rows are still gone */
    }
  }

  addAudit(event: AuditEvent): void {
    this.stmt('INSERT INTO AuditLog (id, at, type, detail, metadata) VALUES (?, ?, ?, ?, ?)')
      .run(event.id, event.at, event.type, event.detail, event.metadata ? JSON.stringify(event.metadata) : null);
  }

  clearAudit(): void {
    this.db.exec('DELETE FROM AuditLog');
  }

  // ---- Local stats (device-local, not org-scoped) -------------------------

  localStats(): LocalStats {
    const one = (sql: string): number => Number((this.stmt(sql).get() as { c?: number } | undefined)?.c ?? 0);
    const meetings = this.stmt('SELECT COUNT(*) AS c, COALESCE(SUM(durationMs), 0) AS ms FROM Meetings').get() as {
      c: number;
      ms: number;
    };
    const words = this.stmt('SELECT COALESCE(SUM(numWords), 0) AS w FROM History').get() as { w: number };
    return {
      meetings: Number(meetings.c),
      meetingMinutes: Math.round(Number(meetings.ms) / 60_000),
      notes: one('SELECT COUNT(*) AS c FROM Notes'),
      todos: one('SELECT COUNT(*) AS c FROM Todos'),
      openTodos: one("SELECT COUNT(*) AS c FROM Todos WHERE status = 'open'"),
      dictations: one('SELECT COUNT(*) AS c FROM History'),
      totalWords: Number(words.w),
      dictionaryEntries: one('SELECT COUNT(*) AS c FROM Dictionary'),
      auditEvents: one('SELECT COUNT(*) AS c FROM AuditLog'),
    };
  }

  // ---- Retention ---------------------------------------------------------

  /**
   * Delete the rows older than `beforeIso` that grow without bound.
   *
   * Called once at startup from `index.ts` when `settings.retentionDays > 0`
   * (`pruneOldData`). Every table deletes in bounded batches (`PRUNE_BATCH` rows
   * per statement) inside one transaction, so a large prune does not build one
   * huge statement or leave an oversized WAL behind.
   *
   * Meetings are kept: a meeting's transcript and audio are user data the user
   * chose to record. Only the per-window transcript log of an old meeting is
   * pruned, which the meeting's stored transcript already covers.
   */
  prune(beforeIso: string): PruneResult {
    return this.withTransaction(() => ({
      history: this.deleteBatches(
        'DELETE FROM History WHERE rowid IN (SELECT rowid FROM History WHERE createdAt < ? LIMIT ?)',
        beforeIso,
      ),
      audit: this.deleteBatches(
        'DELETE FROM AuditLog WHERE rowid IN (SELECT rowid FROM AuditLog WHERE at < ? LIMIT ?)',
        beforeIso,
      ),
      segments: this.deleteBatches(
        `DELETE FROM TranscriptSegments WHERE rowid IN (
           SELECT segment.rowid FROM TranscriptSegments AS segment
           JOIN Meetings AS meeting ON meeting.id = segment.meetingId
           WHERE meeting.createdAt < ? LIMIT ?
         )`,
        beforeIso,
      ),
      lens: this.deleteBatches(
        'DELETE FROM FlowLensHistory WHERE rowid IN (SELECT rowid FROM FlowLensHistory WHERE createdAt < ? LIMIT ?)',
        beforeIso,
      ),
    }));
  }

  /**
   * Run one batched DELETE until a batch comes back short; return the total.
   *
   * The statement is the same fixed SQL every time, so it is cached once.
   * SQLite only supports `DELETE ... LIMIT` when compiled for it, which
   * `node:sqlite` is not, hence the `rowid IN (SELECT ... LIMIT ?)` form.
   */
  private deleteBatches(sql: string, beforeIso: string): number {
    const statement = this.stmt(sql);
    let deleted = 0;
    for (;;) {
      const changes = Number(statement.run(beforeIso, PRUNE_BATCH).changes ?? 0);
      deleted += changes;
      if (changes < PRUNE_BATCH) return deleted;
    }
  }

  // ---- Automations -------------------------------------------------------

  listAutomations(): Automation[] {
    const rows = this.stmt('SELECT * FROM Automations ORDER BY createdAt ASC').all() as Record<string, unknown>[];
    return rows.map(rowToAutomation);
  }

  upsertAutomation(a: Automation): void {
    this.stmt(
      `INSERT INTO Automations (id, name, enabled, trigger, action, targetId, condition, template, createdAt, modifiedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name, enabled = excluded.enabled, trigger = excluded.trigger, action = excluded.action,
         targetId = excluded.targetId, condition = excluded.condition, template = excluded.template,
         modifiedAt = excluded.modifiedAt`,
    )
      .run(
        a.id,
        a.name,
        a.enabled ? 1 : 0,
        a.trigger,
        a.action,
        a.targetId,
        a.condition,
        a.template,
        a.createdAt,
        a.modifiedAt,
      );
  }

  deleteAutomation(id: string): void {
    this.stmt('DELETE FROM Automations WHERE id = ?').run(id);
  }

  /**
   * The recorded runs of the automations: the recent ones, and how often each
   * rule ran.
   *
   * The runs live in the audit log, so this is the same history the Audit
   * page shows, read back per rule. The recent list is bounded, the counts
   * cover the whole log.
   */
  listAutomationRuns(limit = 50): AutomationRuns {
    const rows = this.stmt(
      `SELECT id, at, detail, metadata FROM AuditLog
        WHERE type = 'automation_fired' ORDER BY at DESC, rowid DESC LIMIT ?`,
    )
      .all(limit) as Record<string, unknown>[];
    const totals = this.stmt(
      `SELECT CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.id') END AS automationId,
              COUNT(*) AS count, MAX(at) AS lastRunAt
         FROM AuditLog WHERE type = 'automation_fired' GROUP BY automationId`,
    )
      .all() as Record<string, unknown>[];
    return {
      runs: rows.map((r) => {
        const metadata = parseMetadata(r.metadata);
        return {
          id: String(r.id ?? ''),
          automationId: metadata && typeof metadata['id'] === 'string' ? metadata['id'] : '',
          at: String(r.at ?? ''),
          detail: String(r.detail ?? ''),
        };
      }),
      counts: totals.map((r) => ({
        automationId: typeof r.automationId === 'string' ? r.automationId : '',
        count: Number(r.count ?? 0),
        lastRunAt: String(r.lastRunAt ?? ''),
      })),
    };
  }

  close(): void {
    // Drop the cached statements and the column cache before closing: they
    // belong to this connection, and a later reopen starts from a clean slate.
    this.dictionaryCache = null;
    this.contactsCache = null;
    this.stylesCache = null;
    this.storeEpoch += 1;
    this.stmts.clear();
    this.tableColumns.clear();
    this.db.close();
  }
}

/**
 * Midnight (local time) of the calendar day `date` falls on, as an ISO string.
 *
 * The History timestamps are stored as `toISOString()`, so a lexicographic
 * `createdAt >= ?` is the same predicate SQLite's `date(createdAt,'localtime')`
 * comparisons express — but it can use the index on the column.
 */
function localDayStartIso(date: Date): string {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).toISOString();
}

/**
 * Midnight (local time) of the calendar day `days` whole days before now.
 *
 * Mirrors SQLite's `date('now','-N days','localtime')`: subtract exact whole
 * days, then take the local calendar day.
 */
function localDayAgoIso(days: number): string {
  return localDayStartIso(new Date(Date.now() - days * 86_400_000));
}

/**
 * One corpus document, capped at the per-document indexing budget and at what
 * is left of the whole-corpus budget. A truncated document is still a real
 * prefix of the stored text, so a citation snippet taken from it stays honest.
 */
function capCorpusText(text: string, budgetLeft: number): string {
  return text.slice(0, Math.min(CHAT_DOC_CHARS, Math.max(0, budgetLeft)));
}

function rowToHistory(r: Record<string, unknown>): HistoryRecord {
  return {
    id: String(r.id),
    createdAt: String(r.createdAt),
    asrText: String(r.asrText ?? ''),
    formattedText: String(r.formattedText ?? ''),
    rawText: String(r.asrText ?? ''),
    editedText: (r.editedText as string | null) ?? null,
    editedTextUnbounded: (r.editedTextUnbounded as string | null) ?? null,
    editDistanceToDictated: r.editDistanceToDictated == null ? null : Number(r.editDistanceToDictated),
    userEditMetaData: (r.userEditMetaData as string | null) ?? null,
    contentObservationEndReason: (r.contentObservationEndReason as string | null) ?? null,
    pasteId: (r.pasteId as string | null) ?? null,
    app: (r.app as string | null) ?? null,
    url: (r.url as string | null) ?? null,
    title: (r.title as string | null) ?? null,
    durationMs: Number(r.durationMs ?? 0),
    speechDurationMs: Number(r.speechDurationMs ?? 0),
    numWords: Number(r.numWords ?? 0),
    numWordsCorrected: Number(r.numWordsCorrected ?? 0),
    numDictionaryReplacements: Number(r.numDictionaryReplacements ?? 0),
    e2eLatencyMs: Number(r.e2eLatencyMs ?? 0),
    status: (r.status as HistoryRecord['status']) ?? 'formatted',
    language: (r.language as string | null) ?? null,
    detectedLanguage: (r.detectedLanguage as string | null) ?? null,
    cancelReason: (r.cancelReason as string | null) ?? null,
    micDevice: (r.micDevice as string | null) ?? null,
    trigger: (r.trigger as HistoryRecord['trigger']) ?? 'hotkey',
    mode: (r.mode as HistoryRecord['mode']) ?? 'dictation',
    provider: String(r.provider ?? ''),
    model: (r.model as string | null) ?? null,
    context: (r.context as string | null) ?? null,
  };
}

function rowToDictionary(r: Record<string, unknown>): DictionaryEntry {
  return {
    id: String(r.id),
    phrase: String(r.phrase),
    replacement: (r.replacement as string | null) ?? null,
    isSnippet: Number(r.isSnippet) === 1,
    isStarred: Number(r.isStarred) === 1,
    manualEntry: Number(r.manualEntry) === 1,
    source: (r.source as DictionaryEntry['source']) ?? 'manual',
    observedSource: (r.observedSource as string | null) ?? null,
    frequencyUsed: Number(r.frequencyUsed ?? 0),
    lastUsed: (r.lastUsed as string | null | undefined) ?? null,
    rewriteMode: (r.rewriteMode as DictionaryEntry['rewriteMode']) ?? null,
    rewriteApp: (r.rewriteApp as string | null | undefined) ?? null,
    rewriteLanguage: (r.rewriteLanguage as string | null | undefined) ?? null,
    createdAt: String(r.createdAt),
    modifiedAt: String(r.modifiedAt),
  };
}

const MEETING_STATUSES: ReadonlySet<MeetingStatus> = new Set<MeetingStatus>([
  'idle', 'recording', 'finalizing', 'done', 'error',
]);

function rowToCalendarEvent(r: Record<string, unknown>): CalendarEvent {
  return {
    uid: String(r.uid),
    title: String(r.title ?? ''),
    start: String(r.start),
    end: (r.end as string | null) ?? null,
    location: (r.location as string | null) ?? null,
    conferenceUrl: (r.conferenceUrl as string | null) ?? null,
    organizer: (r.organizer as string | null) ?? null,
    timeZone: (r.timeZone as string | null) ?? null,
  };
}

/** The context a Lens question was asked about. */
function parseLensContext(value: unknown): LensContext {
  const empty: LensContext = { app: null, windowTitle: null, textBoxContents: null, selection: null, url: null };
  if (typeof value !== 'string' || value.trim() === '') return empty;
  try {
    const parsed = JSON.parse(value) as Partial<LensContext>;
    return {
      app: typeof parsed.app === 'string' ? parsed.app : null,
      windowTitle: typeof parsed.windowTitle === 'string' ? parsed.windowTitle : null,
      textBoxContents: typeof parsed.textBoxContents === 'string' ? parsed.textBoxContents : null,
      selection: typeof parsed.selection === 'string' ? parsed.selection : null,
      url: typeof parsed.url === 'string' ? parsed.url : null,
    };
  } catch {
    return empty;
  }
}

/** The names the user gave the detected speakers, keyed by their label. */
function parseSpeakerMap(value: unknown): Record<string, string> {
  if (typeof value !== 'string' || value.trim() === '') return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, name] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof name === 'string' && name.trim() !== '') out[key] = name.trim();
    }
    return out;
  } catch {
    return {};
  }
}

function rowToMeeting(r: Record<string, unknown>): Meeting {
  const rawStatus = r.status as MeetingStatus | undefined;
  const rawDuration = Number(r.durationMs ?? 0);
  return {
    id: String(r.id),
    title: String(r.title ?? ''),
    createdAt: String(r.createdAt),
    endedAt: (r.endedAt as string | null) ?? null,
    status: rawStatus !== undefined && MEETING_STATUSES.has(rawStatus) ? rawStatus : 'idle',
    durationMs: Number.isFinite(rawDuration) ? rawDuration : 0,
    speakerMap: parseSpeakerMap(r.speakerMap),
    provider: String(r.provider ?? ''),
    model: (r.model as string | null) ?? null,
    audioPath: (r.audioPath as string | null) ?? null,
    transcript: String(r.transcript ?? ''),
    summary: (r.summary as string | null) ?? null,
    actionItems: (r.actionItems as string | null) ?? null,
    notes: (r.notes as string | null) ?? null,
    folderId: (r.folderId as string | null) ?? null,
    error: (r.error as string | null) ?? null,
  };
}

/**
 * One meeting row in the list shape.
 *
 * `wordCount` is the stored count (fast path); when the backfill could not be
 * trusted the query also selected the transcript and the count is recomputed
 * here with the same function the old list mapping used.
 */
function rowToMeetingListItem(r: Record<string, unknown>, hasStoredWordCount: boolean): MeetingListItem {
  const rawStatus = r.status as MeetingStatus | undefined;
  const rawDuration = Number(r.durationMs ?? 0);
  return {
    id: String(r.id),
    title: String(r.title ?? ''),
    createdAt: String(r.createdAt),
    endedAt: (r.endedAt as string | null) ?? null,
    status: rawStatus !== undefined && MEETING_STATUSES.has(rawStatus) ? rawStatus : 'idle',
    durationMs: Number.isFinite(rawDuration) ? rawDuration : 0,
    wordCount: hasStoredWordCount ? Number(r.wordCount ?? 0) : countWords(String(r.transcript ?? '')),
    hasSummary: Number(r.hasSummary ?? 0) === 1,
    folderId: (r.folderId as string | null) ?? null,
  };
}

function rowToSegment(r: Record<string, unknown>): MeetingSegment {  return {
    id: String(r.id),
    meetingId: String(r.meetingId),
    startMs: Number(r.startMs ?? 0),
    endMs: Number(r.endMs ?? 0),
    text: String(r.text ?? ''),
    isFinal: Number(r.isFinal) === 1,
    speaker: (r.speaker as string | null) ?? null,
    language: (r.language as string | null) ?? null,
  };
}

function rowToStyle(r: Record<string, unknown>): Style {
  return {
    id: String(r.id),
    name: String(r.name ?? ''),
    prompt: String(r.prompt ?? ''),
    isDefault: Number(r.isDefault) === 1,
    category: (r.category as Style['category'] | null) ?? null,
    createdAt: String(r.createdAt),
    modifiedAt: String(r.modifiedAt),
  };
}

function rowToTodo(r: Record<string, unknown>): Todo {
  return {
    id: String(r.id),
    meetingId: (r.meetingId as string | null) ?? null,
    title: String(r.title ?? ''),
    status: (r.status as TodoStatus) ?? 'open',
    sortOrder: Number(r.sortOrder ?? 0),
    dueDate: (r.dueDate as string | null) ?? null,
    priority: normalizeTodoPriority(r.priority),
    createdAt: String(r.createdAt),
    modifiedAt: String(r.modifiedAt),
  };
}

function rowToFolder(r: Record<string, unknown>): Folder {
  return {
    id: String(r.id),
    name: String(r.name ?? ''),
    createdAt: String(r.createdAt),
    modifiedAt: String(r.modifiedAt),
  };
}

function rowToNote(r: Record<string, unknown>): Note {
  return {
    id: String(r.id),
    title: String(r.title ?? ''),
    content: String(r.content ?? ''),
    pinned: Number(r.pinned) === 1,
    folderId: (r.folderId as string | null) ?? null,
    createdAt: String(r.createdAt),
    modifiedAt: String(r.modifiedAt),
  };
}

function rowToNotePreview(r: Record<string, unknown>): NotePreview {
  return {
    id: String(r.id),
    title: String(r.title ?? ''),
    pinned: Number(r.pinned) === 1,
    folderId: (r.folderId as string | null) ?? null,
    createdAt: String(r.createdAt),
    modifiedAt: String(r.modifiedAt),
    preview: String(r.preview ?? ''),
  };
}

function parseCitations(raw: unknown): Citation[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((c): c is Record<string, unknown> => !!c && typeof c === 'object')
      .map((c) => ({
        meetingId: typeof c.meetingId === 'string' ? c.meetingId : null,
        noteId: typeof c.noteId === 'string' ? c.noteId : null,
        title: String(c.title ?? ''),
        snippet: String(c.snippet ?? ''),
        text: String(c.text ?? ''),
        // Older rows have no flag: a citation that was stored before the
        // "referenced" distinction existed counts as used.
        referenced: c.referenced === false ? false : true,
      }));
  } catch {
    return [];
  }
}

function parseAliases(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map((a) => String(a)).filter((a) => a.trim()) : [];
  } catch {
    return [];
  }
}

function rowToContact(r: Record<string, unknown>): Contact {
  return {
    id: String(r.id),
    name: String(r.name ?? ''),
    aliases: parseAliases(r.aliases),
    notes: String(r.notes ?? ''),
    createdAt: String(r.createdAt),
    modifiedAt: String(r.modifiedAt),
  };
}

function parseMetadata(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function rowToAudit(r: Record<string, unknown>): AuditEvent {
  return {
    id: String(r.id),
    at: String(r.at),
    type: String(r.type) as AuditEvent['type'],
    detail: String(r.detail ?? ''),
    metadata: parseMetadata(r.metadata),
  };
}

function rowToAutomation(r: Record<string, unknown>): Automation {
  return {
    id: String(r.id),
    name: String(r.name ?? ''),
    enabled: Number(r.enabled) === 1,
    trigger: r.trigger === 'meeting_completed' ? 'meeting_completed' : 'dictation_completed',
    action: r.action === 'create_todo' ? 'create_todo' : 'append_to_note',
    targetId: r.targetId == null ? null : String(r.targetId),
    condition: sanitizeAutomationCondition(r.condition),
    template: String(r.template ?? ''),
    createdAt: String(r.createdAt),
    modifiedAt: String(r.modifiedAt),
  };
}

/** The longest derived chat thread title the store keeps. */
const CHAT_TITLE_MAX = 60;

/**
 * Shorten a derived thread title to a whole word.
 *
 * A thread starts as the user's first question, cut at the length limit, so
 * the title often ends mid-word. Cut on the last word boundary instead and
 * mark the cut with an ellipsis. A title that already carries an ellipsis is
 * left alone, so a thread keeps the name it was given.
 */
/**
 * The title a thread gets from its first question.
 *
 * A long question is cut at a word boundary and marked with an ellipsis, so
 * the title reads as a title instead of stopping mid-word.
 */
export function deriveChatTitle(text: string): string {
  const trimmed = text.trim();
  if (trimmed.endsWith('…')) return trimmed;
  // A title that reaches the limit has most likely lost its tail already.
  if (trimmed.length < CHAT_TITLE_MAX) return trimmed;
  const cut = trimmed.slice(0, CHAT_TITLE_MAX);
  const boundary = cut.lastIndexOf(' ');
  if (boundary <= 0) return `${cut}…`;
  return `${cut.slice(0, boundary).trimEnd()}…`;
}

function rowToChatThread(r: Record<string, unknown>): ChatThread {
  return {
    id: String(r.id),
    title: String(r.title ?? ''),
    createdAt: String(r.createdAt),
    modifiedAt: String(r.modifiedAt),
  };
}

function rowToChatTurn(r: Record<string, unknown>): ChatTurn {
  const role = r.role === 'assistant' ? 'assistant' : 'user';
  return {
    id: String(r.id),
    threadId: String(r.threadId),
    role,
    content: String(r.content ?? ''),
    citations: parseCitations(r.citations),
    createdAt: String(r.createdAt),
  };
}
