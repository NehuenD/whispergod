import { mkdirSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import {
  MeetingStateMachine,
  SpeakerTracker,
  chunkTranscript,
  contactVocabulary,
  countWords,
  defaultLocaleFor,
  dictionaryPrompt,
  estimateTokens,
  flowTokenBudget,
  newId,
  parseActionItems,
  resolveContextTokens,
  resolveEffectiveLanguage,
  selectDictionary,
  speakerLabel,
  transcriptText,
  voiceSignature,
  type ChatMessage,
  type DictionaryEntry,
  type Logger,
  type Meeting,
  type MeetingSegment,
  type MeetingStatus,
  type Settings,
  type TokenBudget,
} from '@whispergod/core';
import {
  buildMeetingCleanMessages,
  buildMeetingRefineMessages,
  buildMeetingSummaryChunkMessages,
  buildMeetingSummaryMergeMessages,
  buildMeetingSummaryMessages,
  parseMeetingClean,
  parseMeetingRefinement,
  parseMeetingSummary,
  type MeetingPromptContext,
  type MeetingRefinement,
} from '@whispergod/prompt';
import { type AsrProvider, type LlmProvider } from '@whispergod/providers';
import type { Db } from './db.js';
import { WavStreamWriter } from './audio/wav-writer.js';
import type { MeetingCommand, MeetingUpdate } from '../shared/ipc.js';

/** The two capture sources; each is transcribed independently (diarization v1). */
export type MeetingAudioSource = 'mic' | 'system';

/**
 * The local user records on the mic channel, so that channel is always them.
 * The system channel carries everyone else, so its turns are clustered by
 * voice and labelled `Speaker 1`, `Speaker 2`, …
 */
const LOCAL_USER_LABEL = 'You';
const SOURCES: MeetingAudioSource[] = ['mic', 'system'];

interface SourceState {
  chunks: Float32Array[];
  sampleCount: number;
  droppedSamples: number;
  transcribedUntil: number;
  writer: WavStreamWriter | null;
  /**
   * Streaming rate converter for the WAV file (A2); null when the file rate is
   * the capture rate. Its incomplete window is carried across chunks, so the file
   * is one whole-file resample instead of one resample per 1 s flush.
   */
  resampler: StreamingResampler | null;
}

function newSourceState(): SourceState {
  return { chunks: [], sampleCount: 0, droppedSamples: 0, transcribedUntil: 0, writer: null, resampler: null };
}

export interface MeetingDeps {
  db: Db;
  meetingsDir: string;
  getSettings: () => Settings;
  getAsr: () => AsrProvider;
  getLlm: () => LlmProvider;
  /** Send a command to the meeting window (which owns capture). */
  command: (cmd: MeetingCommand) => void;
  /** Push a live update to the meeting + hub windows. */
  emit: (update: MeetingUpdate) => void;
  log: Logger;
}

/** Live transcription window: how much audio is batched before an ASR call. */
const WINDOW_MS = 12_000;
const MIN_WINDOW_SAMPLES = 8_000; // ~0.5s at 16 kHz
const FINALIZE_GRACE_MS = 800;
const SUMMARY_TIMEOUT_MS = 120_000;
/** Budget for a single window transcription. */
const ASR_TIMEOUT_MS = 60_000;
/** Cap un-transcribed meeting audio held in RAM per source when ASR stalls. */
const MAX_BUFFERED_SECONDS = 60;
/** Shrink windowScratch back down if an outlier stalled window grew it past this many seconds. */
const MAX_RETAINED_SCRATCH_SECONDS = 20;
/** Output budget for the full refine (echoed transcript + summary + actions). */
const MAX_REFINE_TOKENS = 8192;
/** Output budget for the summary-only fallback pass. */
const MAX_SUMMARY_TOKENS = 2048;
/**
 * The largest part one cleaning call may echo back.
 *
 * It is the legacy part size (used as-is when `meetings.chunkedSummary` is off)
 * and the ceiling for a window-derived part: a larger part would ask the model
 * to echo more than one reply can hold.
 */
const CLEAN_CHUNK_CHARS = 12_000;
/** The most parts one meeting is cleaned in. */
const MAX_CLEAN_CHUNKS = 12;
/**
 * Output cap the cleaning pass requests, independent of `llm.maxTokens`.
 *
 * `llm.maxTokens` is the generic output limit (1 024 by default), and sizing the
 * cleaning part from it meant a 1 024-token echo: a one-hour meeting then needed
 * ~16 parts and the 12-part cap left a quarter of the transcript raw. The clean
 * call now asks for this cap explicitly and the part size is derived from the
 * same value, so prompt + echo fit the window with room for the whole meeting.
 */
const MAX_CLEAN_TOKENS = 8192;
/** Chars per token assumed by the budget estimator (`ceil(chars / 4)`). */
const CHARS_PER_TOKEN = 4;
/**
 * Tokens held back from the clean call's even window split.
 *
 * Covers the prompt wrapper (system message, title, language header) plus
 * headroom for the cleaned transcript, which gains punctuation and paragraph
 * breaks and can be slightly longer than the raw part it echoes.
 */
const CLEAN_RESERVE_TOKENS = 500;
/** Prompt tokens the single refine spends beyond the transcript (system + header). */
const REFINE_PROMPT_TOKENS = 300;
/** Output tokens the single refine reserves for the summary and action items. */
const REFINE_SUMMARY_TOKENS = 512;
/** Prompt tokens reserved over a summary part: system prompt, title, header, wrapper. */
const SUMMARY_PROMPT_TOKENS = 400;
/** Smallest clean part worth its own call, in characters. */
const MIN_CLEAN_CHUNK_CHARS = 800;
/** Smallest summary part worth its own call, in characters. */
const MIN_SUMMARY_CHUNK_CHARS = 2_000;
/**
 * Coalesce live segment updates to at most one per this interval.
 *
 * Two capture sources can emit a segment each within one drain pass, and
 * `renameSpeaker` used to re-emit every affected segment; each update makes the
 * Hub reload its meeting list (D1). The trailing update always flushes, so the
 * last state is never lost.
 */
const UPDATE_COALESCE_MS = 300;
/** Shown when the transcript was never cleaned. */
const TRANSCRIPT_NOT_CLEANED = 'The transcript was kept as spoken: the formatting model did not clean it.';
/** Shown when only some of a long transcript was cleaned. */
const TRANSCRIPT_PARTLY_CLEANED = 'The transcript was cleaned in part; some of it is still the raw speech.';

/**
 * Orchestrates a meeting recording. The meeting window captures the microphone
 * and system-audio loopback as two separate streams; each stream is transcribed
 * independently so segments can be attributed to "You" (mic) or "Others"
 * (system loopback) — a practical v1 diarization for meetings.
 */
export class MeetingController {
  private readonly state = new MeetingStateMachine();
  private meetingId: string | null = null;
  private sampleRate = 16_000;
  private sampleRateLocked = false;
  private sources: Record<MeetingAudioSource, SourceState> = { mic: newSourceState(), system: newSourceState() };
  /** Groups the system channel's turns by voice, so speakers can be told apart. */
  private speakerTracker = new SpeakerTracker();
  /**
   * Whether the system-audio channel exists for this meeting.
   *
   * Without it the microphone carries every voice in the room, so nothing
   * can be attributed to the local user.
   */
  private systemAudioAvailable = false;
  /** The names the user gave the detected speakers, keyed by their label. */
  private speakerNames: Record<string, string> = {};
  private timer: NodeJS.Timeout | null = null;
  /** Pending grace timer between stop() and the finalize pass. */
  private finalizeTimer: NodeJS.Timeout | null = null;
  private transcribing = false;
  /** First window-transcription failure, surfaced when the transcript is empty. */
  private asrError: string | null = null;
  /** Meetings whose finalize pass is already running (or has run). */
  private readonly finalizingIds = new Set<string>();
  /** Aborts the in-flight window transcription when the session is shut down. */
  private asrAbort: AbortController | null = null;
  private disposed = false;
  /**
   * Sample rate the WAV files on disk are written at (A2).
   *
   * The live transcription keeps the capture-rate samples; only the files are
   * downsampled to this rate (16 kHz by default, 3x smaller).
   */
  private wavSampleRate = 16_000;
  /**
   * Scratch buffer for the current 12 s transcription window (A5).
   *
   * A window is handed to one provider call and one speaker analysis and never
   * retained, so the next window can reuse the same allocation instead of
   * producing ~2.3 MB of garbage per window per source.
   */
  private windowScratch = new Float32Array(0);
  /** Recognition-bias prompt reused while the dictionary/contacts caches hold. */
  private promptCache: {
    dictionary: readonly DictionaryEntry[];
    contacts: readonly unknown[];
    prompt: string;
  } | null = null;
  /** Latest live segment update waiting for the coalescing timer (D1). */
  private pendingSegmentUpdate: MeetingUpdate | null = null;
  /** When the pending segment update must be flushed (D1). */
  private segmentFlushTimer: NodeJS.Timeout | null = null;
  /** When a segment update was last delivered, for the rate limit (D1). */
  private lastSegmentEmitAt = 0;

  constructor(private readonly deps: MeetingDeps) {
    mkdirSync(this.deps.meetingsDir, { recursive: true });
    // A meeting that was recording when the app closed can never be resumed,
    // and it used to sit in the list with its Delete button disabled for ever.
    try {
      const stale = this.deps.db.reconcileStaleMeetings();
      if (stale > 0) this.deps.log.warn('reconciled meetings left mid-flight by a crash', { count: stale });
    } catch (err) {
      this.deps.log.warn('meeting reconcile failed', { message: (err as Error).message });
    }
  }

  /**
   * The speaker a window of audio belongs to.
   *
   * The mic channel is the local user - but only when the system channel
   * exists. Without it the room's other voices arrive on the microphone too,
   * and calling all of them "You" misattributes what was said. When there is
   * no system channel the mic segments carry no speaker at all.
   *
   * The system channel carries everyone else, so its turns are grouped by
   * voice and labelled `Speaker 1`, `Speaker 2`, … — and a name the user gave
   * a speaker is used instead.
   */
  private speakerFor(source: MeetingAudioSource, window: Float32Array): string | null {
    if (source === 'mic') return this.systemAudioAvailable ? LOCAL_USER_LABEL : null;
    const index = this.speakerTracker.assign(voiceSignature(window, this.sampleRate));
    const label = speakerLabel(index);
    return this.speakerNames[label] ?? label;
  }

  /**
   * Whether the system-audio channel is available for this meeting.
   *
   * The capture tells the host: loopback capture only exists on Windows, and
   * a user can refuse it anywhere.
   */
  setSystemAudioAvailable(available: boolean): void {
    this.systemAudioAvailable = available;
    if (!available) {
      this.deps.log.warn('system audio is not available; the transcript cannot attribute the other speakers');
    }
  }

  /**
   * Give a detected speaker a name.
   *
   * The name is applied to the segments that are already labelled, so the whole
   * transcript follows the rename.
   */
  renameSpeaker(label: string, name: string): void {
    const trimmed = name.trim();
    if (trimmed === '') delete this.speakerNames[label];
    else this.speakerNames[label] = trimmed;
    const meetingId = this.meetingId;
    if (!meetingId) return;
    this.deps.db.renameMeetingSpeaker(meetingId, label, trimmed);
    // D1: emit ONE update for the whole rename instead of one per affected
    // segment. Every update made the Hub reload its meeting list, so renaming a
    // speaker on a 300-segment meeting used to fire 300 full reloads back to
    // back. The stored transcript already carries the new name, so the reload
    // (and the open window) sees it.
    const status = this.deps.db.getMeeting(meetingId)?.status ?? 'recording';
    this.emitState(status, meetingId);
  }

  get isRecording(): boolean {
    return this.state.state.status === 'recording';
  }

  /** True while a meeting is recording or draining its final audio. */
  get isBusy(): boolean {
    const s = this.state.state.status;
    return s === 'recording' || s === 'finalizing';
  }

  activeMeeting(): Meeting | null {
    return this.meetingId ? this.deps.db.getMeeting(this.meetingId) : null;
  }

  async start(title = '', micDeviceId?: string): Promise<Meeting> {
    if (this.isBusy) {
      if (this.isRecording) return this.deps.db.getMeeting(this.meetingId!)!;
      throw new Error('a meeting is already finishing');
    }
    const id = newId();
    const meeting: Meeting = {
      id,
      title,
      createdAt: new Date().toISOString(),
      endedAt: null,
      status: 'recording',
      durationMs: 0,
      speakerMap: {},
      provider: '',
      model: null,
      audioPath: null,
      transcript: '',
      summary: null,
      actionItems: null,
      notes: null,
      folderId: null,
      error: null,
    };
    this.deps.db.insertMeeting(meeting);
    this.meetingId = id;
    this.sampleRate = 16_000;
    this.sampleRateLocked = false;
    // A2: files on disk are written at the configured rate, not the capture rate.
    this.wavSampleRate = this.deps.getSettings().meetings.audioSampleRate === 48_000 ? 48_000 : 16_000;
    this.sources = { mic: newSourceState(), system: newSourceState() };
    this.speakerTracker = new SpeakerTracker();
    this.speakerNames = {};
    this.asrError = null;
    this.systemAudioAvailable = false;
    this.finalizingIds.delete(id);
    this.clearFinalizeTimer();
    this.state.start();
    this.deps.command({
      type: 'begin',
      meetingId: id,
      micDeviceId: micDeviceId ?? this.deps.getSettings().micDeviceId,
      // The system-audio loopback is a Windows feature; the capture only asks
      // for a screen source where one can exist.
      systemAudio: process.platform === 'win32',
    });
    this.timer = setInterval(() => void this.transcribePending(false), WINDOW_MS);
    this.emitUpdate({ kind: 'state', meetingId: id, status: 'recording', meeting });
    this.deps.log.info('meeting started', { id });
    return meeting;
  }

  onChunk(samples: Float32Array, sampleRate: number, _atMs: number, source: MeetingAudioSource): void {
    if (this.disposed) return;
    const id = this.meetingId;
    if (!id) return;
    const status = this.state.state.status;
    // Accept chunks while draining too, so the renderer's final flush lands.
    if (status !== 'recording' && status !== 'finalizing') return;
    const state = this.sources[source];
    if (!state) return;

    if (sampleRate > 0) {
      if (!this.sampleRateLocked) {
        // Lock the rate on the first chunk; later drifts are ignored (B-15).
        this.sampleRate = sampleRate;
        this.sampleRateLocked = true;
      } else if (sampleRate !== this.sampleRate) {
        this.deps.log.debug('meeting chunk sample rate mismatch; ignoring', {
          expected: this.sampleRate,
          received: sampleRate,
        });
      }
    }

    if (!state.writer && status === 'recording') {
      try {
        // A2: the WAV header (and every chunk written to it) uses the configured
        // rate. The live transcription keeps the capture-rate samples below.
        state.writer = new WavStreamWriter(this.audioPathFor(id, source), this.wavSampleRate);
        state.writer.open();
        // The rate conversion carries its remainder across chunks, so the file is
        // a whole-file resample (null when the file rate is the capture rate).
        state.resampler =
          this.wavSampleRate === this.sampleRate
            ? null
            : new StreamingResampler(this.sampleRate, this.wavSampleRate);
      } catch (err) {
        this.deps.log.warn('meeting wav open failed', { source, message: (err as Error).message });
        state.writer = null;
        state.resampler = null;
      }
    }
    if (state.writer) {
      const pcm = state.resampler ? state.resampler.push(samples) : samples;
      if (pcm && pcm.length > 0) state.writer.write(pcm);
    }
    state.chunks.push(samples);
    state.sampleCount += samples.length;
    // Bound live RAM if ASR stalls: the WAV writer already saved these samples to disk.
    const maxBuffered = Math.max(1, Math.round(this.sampleRate * MAX_BUFFERED_SECONDS));
    if (state.sampleCount - state.droppedSamples > maxBuffered) {
      let drop = 0;
      while (drop < state.chunks.length && state.sampleCount - state.droppedSamples > maxBuffered) {
        const chunk = state.chunks[drop];
        if (!chunk) break;
        state.droppedSamples += chunk.length;
        drop++;
      }
      if (drop > 0) {
        state.chunks.splice(0, drop);
        if (state.transcribedUntil < state.droppedSamples) {
          state.transcribedUntil = state.droppedSamples;
        }
        this.deps.log.warn('meeting live audio buffer exceeded cap; dropped oldest audio', {
          source,
          droppedChunks: drop,
          sampleRate: this.sampleRate,
        });
      }
    }
  }

  /** Mute/unmute the microphone capture without stopping the recording. */
  setMute(muted: boolean): void {
    if (this.disposed || !this.isRecording) return;
    this.deps.command({ type: 'mute', muted });
  }

  async stop(): Promise<void> {
    const id = this.meetingId;
    if (!id || !this.isRecording) return;
    this.clearTimer();
    this.state.finalize();
    // Persist `finalizing` so emitState's attached meeting reflects the drain.
    try {
      this.deps.db.updateMeeting(id, { status: 'finalizing' });
    } catch (err) {
      this.deps.log.warn('meeting finalizing status persist failed', { message: (err as Error).message });
    }
    this.emitState('finalizing');
    this.deps.command({ type: 'end' });
    // Grace period so the renderer's final chunk lands before we finalize.
    this.clearFinalizeTimer();
    this.finalizeTimer = setTimeout(() => {
      this.finalizeTimer = null;
      void this.finalize(id);
    }, FINALIZE_GRACE_MS);
  }

  /** Called when the renderer confirms capture stopped; finalizes immediately. */  onCaptureStopped(): void {
    if (this.disposed) return;
    const id = this.meetingId;
    if (id && this.state.state.status === 'finalizing') {
      // The renderer already flushed: skip the grace timer and finalize now.
      this.clearFinalizeTimer();
      void this.finalize(id);
    }
  }

  async cancel(): Promise<void> {
    const id = this.meetingId;
    if (!id) return;
    this.clearTimer();
    this.clearFinalizeTimer();
    this.deps.command({ type: 'cancel' });
    this.closeWriters();
    this.resetSession();
    removeMeetingAudioFiles(this.deps.meetingsDir, id);
    try {
      this.deps.db.updateMeeting(id, { status: 'error', error: 'cancelled' });
    } catch (err) {
      this.deps.log.warn('meeting cancel status persist failed', { message: (err as Error).message });
    }
    this.emitUpdate({ kind: 'error', meetingId: id, status: 'error', error: 'cancelled' });
    this.state.reset();
  }

  /** Report an unrecoverable capture failure (device lost, getDisplayMedia failed). */
  failCapture(message: string): void {
    const id = this.meetingId;
    if (!id) return;
    this.clearTimer();
    this.clearFinalizeTimer();
    this.closeWriters();
    this.resetSession();
    removeMeetingAudioFiles(this.deps.meetingsDir, id);
    try {
      this.deps.db.updateMeeting(id, { status: 'error', error: message });
    } catch (err) {
      this.deps.log.warn('meeting capture-error persist failed', { message: (err as Error).message });
    }
    this.state.fail(message);
    this.emitUpdate({ kind: 'error', meetingId: id, status: 'error', error: message });
    this.deps.log.error('meeting capture failed', { id, message });
    this.state.reset();
  }

  /** Stop timers and the writers; further capture/finalize work is abandoned. */
  shutdown(): void {
    this.disposed = true;
    this.clearTimer();
    this.clearFinalizeTimer();
    // The app is quitting: a coalesced live update no longer has a window to reach.
    this.clearSegmentFlush();
    this.closeWriters();
    this.resetSession();
    // Stop paying for a transcription nobody is waiting for.
    this.asrAbort?.abort();
    this.asrAbort = null;
  }

  private async finalize(id: string): Promise<void> {
    if (this.disposed) return;
    if (this.finalizingIds.has(id)) return;
    this.finalizingIds.add(id);
    try {
      await this.waitForIdleTranscription();
      // A cancelled/failed/replaced session must not close writers or touch the DB.
      if (this.disposed || this.meetingId !== id) return;
      this.closeWriters();
      await this.transcribePending(true);
      // B-5: a cancelled/failed session must not write a done meeting.
      if (this.disposed || this.meetingId !== id) return;

      const totalSamples = Math.max(this.sources.mic.sampleCount, this.sources.system.sampleCount);
      const durationMs = this.sampleRate > 0 ? Math.round((totalSamples / this.sampleRate) * 1000) : 0;
      let segments: MeetingSegment[] = [];
      try {
        segments = this.deps.db.listSegments(id);
      } catch (err) {
        this.deps.log.warn('meeting listSegments failed', { message: (err as Error).message });
      }
      const rawTranscript = transcriptText(segments);

      if (!rawTranscript.trim() && this.asrError) {
        // D-3: an empty transcript caused by ASR failure is an error, not a done.
        const message = this.asrError;
        this.deps.db.updateMeeting(id, {
          status: 'error',
          error: message,
          endedAt: new Date().toISOString(),
          durationMs,
          provider: this.deps.getAsr().id,
          audioPath: this.audioPathFor(id, 'mic'),
        });
        this.state.fail(message);
        this.emitUpdate({ kind: 'error', meetingId: id, status: 'error', error: message });
        this.deps.log.warn('meeting finalized with no transcript due to ASR error', { id, message });
        return;
      }

      let refined = { transcript: rawTranscript, summary: '', actionItems: '', note: null as string | null };
      if (rawTranscript.trim()) {
        // Only the detected language is needed from the segments; passing the
        // array kept every segment alive (and reachable from the async frame)
        // for the whole refine, which can take minutes.
        const detectedLanguage = segments.find((s) => s.language)?.language ?? null;
        refined = await this.refine(id, rawTranscript, detectedLanguage);
      }
      if (this.disposed || this.meetingId !== id) return;

      this.deps.db.updateMeeting(id, {
        status: 'done',
        endedAt: new Date().toISOString(),
        durationMs,
        transcript: refined.transcript,
        summary: refined.summary || null,
        actionItems: refined.actionItems || null,
        provider: this.deps.getAsr().id,
        audioPath: this.audioPathFor(id, 'mic'),
        // A transcript that was never cleaned is still the meeting's text, but
        // it is the raw ASR output; the user is told rather than left to guess.
        error: refined.note,
      });
      try {
        this.createTodosFromActionItems(id, refined.actionItems);
      } catch (err) {
        this.deps.log.warn('failed to create todos from action items', { message: (err as Error).message });
      }
      this.state.complete();
      let meeting: Meeting | undefined;
      try {
        meeting = this.deps.db.getMeeting(id) ?? undefined;
      } catch (err) {
        this.deps.log.warn('meeting reload failed', { message: (err as Error).message });
      }
      this.emitUpdate({ kind: 'done', meetingId: id, status: 'done', meeting });
      this.deps.log.info('meeting finalized', { id, durationMs, words: countWords(refined.transcript) });
    } catch (err) {
      const message = (err as Error).message;
      this.deps.log.error('meeting finalize failed', { message });
      try {
        this.deps.db.updateMeeting(id, { status: 'error', error: message });
      } catch (e) {
        this.deps.log.warn('meeting error persist failed', { message: (e as Error).message });
      }
      this.state.fail(message);
      try {
        this.emitUpdate({ kind: 'error', meetingId: id, status: 'error', error: message });
      } catch {
        /* ignore */
      }
    } finally {
      this.finalizingIds.delete(id);
      // Only the session this finalize belongs to may clear state/reset.
      if (this.meetingId === id) {
        this.resetSession();
        this.state.reset();
      }
    }
  }

  private async refine(
    id: string,
    rawTranscript: string,
    // The language the segments reported: the ASR's own detection is not always
    // the configured language. The configured one is the fallback when null.
    detectedLanguage: string | null = null,
  ): Promise<{ transcript: string; summary: string; actionItems: string; note: string | null }> {
    const settings = this.deps.getSettings();
    const llm = this.deps.getLlm();
    const title = this.deps.db.getMeeting(id)?.title;
    const language = resolveEffectiveLanguage(settings.asr.language, detectedLanguage);
    const locale =
      language === 'en'
        ? ''
        : (settings.formatting.locale || '').trim() || defaultLocaleFor(language);
    const promptCtx = { language, locale };

    // A transcript that fits one refine call is still refined in one pass: the
    // model returns the cleaned transcript, the summary and the action items
    // together. "Fits" is measured against the model window (L2), not a fixed
    // character count: the refine reply echoes the whole transcript, so a local
    // 4 k window only holds ~6 k chars. With `chunkedSummary` off the legacy
    // 12 000-char rule is kept exactly.
    const chunked = settings.meetings.chunkedSummary;
    const summaryBudget = flowTokenBudget(settings, 'meetingSummary');
    const usableWindow = summaryBudget.inputTokens + summaryBudget.outputTokens;
    const transcriptTokens = estimateTokens(rawTranscript);
    // The legacy 12 000-character split is only needed when chunked mode is off;
    // computing it unconditionally split the whole transcript a second time on
    // every finalize even though chunked mode (the default) never read it.
    const legacyChunks = chunked ? null : chunkTranscript(rawTranscript, CLEAN_CHUNK_CHARS);
    const singlePass = chunked ? fitsSingleRefine(transcriptTokens, usableWindow) : legacyChunks!.length <= 1;
    if (singlePass) {
      // On a small window the prompt bounds what the refine may echo; on a large
      // one the output cap does (the echo plus the summary must fit it).
      const refineMaxTokens = chunked
        ? Math.min(MAX_REFINE_TOKENS, Math.max(256, usableWindow - transcriptTokens))
        : MAX_REFINE_TOKENS;
      return this.refineSinglePass(llm, rawTranscript, title, promptCtx, refineMaxTokens);
    }

    // A long meeting does not fit: echoing the whole cleaned transcript inside
    // one JSON object exhausts the output budget, so the provider gives up and
    // the meeting was saved with the raw ASR text while only the summary was
    // polished. Clean the transcript in parts instead, then summarise it.
    // L3: with chunkedSummary on, the clean call requests MAX_CLEAN_TOKENS
    // explicitly (not the generic `llm.maxTokens`) and the part size is derived
    // from that same even split, so the prompt + echo fit the window and a
    // one-hour meeting stays under the 12-part cap. The setting off keeps today's
    // 12 000-char / 8 192-token constants.
    const cleanBudget = chunked
      ? flowTokenBudget({ llm: { ...settings.llm, maxTokens: MAX_CLEAN_TOKENS } }, 'meetingClean')
      : null;
    const cleanChunkChars = cleanBudget ? cleanChunkCharsFor(cleanBudget.inputTokens) : CLEAN_CHUNK_CHARS;
    const cleanMaxTokens = cleanBudget ? cleanBudget.outputTokens : MAX_CLEAN_TOKENS;
    const allChunks = cleanBudget
      ? chunkTranscript(rawTranscript, cleanChunkChars)
      : (legacyChunks ?? chunkTranscript(rawTranscript, CLEAN_CHUNK_CHARS));
    if (allChunks.length > MAX_CLEAN_CHUNKS) {
      // Never silently drop the tail: it stays in the transcript as spoken, with
      // a warning here and the user-visible "partly cleaned" note below.
      this.deps.log.warn('meeting transcript is longer than the cleaning budget allows; the tail is kept as spoken', {
        parts: allChunks.length,
        cleanedParts: MAX_CLEAN_CHUNKS,
        chunkChars: cleanChunkChars,
      });
    }
    const chunks = allChunks.slice(0, MAX_CLEAN_CHUNKS);
    this.deps.log.info('meeting transcript is long; cleaning it in parts', {
      parts: chunks.length,
      chunkedSummary: chunked,
    });
    const parts: string[] = [];
    let cleaned = 0;
    for (const chunk of chunks) {
      try {
        const output = await this.complete(llm, buildMeetingCleanMessages(chunk, title, promptCtx), cleanMaxTokens);
        const part = parseMeetingClean(output);
        if (part) {
          parts.push(part);
          cleaned++;
        } else {
          parts.push(chunk);
        }
      } catch (err) {
        parts.push(chunk);
        this.deps.log.warn('meeting transcript part was not cleaned; it is kept as spoken', {
          message: (err as Error).message,
        });
      }
    }
    // Audio and text are never lost: a part beyond the cap was never sent to the
    // model, so it joins the transcript exactly as it was spoken.
    const tail = allChunks.slice(MAX_CLEAN_CHUNKS).join('\n');
    const transcript = [parts.join('\n'), tail].filter((part) => part.length > 0).join('\n');
    const summary = await this.summarize(llm, transcript, title, promptCtx, settings);
    return {
      transcript,
      summary: summary.summary,
      actionItems: summary.actionItems,
      note:
        cleaned === allChunks.length
          ? null
          : cleaned > 0
            ? TRANSCRIPT_PARTLY_CLEANED
            : TRANSCRIPT_NOT_CLEANED,
    };
  }

  /**
   * The one-call refine for a transcript that fits a single refine call.
   *
   * L4: when the call succeeds but returns no summary/action items, the failure
   * retry reuses the transcript that call already produced instead of sending
   * the raw transcript again; only a call that returned nothing reusable falls
   * back to a summary-only pass over the raw text.
   */
  private async refineSinglePass(
    llm: LlmProvider,
    rawTranscript: string,
    title: string | null | undefined,
    promptCtx: MeetingPromptContext,
    maxTokens: number,
  ): Promise<{ transcript: string; summary: string; actionItems: string; note: string | null }> {
    let received: MeetingRefinement | null = null;
    try {
      const output = await this.complete(
        llm,
        buildMeetingRefineMessages(rawTranscript, title, promptCtx),
        maxTokens,
      );
      received = parseMeetingRefinement(output, rawTranscript);
      if (received.summary || received.actionItems) {
        return {
          transcript: received.transcript,
          summary: received.summary,
          actionItems: received.actionItems,
          note: received.hasTranscript ? null : TRANSCRIPT_NOT_CLEANED,
        };
      }
      this.deps.log.warn('meeting refine produced no summary; reusing the transcript it returned', {
        cleanedTranscript: received.hasTranscript,
      });
    } catch (err) {
      this.deps.log.warn('meeting refine failed; falling back to a summary-only pass', {
        message: (err as Error).message,
      });
    }
    // Reuse what the first call already produced; a fresh transcript is only sent
    // when the call threw and there is truly nothing to reuse (L4).
    const reusable = received?.hasTranscript ? received.transcript : rawTranscript;
    const summary = await this.summaryOnly(llm, reusable, title, promptCtx);
    return {
      transcript: reusable,
      summary: summary.summary,
      actionItems: summary.actionItems,
      note: received?.hasTranscript ? null : TRANSCRIPT_NOT_CLEANED,
    };
  }

  /**
   * The summary and action items for a cleaned transcript.
   *
   * A transcript that fits one summary call keeps the single-pass path. A
   * longer one is summarised part by part and the parts are merged (L3), so a
   * one-hour meeting is never silently truncated to the model's window. With
   * `meetings.chunkedSummary` off the legacy single call is used, exactly as
   * before.
   */
  private async summarize(
    llm: LlmProvider,
    transcript: string,
    title: string | null | undefined,
    promptCtx: MeetingPromptContext,
    settings: Settings,
  ): Promise<{ summary: string; actionItems: string }> {
    if (!settings.meetings.chunkedSummary) {
      return this.summaryOnly(llm, transcript, title, promptCtx);
    }
    const budget = flowTokenBudget(settings, 'meetingSummary');
    const chunks = chunkTranscript(transcript, summaryChunkCharsFor(budget.inputTokens));
    if (chunks.length <= 1) return this.summaryOnly(llm, transcript, title, promptCtx);
    return this.summaryByChunks(llm, transcript, chunks, title, promptCtx, settings, budget);
  }

  /**
   * Map-reduce summary: one summary call per part, then one merge call.
   *
   * A failed part is logged and left out of the merge; if every part failed the
   * single-pass summary is retried, and if the merge itself fails the partial
   * summaries are combined, so the meeting always ends up with a summary and
   * action items when the model produced anything at all.
   */
  private async summaryByChunks(
    llm: LlmProvider,
    transcript: string,
    chunks: ReadonlyArray<string>,
    title: string | null | undefined,
    promptCtx: MeetingPromptContext,
    settings: Settings,
    budget: TokenBudget,
  ): Promise<{ summary: string; actionItems: string }> {
    const contextTokens = resolveContextTokens(settings);
    const options = {
      ...promptCtx,
      title,
      contextTokens,
      maxOutputTokens: budget.outputTokens,
    };
    const parts: Array<{ summary: string; actionItems: string }> = [];
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      if (!chunk) continue;
      try {
        const output = await this.complete(
          llm,
          buildMeetingSummaryChunkMessages(chunk, { ...options, index: i + 1, total: chunks.length }),
          budget.outputTokens,
        );
        const part = parseMeetingSummary(output);
        if (part.summary || part.actionItems) {
          parts.push(part);
        } else {
          this.deps.log.warn('meeting summary part produced nothing', { part: i + 1, total: chunks.length });
        }
      } catch (err) {
        this.deps.log.warn('meeting summary part failed', {
          part: i + 1,
          total: chunks.length,
          message: (err as Error).message,
        });
      }
    }
    if (parts.length === 0) {
      this.deps.log.warn('every meeting summary part failed; retrying the single-pass summary');
      return this.summaryOnly(llm, transcript, title, promptCtx);
    }
    const single = parts.length === 1 ? parts[0] : undefined;
    if (single) return single;
    try {
      const merged = await this.complete(
        llm,
        buildMeetingSummaryMergeMessages(parts, options),
        budget.outputTokens,
      );
      const summary = parseMeetingSummary(merged);
      if (summary.summary || summary.actionItems) return summary;
      this.deps.log.warn('meeting summary merge produced nothing; keeping the partial summaries');
    } catch (err) {
      this.deps.log.warn('meeting summary merge failed; keeping the partial summaries', {
        message: (err as Error).message,
      });
    }
    return combineSummaryParts(parts);
  }

  /** One LLM call with the meeting's timeout and a cancellation. */
  private async complete(
    llm: LlmProvider,
    messages: ChatMessage[],
    maxTokens: number,
  ): Promise<string> {
    const settings = this.deps.getSettings();
    const controller = new AbortController();
    return withTimeout(
      llm.complete(messages, {
        temperature: settings.llm.temperature,
        maxTokens,
        json: true,
        signal: controller.signal,
      }),
      SUMMARY_TIMEOUT_MS,
      () => controller.abort(),
    );
  }

  /**
   * The summary and the action items for a transcript.
   *
   * This pass never echoes the transcript back, so it fits in its budget
   * however long the meeting was.
   */
  private async summaryOnly(
    llm: LlmProvider,
    transcript: string,
    title: string | null | undefined,
    promptCtx: MeetingPromptContext,
  ): Promise<{ summary: string; actionItems: string }> {
    try {
      const output = await this.complete(
        llm,
        buildMeetingSummaryMessages(transcript, title, promptCtx),
        MAX_SUMMARY_TOKENS,
      );
      const summary = parseMeetingSummary(output);
      return { summary: summary.summary, actionItems: summary.actionItems };
    } catch (err) {
      this.deps.log.warn('meeting summary failed', { message: (err as Error).message });
      return { summary: '', actionItems: '' };
    }
  }

  /**
   * The recognition-bias prompt, reused until the dictionary or contacts change.
   *
   * `listDictionary`/`listContacts` return cached arrays whose identity changes
   * exactly when their cache is invalidated, so identity is the revision. The
   * window transcription runs every 12 s; rebuilding the sorted, joined
   * vocabulary on every pass was pure short-lived allocation.
   */
  private recognitionPrompt(): string {
    const dictionary = this.deps.db.listDictionary();
    const contacts = this.deps.db.listContacts();
    const cached = this.promptCache;
    if (cached && cached.dictionary === dictionary && cached.contacts === contacts) {
      return cached.prompt;
    }
    const prompt = dictionaryPrompt(selectDictionary(dictionary), {
      pinnedWords: contactVocabulary(contacts),
    });
    this.promptCache = { dictionary, contacts, prompt };
    return prompt;
  }

  /** Transcribe each source's pending audio window (sequentially). */
  private async transcribePending(final: boolean): Promise<void> {
    if (this.transcribing || this.disposed) return;
    const id = this.meetingId;
    if (!id) return;

    const pending = SOURCES.some((source) => {
      const state = this.sources[source];
      return state.sampleCount - state.transcribedUntil >= (final ? 1 : MIN_WINDOW_SAMPLES);
    });
    if (!pending) return;

    this.transcribing = true;
    try {
      const settings = this.deps.getSettings();
      // Bias recognition toward the user's vocabulary for every window. Saved
      // contact names and aliases are pinned so they survive the budget cut.
      // The prompt is cached: this runs every 12 s and the dictionary/contacts
      // only change when their cached arrays are invalidated.
      const prompt = this.recognitionPrompt();
      for (const source of SOURCES) {
        if (this.disposed || this.meetingId !== id) return;
        const state = this.sources[source];
        const from = state.transcribedUntil;
        const end = state.sampleCount;
        if (end - from < (final ? 1 : MIN_WINDOW_SAMPLES)) continue;

        const window = this.sliceSamples(source, from, end);
        if (window.length === 0) continue;

        const abort = new AbortController();
        this.asrAbort = abort;
        try {
          const transcript = await this.deps.getAsr().transcribe(window, this.sampleRate, {
            language: settings.asr.language,
            prompt: prompt || undefined,
            signal: abort.signal,
            timeoutMs: ASR_TIMEOUT_MS,
          });
          // B-5: a late in-flight transcription must not land in a finalized session.
          if (this.disposed || this.meetingId !== id) return;
          // B-13: a successful window clears any earlier failure.
          this.asrError = null;
          const text = transcript.text.trim();
          if (text) {
            const startMs = Math.round((from / this.sampleRate) * 1000);
            const endMs = Math.round((end / this.sampleRate) * 1000);
            const segment: MeetingSegment = {
              id: newId(),
              meetingId: id,
              startMs,
              endMs,
              text,
              isFinal: true,
              speaker: this.speakerFor(source, window),
              // The language the ASR reported for this window: a Spanish
              // meeting is refined and summarised in Spanish, not in the
              // configured language.
              language: transcript.language ?? null,
            };
            this.deps.db.insertSegment(segment);
            this.emitUpdate({ kind: 'segment', meetingId: id, status: 'recording', segment });
          }
          state.transcribedUntil = Math.max(state.transcribedUntil, end);
          this.dropTranscribed(source);
        } catch (err) {
          // The session was shut down mid-request: there is nothing to report.
          if (abort.signal.aborted) return;
          this.asrError = (err as Error).message;
          this.deps.log.warn('meeting window transcription failed', { source, message: this.asrError });
          // B-2: advance the watermark so a failed window is not retained and
          // retried forever; the error is still surfaced at finalize.
          state.transcribedUntil = Math.max(state.transcribedUntil, end);
          this.dropTranscribed(source);
        } finally {
          if (this.asrAbort === abort) this.asrAbort = null;
          if (this.windowScratch.length > this.sampleRate * MAX_RETAINED_SCRATCH_SECONDS) {
            this.windowScratch = new Float32Array(0);
          }
        }
      }
    } finally {
      this.transcribing = false;
    }
  }

  /** Release chunks fully below a source's transcribed watermark (B-3). */
  private dropTranscribed(source: MeetingAudioSource): void {
    const state = this.sources[source];
    let drop = 0;
    while (drop < state.chunks.length) {
      const chunk = state.chunks[drop];
      if (!chunk || state.droppedSamples + chunk.length > state.transcribedUntil) break;
      state.droppedSamples += chunk.length;
      drop++;
    }
    if (drop > 0) state.chunks.splice(0, drop);
  }

  /**
   * Copy a source's absolute sample range [from, to) out of its retained chunks.
   *
   * The result is a view over a reusable scratch buffer (A5). A window is
   * consumed by exactly one ASR call and one speaker analysis and never retained
   * past them, so the next window reuses the allocation instead of producing a
   * fresh ~2.3 MB array per window per source at 48 kHz.
   */
  private sliceSamples(source: MeetingAudioSource, from: number, to: number): Float32Array {
    const state = this.sources[source];
    const start = Math.max(from, state.droppedSamples);
    const end = Math.min(to, state.sampleCount);
    const length = Math.max(0, end - start);
    if (this.windowScratch.length < length) this.windowScratch = new Float32Array(length);
    const out = this.windowScratch;
    let chunkOffset = state.droppedSamples;
    let written = 0;
    for (const chunk of state.chunks) {
      const chunkStart = chunkOffset;
      const chunkEnd = chunkOffset + chunk.length;
      chunkOffset = chunkEnd;
      if (chunkEnd <= start) continue;
      if (chunkStart >= end) break;
      const localStart = Math.max(0, start - chunkStart);
      const localEnd = Math.min(chunk.length, end - chunkStart);
      if (localEnd > localStart) {
        out.set(chunk.subarray(localStart, localEnd), written);
        written += localEnd - localStart;
      }
    }
    return out.subarray(0, written);
  }

  private async waitForIdleTranscription(): Promise<void> {
    const deadline = Date.now() + 20_000;
    while (this.transcribing && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (this.transcribing) {
      // B-3: never silently drop the final window; surface the skip instead.
      this.deps.log.warn(
        'meeting finalize timed out waiting for the in-flight transcription; the final window may be skipped',
      );
    }
  }

  /** Turn the meeting's action items into Todos (skipping duplicates). */
  private createTodosFromActionItems(meetingId: string, actionItems: string): void {
    const titles = parseActionItems(actionItems);
    if (titles.length === 0) return;
    const existing = new Set(this.deps.db.listTodosForMeeting(meetingId).map((t) => t.title));
    const now = new Date().toISOString();
    titles.forEach((title, index) => {
      if (existing.has(title)) return;
      this.deps.db.upsertTodo({
        id: newId(),
        meetingId,
        title,
        status: 'open',
        sortOrder: index,
        createdAt: now,
        modifiedAt: now,
      });
    });
  }

  private closeWriters(): void {
    for (const source of SOURCES) {
      const state = this.sources[source];
      try {
        // Flush the resampler's carried remainder so the file ends with the same
        // samples a whole-file resample would (A2).
        if (state.writer && state.resampler) {
          const tail = state.resampler.flush();
          if (tail && tail.length > 0) state.writer.write(tail);
        }
      } catch (err) {
        this.deps.log.warn('meeting wav tail flush failed', { source, message: (err as Error).message });
      }
      state.resampler = null;
      try {
        state.writer?.close();
      } catch (err) {
        this.deps.log.warn('meeting wav close failed', { source, message: (err as Error).message });
      }
      state.writer = null;
    }
  }

  private resetSession(): void {
    this.meetingId = null;
    this.sources = { mic: newSourceState(), system: newSourceState() };
    this.speakerTracker = new SpeakerTracker();
    this.speakerNames = {};
    this.windowScratch = new Float32Array(0);
    this.asrError = null;
  }

  private audioPathFor(id: string, source: MeetingAudioSource): string {
    return join(this.deps.meetingsDir, `${id}.${source}.wav`);
  }

  private clearTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private clearFinalizeTimer(): void {
    if (this.finalizeTimer) {
      clearTimeout(this.finalizeTimer);
      this.finalizeTimer = null;
    }
  }

  private emitState(status: MeetingStatus, id = this.meetingId): void {
    if (!id) return;
    let meeting: Meeting | undefined;
    try {
      meeting = this.deps.db.getMeeting(id) ?? undefined;
    } catch {
      meeting = undefined;
    }
    this.emitUpdate({ kind: 'state', meetingId: id, status, meeting });
  }

  /**
   * Send one update, coalescing live segment events (D1).
   *
   * A segment update fires up to twice per transcription window (one per capture
   * source) and `renameSpeaker` used to fire one per affected segment; every one
   * of them makes the Hub reload its meeting list, which reads the whole meeting
   * table. They are rate-limited to one per {@link UPDATE_COALESCE_MS} with a
   * trailing flush, so a burst is collapsed and the last state always lands.
   * Lifecycle updates (`state`, `done`, `error`) are delivered immediately, after
   * any pending segment, so the renderer still sees the transcript in order.
   */
  private emitUpdate(update: MeetingUpdate): void {
    if (update.kind !== 'segment') {
      this.flushSegmentUpdate();
      this.deps.emit(update);
      return;
    }
    const pending = this.pendingSegmentUpdate;
    if (pending && pending.meetingId !== update.meetingId) this.flushSegmentUpdate();
    this.pendingSegmentUpdate = update;
    const elapsed = Date.now() - this.lastSegmentEmitAt;
    if (elapsed >= UPDATE_COALESCE_MS) {
      this.flushSegmentUpdate();
      return;
    }
    if (!this.segmentFlushTimer) {
      this.segmentFlushTimer = setTimeout(() => {
        this.segmentFlushTimer = null;
        this.flushSegmentUpdate();
      }, UPDATE_COALESCE_MS - elapsed);
    }
  }

  /** Deliver the pending segment update, if any (the throttle's trailing edge). */
  private flushSegmentUpdate(): void {
    if (this.segmentFlushTimer) {
      clearTimeout(this.segmentFlushTimer);
      this.segmentFlushTimer = null;
    }
    const pending = this.pendingSegmentUpdate;
    if (!pending) return;
    this.pendingSegmentUpdate = null;
    this.lastSegmentEmitAt = Date.now();
    this.deps.emit(pending);
  }

  /** Drop a pending segment update without delivering it (app shutdown only). */
  private clearSegmentFlush(): void {
    if (this.segmentFlushTimer) {
      clearTimeout(this.segmentFlushTimer);
      this.segmentFlushTimer = null;
    }
    this.pendingSegmentUpdate = null;
  }
}

/**
 * Character size of one cleaning part, derived from the model's window.
 *
 * `meetingClean` splits the usable window evenly because the reply echoes the
 * transcript back: `inputTokens` bounds the prompt and `outputTokens` the echo
 * (see `flowTokenBudget`), so a part of this size can always be reproduced. The
 * legacy 12 000-char part is the ceiling, so a wide window keeps today's part
 * size instead of building one huge prompt.
 */
function cleanChunkCharsFor(inputTokens: number): number {
  const fit = (inputTokens - CLEAN_RESERVE_TOKENS) * CHARS_PER_TOKEN;
  return Math.min(CLEAN_CHUNK_CHARS, Math.max(MIN_CLEAN_CHUNK_CHARS, fit));
}

/**
 * Whether the whole meeting fits one refine call.
 *
 * The refine reply is the cleaned transcript (the echo), so the model window must
 * hold the transcript twice plus the prompt wrapper and the summary/action items;
 * the echo must also fit the refine output cap. On the default budgets this puts
 * the threshold at ~6 100 chars on a local 4 k window and ~30 700 chars on a
 * remote 32 k window.
 */
function fitsSingleRefine(transcriptTokens: number, usableWindowTokens: number): boolean {
  return (
    transcriptTokens * 2 + REFINE_PROMPT_TOKENS + REFINE_SUMMARY_TOKENS <= usableWindowTokens &&
    transcriptTokens + REFINE_SUMMARY_TOKENS <= MAX_REFINE_TOKENS
  );
}

/** Character size of one summary part, derived from the model's window. */
function summaryChunkCharsFor(inputTokens: number): number {
  return Math.max(MIN_SUMMARY_CHUNK_CHARS, (inputTokens - SUMMARY_PROMPT_TOKENS) * CHARS_PER_TOKEN);
}

/** Join partial summaries/action items when the merge call itself failed. */
function combineSummaryParts(parts: ReadonlyArray<{ summary: string; actionItems: string }>): {
  summary: string;
  actionItems: string;
} {
  const summaries = parts.map((part) => part.summary.trim()).filter((text) => text.length > 0);
  const seen = new Set<string>();
  const actions: string[] = [];
  for (const part of parts) {
    for (const line of part.actionItems.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '' || seen.has(trimmed)) continue;
      seen.add(trimmed);
      actions.push(trimmed);
    }
  }
  return { summary: summaries.join('\n\n'), actionItems: actions.join('\n') };
}

