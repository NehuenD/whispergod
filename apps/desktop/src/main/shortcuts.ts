import { globalShortcut } from 'electron';
import { createLogger, isSafeAccelerator, SHORTCUT_REGISTRATION_ORDER, type Settings } from '@whispergod/core';

const log = createLogger('shortcuts', 'warn');

/** True when the accelerator's primary key is Caps Lock. */
function isCapsLock(accelerator: string): boolean {
  return accelerator
    .split('+')
    .map((p) => p.trim().toLowerCase())
    .includes('capslock');
}

export interface ShortcutHandlers {
  onToggle: () => void;
  onCancel: () => void;
  /** Command / polish mode (settings.shortcuts.command). */
  onCommand?: () => void;
  /** Start/stop a Notetaker meeting (settings.shortcuts.meeting). */
  onMeeting?: () => void;
  /** Undo the last paste (settings.shortcuts.undo). */
  onUndo?: () => void;
  /** Paste the last dictation again (settings.shortcuts.pasteLast). */
  onPasteLast?: () => void;
  /** Copy the last dictation to the clipboard (settings.shortcuts.copyLast). */
  onCopyLast?: () => void;
  /** Enter or leave standby (settings.shortcuts.standby). */
  onStandby?: () => void;
  /**
   * Popo: a locked dictation (settings.shortcuts.popo).
   *
   * The fallback path has no key-up, so one press toggles a locked dictation.
   */
  onPopo?: () => void;
  /** Open the Scratchpad (settings.shortcuts.scratchpad). */
  onScratchpad?: () => void;
  /** Open the Screen Lens (settings.shortcuts.lens). */
  onLens?: () => void;
  /** Run a numbered polish prompt (settings.shortcuts.polishPrompts). */
  onPolish?: (action: string) => void;
}

/**
 * Register global shortcuts from settings.
 *
 * This is the fallback path used when the native helper is unavailable; when
 * the helper is present it owns the hotkeys (including key-up for hold-to-talk)
 * and these Electron registrations are skipped.
 */
export function registerShortcuts(settings: Settings, handlers: ShortcutHandlers): string[] {
  globalShortcut.unregisterAll();
  const failed: string[] = [];
  const registered = new Set<string>();

  const bind = (accelerator: string, fn: () => void) => {
    if (!accelerator) return;
    if (!isSafeAccelerator(accelerator)) {
      log.warn('refusing to grab unsafe global accelerator (no modifier and not a function key)', {
        accelerator,
      });
      return;
    }
    // Caps Lock is helper-only: globalShortcut cannot suppress the lock toggle,
    // so grabbing it here would leave the user's caps state stuck.
    if (isCapsLock(accelerator)) {
      log.warn('Caps Lock shortcuts require the native helper; skipping globalShortcut', { accelerator });
      return;
    }
    // Two actions may share an accelerator (e.g. PTT and toggle). Register it
    // once — a second globalShortcut.register would return false and be
    // mis-reported as a failure.
    const key = accelerator.trim().toLowerCase();
    if (registered.has(key)) return;
    registered.add(key);
    try {
      const ok = globalShortcut.register(accelerator, fn);
      if (!ok) failed.push(accelerator);
    } catch {
      failed.push(accelerator);
    }
  };

  // The registration order is the shared one: when two actions share an
  // accelerator, the one registered first wins, and the UI says which.
  const handlersByAction: Record<string, (() => void) | undefined> = {
    toggle: handlers.onToggle,
    pushToTalk: handlers.onToggle,
    command: handlers.onCommand,
    meeting: handlers.onMeeting,
    undo: handlers.onUndo,
    pasteLast: handlers.onPasteLast,
    copyLast: handlers.onCopyLast,
    cancel: handlers.onCancel,
    standby: handlers.onStandby,
  };
  for (const action of SHORTCUT_REGISTRATION_ORDER) {
    const fn = handlersByAction[action];
    if (!fn) continue;
    bind(settings.shortcuts[action] as string, fn);
  }
  bind(settings.shortcuts.toggle, handlers.onToggle);
  bind(settings.shortcuts.pushToTalk, handlers.onToggle);
  if (handlers.onCommand) bind(settings.shortcuts.command, handlers.onCommand);
  if (handlers.onMeeting) bind(settings.shortcuts.meeting, handlers.onMeeting);
  if (handlers.onUndo) bind(settings.shortcuts.undo, handlers.onUndo);
  if (handlers.onPasteLast) bind(settings.shortcuts.pasteLast, handlers.onPasteLast);
  if (handlers.onCopyLast) bind(settings.shortcuts.copyLast, handlers.onCopyLast);
  if (handlers.onPopo) bind(settings.shortcuts.popo, handlers.onPopo);
  if (handlers.onScratchpad) bind(settings.shortcuts.scratchpad, handlers.onScratchpad);
  if (handlers.onLens) bind(settings.shortcuts.lens, handlers.onLens);
  // The numbered polish prompts are bound one by one; the action id travels
  // with the accelerator so the handler knows which instruction to run.
  for (const prompt of settings.shortcuts.polishPrompts ?? []) {
    if (!handlers.onPolish) break;
    bind(prompt.keys, () => handlers.onPolish?.(prompt.action));
  }
  bind(settings.shortcuts.cancel, handlers.onCancel);

  return failed;
}

export function unregisterShortcuts(): void {
  globalShortcut.unregisterAll();
}
