import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { app, BrowserWindow, screen, shell } from 'electron';

const preload = join(__dirname, '../preload/index.js');

/** When true, window close handlers stop hiding and let the app exit. */
let quitting = false;

export function setQuitting(value: boolean): void {
  quitting = value;
}

/**
 * This app's own OS process ids: the main process plus every window's renderer.
 * Their audio sessions are excluded from dictation-time suppression so the app's
 * own cues (played by the status renderer) still sound.
 */
export function ownProcessIds(): number[] {
  const pids = new Set<number>([process.pid]);
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      const pid = win.webContents.getOSProcessId();
      if (pid) pids.add(pid);
    } catch {
      /* window may be destroyed */
    }
  }
  return [...pids];
}

/** Resolve a renderer HTML file for dev (Vite server) or packaged builds. */
function rendererUrl(name: string): { url?: string; file?: string } {
  const devServer = process.env['ELECTRON_RENDERER_URL'];
  if (devServer) {
    // electron-vite's renderer root is src/renderer and ELECTRON_RENDERER_URL is
    // origin-only, so the html lives at `${devServer}/${name}/index.html`.
    return { url: `${devServer}/${name}/index.html` };
  }
  return { file: join(__dirname, `../renderer/${name}/index.html`) };
}

function load(window: BrowserWindow, name: string): void {
  const target = rendererUrl(name);
  if (target.url) void window.loadURL(target.url);
  else if (target.file) void window.loadFile(target.file);
}

/**
 * Keep `backgroundThrottling` in step with the window's real visibility.
 *
 * These windows pin `backgroundThrottling: false` in the constructor because
 * they are non-focusable: Chromium would otherwise treat the status bar and the
 * callout surfaces as backgrounded even while the user is looking at them, and
 * their hover cards and transitions would stutter. But the pin is also read
 * while the window is *hidden*, where it keeps a surface that nobody can see at
 * full framerate: timers, animations and compositor work keep running, and the
 * renderer never settles into the quiet state where Chromium can park it.
 *
 * So the unthrottled state is applied only while the window is on screen and
 * reverted as soon as it is hidden. The initial value follows the constructor's
 * `show` option, `did-finish-load` re-reads the real visibility (a window can
 * be shown before its first paint, and `showInactive()` is the status bar's normal
 * path), and the show/hide pair covers every later transition.
 *
 * Windows that are hidden by design while they work (the recorder owns the
 * microphone from a hidden window) are deliberately not wired to this: their
 * throttled state would land on a capture path that cannot be smoke-tested
 * here, so they keep the behaviour they shipped with.
 */
function throttleWhenHidden(win: BrowserWindow): void {
  const apply = (visible: boolean): void => {
    if (win.isDestroyed() || win.webContents.isDestroyed()) return;
    try {
      win.webContents.setBackgroundThrottling(!visible);
    } catch {
      /* the window went away in the meantime */
    }
  };
  win.on('show', () => apply(true));
  win.on('hide', () => apply(false));
  win.webContents.on('did-finish-load', () => apply(win.isVisible()));
  apply(win.isVisible());
}

/**
 * Lock a window to its own local content. Without this a top-frame navigation
 * (e.g. a link in user/model content, or a compromised dependency) could load a
 * remote origin that still has `window.whispergod` exposed via the preload.
 */