/**
 * Streaming equivalent of `resampleLinear` (packages/providers/src/audio/wav.ts),
 * used to write a meeting WAV at a lower rate than the capture (A2).
 *
 * Resampling each ~1 s flush chunk independently restarts the box filter at
 * every boundary: the chunk's last incomplete window is dropped, so the file is
 * not a whole-file resample. This class carries the incomplete window (and the
 * interpolation phase when up-sampling) into the next chunk and flushes the tail
 * on close, so the concatenated output is exactly the array `resampleLinear`
 * would return for the whole stream. It mirrors the renderer's `Downsampler`
 * (`renderer/recorder/recorder.ts`) and generalises it to any rate pair.
 */
class StreamingResampler {
  /** Output samples per input sample. */
  private readonly ratio: number;
  /** Input samples the next output window still needs. */
  private carry = new Float32Array(0);
  private carryLength = 0;
  /** Reusable output buffer for `push()`, sliced via subarray. */
  private outScratch = new Float32Array(0);
  /** Index of `carry[0]` in the whole capture. */
  private base = 0;
  /** Index of the next output sample in the whole output stream. */
  private next = 0;
  /** The newest completed output, held back until a newer one or the flush. */
  private heldIndex = -1;
  private heldValue = 0;

  constructor(fromRate: number, toRate: number) {
    this.ratio = toRate / fromRate;
  }

