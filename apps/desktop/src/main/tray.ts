import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Menu, Tray, nativeImage, app, type NativeImage } from 'electron';

/** Resolve a bundled icon in dev (`resources/`) or packaged (`resourcesPath`). */
function iconPath(file: string): string {
  return app.isPackaged
    ? join(process.resourcesPath, file)
    : join(app.getAppPath(), 'resources', file);
}

/**
 * Tray icon: the app logo when available, otherwise a small accent dot. Uses the
 * multi-size `.ico` on Windows and the `.png` elsewhere.
 */
function makeTrayIcon(): NativeImage {
  const file = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
  const path = iconPath(file);
  if (existsSync(path)) {
    const image = nativeImage.createFromPath(path);
    if (!image.isEmpty()) return image.resize({ width: 16, height: 16 });
  }
  return makeAccentDot();
}

/** Fallback: a small accent-dot icon generated without shipping an asset. */
function makeAccentDot(): NativeImage {
  const size = 16;
  const buffer = Buffer.alloc(size * size * 4);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const radius = size / 2 - 1;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const dx = x - cx;
      const dy = y - cy;
      const inside = Math.sqrt(dx * dx + dy * dy) <= radius;
      // BGRA
      buffer[i] = inside ? 0xff : 0x00; // B
      buffer[i + 1] = inside ? 0x5c : 0x00; // G
      buffer[i + 2] = inside ? 0x7c : 0x00; // R
      buffer[i + 3] = inside ? 0xff : 0x00; // A
    }
  }
  return nativeImage.createFromBitmap(buffer, { width: size, height: size });
}

export interface TrayHandlers {
  onToggleDictation: () => void;
  /** Enter or leave standby: dictation triggers are ignored while it is on. */
  onToggleStandby: () => void;
  /** Whether standby is currently on. */
  standby: boolean;
  onOpenHub: () => void;
  /** Open the selection menu (the actions for the text the user selected). */
  onOpenSelectionMenu: () => void;
  /** Omit to hide the Scratchpad item (locked or not entitled). */
  onOpenScratchpad?: () => void;
  onQuit: () => void;
}

/** Build the tray context menu from the current handlers. */
export function buildTrayMenu(handlers: TrayHandlers): Menu {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: 'Standby — ignore dictation hotkeys',
      type: 'checkbox',
      checked: handlers.standby,
      click: handlers.onToggleStandby,
    },
    { type: 'separator' },
    { label: 'Start / stop dictation', click: handlers.onToggleDictation },
    { label: 'Selection actions…', click: handlers.onOpenSelectionMenu },
    { label: 'Open whispergod', click: handlers.onOpenHub },
  ];
  if (handlers.onOpenScratchpad) {
    template.push({ label: 'Scratchpad', click: handlers.onOpenScratchpad });
  }
  template.push({ type: 'separator' }, { label: 'Quit', click: handlers.onQuit });
  return Menu.buildFromTemplate(template);
}

export function createTray(handlers: TrayHandlers): Tray {
  const tray = new Tray(makeTrayIcon());
  tray.setToolTip(trayTooltip(handlers.standby));
  tray.setContextMenu(buildTrayMenu(handlers));
  tray.on('click', handlers.onOpenHub);
  return tray;
}

/** Tooltip that says when dictation is paused, so standby is not invisible. */
export function trayTooltip(standby: boolean): string {
  return standby ? 'whispergod — standby' : 'whispergod';
}

export function quitApp(): void {
  app.quit();
}
