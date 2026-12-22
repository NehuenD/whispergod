import type { ModifierName } from '@whispergod/helper-protocol';

const MODIFIERS: Record<string, ModifierName> = {
  commandorcontrol: 'control',
  cmdorctrl: 'control',
  control: 'control',
  ctrl: 'control',
  command: 'win',
  cmd: 'win',
  super: 'win',
  meta: 'win',
  alt: 'alt',
  option: 'alt',
  shift: 'shift',
};

const NAMED_KEYS: Record<string, number> = {
  space: 0x20,
  capslock: 0x14,
  escape: 0x1b,
  esc: 0x1b,
  enter: 0x0d,
  return: 0x0d,
  tab: 0x09,
  backspace: 0x08,
  delete: 0x2e,
  insert: 0x2d,
  home: 0x24,
  end: 0x23,
  pageup: 0x21,
  pagedown: 0x22,
  up: 0x26,
  down: 0x28,
  left: 0x25,
  right: 0x27,
  '-': 0xbd,
  '=': 0xbb,
  '[': 0xdb,
  ']': 0xdd,
  '\\': 0xdc,
  ';': 0xba,
  "'": 0xde,
  ',': 0xbc,
  '.': 0xbe,
  '/': 0xbf,
  '`': 0xc0,
};

function keyToVk(token: string): number | null {
  const lower = token.toLowerCase();
  if (Object.hasOwn(NAMED_KEYS, lower)) return NAMED_KEYS[lower] ?? null;
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(lower)) return 0x70 + (Number(lower.slice(1)) - 1);
  if (/^[a-z]$/.test(lower)) return 0x41 + (lower.charCodeAt(0) - 97);
  if (/^[0-9]$/.test(lower)) return 0x30 + Number(lower);
  return null;
}

/**
 * Convert an Electron accelerator (e.g. "CommandOrControl+Shift+Space") into a
 * helper hotkey binding. Returns null when the accelerator is unparseable, has
 * no primary (non-modifier) key, or names more than one primary key. The combo
 * `name` is assigned by the caller.
 */
export function acceleratorToBinding(accelerator: string): { key: number; modifiers: ModifierName[] } | null {
  const parts = accelerator
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;

  const modifiers = new Set<ModifierName>();
  let key: number | null = null;
  let primaryCount = 0;
  let unrecognized = false;

  for (const part of parts) {
    const lower = part.toLowerCase();
    const mod = Object.hasOwn(MODIFIERS, lower) ? MODIFIERS[lower] : undefined;
    if (mod) {
      modifiers.add(mod);
      continue;
    }
    const vk = keyToVk(part);
    if (vk !== null) {
      key = vk;
      primaryCount += 1;
    } else {
      // A token that is neither a known modifier nor a mappable key must fail
      // the parse: dropping it can turn "AltGr+E" into a bare global E grab.
      unrecognized = true;
    }
  }

  if (key === null || primaryCount > 1 || unrecognized) return null;
  return { key, modifiers: [...modifiers] };
}