function hardenNavigation(win: BrowserWindow): void {
  const devOrigin = process.env['ELECTRON_RENDERER_URL'];
  const allowed = (url: string): boolean => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'file:') return true;
      if (devOrigin && url.startsWith(devOrigin)) return true;
      return false;
    } catch {
      return false;
    }
  };
  const openExternal = (url: string): void => {
    // Only hand real web links to the OS; never `file:`/`javascript:`/etc.
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url).catch(() => {});
  };
  win.webContents.on('will-navigate', (e, url) => {
    if (!allowed(url)) {
      e.preventDefault();
      openExternal(url);
    }
  });
  win.webContents.on('will-redirect', (e, url) => {
    if (!allowed(url)) e.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
}

/**
 * Dev-only window/taskbar icon. Packaged builds derive the icon from the
 * executable (baked by electron-builder from `win.icon`), so this is skipped
 * there and only matters for `npm run dev`.
 */
/**
 * Dev-only window/taskbar icon. Packaged builds derive the icon from the
 * executable (baked by electron-builder from `win.icon`), so this is skipped
 * there and only matters for `npm run dev`.
 *
 * Windows uses the multi-size `.ico` for the taskbar (a PNG is unreliable
 * there); other platforms use the PNG.
 */
function windowIcon(): string | undefined {
  if (app.isPackaged) return undefined;
  const file = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
  const path = join(app.getAppPath(), 'resources', file);
  return existsSync(path) ? path : undefined;
}

export function createHubWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1350,
    height: 850,
    minWidth: 1140,
    minHeight: 750,
    show: false,
    frame: false,
    hasShadow: true,
    backgroundColor: '#fcfcfb',
    title: 'whispergod',
    icon: windowIcon(),
    autoHideMenuBar: true,
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.on('close', (e) => {
    if (quitting) return;
    // Keep the app alive in the tray.
    e.preventDefault();
    win.hide();
  });
  hardenNavigation(win);
  load(win, 'hub');
  return win;
}

/** The Status bar: a small, always-on-top, non-activating status window. */
export function createStatusWindow(): BrowserWindow {
  const display = screen.getPrimaryDisplay().workArea;
  // The panel is sized for the pill (236 wide) plus a hover card opening to its
  // right (300) and margins. Dock it to the LEFT edge, vertically centred, so it
  // does not cover the text field the user is dictating into. It is
  // click-through except while the pointer is over the pill or a card.
  const width = 600;
  const height = 614;
  const x = Math.round(display.x + 8);
  const y = Math.round(display.y + (display.height - height) / 2);

  const win = new BrowserWindow({
    width,
    height,
    x,
    y,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    // The Status bar must never hold the keyboard focus: the native helper
    // inserts into whatever is focused, so a focused Status bar would swallow
    // the transcript (there is no text field in it). The pointer still reaches
    // the pill, and the native options menu takes the focus back for as long
    // as it is open (see setStatusFocusable).
    focusable: false,
    hasShadow: false,
    roundedCorners: false,
    show: false,
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
      // Always-on-top panels are rarely focused; allow the pill's sounds to play.
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  // Forward pointer moves so the renderer can detect hover, but let clicks pass
  // through to whatever is behind the transparent panel until it opts in.
  win.setIgnoreMouseEvents(true, { forward: true });
  throttleWhenHidden(win);
  hardenNavigation(win);
  load(win, 'status');
  return win;
}

/**
 * Opt a transparent surface in/out of receiving pointer + click events.
 *
 * A surface that covers the screen (the overlay, the selection menu) must let
 * clicks through to the app underneath it, and only take them while the
 * pointer is over its own content. The renderer tells the host when that
 * happens; the host applies it to the window.
 */
export function setSurfaceInteractive(win: BrowserWindow | null, interactive: boolean): void {
  if (!win || win.isDestroyed()) return;
  try {
    win.setIgnoreMouseEvents(!interactive, { forward: true });
  } catch {
    /* ignore: click-through is best-effort */
  }
}

/**
 * Opt the status panel in/out of receiving pointer + click events. The renderer
 * calls this when the pointer enters/leaves the pill so the large transparent
 * panel never blocks the app underneath.
 */
export function setStatusInteractive(win: BrowserWindow | null, interactive: boolean): void {
  setSurfaceInteractive(win, interactive);
}

/** Toggle whether the status bar may take input focus (its menu needs focus). */
export function setStatusFocusable(win: BrowserWindow | null, focusable: boolean): void {
  if (!win || win.isDestroyed()) return;
  try {
    win.setFocusable(focusable);
  } catch {
    /* ignore: focusability is best-effort */
  }
}

// ---------------------------------------------------------------------------
// Secondary surfaces (overlay / dimmer / contextMenu / feature_tour / a11y)
// ---------------------------------------------------------------------------

/** Shared webPreferences for the transparent helper surfaces. */
const surfacePrefs = {
  preload,
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: false,
  backgroundThrottling: false,
} as const;

/**
 * The dictation-in-place overlay: a small always-on-top panel positioned near
 * the caret that mirrors the status bar's capture states.
 */
export function createOverlayWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 380,
    height: 156,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    // Not focusable: clicking the lock or the dismiss button must not move
    // the OS focus off the field being dictated into, or the caret is lost
    // and the paste has nowhere to go. The buttons still take the click.
    focusable: false,
    webPreferences: surfacePrefs,
  });
  win.setAlwaysOnTop(true, 'screen-saver', 1);
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  // The overlay sits over the app the user is typing in, so it must not
  // swallow the clicks over its transparent padding. It only takes them while
  // the pointer is over the panel itself (see setSurfaceInteractive).
  setSurfaceInteractive(win, false);
  throttleWhenHidden(win);
  hardenNavigation(win);
  load(win, 'overlay');
  return win;
}

