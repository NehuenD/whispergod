import { useRef, useSyncExternalStore } from 'react';
import type { Settings, VoiceProfile, LocalLimits } from '@whispergod/core';

let currentSettings: Settings | null = null;
const listeners = new Set<() => void>();
let offIpc: (() => void) | null = null;
let fetchGeneration = 0;

function notify(): void {
  for (const listener of listeners) listener();
}

function attach(): void {
  if (offIpc) return;
  const gen = ++fetchGeneration;
  offIpc = window.whispergod.onSettingsChanged((next) => {
    currentSettings = next;
    notify();
  });
  void window.whispergod
    .getSettings()
    .then((loaded) => {
      if (gen !== fetchGeneration || listeners.size === 0) return;
      // Preserve a broadcast that already arrived while getSettings was in flight.
      if (currentSettings === null) {
        currentSettings = loaded;
        notify();
      }
    })
    .catch(() => undefined);
}

function detachIfUnused(): void {
  if (listeners.size > 0) return;
  fetchGeneration += 1;
  if (offIpc) {
    offIpc();
    offIpc = null;
  }
  currentSettings = null;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  attach();
  return () => {
    listeners.delete(listener);
    detachIfUnused();
  };
}

export function publishHubSettings(next: Settings): void {
  if (currentSettings === next) return;
  currentSettings = next;
  notify();
}

/** Subscribe directly to live Settings snapshots for imperative draft rebasing. */
export function subscribeHubSettings(onChange: (settings: Settings) => void): () => void {
  let prev = currentSettings;
  return subscribe(() => {
    const next = currentSettings;
    if (next && next !== prev) {
      prev = next;
      onChange(next);
    }
  });
}

/**
 * Subscribe to a derived slice of `Settings`, bailing out cleanly whenever
 * `equals(prevSlice, nextSlice)` holds so unrelated setting edits never cause
 * extra component renders.
 */
export function useHubSettingsSlice<T>(
  selector: (settings: Settings | null) => T,
  equals: (a: T, b: T) => boolean = Object.is,
): T {
  const selectorRef = useRef(selector);
  selectorRef.current = selector;
  const equalsRef = useRef(equals);
  equalsRef.current = equals;
  const cacheRef = useRef<{ initialized: boolean; source: Settings | null; slice: T }>({
    initialized: false,
    source: null,
    slice: undefined as T,
  });

  const getSlice = (): T => {
    const src = currentSettings;
    const cached = cacheRef.current;
    if (cached.initialized && cached.source === src) return cached.slice;
    const nextSlice = selectorRef.current(src);
    if (cached.initialized && equalsRef.current(cached.slice, nextSlice)) {
      cached.source = src;
      return cached.slice;
    }
    cacheRef.current = { initialized: true, source: src, slice: nextSlice };
    return nextSlice;
  };

  return useSyncExternalStore(subscribe, getSlice, getSlice);
}

export function shallowEqualLimits(a: LocalLimits | null, b: LocalLimits | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.weeklyWords === b.weeklyWords;
}

export function stringArraysEqual(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function calendarEqual(
  a: Settings['calendar'] | null,
  b: Settings['calendar'] | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.enabled === b.enabled && a.url === b.url && a.filePath === b.filePath;
}

export function voiceProfileEqual(a: VoiceProfile | null, b: VoiceProfile | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.generatedAt === b.generatedAt &&
    a.headline === b.headline &&
    a.persona === b.persona &&
    a.superpower === b.superpower
  );
}
