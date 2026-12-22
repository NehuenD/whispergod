import type { Settings } from './config.js';

/**
 * What is still missing before the app can do its job.
 *
 * The settings used to be a flat list of controls: a user who had not set up
 * speech-to-text found out by dictating into nothing. These items are the
 * setup steps the app can tell are outstanding, so the settings navigation
 * can say so.
 */
export interface AttentionItem {
  /** The settings section that holds the answer. */
  section: string;
  /** What is missing, in the user's words. */
  label: string;
}

/** True when the configured speech-to-text backend can actually be used. */
export function isAsrConfigured(settings: Settings): boolean {
  if (settings.asr.provider === 'local-whisper-cpp') {
    return Boolean(settings.asr.localWhisperCpp.binaryPath && settings.asr.localWhisperCpp.modelPath);
  }
  if (settings.asr.provider === 'local-speech-cpp') {
    return Boolean(settings.asr.localSpeechCpp.binaryPath && settings.asr.localSpeechCpp.modelPath);
  }
  return Boolean(settings.asr.openai.baseUrl && settings.asr.openai.apiKey && settings.asr.openai.model);
}

/** The local model the active engine loads, when a local engine is active. */
function activeLocalModelPath(settings: Settings): string | null {
  if (settings.asr.provider === 'local-whisper-cpp') return settings.asr.localWhisperCpp.modelPath;
  if (settings.asr.provider === 'local-speech-cpp') return settings.asr.localSpeechCpp.modelPath;
  return null;
}

/**
 * The setup steps that are still outstanding.
 *
 * Only steps the user can act on are listed: a local backend with no model
 * is not configured, and a user who has not chosen a voice style gets the
 * default one rather than a prompt.
 */
export function needsAttention(settings: Settings): AttentionItem[] {
  const items: AttentionItem[] = [];
  if (!isAsrConfigured(settings)) {
    items.push({ section: 's-system', label: 'Speech-to-text is not set up' });
  } else if (!activeLocalModelPath(settings)) {
    items.push({ section: 's-system', label: 'No model is downloaded' });
  }
  if (!settings.formatting.styleId) {
    items.push({ section: 's-general', label: 'No My Voice style is selected' });
  }
  return items;
}

/** The number of outstanding setup steps per settings section. */
export function attentionCounts(settings: Settings): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of needsAttention(settings)) {
    counts[item.section] = (counts[item.section] ?? 0) + 1;
  }
  return counts;
}