  /** Append a captured block and return the output samples it completed. */
  push(block: Float32Array): Float32Array | null {
    if (block.length === 0) return null;
    const carry = this.carry;
    const carryLen = this.carryLength;
    const base = this.base;
    const available = base + carryLen + block.length;
    const neededOut = Math.ceil((carryLen + block.length) * this.ratio) + 4;
    if (this.outScratch.length < neededOut) {
      this.outScratch = new Float32Array(neededOut);
    }
    const out = this.outScratch;
    let count = 0;
    // A previously held output is older than everything below: release it too,
    // because a new newest output takes its place.
    if (this.heldIndex >= 0) out[count++] = this.heldValue;
    const firstNew = count;
    for (;;) {
      const value = this.sampleAt(available, base, carry, carryLen, block, this.next);
      if (value === null) break;
      out[count++] = value;
      this.next++;
    }
    const keepFrom = Math.min(available, Math.floor(this.next / this.ratio));
    const keep = Math.max(0, available - keepFrom);
    if (keep > this.carry.length) {
      const nextCarry = new Float32Array(keep);
      const offset = keepFrom - base;
      if (offset >= carryLen) {
        const blockStart = offset - carryLen;
        nextCarry.set(block.subarray(blockStart, blockStart + keep), 0);
      } else {
        const fromCarry = carryLen - offset;
        nextCarry.set(carry.subarray(offset, carryLen), 0);
        nextCarry.set(block, fromCarry);
      }
      this.carry = nextCarry;
    } else if (keep > 0) {
      const offset = keepFrom - base;
      if (offset >= carryLen) {
        const blockStart = offset - carryLen;
        this.carry.set(block.subarray(blockStart, blockStart + keep), 0);
      } else {
        const fromCarry = carryLen - offset;
        if (offset > 0) this.carry.copyWithin(0, offset, carryLen);
        this.carry.set(block, fromCarry);
      }
    }
    this.carryLength = keep;
    this.base = keepFrom;
    if (count === firstNew) return null;
    // Hold the newest completion back so the final length is chosen by the same
    // `Math.round(total * ratio)` rule the provider uses, instead of overshooting.
    this.heldIndex = this.next - 1;
    this.heldValue = out[count - 1] ?? 0;
    return count - 1 > 0 ? out.subarray(0, count - 1) : null;
  }