/**
 * A full-screen 0.45-opacity black screen dimmer used by the overlay + tour.
 *
 * It is a dimmer, not a spotlight: no renderer is loaded and there is no
 * cut-out, so the whole screen is dimmed - including the field being
 * dictated into.
 */
export function createDimmerWindow(): BrowserWindow {
  const display = screen.getPrimaryDisplay().bounds;
  const win = new BrowserWindow({
    x: display.x,
    y: display.y,
    width: display.width,
    height: display.height,
    show: false,
    frame: false,
    transparent: false,
    backgroundColor: '#000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false,
    hasShadow: false,
    webPreferences: { ...surfacePrefs, offscreen: false },
  });
  win.setOpacity(0.45);
  // Below the overlay/tour (relative level 1) so the surface they are on wins.
  win.setAlwaysOnTop(true, 'screen-saver', 0);
  win.setIgnoreMouseEvents(true);
  return win;
}

/** A full-screen transparent window that renders the click-anchored selection menu. */
export function createContextMenuWindow(): BrowserWindow {
  const display = screen.getPrimaryDisplay().bounds;
  const win = new BrowserWindow({
    x: display.x,
    y: display.y,
    width: display.width,
    height: display.height,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false,
    webPreferences: surfacePrefs,
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  // The menu window covers the whole display, so it must be click-through:
  // otherwise every click while the menu is open is consumed by an invisible
  // full-screen window and the user cannot touch the app they came from. It
  // only takes the clicks while the pointer is over the menu itself.
  setSurfaceInteractive(win, false);
  throttleWhenHidden(win);
  hardenNavigation(win);
  load(win, 'contextMenu');
  return win;
}

/** A full-screen transparent coachmark/spotlight window for guided tours. */
export function createTourWindow(): BrowserWindow {
  const display = screen.getPrimaryDisplay().bounds;
  const win = new BrowserWindow({
    x: display.x,
    y: display.y,
    width: display.width,
    height: display.height,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    // The tour must never hold the keyboard focus: it guides the app the user
    // is working in, and taking the focus would break that app's own
    // shortcuts. The callout becomes interactive while the pointer is on it.
    focusable: false,
    roundedCorners: false,
    webPreferences: { ...surfacePrefs, autoplayPolicy: 'no-user-gesture-required' },
  });
  win.setAlwaysOnTop(true, 'screen-saver', 1);
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  // The tour covers the screen, so it is click-through: the user keeps
  // working in the app the tour is talking about.
  setSurfaceInteractive(win, false);
  throttleWhenHidden(win);
  hardenNavigation(win);
  load(win, 'feature_tour');
  return win;
}

/**
 * The rectangle that covers every display.
 *
 * A tour callout can be anchored on a second monitor, so the window has to
 * span the whole desktop rather than sit on the primary one.
 */
export function virtualDesktopBounds(): { x: number; y: number; width: number; height: number } {
  const displays = screen.getAllDisplays();
  const first = displays[0]?.bounds ?? screen.getPrimaryDisplay().bounds;
  let minX = first.x;
  let minY = first.y;
  let maxX = first.x + first.width;
  let maxY = first.y + first.height;
  for (const d of displays) {
    minX = Math.min(minX, d.bounds.x);
    minY = Math.min(minY, d.bounds.y);
    maxX = Math.max(maxX, d.bounds.x + d.bounds.width);
    maxY = Math.max(maxY, d.bounds.y + d.bounds.height);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** The floating native-helper notice (shown when the helper is missing or stopped). */
export function createA11yWindow(): BrowserWindow {
  const point = screen.getCursorScreenPoint();
  const width = 420;
  const height = 96;
  const win = new BrowserWindow({
    width,
    height,
    x: Math.round(point.x - width / 2),
    y: Math.round(point.y + 24),
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false,
    acceptFirstMouse: true,
    webPreferences: surfacePrefs,
  });
  win.setAlwaysOnTop(true, 'floating');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setIgnoreMouseEvents(false);
  throttleWhenHidden(win);
  hardenNavigation(win);
  load(win, 'accessibility_drop');
  return win;
}

/** Position the overlay near a caret rect (screen coords), clamped to the work area. */
export function positionOverlayWindow(win: BrowserWindow | null, anchor: { x: number; y: number; width: number; height: number } | null): void {
  if (!win || win.isDestroyed()) return;
  const point = anchor ? { x: anchor.x, y: anchor.y } : screen.getCursorScreenPoint();
  const bounds = screen.getDisplayNearestPoint(point).workArea;
  const [width = 380, height = 156] = win.getSize();
  let x: number;
  let y: number;
  if (anchor) {
    x = Math.round(anchor.x);
    y = Math.round(anchor.y + anchor.height + 8);
  } else {
    x = Math.round(point.x - width / 2);
    y = Math.round(point.y + 24);
  }
  x = Math.min(Math.max(x, bounds.x + 8), bounds.x + bounds.width - width - 8);
  y = Math.min(Math.max(y, bounds.y + 8), bounds.y + bounds.height - height - 8);
  win.setPosition(x, y);
}

/** Move a full-screen surface onto the display nearest a point. */
export function moveWindowToDisplay(win: BrowserWindow | null, point: { x: number; y: number }): void {
  if (!win || win.isDestroyed()) return;
  win.setBounds(screen.getDisplayNearestPoint(point).bounds);
}

/** Move the permission widget near the cursor before showing it. */
export function positionA11yWindow(win: BrowserWindow | null): void {
  if (!win || win.isDestroyed()) return;
  const bounds = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const [width = 420, height = 96] = win.getSize();
  const point = screen.getCursorScreenPoint();
  const x = Math.min(Math.max(point.x - width / 2, bounds.x + 8), bounds.x + bounds.width - width - 8);
  const y = Math.min(Math.max(point.y + 24, bounds.y + 8), bounds.y + bounds.height - height - 8);
  win.setPosition(Math.round(x), Math.round(y));
}

/** Lifecycle notifications emitted by the hidden recorder window. */
export interface RecorderWindowHandlers {
  /**
   * The recorder page finished (re)loading. The host uses this to re-arm the
   * recorder handshake after a crash recovery reload.
   */
  onLoad?: () => void;
  /**
   * The recorder renderer crashed or stopped responding and the window is
   * being reloaded. The host must invalidate its readiness flag and fail any
   * in-flight dictation instead of waiting for the completion watchdog.
   */
  onUnavailable?: (reason: string) => void;
}

/** Minimum delay between two recorder reloads (a crash loop must not spin). */
const RECORDER_RECOVERY_COOLDOWN_MS = 5000;

/** Hidden window that owns the microphone capture (Web Audio + AudioWorklet). */
export function createRecorderWindow(handlers: RecorderWindowHandlers = {}): BrowserWindow {
  const win = new BrowserWindow({
    show: false,
    width: 400,
    height: 300,
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });
  // The recorder is never user-closed; hide instead of destroying so capture
  // windows cannot be lost (which would break dictation for the session).
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
  });
  hardenNavigation(win);
  // A dead renderer must not leave the recorder permanently unusable: the host
  // keeps a readiness flag, so the crash is reported and the page is reloaded
  // (the reloaded page re-runs the `ready` handshake).
  let lastRecoveryAt = 0;
  let recoveryTimer: NodeJS.Timeout | null = null;
  const recover = (): void => {
    if (quitting || recoveryTimer) return;
    // Reloads are paced so a page that crashes on every load cannot spin.
    const wait = Math.max(0, RECORDER_RECOVERY_COOLDOWN_MS - (Date.now() - lastRecoveryAt));
    recoveryTimer = setTimeout(() => {
      recoveryTimer = null;
      lastRecoveryAt = Date.now();
      if (quitting) return;
      if (win.isDestroyed() || win.webContents.isDestroyed()) return;
      try {
        win.webContents.reload();
      } catch {
        /* the window went away in the meantime */
      }
    }, wait);
  };
  win.webContents.on('render-process-gone', (_e, details) => {
    if (quitting) return;
    handlers.onUnavailable?.(details.reason);
    recover();
  });
  win.webContents.on('unresponsive', () => {
    if (quitting) return;
    // A hung renderer cannot deliver a capture result, so the session has to
    // end now rather than hang until the completion watchdog fires.
    handlers.onUnavailable?.('stopped responding');
    recover();
  });
  win.webContents.on('did-finish-load', () => {
    handlers.onLoad?.();
  });
  win.on('closed', () => {
    if (recoveryTimer) {
      clearTimeout(recoveryTimer);
      recoveryTimer = null;
    }
  });
  load(win, 'recorder');
  return win;
}

/**
 * The Notetaker window. It owns meeting capture (microphone + system loopback)
 * and shows the live transcript, notes, and summary. Hidden until opened.
 */
export function createMeetingWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 576,
    height: 1032,
    minWidth: 380,
    minHeight: 520,
    show: false,
    // Frameless, like the hub: the meeting window draws its own title bar
    // (the header of the meeting UI) instead of the OS one.
    frame: false,
    backgroundColor: '#0b0b0f',
    title: 'Notetaker',
    icon: windowIcon(),
    autoHideMenuBar: true,
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });
  win.on('close', (e) => {
    if (quitting) return;
    // Keep capture alive in the background; the meeting stops explicitly.
    e.preventDefault();
    win.hide();
  });
  throttleWhenHidden(win);
  hardenNavigation(win);
  load(win, 'meeting');
  return win;
}

/**
 * The Scratchpad window: a 500×420 quick-capture editor with tabs. Frameless
 * but otherwise a normal window (not always-on-top). Hidden on close.
 */
/**
 * Screen Lens: a small window that answers questions about what is on the
 * screen. It captures the context when it opens, so the answer is about the
 * app the user was in, not the one they are in now.
 */
export function createLensWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 520,
    height: 560,
    minWidth: 400,
    minHeight: 320,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: true,
    backgroundColor: '#00000000',
    title: 'Screen Lens',
    icon: windowIcon(),
    autoHideMenuBar: true,
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
  });

  throttleWhenHidden(win);
  hardenNavigation(win);
  load(win, 'lens');
  return win;
}

export function createScratchpadWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 500,
    height: 420,
    minWidth: 360,
    minHeight: 280,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: true,
    backgroundColor: '#00000000',
    title: 'Scratchpad',
    icon: windowIcon(),
    autoHideMenuBar: true,
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
  });
  throttleWhenHidden(win);
  hardenNavigation(win);
  load(win, 'scratchpad');
  return win;
}
