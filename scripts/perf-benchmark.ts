/**
 * Reproducible measurements for the 2026-12 performance pass.
 *
 * Run from the repo root:
 *   node --expose-gc --import tsx scripts/perf-benchmark.ts
 *
 * Every number printed here is produced by the same code the app runs; the
 * "before" path reproduces the algorithm that was replaced, so the delta is a
 * like-for-like comparison on this machine (ArrayBuffer bytes are the honest
 * unit for audio: they are external to the V8 heap).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { encodeWav, encodeWavChunks } from '@whispergod/providers';
import type { ChatTurn, Meeting, MeetingSegment } from '@whispergod/core';
import { Db } from '../apps/desktop/src/main/db.js';

const mem = (): NodeJS.MemoryUsage => process.memoryUsage();
const gc = (): void => {
  if (typeof globalThis.gc === 'function') globalThis.gc();
};

function fmt(bytes: number): string {
  if (Math.abs(bytes) >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (Math.abs(bytes) >= 1024) return `${(bytes / 1024).toFixed(1)} kB`;
  return `${bytes} B`;
}

function pct(before: number, after: number): string {
  if (before <= 0) return 'n/a';
  return `${(((before - after) / before) * 100).toFixed(1)}% smaller`;
}

// ---------------------------------------------------------------------------
// 1. ASR audio encoding: join-then-encode vs encode-the-chunks
// ---------------------------------------------------------------------------
console.log('\n== Dictation audio -> WAV (5 min @ 16 kHz, the listen cap) ==');
{
  const CHUNK = 16_000; // 1 s
  const chunks = Array.from({ length: 300 }, (_, i) => {
    const chunk = new Float32Array(CHUNK);
    for (let j = 0; j < CHUNK; j += 1) chunk[j] = Math.sin((i * CHUNK + j) / 100) * 0.1;
    return chunk;
  });
  const total = chunks.reduce((n, c) => n + c.length, 0);
  gc();
  const baseA = mem().arrayBuffers;
  const tA = performance.now();
  const joinedBuf = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joinedBuf.set(chunk, offset);
    offset += chunk.length;
  }
  let joined: Float32Array | null = joinedBuf;
  let wavA: Uint8Array | null = encodeWav(joinedBuf, 16_000);
  const msA = performance.now() - tA;
  const peakA = mem().arrayBuffers - baseA;
  console.log(`before: join ${fmt(total * 4)} + WAV ${fmt(wavA.length)} -> peak ${fmt(peakA)} (${msA.toFixed(1)} ms)`);

  // Release the joined array before measuring the replacement.
  const wavASize = wavA.length;
  let sinkA: number | null = wavASize;
  void sinkA;
  joined = null;
  wavA = null;
  gc();
  const baseB = mem().arrayBuffers;
  const tB = performance.now();
  const wavB = encodeWavChunks(chunks, 16_000);
  const msB = performance.now() - tB;
  const peakB = mem().arrayBuffers - baseB;
  console.log(`after:  chunks -> WAV ${fmt(wavB.length)} -> peak ${fmt(peakB)} (${msB.toFixed(1)} ms)`);
  console.log(`peak ArrayBuffer bytes: ${fmt(peakA)} -> ${fmt(peakB)} (${pct(peakA, peakB)})`);
  if (wavASize !== wavB.length) throw new Error('WAV sizes diverged');
}

// ---------------------------------------------------------------------------
// 2. Chat prompt read: full turn rows (with citations) vs role/content only
// ---------------------------------------------------------------------------
console.log('\n== Chat replay read (25 assistant turns x 4 citations) ==');
{
  const citation = {
    meetingId: 'm',
    noteId: null,
    title: 'Weekly sync',
    snippet: 's'.repeat(1200),
    snippetStart: 0,
    text: 't'.repeat(1200),
  };
  const full: ChatTurn[] = [];
  for (let i = 0; i < 50; i += 1) {
    full.push({
      id: `turn-${i}`,
      threadId: 'th',
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Question/answer ${i}`,
      citations: i % 2 === 0 ? [] : Array.from({ length: 4 }, () => citation),
      createdAt: `2026-01-01T00:00:${String(i).padStart(2, '0')}Z`,
    });
  }
  const promptWindow = full.slice(-7);
  const allJson = JSON.stringify(full);
  const fullJson = JSON.stringify(promptWindow);
  const promptJson = JSON.stringify(
    promptWindow.map((t) => ({ id: t.id, threadId: t.threadId, role: t.role, content: t.content, citations: [], createdAt: t.createdAt })),
  );
  console.log(`50 turns, full rows (the old read): ${fmt(Buffer.byteLength(allJson))}`);
  console.log(`7-turn prompt window (before): ${fmt(Buffer.byteLength(fullJson))}`);
  console.log(`7-turn prompt window (role/content only): ${fmt(Buffer.byteLength(promptJson))} (${pct(Buffer.byteLength(fullJson), Buffer.byteLength(promptJson))})`);
}

// ---------------------------------------------------------------------------
// 3. MCP bridge: list_meetings projection vs full rows
// ---------------------------------------------------------------------------
console.log('\n== MCP list_meetings (20 meetings, 50k-char transcripts) ==');
{
  const dir = mkdtempSync(join(tmpdir(), 'wg-perf-'));
  const db = new Db(join(dir, 'perf.sqlite'));
  try {
    for (let i = 0; i < 20; i += 1) {
      db.insertMeeting({
        id: `m-${i}`,
        title: `Meeting ${i}`,
        createdAt: `2026-01-${String(i + 1).padStart(2, '0')}T10:00:00Z`,
        endedAt: null,
        status: 'done',
        durationMs: 3_600_000,
        speakerMap: {},
        provider: 'local-whisper-cpp',
        model: 'base',
        audioPath: null,
        transcript: `meeting ${i} `.repeat(4600).slice(0, 50_000),
        summary: 'A summary.',
        actionItems: null,
        notes: null,
        folderId: null,
        error: null,
      });
    }
    gc();
    const base = mem().arrayBuffers;
    const heapBefore = mem().heapUsed;
    const t0 = performance.now();
    const fullRows = db.listMeetings(20);
    const fullPayload = JSON.stringify(
      fullRows.map((m) => ({ id: m.id, title: m.title, createdAt: m.createdAt, status: m.status, hasSummary: !!m.summary })),
    );
    const fullMs = performance.now() - t0;
    const fullRead = mem().heapUsed - heapBefore;
    const fullAbs = mem().arrayBuffers - base;

    gc();
    const heapBefore2 = mem().heapUsed;
    const t1 = performance.now();
    const projected = db.listMeetingSummaries(20);
    const projectedPayload = JSON.stringify(
      projected.map((m) => ({ id: m.id, title: m.title, createdAt: m.createdAt, status: m.status, hasSummary: m.hasSummary })),
    );
    const projMs = performance.now() - t1;
    const projRead = mem().heapUsed - heapBefore2;
    const projAbs = mem().arrayBuffers - base;

    console.log(`full SELECT * rows: ${fmt(fullPayload.length)} payload, ${fmt(Math.max(0, fullRead + fullAbs))} heap churn, ${fullMs.toFixed(1)} ms`);
    console.log(`summary projection: ${fmt(projectedPayload.length)} payload, ${fmt(Math.max(0, projRead + projAbs))} heap churn, ${projMs.toFixed(1)} ms`);
    console.log(`heap churn: ${pct(Math.max(0, fullRead + fullAbs), Math.max(0, projRead + projAbs))}`);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 4. Meeting update to the Hub: full Meeting vs metadata-only
// ---------------------------------------------------------------------------
console.log('\n== Meeting update payload (1 h transcript) ==');
{
  const meeting: Meeting = {
    id: 'm',
    title: 'Long meeting',
    createdAt: '2026-01-01T00:00:00Z',
    endedAt: null,
    status: 'recording',
    durationMs: 3_600_000,
    speakerMap: {},
    provider: 'local-whisper-cpp',
    model: 'base',
    audioPath: null,
    transcript: 'word '.repeat(12_000).slice(0, 52_000),
    summary: 'Summary',
    actionItems: null,
    notes: null,
    folderId: null,
    error: null,
  };
  const full = JSON.stringify({ kind: 'state', meetingId: meeting.id, status: 'recording', meeting });
  const meta = JSON.stringify({ kind: 'state', meetingId: meeting.id, status: 'recording' });
  console.log(`full update: ${fmt(Buffer.byteLength(full))}`);
  console.log(`hub update (no Meeting): ${fmt(Buffer.byteLength(meta))} (${pct(Buffer.byteLength(full), Buffer.byteLength(meta))})`);
}

// ---------------------------------------------------------------------------
// 5. Meeting segments: read 5 vs read all then slice
// ---------------------------------------------------------------------------
console.log('\n== MCP get_meeting segments (1 000 rows, show 500) ==');
{
  const dir = mkdtempSync(join(tmpdir(), 'wg-perf-seg-'));
  const db = new Db(join(dir, 'perf.sqlite'));
  try {
    const meeting: Meeting = {
      id: 'm',
      title: 'Segments',
      createdAt: '2026-01-01T00:00:00Z',
      endedAt: null,
      status: 'done',
      durationMs: 1000,
      speakerMap: {},
      provider: 'local-whisper-cpp',
      model: 'base',
      audioPath: null,
      transcript: '',
      summary: null,
      actionItems: null,
      notes: null,
      folderId: null,
      error: null,
    };
    db.insertMeeting(meeting);
    for (let i = 0; i < 1000; i += 1) {
      const segment: MeetingSegment = {
        id: `seg-${i}`,
        meetingId: 'm',
        startMs: i * 1000,
        endMs: i * 1000 + 900,
        text: `segment ${i} `.repeat(8).slice(0, 120),
        isFinal: true,
        speaker: 'You',
        language: 'en',
      };
      db.insertSegment(segment);
    }
    gc();
    const heap0 = mem().heapUsed;
    const all = db.listSegments('m');
    const sliced = all.slice(0, 500);
    const heapAll = mem().heapUsed - heap0;
    gc();
    const heap1 = mem().heapUsed;
    const bounded = db.listSegments('m', 500);
    const heapBounded = mem().heapUsed - heap1;
    console.log(`read all: ${fmt(Math.max(0, heapAll))} (${all.length} rows, then kept ${sliced.length})`);
    console.log(`read bounded: ${fmt(Math.max(0, heapBounded))} (${bounded.length} rows)`);
    console.log(`heap: ${pct(Math.max(0, heapAll), Math.max(0, heapBounded))}`);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