  /** The output samples still buffered once the capture has ended. */
  flush(): Float32Array | null {
    const total = this.base + this.carryLength;
    const length = Math.round(total * this.ratio);
    const first = this.heldIndex >= 0 ? this.heldIndex : this.next;
    const heldValue = this.heldValue;
    this.heldIndex = -1;
    this.heldValue = 0;
    if (length <= first) {
      // The held output was the extra one a mid-stream count allows for.
      this.next = length;
      this.carry = new Float32Array(0);
      this.carryLength = 0;
      this.outScratch = new Float32Array(0);
      this.base = total;
      return null;
    }
    const carry = this.carry;
    const carryLen = this.carryLength;
    const base = this.base;
    const out = new Float32Array(length - first);
    let written = 0;
    let i = first;
    if (i < this.next) {
      // A completed (held) window: its input is already gone from the carry.
      out[written++] = heldValue;
      i++;
    }
    for (; i < length; i++) out[written++] = this.tailSample(total, base, carry, carryLen, i);
    this.next = length;
    this.carry = new Float32Array(0);
    this.carryLength = 0;
    this.outScratch = new Float32Array(0);
    this.base = total;
    return out;
  }

  /** One output sample, or null while its input window is still incomplete. */
  private sampleAt(
    available: number,
    base: number,
    carry: Float32Array,
    carryLen: number,
    block: Float32Array,
    index: number,
  ): number | null {
    if (this.ratio < 1) {
      // Down-sampling: average each output over its input window (box filter).
      const start = Math.floor(index / this.ratio);
      const end = Math.floor((index + 1) / this.ratio);
      if (end > available) return null;
      let sum = 0;
      let samples = 0;
      for (let i = start; i < end; i++) {
        const offset = i - base;
        sum += offset < carryLen ? (carry[offset] ?? 0) : (block[offset - carryLen] ?? 0);
        samples++;
      }
      if (samples > 0) return sum / samples;
      if (start >= available) return 0;
      const offset = start - base;
      return offset < carryLen ? (carry[offset] ?? 0) : (block[offset - carryLen] ?? 0);
    }
    // Up-sampling: linear interpolation between the two surrounding samples.
    const src = index / this.ratio;
    const i0 = Math.floor(src);
    const i1 = i0 + 1;
    if (i1 >= available) return null;
    const frac = src - i0;
    const off0 = i0 - base;
    const v0 = off0 < carryLen ? (carry[off0] ?? 0) : (block[off0 - carryLen] ?? 0);
    const off1 = i1 - base;
    const v1 = off1 < carryLen ? (carry[off1] ?? 0) : (block[off1 - carryLen] ?? 0);
    return v0 * (1 - frac) + v1 * frac;
  }

  /** One output sample at the end of the stream, clamping the last input. */
  private tailSample(
    total: number,
    base: number,
    carry: Float32Array,
    carryLen: number,
    index: number,
  ): number {
    if (this.ratio < 1) {
      const start = Math.floor(index / this.ratio);
      const end = Math.min(Math.floor((index + 1) / this.ratio), total);
      let sum = 0;
      let samples = 0;
      for (let i = start; i < end; i++) {
        const off = i - base;
        sum += off >= 0 && off < carryLen ? (carry[off] ?? 0) : 0;
        samples++;
      }
      if (samples > 0) return sum / samples;
      if (start >= total) return 0;
      const off = start - base;
      return off >= 0 && off < carryLen ? (carry[off] ?? 0) : 0;
    }
    const src = index / this.ratio;
    const i0 = Math.floor(src);
    const i1 = Math.min(i0 + 1, total - 1);
    const frac = src - i0;
    const off0 = i0 - base;
    const off1 = i1 - base;
    const a = i0 < total && off0 >= 0 && off0 < carryLen ? (carry[off0] ?? 0) : 0;
    const b = i1 >= 0 && i1 < total && off1 >= 0 && off1 < carryLen ? (carry[off1] ?? 0) : 0;
    return a * (1 - frac) + b * frac;
  }
}

/**
 * Remove a meeting's per-source WAV files (`<id>.mic.wav` + `<id>.system.wav`).
 * Best effort: a missing file (or unavailable directory) is ignored. The id is
 * validated so a renderer-supplied value cannot escape `meetingsDir`.
 */
export function removeMeetingAudioFiles(meetingsDir: string, id: string): void {
  if (!isSafeMeetingId(id)) return;
  for (const source of SOURCES) {
    const target = join(meetingsDir, `${id}.${source}.wav`);
    const rel = relative(meetingsDir, target);
    if (rel.startsWith('..') || isAbsolute(rel)) continue;
    try {
      rmSync(target, { force: true });
    } catch {
      /* ignore: the file may not exist */
    }
  }
}

/** A meeting id is safe when it is a single path segment with no separators. */
function isSafeMeetingId(id: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(id) && !id.startsWith('.');
}

function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        onTimeout?.();
      } catch {
        /* ignore */
      }
      reject(new Error(`timed out after ${ms}ms`));
    }, ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}
