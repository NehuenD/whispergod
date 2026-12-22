import '@whispergod/ui/tokens.css';
import '@whispergod/ui/components.css';
import {
  applyTheme,
  Badge,
  Button,
  Card,
  CardHead,
  ConfirmProvider,
  confirmDialog,
  DateGroup,
  DismissibleHero,
  EmptyState,
  Eyebrow,
  Field,
  Gauge,
  Heatmap,
  Keycap,
  ListRow,
  PromoBanner,
  SectionHeader,
  Skeleton,
  StatBlock,
  Tabs,
  ToastProvider,
  useFocusTrap,
  useToast,
  I18nProvider,
  SUPPORTED_LOCALES,
  T,
  formatDate,
  formatDateTime,
  formatNumber,
  formatTime,
  useFormat,
  useTString,
  LogoMark,
  DictationIllustration,
  MeetingIllustration,
  Icon,
} from '@whispergod/ui';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import {
  calendarEqual,
  publishHubSettings,
  shallowEqualLimits,
  stringArraysEqual,
  subscribeHubSettings,
  useHubSettingsSlice,
  voiceProfileEqual,
} from './settings-store.js';
import statArt from './assets/bg-content.png';
import { Markdown } from './Markdown.js';
import {
  AUDIT_EVENT_LABELS,
  AUTOMATION_ACTIONS,
  AUTOMATION_ACTION_LABELS,
  AUTOMATION_TRIGGERS,
  AUTOMATION_TRIGGER_LABELS,
  ASR_MODELS,
  CLEANUP_MODELS,
  SPEECH_CPP_MODELS,
  AUDIT_EVENT_TYPES,
  CODING_AGENT_MATCH,
  DICTATION_LANGUAGES,
  DEFAULT_SETTINGS,
  computeAchievements,
  countWords,
  describeShortcutConflicts,
  estimateTimeSavedMs,
  formatModelSize,
  isSafeAccelerator,
  isMultilingualModel,
  mergeSettings,
  MIN_FORMATTING_TIMEOUT_MS,
  newlyUnlocked,
  noteFolderQueryId,
  notePreview,
  renderNoteMarkdown,
  normalizeAliases,
  recommendedModelId,
  resolveEffectiveLanguage,
  selectDictionary,
  meetingStatusLabel,
  STYLE_CATEGORIES,
  todoPriorityRank,
  TODO_PRIORITIES,
  upcomingEvents,
  weeklyWordQuota,
  type Achievement,
  type AuditEvent,
  type Automation,
  type AutomationRunCount,
  type AutomationRuns,
  type CalendarEvent,
  type CalendarPreread,
  type ChatThread,
  type ChatTurn,
  type Citation,
  type Contact,
  type DictationOutcome,
  type DictionaryEntry,
  type Folder,
  type FormattingMode,
  type HistoryRecord,
  type Insights,
  type LocalLimits,
  type Note,
  type NoteFolderQuery,
  type RoutingRule,
  type Settings,
  type Style,
  type Todo,
  type TodoPriority,
  type VoiceProfile,
} from '@whispergod/core';
import type { AppCapabilities, BridgeInfo, DictationUpdate, DownloadedModel, HelperStatusInfo, HistoryStats, McpInfo, MeetingListItem, ModelProgress, NoteListItem, RuntimeStatus, SpeechRuntimeStatus, TourPayload } from '../../shared/ipc.js';
import { ONBOARDING_TOUR_ID, WELCOME_TOUR_ID } from '../../shared/ipc.js';

type Tab =
  | 'history'
  | 'meetings'
  | 'tasks'
  | 'notes'
  | 'insights'
  | 'chat'
  | 'contacts'
  | 'scratchpad'
  | 'audit'
  | 'automations'
  | 'snippets'
  | 'transforms'
  | 'dictionary'
  | 'styles'
  | 'settings';

/** Primary navigation. */
const PRIMARY_NAV: ReadonlyArray<readonly [Tab, string]> = [
  ['history', 'Dictation'],
  ['meetings', 'Notetaker'],
  ['insights', 'Insights'],
  ['dictionary', 'Dictionary'],
  ['snippets', 'Snippets'],
  ['styles', 'Style'],
  ['transforms', 'Transforms'],
  ['scratchpad', 'Scratchpad'],
];

/** Workspace surfaces. */
const EXTRA_NAV: ReadonlyArray<readonly [Tab, string]> = [
  ['tasks', 'Tasks'],
  ['notes', 'Notes'],
  ['chat', 'Chat'],
  ['contacts', 'Contacts'],
  ['audit', 'Audit log'],
  ['automations', 'Automations'],
];

/** i18n key per nav tab (namespaced under `nav`). */
const NAV_KEYS: Record<Tab, string> = {
  history: 'nav.dictation',
  meetings: 'nav.notetaker',
  insights: 'nav.insights',
  dictionary: 'nav.dictionary',
  snippets: 'nav.snippets',
  styles: 'nav.style',
  transforms: 'nav.transforms',
  scratchpad: 'nav.scratchpad',
  tasks: 'nav.tasks',
  notes: 'nav.notes',
  chat: 'nav.chat',
  contacts: 'nav.contacts',
  audit: 'nav.audit',
  automations: 'nav.automations',
  settings: 'nav.settings',
};

/** Leading icon per nav tab. */
const NAV_ICON: Record<Tab, string> = {
  history: 'mic',
  meetings: 'notetaker',
  insights: 'insights',
  dictionary: 'dictionary',
  snippets: 'snippets',
  styles: 'style',
  transforms: 'transforms',
  scratchpad: 'scratchpad',
  tasks: 'tasks',
  notes: 'notes',
  chat: 'chat',
  contacts: 'contacts',
  audit: 'audit',
  automations: 'automations',
  settings: 'settings',
};

/** How long a search box waits before it asks the database for results. */
const SEARCH_DEBOUNCE_MS = 250;

/** How many dictations a search returns. */
const HISTORY_SEARCH_LIMIT = 200;

/**
 * A stable empty list for "search is active but no results have arrived yet".
 *
 * `q ? (searchRows ?? []) : items` created a fresh array on every keystroke,
 * which invalidated the memoised date groups even though they had no rows to
 * show. One module-level array keeps that identity stable.
 */
const EMPTY_HISTORY: HistoryRecord[] = [];

/** How long dictation-triggered history refreshes are coalesced. */
const HISTORY_REFRESH_MS = 300;

/** How many meetings a search returns. */
const MEETING_SEARCH_LIMIT = 100;

/** How long meeting-list refreshes caused by live updates are coalesced. */
const MEETING_REFRESH_MS = 300;

/** Confirm a destructive action before it runs (themed, keyboard-accessible dialog). */
function confirmDelete(what: string): Promise<boolean> {
  return confirmDialog({
    title: `Delete ${what}?`,
    body: 'This cannot be undone.',
    confirmLabel: 'Delete',
    destructive: true,
  });
}

/**
 * Copy text to the system clipboard and report the result with a toast.
 *
 * The copy goes through the main process, which owns the clipboard, so it
 * works even when the hub window is not the focused one.
 */
function useCopyText() {
  const toast = useToast();
  return useCallback(
    async (text: string): Promise<void> => {
      try {
        await window.whispergod.copyText(text);
        toast.push({ kind: 'success', title: 'Copied' });
      } catch (err) {
        toast.push({ kind: 'error', title: 'Could not copy', detail: (err as Error).message });
      }
    },
    [toast],
  );
}

/** Local-profile popover anchored to the titlebar avatar. */
const AccountPopover = memo(function AccountPopover({
  anchorRef,
  onClose,
  onOpenSettings,
}: {
  anchorRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
  onOpenSettings: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // Keep the latest onClose in a ref so the effect (below) does not re-run on
  // every parent render — re-running would re-focus the first item and yank
  // focus back while the menu is open.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const items = (): HTMLElement[] =>
      Array.from(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    items()[0]?.focus();

    const onDoc = (e: PointerEvent): void => {
      // The anchor wraps both the trigger and this menu, so a toggle click is
      // not an "outside" click; the trigger's own onClick handles that case.
      if (anchorRef.current?.contains(e.target as Node)) return;
      if (!ref.current?.contains(e.target as Node)) onCloseRef.current();
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        anchorRef.current?.querySelector<HTMLElement>('button')?.focus();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const all = items();
      if (all.length === 0) return;
      e.preventDefault();
      const idx = all.indexOf(document.activeElement as HTMLElement);
      const next = e.key === 'ArrowDown' ? (idx + 1) % all.length : (idx - 1 + all.length) % all.length;
      all[next]?.focus();
    };
    document.addEventListener('pointerdown', onDoc);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDoc);
      window.removeEventListener('keydown', onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="wg-pop" role="menu" ref={ref} data-testid="account-menu">
      <div className="wg-pop__head">
        <div className="wg-pop__avatar">
          <Icon name="user" size={18} />
        </div>
        <div>
          <div className="wg-pop__name">This device</div>
          <div className="wg-pop__sub">
            <VersionBadge suffix=" · local-first" />
          </div>
        </div>
      </div>
      <div className="wg-pop__sep" />
      <div className="wg-pop__sub" style={{ padding: '0 6px' }}>
        Your audio, transcripts and notes stay on this device. No account, no server, no sync.
      </div>
      <button className="wg-pop__item" role="menuitem" onClick={onOpenSettings}>
        <Icon name="settings" size={16} /> Settings
      </button>
      <button className="wg-pop__item" role="menuitem" onClick={onClose}>
        <Icon name="user" size={16} /> Close
      </button>
    </div>
  );
});

/** Fetch the packaged app version once (shown in the titlebar and settings). */
function useAppVersion(): string {
  const [version, setVersion] = useState('');
  useEffect(() => {
    void window.whispergod
      .getAppVersion()
      .then((v) => setVersion(v))
      .catch(() => undefined);
  }, []);
  return version;
}

const VersionBadge = memo(function VersionBadge({ suffix = '' }: { suffix?: string }) {
  const version = useAppVersion();
  return (
    <>
      v{version || '…'}
      {suffix}
    </>
  );
});

/** Words dictated in the rolling week, or null until the count is known. */
function useWordsThisWeek(): number | null {
  const [words, setWords] = useState<number | null>(null);
  useEffect(() => {
    void window.whispergod
      .getInsights()
      .then((i) => setWords(i.wordsThisWeek))
      .catch(() => setWords(0));
  }, []);
  return words;
}

/**
 * Local usage card: words dictated this week against the user's own limit.
 *
 * There is no plan and no server, so the only number that matters is the one
 * the user set for themselves (Settings → General). With no limit set the card
 * reports the usage and stops there.
 */
const LocalUsageCard = memo(function LocalUsageCard({ limits }: { limits: LocalLimits }) {
  const words = useWordsThisWeek();
  const fmt = useFormat();
  if (words === null) return null;
  const q = weeklyWordQuota(limits, words);
  if (q.limit === null) {
    return (
      <div className="wg-trial" data-testid="usage-card">
        <div className="wg-trial__title">This week</div>
        <div className="wg-trial__body">
          {fmt.number(q.used)} words dictated. No limit set.
        </div>
      </div>
    );
  }
  const pct = q.limit > 0 ? Math.min(100, Math.round((q.used / q.limit) * 100)) : 100;
  return (
    <div className="wg-trial" data-testid="usage-card">
      <div className="wg-trial__title">This week</div>
      <div className="wg-trial__body">
        {fmt.number(q.used)} / {fmt.number(q.limit)} words
      </div>
      <div className="achievement__bar">
        <span style={{ width: `${pct}%` }} />
      </div>
      <div className="d" style={{ marginTop: 6 }}>
        {q.exceeded
          ? 'Weekly limit reached · dictation is paused until next week.'
          : `${fmt.number(q.remaining!)} words left this week.`}
      </div>
    </div>
  );
});

/**
 * Screen Lens: a question about what is on the screen.
 *
 * The context is captured when the Lens opens, so it answers about the app the
 * user was in when they pressed the button — not the hub they pressed it in.
 */
const FlowLensCard = memo(function FlowLensCard() {
  const [busy, setBusy] = useState(false);
  const open = (): void => {
    setBusy(true);
    void window.whispergod
      .openLens()
      .catch(() => undefined)
      .finally(() => setBusy(false));
  };
  return (
    <div className="wg-trial" data-testid="lens-card">
      <div className="wg-trial__title">Screen Lens</div>
      <div className="wg-trial__body">
        Ask a question about what is on your screen. Nothing is captured until you open it.
      </div>
      <button className="btn" data-testid="lens-open" disabled={busy} onClick={open}>
        {busy ? 'Opening…' : 'Open the Lens'}
      </button>
    </div>
  );
});

/**
 * Show the notices raised by the main process (refusals, failures) as toasts.
 *
 * The main process used to report these only to the log, so a user action it
 * rejected — a Notetaker start refused by your own limits, a failed export —
 * looked like nothing had happened.
 */
const AppNotices = memo(function AppNotices() {
  const toast = useToast();
  useEffect(
    () =>
      window.whispergod.onAppNotice((notice) => {
        if (notice.target === 'status') return;
        toast.push({ kind: notice.kind, title: notice.title, detail: notice.detail });
      }),
    [toast],
  );
  return null;
});

/** Sync design-token theme to <html> only when `settings.theme` changes. */
const ThemeSync = memo(function ThemeSync() {
  const pref = useHubSettingsSlice((s) => s?.theme ?? 'system');
  useEffect(() => {
    const resolve = (): 'light' | 'dark' =>
      pref === 'system'
        ? window.matchMedia('(prefers-color-scheme: dark)').matches
          ? 'dark'
          : 'light'
        : pref;
    applyTheme(resolve());
    if (pref !== 'system') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (): void => applyTheme(mq.matches ? 'dark' : 'light');
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [pref]);
  return null;
});

/** Start the first-run welcome tour once when settings finish loading. */
const TourBootstrap = memo(function TourBootstrap() {
  const tourSeen = useHubSettingsSlice((s) => s?.tourSeen ?? null, stringArraysEqual);
  const tourStarted = useRef(false);
  useEffect(() => {
    if (!tourSeen || tourStarted.current) return;
    tourStarted.current = true;
    if (tourSeen.includes('welcome')) return;
    // Mark it as seen before it starts, so a reload does not replay it.
    void window.whispergod
      .setSettings({ tourSeen: [...tourSeen, 'welcome'] })
      .then(publishHubSettings)
      .catch(() => undefined);
    void window.whispergod.startTour(buildWelcomeTour()).catch(() => undefined);
  }, [tourSeen]);
  return null;
});

const LocalUsageCardSlot = memo(function LocalUsageCardSlot() {
  const limits = useHubSettingsSlice((s) => s?.limits ?? null, shallowEqualLimits);
  return limits ? <LocalUsageCard limits={limits} /> : null;
});

const OnboardingBannerSlot = memo(function OnboardingBannerSlot({
  onOpenSystemSettings,
  onGoStyles,
}: {
  onOpenSystemSettings: () => void;
  onGoStyles: () => void;
}) {
  const state = useHubSettingsSlice(
    (s) => {
      if (!s) return null;
      const ready = asrConfigured(s);
      return { show: !s.onboardingDismissed && !ready, ready };
    },
    (a, b) => (a === b ? true : Boolean(a && b && a.show === b.show && a.ready === b.ready)),
  );
  const dismiss = useCallback(async () => {
    try {
      const next = await window.whispergod.setSettings({ onboardingDismissed: true });
      publishHubSettings(next);
    } catch {
      /* ignore */
    }
  }, []);
  if (!state?.show) return null;
  return (
    <OnboardingCard
      asrReady={state.ready}
      onOpenSettings={onOpenSystemSettings}
      onGoStyles={onGoStyles}
      onDismiss={dismiss}
    />
  );
});

const ScratchpadTabRoute = memo(function ScratchpadTabRoute({ onOpenLocalSettings }: { onOpenLocalSettings: () => void }) {
  const locked = useHubSettingsSlice((s) => Boolean(s?.policy.scratchpadLocked));
  return <ScratchpadPage locked={locked} onOpenSettings={onOpenLocalSettings} />;
});

/** Live dictation footer owning the `onDictationUpdate` subscription outside the Hub root. */
const DictationStatusFoot = memo(function DictationStatusFoot() {
  const [update, setUpdate] = useState<DictationUpdate | null>(null);
  useEffect(() => window.whispergod.onDictationUpdate(setUpdate), []);
  if (!update || update.status === 'idle') return null;
  return (
    <div className="status-foot">
      {update.status}
      {update.activeApp ? ` · ${update.activeApp}` : ''}
    </div>
  );
});

function HubI18nProvider({ children }: { children: ReactNode }) {
  const uiLocale = useHubSettingsSlice((s) => s?.uiLocale);
  return <I18nProvider locale={uiLocale}>{children}</I18nProvider>;
}

const HubShell = memo(function HubShell() {
  const [tab, setTab] = useState<Tab>('history');
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** The Settings section to open at, when the modal is opened by a deep link. */
  const [settingsSection, setSettingsSection] = useState<string | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const accountAnchorRef = useRef<HTMLDivElement>(null);
  /** A style to open in the Styles editor, handed over from the Transforms page. */
  const [stylePrefill, setStylePrefill] = useState<Style | null>(null);
  /** The note a chat citation points at, to be opened on the Notes page. */
  const [openNoteId, setOpenNoteId] = useState<string | null>(null);

  /** Open the Settings modal, at a section when one is named. */
  const openSettings = useCallback((section?: string): void => {
    setSettingsSection(section ?? null);
    setSettingsOpen(true);
  }, []);

  const openSystemSettings = useCallback(() => openSettings('s-system'), [openSettings]);
  const openCalendarSettings = useCallback(() => openSettings('s-calendar'), [openSettings]);
  const openLocalSettings = useCallback(() => openSettings('s-local'), [openSettings]);
  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    setSettingsSection(null);
  }, []);
  const goStyles = useCallback(() => setTab('styles'), []);
  const goTasks = useCallback(() => setTab('tasks'), []);
  const toggleSidebar = useCallback(() => setSidebarCollapsed((v) => !v), []);
  const toggleAccount = useCallback(() => setAccountOpen((v) => !v), []);
  const closeAccount = useCallback(() => setAccountOpen(false), []);
  const openAccountSettings = useCallback(() => {
    setAccountOpen(false);
    openSettings();
  }, [openSettings]);
  const editTransformStyle = useCallback((s: Style) => {
    setStylePrefill(s);
    setTab('styles');
  }, []);
  const consumeStylePrefill = useCallback(() => setStylePrefill(null), []);
  const startHelpTour = useCallback(() => void window.whispergod.startTour(buildWelcomeTour()), []);

  /**
   * Open a source a chat answer cited.
   *
   * A meeting opens in its own window; a note opens on the Notes page.
   */
  const openCitation = useCallback((citation: Citation): void => {
    if (citation.noteId) {
      setOpenNoteId(citation.noteId);
      setTab('notes');
      return;
    }
    if (citation.meetingId) void window.whispergod.openMeeting(citation.meetingId);
  }, []);

  // The tray can ask the hub to jump to a tab (e.g. Scratchpad) or to open a
  // Settings section (e.g. `settings:s-calendar` from the status bar).
  const applyHubNavigation = useCallback((next: string) => {
    if (next.startsWith(SETTINGS_TARGET_PREFIX)) {
      setSettingsSection(next.slice(SETTINGS_TARGET_PREFIX.length));
      setSettingsOpen(true);
      return;
    }
    setTab(next as Tab);
  }, []);
  useEffect(() => window.whispergod.onHubNavigate(applyHubNavigation), [applyHubNavigation]);
  // A target sent while the hub was still loading was held by the main
  // process; take it now that this renderer can read it.
  useEffect(() => {
    void window.whispergod.getPendingHubNavigation().then((target) => {
      if (target) applyHubNavigation(target);
    });
  }, [applyHubNavigation]);

  return (
    <div className={`wg-app${sidebarCollapsed ? ' wg-app--collapsed' : ''}`}>
      <ThemeSync />
      <TourBootstrap />
      <header className="wg-titlebar">
        <div className="wg-titlebar__left">
          <button
            className="wg-iconbtn"
            aria-label="Toggle sidebar"
            data-testid="titlebar-panel"
            onClick={toggleSidebar}
          >
            <Icon name="panel" size={18} />
          </button>
          <div className="wg-brand">
            <LogoMark size={20} />
            whisper<span>god</span>
          </div>
        </div>
        <div className="wg-titlebar__right">
          <div className="wg-pop-anchor" ref={accountAnchorRef}>
            <button
              className="wg-iconbtn"
              aria-label="Local profile"
              aria-haspopup="menu"
              aria-expanded={accountOpen}
              data-testid="titlebar-account"
              onClick={toggleAccount}
            >
              <Icon name="user" size={18} />
            </button>
            {accountOpen ? (
              <AccountPopover
                anchorRef={accountAnchorRef}
                onClose={closeAccount}
                onOpenSettings={openAccountSettings}
              />
            ) : null}
          </div>
          <button className="wg-winbtn" aria-label="Minimize" onClick={() => void window.whispergod.minimizeWindow()}>
            &#8211;
          </button>
          <button className="wg-winbtn" aria-label="Maximize" onClick={() => void window.whispergod.maximizeWindow()}>
            &#9723;
          </button>
          <button
            className="wg-winbtn wg-winbtn--close"
            aria-label="Close"
            onClick={() => void window.whispergod.closeWindow()}
          >
            &#10005;
          </button>
        </div>
      </header>

      <div className="wg-body">
        <nav className="wg-sidebar" aria-label="Main navigation" data-tour-anchor="sidebar">
          <div className="wg-nav-group">
            <Eyebrow>Voice</Eyebrow>
            {PRIMARY_NAV.map(([id, label]) => (
              <button
                key={id}
                className={`wg-nav-item${tab === id ? ' active' : ''}`}
                data-testid={`sidebar-item-${label}`}
                data-tour-anchor={id === 'transforms' ? 'transforms' : undefined}
                title={label}
                onClick={() => setTab(id)}
              >
                <Icon name={NAV_ICON[id]} size={16} />
                <span className="wg-nav-item__label">
                  <T k={NAV_KEYS[id]} fallback={label} />
                </span>
              </button>
            ))}
          </div>
          <div className="wg-nav-group">
            <Eyebrow>Workspace</Eyebrow>
            {EXTRA_NAV.map(([id, label]) => (
              <button
                key={id}
                className={`wg-nav-item${tab === id ? ' active' : ''}`}
                data-testid={`sidebar-item-${label}`}
                title={label}
                onClick={() => setTab(id)}
              >
                <Icon name={NAV_ICON[id]} size={16} />
                <span className="wg-nav-item__label">
                  <T k={NAV_KEYS[id]} fallback={label} />
                </span>
              </button>
            ))}
          </div>
          <LocalUsageCardSlot />
          <FlowLensCard />
          <div className="wg-nav-group wg-nav-group--footer">
            <button
              className={`wg-nav-item${settingsOpen ? ' active' : ''}`}
              data-testid="sidebar-item-Settings"
              data-tour-anchor="settings"
              title="Settings"
              onClick={() => openSettings()}
            >
              <Icon name="settings" size={18} />
              <span className="wg-nav-item__label">Settings</span>
            </button>
            <button className="wg-nav-item" title="Help" onClick={startHelpTour}>
              <Icon name="help" size={18} />
              <span className="wg-nav-item__label">Help</span>
            </button>
            <div className="wg-version"><VersionBadge suffix=" · local-first" /></div>
          </div>
        </nav>

        <main className="wg-main">
          <div className="wg-page">
            <OnboardingBannerSlot onOpenSystemSettings={openSystemSettings} onGoStyles={goStyles} />
            {tab === 'history' && (
              <HistoryPageMemo
                onGoStyles={goStyles}
                onGoTasks={goTasks}
                onOpenCalendarSettings={openCalendarSettings}
              />
            )}
            {tab === 'meetings' && <MeetingsPageMemo />}
            {tab === 'tasks' && <TasksPageMemo />}
            {tab === 'notes' && <NotesPageMemo openId={openNoteId} />}
            {tab === 'insights' && <InsightsPageMemo />}
            {tab === 'chat' && <ChatPageMemo onOpenCitation={openCitation} />}
            {tab === 'contacts' && <ContactsPageMemo />}
            {tab === 'scratchpad' && <ScratchpadTabRoute onOpenLocalSettings={openLocalSettings} />}
            {tab === 'audit' && <AuditPageMemo />}
            {tab === 'automations' && <AutomationsPageMemo />}
            {tab === 'snippets' && <SnippetsPageMemo />}
            {tab === 'transforms' && (
              <TransformsPageMemo onCreateNew={goStyles} onEditStyle={editTransformStyle} />
            )}
            {tab === 'dictionary' && <DictionaryPageMemo />}
            {tab === 'styles' && (
              <StylesPageMemo prefill={stylePrefill} onPrefillConsumed={consumeStylePrefill} />
            )}
          </div>
        </main>
      </div>
      <DictationStatusFoot />
      <SettingsModal open={settingsOpen} section={settingsSection} onClose={closeSettings} />
    </div>
  );
});

export function App() {
  return (
    <HubI18nProvider>
      <ToastProvider>
        <AppNotices />
        <ConfirmProvider>
          <HubShell />
        </ConfirmProvider>
      </ToastProvider>
    </HubI18nProvider>
  );
}

function formatDuration(ms: number): string {
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}m ${total % 60}s`;
}

/** True when a speech-to-text backend is configured. */
function asrConfigured(s: Settings): boolean {
  if (s.asr.provider === 'local-whisper-cpp') {
    return Boolean(s.asr.localWhisperCpp.binaryPath && s.asr.localWhisperCpp.modelPath);
  }
  if (s.asr.provider === 'local-speech-cpp') {
    return Boolean(s.asr.localSpeechCpp.binaryPath && s.asr.localSpeechCpp.modelPath);
  }
  return Boolean(s.asr.openai.baseUrl && s.asr.openai.apiKey && s.asr.openai.model);
}

/** Screen-space rect for a hub element, for anchoring tour callouts. */
function anchorRect(selector: string): TourPayload['steps'][number]['anchor'] {
  const el = document.querySelector(selector);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return {
    x: Math.round(window.screenX + r.left),
    y: Math.round(window.screenY + r.top),
    width: Math.round(r.width),
    height: Math.round(r.height),
  };
}

/** Build the first-run "welcome" tour from the hub's own layout. */
function buildWelcomeTour(tourId: string = WELCOME_TOUR_ID): TourPayload {
  return {
    tourId,
    steps: [
      { id: 'welcome', title: 'Welcome to whispergod', body: 'A quick look at the main surfaces. You can skip any time with Esc.' },
      {
        id: 'sidebar',
        title: 'Your workspace',
        body: 'Dictation, Notetaker, Insights, Dictionary and more live in the sidebar.',
        anchor: anchorRect('[data-tour-anchor="sidebar"]'),
      },
      {
        id: 'transforms',
        title: 'Transforms',
        body: 'Turn dictated text into reusable, one-keystroke actions.',
        anchor: anchorRect('[data-tour-anchor="transforms"]'),
      },
      {
        id: 'settings',
        title: 'Settings',
        body: 'Connect speech-to-text, pick a model, and set your shortcuts.',
        anchor: anchorRect('[data-tour-anchor="settings"]'),
        cta: 'Open Settings',
        action: { kind: 'open-settings', section: 's-shortcuts' },
      },
    ],
  };
}

const OnboardingCard = memo(function OnboardingCard({
  asrReady,
  onOpenSettings,
  onGoStyles,
  onDismiss,
}: {
  /** Whether speech-to-text is set up; without it there is nothing to dictate. */
  asrReady: boolean;
  onOpenSettings: () => void;
  onGoStyles: () => void;
  onDismiss: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  if (!expanded) {
    return (
      <div className="card onboarding" data-testid="onboarding-gate">
        <div className="k" style={{ fontSize: 18 }}>
          Want to skip ahead?
        </div>
        <div className="d">
          Four steps to get your voice typing: speech-to-text, a formatting model, a style and your first dictation.
          You can skip them and pick them up in Settings later.
        </div>
        <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
          <button className="btn ghost" data-testid="onboarding-show-all" onClick={() => setExpanded(true)}>
            Show the setup steps
          </button>
          <button className="btn" data-testid="onboarding-skip" onClick={onDismiss}>
            Skip onboarding
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="card onboarding">
      <div className="row" style={{ borderBottom: 'none', paddingTop: 0 }}>
        <div>
          <div className="k">Welcome to whispergod</div>
          <div className="d">A few steps to get your voice typing.</div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            className="btn ghost"
            data-testid="onboarding-take-tour"
            onClick={() => void window.whispergod.startTour(buildWelcomeTour(ONBOARDING_TOUR_ID))}
          >
            Take a tour
          </button>
          <button className="btn ghost" onClick={onDismiss}>
            Dismiss
          </button>
        </div>
      </div>
      <ol className="onboarding-steps">
        <li>
          <strong>Connect speech-to-text.</strong> Point it at a local whisper.cpp or speech.cpp server
          (Parakeet / Qwen3-ASR), or at a cloud OpenAI-compatible endpoint.{' '}
          <button className="btn ghost" onClick={onOpenSettings}>
            Open Settings
          </button>
        </li>
        <li>
          <strong>Pick a formatting model.</strong> A local LLM (Ollama) or OpenRouter cleans up the raw
          transcript.{' '}
          <button className="btn ghost" onClick={onOpenSettings}>
            Open Settings
          </button>
        </li>
        <li>
          <strong>Choose a style</strong> (optional).{' '}
          <button className="btn ghost" onClick={onGoStyles}>
            Open Styles
          </button>
        </li>
        <li>
          <strong>Try it.</strong> Click a text box in any app, hold your shortcut, and speak.{' '}
          {asrReady ? (
            <button className="btn" onClick={() => void window.whispergod.toggleDictation()}>
              Start dictation
            </button>
          ) : (
            <>
              There is nothing to dictate with until speech-to-text is set up.{' '}
              <button className="btn" onClick={onOpenSettings}>
                Open Settings
              </button>
            </>
          )}
        </li>
      </ol>
    </div>
  );
});

/**
 * One meeting row, memoised.
 *
 * The list used to render inline inside `MeetingsPage`, so a keystroke in the
 * search box (or the inline rename input) reconciled every row: 120 rows meant
 * ~720 `ListRow`/`Button` renders per character. The row now owns its rename
 * draft, and only the row being renamed receives a changing prop; every other
 * row bails out on identical props.
 */
const MeetingRow = memo(function MeetingRow({
  meeting,
  folders,
  renaming,
  active,
  onStartRename,
  onCancelRename,
  onSaveRename,
  onAssignFolder,
  onOpen,
  onCopy,
  onExport,
  onRemove,
}: {
  meeting: MeetingListItem;
  folders: Folder[];
  renaming: boolean;
  active: boolean;
  onStartRename: (meeting: MeetingListItem) => void;
  onCancelRename: () => void;
  onSaveRename: (meeting: MeetingListItem, title: string) => void;
  onAssignFolder: (id: string, folderId: string | null) => void;
  onOpen: (id: string) => void;
  onCopy: (meeting: MeetingListItem) => void;
  onExport: (meeting: MeetingListItem) => void;
  onRemove: (id: string) => void;
}) {
  // The draft lives with the row so typing a title cannot re-render the list.
  const [draft, setDraft] = useState(meeting.title || '');
  useEffect(() => {
    if (renaming) setDraft(meeting.title || '');
  }, [renaming, meeting.title]);

  return (
    <ListRow
      title={
        renaming ? (
          <span style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') onSaveRename(meeting, draft);
                else if (e.key === 'Escape') onCancelRename();
              }}
              aria-label="Meeting title"
              data-testid={`meeting-rename-input-${meeting.id}`}
            />
            <Button variant="ghost" onClick={() => onSaveRename(meeting, draft)}>
              Save
            </Button>
            <Button variant="ghost" onClick={onCancelRename}>
              Cancel
            </Button>
          </span>
        ) : (
          <>
            {meeting.title || 'Untitled meeting'} <Badge>{meetingStatusLabel(meeting.status)}</Badge>
            {meeting.hasSummary ? <Badge tone="ok"> summarized</Badge> : null}
          </>
        )
      }
      meta={`${formatTime(meeting.createdAt, {
        hour: '2-digit',
        minute: '2-digit',
      })} - ${formatDuration(meeting.durationMs)} - ${meeting.wordCount} words`}
      actions={
        <>
          <select
            value={meeting.folderId ?? ''}
            onChange={(e) => onAssignFolder(meeting.id, e.target.value || null)}
          >
            <option value="">
              <T k="pages.notes.folderUnfiled" fallback="Unfiled" />
            </option>
            {folders.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
          <Button variant="ghost" onClick={() => onOpen(meeting.id)}>
            Open
          </Button>
          <Button variant="ghost" onClick={() => onStartRename(meeting)} data-testid={`meeting-rename-${meeting.id}`}>
            Rename
          </Button>
          <Button variant="ghost" onClick={() => onCopy(meeting)} data-testid={`meeting-copy-${meeting.id}`}>
            Copy
          </Button>
          <Button variant="ghost" onClick={() => onExport(meeting)} data-testid={`meeting-export-${meeting.id}`}>
            Export
          </Button>
          <Button
            variant="danger"
            disabled={active}
            title={active ? 'Stop the meeting before deleting it' : undefined}
            onClick={() => onRemove(meeting.id)}
          >
            Delete
          </Button>
        </>
      }
    />
  );
});

function MeetingsPage() {
  const toast = useToast();
  const [items, setItems] = useState<MeetingListItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState(false);
  const [active, setActive] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [folderFilter, setFolderFilter] = useState<string>('all');
  const [newFolder, setNewFolder] = useState('');
  const [query, setQuery] = useState('');
  const [searchRows, setSearchRows] = useState<MeetingListItem[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [tab, setTab] = useState<'past' | 'folders'>('past');
  /** The meeting whose title is being edited inline (its draft lives in the row). */
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const refreshSeq = useRef(0);
  const folderSeq = useRef(0);
  const searchSeq = useRef(0);
  /** The latest loaded list, readable from the update callback without re-subscribing. */
  const itemsRef = useRef<MeetingListItem[]>([]);
  itemsRef.current = items;
  /** Segments already counted into a row's word count, per meeting. */
  const countedSegments = useRef(new Map<string, Set<string>>());
  /** The coalesced list refresh a live recording scheduled. */
  const refreshTimer = useRef<number | null>(null);

  /** Read the meeting list. */
  const loadList = useCallback(() => {
    const seq = ++refreshSeq.current;
    void window.whispergod
      .listMeetings()
      .then((list) => {
        // Ignore stale responses from an out-of-order refresh.
        if (seq === refreshSeq.current) setItems(list);
      })
      .catch((err: unknown) => {
        if (seq === refreshSeq.current) setError((err as Error).message);
      });
  }, []);

  /** Read the meeting folders (they do not change while a meeting records). */
  const loadFolders = useCallback(() => {
    const seq = ++folderSeq.current;
    void window.whispergod
      .listFolders()
      .then((list) => {
        if (seq === folderSeq.current) setFolders(list);
      })
      .catch(() => undefined);
  }, []);

  /** Read both, for an action that can change either. */
  const refresh = useCallback(() => {
    loadList();
    loadFolders();
  }, [loadList, loadFolders]);

  /**
   * Delay the list reload caused by a live update.
   *
   * A recording emits one update per transcribed window (and on every state
   * change), and each reload re-reads the whole meeting list. The reload is
   * coalesced into one trailing call, and a segment-only update patches its row
   * instead (it only adds words).
   */
  const scheduleRefresh = () => {
    if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = null;
      loadList();
    }, MEETING_REFRESH_MS);
  };

  const refreshActive = useCallback(() => {
    void window.whispergod.activeMeeting().then((m) => setActive(m?.id ?? null));
  }, []);

  useEffect(() => {
    refresh();
    refreshActive();
    const off = window.whispergod.onMeetingUpdate((update) => {
      if (update.kind === 'segment' && update.segment) {
        const segment = update.segment;
        const counted = countedSegments.current.get(update.meetingId) ?? new Set<string>();
        countedSegments.current.set(update.meetingId, counted);
        // A re-emitted segment must not be counted twice.
        if (counted.has(segment.id)) return;
        counted.add(segment.id);
        const words = countWords(segment.text);
        if (itemsRef.current.some((m) => m.id === update.meetingId)) {
          setItems((prev) =>
            prev.map((m) =>
              m.id === update.meetingId
                ? { ...m, wordCount: m.wordCount + words, status: update.status }
                : m,
            ),
          );
        } else {
          // The meeting started after this list was read: it needs a row.
          scheduleRefresh();
        }
        return;
      }
      // A state/done/error update changes what the row shows: coalesced reload.
      if (update.kind === 'done') countedSegments.current.delete(update.meetingId);
      scheduleRefresh();
      refreshActive();
    });
    return () => {
      off();
      if (refreshTimer.current !== null) {
        window.clearTimeout(refreshTimer.current);
        refreshTimer.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The search runs in the database, over every meeting: the loaded list is
  // only the newest ones and holds no transcript text.
  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setSearchRows(null);
      setSearching(false);
      return;
    }
    const seq = ++searchSeq.current;
    // Show the spinner when the request starts, not on the keystroke: the
    // synchronous `setSearching(true)` doubled the commits per character.
    const timer = window.setTimeout(() => {
      setSearching(true);
      void window.whispergod
        .searchMeetings(q, MEETING_SEARCH_LIMIT)
        .then((rows) => {
          if (seq !== searchSeq.current) return;
          setSearchRows(rows);
          setSearching(false);
        })
        .catch(() => {
          if (seq !== searchSeq.current) return;
          setSearchRows([]);
          setSearching(false);
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query]);

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      await window.whispergod.startMeeting();
      refreshActive();
      refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = useCallback(
    async (id: string) => {
      if (!(await confirmDelete('this meeting and its transcript'))) return;
      setError(null);
      try {
        await window.whispergod.deleteMeeting(id);
        refresh();
      } catch (err) {
        setError((err as Error).message);
      }
    },
    [refresh],
  );

  /** Rename a meeting without opening its window. */
  const startRename = useCallback((m: MeetingListItem): void => {
    setRenamingId(m.id);
  }, []);

  const cancelRename = useCallback((): void => setRenamingId(null), []);

  const saveRename = useCallback(
    async (m: MeetingListItem, nextTitle: string): Promise<void> => {
      const title = nextTitle.trim();
      setRenamingId(null);
      if (!title || title === m.title) return;
      setError(null);
      try {
        await window.whispergod.renameMeeting(m.id, title);
        refresh();
      } catch (err) {
        setError((err as Error).message);
      }
    },
    [refresh],
  );

  /** Copy the meeting as Markdown to the clipboard. */
  const copyMarkdown = useCallback(
    async (m: MeetingListItem): Promise<void> => {
      setError(null);
      try {
        await window.whispergod.copyMeeting(m.id);
        toast.push({ kind: 'success', title: 'Copied', detail: 'The meeting is on the clipboard as Markdown.' });
      } catch (err) {
        setError((err as Error).message);
      }
    },
    [toast],
  );

  /** Write the meeting to a local Markdown file. */
  const exportMarkdown = useCallback(
    async (m: MeetingListItem): Promise<void> => {
      setError(null);
      try {
        const res = await window.whispergod.exportMeeting(m.id);
        if (res.saved) toast.push({ kind: 'success', title: 'Exported', detail: res.path ?? '' });
      } catch (err) {
        setError((err as Error).message);
      }
    },
    [toast],
  );

  const addFolder = async () => {
    if (!newFolder.trim()) return;
    const now = new Date().toISOString();
    try {
      await window.whispergod.upsertFolder({ id: crypto.randomUUID(), name: newFolder.trim(), createdAt: now, modifiedAt: now });
      setNewFolder('');
      refresh();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const deleteFolder = async (id: string) => {
    if (!(await confirmDelete('this folder'))) return;
    try {
      await window.whispergod.deleteFolder(id);
      if (folderFilter === id) setFolderFilter('all');
      refresh();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const assignFolder = useCallback(
    async (id: string, folderId: string | null) => {
      try {
        await window.whispergod.setMeetingFolder(id, folderId);
        refresh();
      } catch (err) {
        setError((err as Error).message);
      }
    },
    [refresh],
  );

  /** Open a meeting in its own window; stable for the memoised rows. */
  const openMeeting = useCallback((id: string): void => {
    void window.whispergod.openMeeting(id);
  }, []);

  // A search replaces the loaded list; the folder filter works on both. Both
  // the filtered list and the date grouping are derived per list change, not on
  // every render (a typing query, an open card or a toast re-renders the page).
  const shown = useMemo(() => {
    const base = searchRows ?? items;
    if (folderFilter === 'all') return base;
    if (folderFilter === 'none') return base.filter((m) => !m.folderId);
    return base.filter((m) => m.folderId === folderFilter);
  }, [searchRows, items, folderFilter]);

  const groups = useMemo(() => {
    const grouped = new Map<string, MeetingListItem[]>();
    for (const m of shown) {
      const key = dayLabel(m.createdAt);
      const arr = grouped.get(key) ?? [];
      arr.push(m);
      grouped.set(key, arr);
    }
    return grouped;
  }, [shown]);

  const searchText = query.trim();
  // The search can find meetings the folder filter then hides, so the two
  // cases get different wording.
  const emptyTitle = !searchText
    ? 'No meetings found'
    : (searchRows?.length ?? 0) > 0
      ? 'No matches in this folder'
      : `No meetings match “${searchText}”`;
  const emptyHint = !searchText
    ? 'Start the Notetaker or import an export.'
    : 'Try a different word, or clear the search.';

  return (
    <>
      <div className="row" style={{ alignItems: 'flex-start' }}>
        <div>
          <h1><T k="pages.notetakerTitle" fallback="Notetaker" /></h1>
          <div className="sub" style={{ marginBottom: 0 }}>
            Record and transcribe. Audio and transcripts stay on this device.
          </div>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <Button
            variant="ghost"
            disabled={importing}
            onClick={async () => {
              setImporting(true);
              const toastId = toast.push({ kind: 'progress', title: 'Importing meetings…' });
              try {
                const res = await window.whispergod.importMeetings();
                if (res.canceled) {
                  toast.dismiss(toastId);
                } else {
                  toast.update(toastId, {
                    kind: res.imported > 0 ? 'success' : 'info',
                    title: res.imported > 0 ? `Imported ${res.imported} meeting${res.imported === 1 ? '' : 's'}` : 'Nothing new to import',
                  });
                  if (res.imported > 0) refresh();
                }
              } catch (err) {
                toast.update(toastId, { kind: 'error', title: 'Import failed', detail: (err as Error).message });
                setError((err as Error).message);
              } finally {
                setImporting(false);
              }
            }}
          >
            Import
          </Button>
          <Button pill disabled={busy || active !== null} onClick={() => void start()}>
            Start Notetaker
          </Button>
        </div>
      </div>

      {error ? <div className="page-error">{error}</div> : null}
      {active ? <div className="sub">A meeting is already in progress.</div> : null}

      <div style={{ margin: '12px 0 8px' }}>
        <Tabs
          items={[
            { id: 'past', label: 'Past notes' },
            { id: 'folders', label: 'Folders' },
          ]}
          active={tab}
          onChange={(id) => setTab(id as 'past' | 'folders')}
        />
      </div>

      {tab === 'folders' ? (
        <Card>
          <CardHead>
            <h2 style={{ margin: 0 }}>Folders</h2>
          </CardHead>
          {folders.length === 0 ? (
            <EmptyState title="No folders yet" hint="Create one with the field below to group your meetings." />
          ) : (
            folders.map((f) => (
              <ListRow
                key={f.id}
                title={f.name}
                actions={
                  <Button variant="danger" onClick={() => void deleteFolder(f.id)}>
                    Delete
                  </Button>
                }
              />
            ))
          )}
          <div className="row" style={{ gap: 8, marginTop: 10 }}>
            <input
              type="text"
              value={newFolder}
              onChange={(e) => setNewFolder(e.target.value)}
              placeholder="New folder"
              style={{ width: 160 }}
            />
            <Button variant="ghost" onClick={addFolder}>
              Add folder
            </Button>
          </div>
        </Card>
      ) : (
        <>
          <div className="row" style={{ marginBottom: 4 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span className="k">Folder</span>
              <select value={folderFilter} onChange={(e) => setFolderFilter(e.target.value)}>
                <option value="all">All meetings</option>
                <option value="none">Unfiled</option>
                {folders.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
              <label className="wg-search">
                <Icon name="search" size={15} />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search meetings"
                  data-testid="meeting-search"
                />
              </label>
            </div>
          </div>

          {searchText && !searching ? (
            <div className="sub" style={{ marginBottom: 4 }}>
              {formatNumber(searchRows?.length ?? 0)} match{(searchRows?.length ?? 0) === 1 ? '' : 'es'} in
              every meeting
              {(searchRows?.length ?? 0) >= MEETING_SEARCH_LIMIT ? ` — showing the newest ${MEETING_SEARCH_LIMIT}.` : ''}
            </div>
          ) : null}

          {shown.length === 0 ? (
            searchText && (searching || searchRows === null) ? (
              <EmptyState
                title="Searching every meeting…"
                hint="The search covers meeting titles and transcripts."
              />
            ) : (
              <EmptyState
                title={emptyTitle}
                hint={emptyHint}
                actions={
                  searchText ? (
                    <Button variant="subtle" onClick={() => setQuery('')}>
                      Clear search
                    </Button>
                  ) : null
                }
              >
                {!searchText ? <MeetingIllustration size={88} /> : null}
              </EmptyState>
            )
          ) : (
            [...groups.entries()].map(([label, rows]) => (
              <DateGroup key={label} label={label}>
                {rows.map((m) => (
                  <MeetingRow
                    key={m.id}
                    meeting={m}
                    folders={folders}
                    renaming={renamingId === m.id}
                    active={active === m.id}
                    onStartRename={startRename}
                    onCancelRename={cancelRename}
                    onSaveRename={saveRename}
                    onAssignFolder={assignFolder}
                    onOpen={openMeeting}
                    onCopy={copyMarkdown}
                    onExport={exportMarkdown}
                    onRemove={remove}
                  />
                ))}
              </DateGroup>
            ))
          )}
        </>
      )}    </>
  );
}

function dayLabel(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const startOf = (x: Date): number => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((startOf(today) - startOf(d)) / 86_400_000);
  if (diff <= 0) return 'TODAY';
  if (diff === 1) return 'YESTERDAY';
  return formatDate(d, { weekday: 'short', month: 'short', day: 'numeric' }).toUpperCase();
}

/** Plain-language label + tone for a stored dictation outcome. */
interface OutcomeLabel {
  key: string;
  fallback: string;
  tone: 'info' | 'warn';
}

/** Label used for an outcome we have no specific wording for. */
const FAILED_OUTCOME: OutcomeLabel = {
  key: 'history.outcomeFailed',
  fallback: 'Dictation did not complete',
  tone: 'warn',
};

/**
 * Labels for the outcomes that did not produce a transcript. Content outcomes
 * (`raw_transcript`, `formatted`, `fallback`) are successful dictations and
 * are not listed here.
 */
const OUTCOME_LABEL: Partial<Record<DictationOutcome, OutcomeLabel>> = {
  no_audio: { key: 'history.outcomeNoAudio', fallback: 'No speech detected', tone: 'info' },
  empty: { key: 'history.outcomeEmpty', fallback: 'Empty transcript', tone: 'info' },
  blocked: { key: 'history.outcomeBlocked', fallback: 'Blocked by policy', tone: 'info' },
  quota: { key: 'history.outcomeQuota', fallback: 'Weekly limit reached', tone: 'info' },
  dismissed: { key: 'history.outcomeDismissed', fallback: 'Dictation dismissed', tone: 'info' },
  processing: { key: 'history.outcomeProcessing', fallback: 'Still processing', tone: 'info' },
  error: { key: 'history.outcomeError', fallback: 'Dictation failed', tone: 'warn' },
  timeout: { key: 'history.outcomeTimeout', fallback: 'Dictation timed out', tone: 'warn' },
};

/** Outcomes that produced a transcript — these rows are successful dictations. */
const CONTENT_OUTCOMES: ReadonlySet<DictationOutcome> = new Set<DictationOutcome>([
  'raw_transcript',
  'formatted',
  'fallback',
]);

/**
 * Title of a History row: the transcript for a successful dictation, or the
 * stored outcome for a failed one. A failed dictation must never render as a
 * blank title, otherwise the user cannot tell it apart from a real dictation.
 */
function historyRowTitle(h: HistoryRecord) {
  const text = h.editedText ?? h.formattedText;
  const hasText = text.trim().length > 0;
  const outcome = CONTENT_OUTCOMES.has(h.status) ? null : (OUTCOME_LABEL[h.status] ?? FAILED_OUTCOME);
  if (!outcome && hasText) return text;
  const label = outcome ?? FAILED_OUTCOME;
  const badge = (
    <span className={`badge ${label.tone}`}>
      <T k={label.key} fallback={label.fallback} />
    </span>
  );
  return hasText ? (
    <>
      {text} {badge}
    </>
  ) : (
    badge
  );
}

/**
 * A date group with a control in its header and a search box under it.
 *
 * The shared `DateGroup` has no slot for either, so the group is built here
 * from the same parts: the Dictation page keeps its date groups and gains
 * the per-group search.
 */
/**
 * One date group of the dictation list.
 *
 * The page owns the search box and the correction draft, and both used to
 * re-render every group: the memoised wrapper received fresh `action`/`search`/
 * `children` elements on each page render, so it never bailed. Rendering the
 * rows here instead, with primitives and stable callbacks, lets a group — its
 * header and every `HistoryRowItem` — bail out when an unrelated state update
 * re-renders the page. `query` is only non-empty for the group whose own search
 * box is open, so typing there cannot invalidate the closed groups either.
 */
const HistoryGroupBlock = memo(function HistoryGroupBlock({
  label,
  rows,
  open,
  query,
  correctingId,
  draft,
  onToggleSearch,
  onQueryChange,
  onCopy,
  onCreateTasks,
  onStartCorrect,
  onRemove,
  onDraftChange,
  onCancelCorrect,
  onSaveCorrect,
}: {
  label: string;
  rows: HistoryRecord[];
  open: boolean;
  query: string;
  correctingId: string | null;
  draft: string;
  onToggleSearch: (label: string) => void;
  onQueryChange: (label: string, query: string) => void;
  onCopy: (h: HistoryRecord) => void;
  onCreateTasks: (h: HistoryRecord) => void;
  onStartCorrect: (h: HistoryRecord) => void;
  onRemove: (h: HistoryRecord) => void;
  onDraftChange: (value: string) => void;
  onCancelCorrect: () => void;
  onSaveCorrect: () => void;
}) {
  const shown = open && query ? rows.filter((h) => historyRowMatches(h, query)) : rows;
  return (
    <div className="wg-dategroup">
      <SectionHeader
        title={label}
        action={
          <button
            className="wg-dategroup__search"
            title={`Search ${label.toLowerCase()}`}
            aria-label={`Search ${label.toLowerCase()}`}
            aria-expanded={open}
            data-testid={`history-group-search-${label}`}
            onClick={() => onToggleSearch(label)}
          >
            <Icon name="search" size={14} />
          </button>
        }
      />
      {open ? (
        <label className="wg-search wg-dategroup__searchbox">
          <Icon name="search" size={15} />
          <input
            autoFocus
            value={query}
            onChange={(e) => onQueryChange(label, e.target.value)}
            placeholder={`Search ${label.toLowerCase()}`}
            data-testid={`history-group-search-input-${label}`}
          />
        </label>
      ) : null}
      <div className="wg-dategroup__rows">
        {shown.length === 0 ? (
          <div className="wg-listrow">
            <div className="wg-listrow__main">
              <div className="wg-listrow__meta">No dictations in {label.toLowerCase()} match “{query}”.</div>
            </div>
          </div>
        ) : (
          shown.map((h) => (
            <HistoryRowItem
              key={h.id}
              row={h}
              isCorrecting={correctingId === h.id}
              draft={correctingId === h.id ? draft : ''}
              onCopy={onCopy}
              onCreateTasks={onCreateTasks}
              onStartCorrect={onStartCorrect}
              onRemove={onRemove}
              onDraftChange={onDraftChange}
              onCancelCorrect={onCancelCorrect}
              onSaveCorrect={onSaveCorrect}
            />
          ))
        )}
      </div>
    </div>
  );
});

const HistoryRowItem = memo(function HistoryRowItem({
  row,
  isCorrecting,
  draft,
  onCopy,
  onCreateTasks,
  onStartCorrect,
  onRemove,
  onDraftChange,
  onCancelCorrect,
  onSaveCorrect,
}: {
  row: HistoryRecord;
  isCorrecting: boolean;
  draft: string;
  onCopy: (h: HistoryRecord) => void;
  onCreateTasks: (h: HistoryRecord) => void;
  onStartCorrect: (h: HistoryRecord) => void;
  onRemove: (h: HistoryRecord) => void;
  onDraftChange: (value: string) => void;
  onCancelCorrect: () => void;
  onSaveCorrect: () => void;
}) {
  const hasText = Boolean((row.editedText ?? row.formattedText).trim());
  return (
    <ListRow
      title={historyRowTitle(row)}
      meta={`${formatTime(row.createdAt, { hour: '2-digit', minute: '2-digit' })} · ${
        row.app ?? 'unknown app'
      } · ${Math.round(row.e2eLatencyMs)} ms${
        row.cancelReason ? ` · ${row.cancelReason}` : ''
      }${row.detectedLanguage ? ` · ${row.detectedLanguage}` : ''}${
        row.contentObservationEndReason ? ` · ${row.contentObservationEndReason}` : ''
      }`}
      actions={
        isCorrecting ? null : (
          <div style={{ display: 'flex', gap: 6 }}>
            <Button
              variant="ghost"
              disabled={!hasText}
              onClick={() => onCopy(row)}
              data-testid={`history-copy-${row.id}`}
            >
              <T k="pages.history.copy" fallback="Copy" />
            </Button>
            <Button
              variant="ghost"
              disabled={!hasText}
              onClick={() => onCreateTasks(row)}
              title="Turn the action items in this dictation into tasks"
              data-testid={`history-create-tasks-${row.id}`}
            >
              <T k="pages.history.createTasks" fallback="Create tasks" />
            </Button>
            <Button variant="ghost" onClick={() => onStartCorrect(row)}>
              Correct
            </Button>
            <Button
              variant="danger"
              onClick={() => onRemove(row)}
              data-testid={`history-delete-${row.id}`}
            >
              <T k="common.delete" fallback="Delete" />
            </Button>
          </div>
        )
      }
    >
      {row.asrText && row.formattedText !== row.asrText ? <div className="raw">raw: {row.asrText}</div> : null}
      {isCorrecting ? (
        <>
          <textarea
            className="correct-input"
            value={draft}
            onChange={(e) => onDraftChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                onCancelCorrect();
              } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                onSaveCorrect();
              }
            }}
          />
          <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
            <Button disabled={!draft.trim()} onClick={onSaveCorrect}>
              Save
            </Button>
            <Button variant="ghost" onClick={onCancelCorrect}>
              Cancel
            </Button>
          </div>
        </>
      ) : null}
    </ListRow>
  );
});

/** Does a History row match the search of its own date group? */
function historyRowMatches(h: HistoryRecord, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [h.editedText ?? '', h.formattedText, h.asrText, h.title ?? ''].some((text) =>
    text.toLowerCase().includes(needle),
  );
}

/** How far ahead the calendar card looks for events. */
const CALENDAR_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** How many events the calendar card lists. */
const CALENDAR_CARD_LIMIT = 5;

/** How often the calendar card re-reads the events (the same 5 min the status bar uses). */
const CALENDAR_POLL_MS = 5 * 60_000;

/** A short, human time for an event start ("Today 14:30", "Tue 09:00"). */
function formatEventWhen(iso: string): string {
  const start = new Date(iso);
  if (Number.isNaN(start.getTime())) return '';
  const time = formatTime(start, { hour: '2-digit', minute: '2-digit' });
  const now = new Date();
  if (start.toDateString() === now.toDateString()) return `Today ${time}`;
  const days = (start.getTime() - now.getTime()) / 86_400_000;
  if (days < 7) return `${formatDate(start, { weekday: 'short' })} ${time}`;
  return `${formatDate(start, { month: 'short', day: 'numeric' })} ${time}`;
}

/**
 * The next few calendar events, with the pre-read when there is one.
 *
 * A calendar is a read-only `.ics` feed the user points at, so this shows only
 * what the feed actually contains. When the calendar is off there is nothing to
 * show, and no card is rendered at all.
 */
function UpcomingCard({
  calendar,
  onOpenSettings,
}: {
  calendar: Settings['calendar'] | null;
  onOpenSettings: () => void;
}) {
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [prereads, setPrereads] = useState<Record<string, CalendarPreread>>({});
  const [loaded, setLoaded] = useState(false);

  const enabled = Boolean(calendar?.enabled);
  const configured = Boolean(calendar && (calendar.url.trim() || calendar.filePath.trim()));

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const load = (): void => {
      void window.whispergod
        .listCalendarEvents()
        .then((all) => {
          if (cancelled) return;
          const upcoming = upcomingEvents(all, new Date().toISOString(), CALENDAR_WINDOW_MS).slice(
            0,
            CALENDAR_CARD_LIMIT,
          );
          setEvents(upcoming);
          return Promise.all(
            upcoming.map((event) =>
              window.whispergod.getCalendarPreread(event.uid).then((preread) => [event.uid, preread] as const),
            ),
          );
        })
        .then((pairs) => {
          if (cancelled || !pairs) return;
          const found: Record<string, CalendarPreread> = {};
          for (const [uid, preread] of pairs) if (preread) found[uid] = preread;
          setPrereads(found);
        })
        .catch(() => undefined)
        .finally(() => {
          if (!cancelled) setLoaded(true);
        });
    };
    load();
    // The host re-reads the feed on its own timer, so the card is re-read at
    // the same pace to stay honest about what is coming up. A hidden hub has
    // nobody reading the card, so those ticks are skipped and showing the
    // window re-reads immediately instead.
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      load();
    }, CALENDAR_POLL_MS);
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') load();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [enabled]);

  if (!enabled) return null;

  if (events.length === 0) {
    // Nothing to list: say so plainly instead of showing an empty card.
    if (!loaded) return null;
    return (
      <div>
        <div className="sub" style={{ marginBottom: 8 }}>
          {configured ? 'No upcoming events in the feed.' : 'No calendar feed yet.'}
        </div>
        <Button variant="ghost" onClick={onOpenSettings}>
          Calendar settings
        </Button>
      </div>
    );
  }

  return (
    <Card>
      <Eyebrow>Upcoming</Eyebrow>
      {events.map((event) => {
        const preread = prereads[event.uid];
        return (
          <div className="row" key={event.uid}>
            <div style={{ minWidth: 0 }}>
              <div className="k">{event.title}</div>
              <div className="d">
                {formatEventWhen(event.start)}
                {event.location ? ` · ${event.location}` : ''}
              </div>
              {preread ? <div className="d">{preread.summary}</div> : null}
            </div>
          </div>
        );
      })}
    </Card>
  );
}

function HistoryPage({
  onGoStyles,
  onGoTasks,
  onOpenCalendarSettings,
}: {
  onGoStyles: () => void;
  onGoTasks: () => void;
  onOpenCalendarSettings: () => void;
}) {
  const toast = useToast();
  const [items, setItems] = useState<HistoryRecord[]>([]);
  const [stats, setStats] = useState<HistoryStats | null>(null);
  const [streak, setStreak] = useState(0);
  const profile = useHubSettingsSlice((s) => s?.voiceProfile ?? null, voiceProfileEqual);
  const calendar = useHubSettingsSlice((s) => s?.calendar ?? null, calendarEqual);
  const [correctingId, setCorrectingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const [searchRows, setSearchRows] = useState<HistoryRecord[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  /** The date group whose own search box is open, and what it holds. */
  const [groupSearch, setGroupSearch] = useState<{ label: string; query: string } | null>(null);
  const searchSeq = useRef(0);
  /** Stale-response guard for the dictation list + KPI card. */
  const refreshSeq = useRef(0);
  /** The coalesced refresh a finished dictation scheduled. */
  const refreshTimer = useRef<number | null>(null);
  /** A dictation finished while the hub was hidden: refresh when it shows. */
  const refreshPending = useRef(false);
  /** The history search box, so Ctrl/Cmd+F can put the caret in it. */
  const searchRef = useRef<HTMLInputElement>(null);
  const copyText = useCopyText();

  /**
   * Read the list, the stats and the streak together.
   *
   * A finished dictation used to fire three separate reads on every update; the
   * rows and the KPI card are one view, so they are read in one burst and a
   * stale response can never overwrite a newer one.
   */
  const refresh = useCallback(() => {
    const seq = ++refreshSeq.current;
    void Promise.all([
      window.whispergod.listHistory(200),
      window.whispergod.historyStats(),
      window.whispergod.historyDayStreak(),
    ])
      .then(([rows, nextStats, nextStreak]) => {
        if (seq !== refreshSeq.current) return;
        setItems(rows);
        setStats(nextStats);
        setStreak(nextStreak);
      })
      .catch(() => undefined);
  }, []);

  /** A trailing refresh, so a burst of updates becomes one read. */
  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = null;
      refresh();
    }, HISTORY_REFRESH_MS);
  }, [refresh]);

  useEffect(() => {
    refresh();
    const offUpdate = window.whispergod.onDictationUpdate((u) => {
      if (u.status !== 'idle' || !u.outcome) return;
      // The page only mounts while its tab is active, but the hub window itself
      // can be hidden (the user dictates from the tray): re-reading the newest
      // 200 rows and the stats behind a hidden window is work nobody sees.
      if (document.visibilityState !== 'visible') {
        refreshPending.current = true;
        return;
      }
      scheduleRefresh();
    });
    const onVisible = (): void => {
      if (document.visibilityState !== 'visible' || !refreshPending.current) return;
      refreshPending.current = false;
      refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      offUpdate();
      document.removeEventListener('visibilitychange', onVisible);
      if (refreshTimer.current !== null) {
        window.clearTimeout(refreshTimer.current);
        refreshTimer.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The search runs in the database, over the whole history: the loaded page
  // is only the newest rows, and the raw ASR text of a misheard word is not in
  // it at all.
  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setSearchRows(null);
      setSearching(false);
      return;
    }
    const seq = ++searchSeq.current;
    // The spinner only becomes relevant when the request actually starts. It
    // used to be set synchronously here, so every keystroke cost a second
    // commit before the debounce had even fired; the query change alone paints
    // the new character now.
    const timer = window.setTimeout(() => {
      setSearching(true);
      void window.whispergod
        .searchHistory(q, HISTORY_SEARCH_LIMIT)
        .then((rows) => {
          if (seq !== searchSeq.current) return;
          // One commit for the result and the end of the spinner together.
          setSearchRows(rows);
          setSearching(false);
        })
        .catch(() => {
          if (seq !== searchSeq.current) return;
          setSearchRows([]);
          setSearching(false);
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query]);

  const startCorrect = useCallback((h: HistoryRecord) => {
    setCorrectingId(h.id);
    setDraft(h.editedText ?? h.formattedText);
    setFeedback(null);
  }, []);

  const cancelCorrect = useCallback(() => {
    setCorrectingId(null);
  }, []);

  // Ctrl/Cmd+F focuses the search box, wherever the caret is.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (e.key.toLowerCase() !== 'f') return;
      e.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const correctingRef = useRef<{ id: string | null; draft: string }>({ id: null, draft: '' });
  correctingRef.current = { id: correctingId, draft };

  const saveCorrect = useCallback(async () => {
    const { id, draft: currentDraft } = correctingRef.current;
    if (!id || !currentDraft.trim()) return;
    try {
      const pairs = await window.whispergod.correctHistory(id, currentDraft);
      const text = pairs.length
        ? `Learned ${pairs.length} correction${pairs.length === 1 ? '' : 's'} into your dictionary.`
        : 'No word-level corrections found to learn.';
      setFeedback({ kind: 'ok', text });
      toast.push({ kind: pairs.length ? 'success' : 'info', title: 'Correction saved', detail: text });
      setCorrectingId(null);
      refresh();
    } catch (err) {
      setFeedback({ kind: 'error', text: (err as Error).message });
      toast.push({ kind: 'error', title: 'Could not save correction', detail: (err as Error).message });
    }
  }, [refresh, toast]);

  /** The text a row shows and copies: the correction, or what was dictated. */
  const rowText = (h: HistoryRecord): string => h.editedText ?? h.formattedText;

  const copyRow = useCallback(
    (h: HistoryRecord) => {
      const text = rowText(h);
      if (!text.trim()) return;
      void copyText(text);
    },
    [copyText],
  );

  /**
   * Turn the action items in a dictation into tasks.
   *
   * The main process does the extraction and reports what it created, so the
   * user sees the tasks it made.
   */
  const createTasksFromRow = useCallback(
    async (h: HistoryRecord) => {
      if (!rowText(h).trim()) return;
      const toastId = toast.push({ kind: 'progress', title: 'Looking for action items…' });
      try {
        const result = await window.whispergod.createTasksFrom({ kind: 'dictation', id: h.id });
        toast.update(toastId, {
          kind: result.created > 0 ? 'success' : 'info',
          title:
            result.created > 0
              ? `Created ${result.created} task${result.created === 1 ? '' : 's'}`
              : result.found > 0
                ? 'Those tasks are already on your list'
                : 'No action items found',
          detail:
            result.created > 0
              ? result.viaModel
                ? `${result.titles.join(' · ')} — the text was sent to your model to find the action items.`
                : result.titles.join(' · ')
              : result.found > 0
                ? 'The action items in this dictation are already tasks.'
                : 'Say what has to be done, or set up a model in Settings.',
        });
        // The new tasks are on the Tasks page: show them.
        if (result.created > 0) onGoTasks();
      } catch (err) {
        toast.update(toastId, { kind: 'error', title: 'Could not create the tasks', detail: (err as Error).message });
      }
    },
    [onGoTasks, toast],
  );

  const removeRow = useCallback(
    async (h: HistoryRecord) => {
      if (!(await confirmDelete('this dictation'))) return;
      try {
        await window.whispergod.deleteHistory(h.id);
        setCorrectingId((cur) => (cur === h.id ? null : cur));
        // A search holds its own copy of the rows, so the deleted one goes from
        // there too.
        setSearchRows((rows) => (rows ? rows.filter((r) => r.id !== h.id) : rows));
        refresh();
        toast.push({ kind: 'success', title: 'Dictation deleted' });
      } catch (err) {
        toast.push({ kind: 'error', title: 'Could not delete the dictation', detail: (err as Error).message });
      }
    },
    [refresh, toast],
  );

  /** Open the search of one date group, or close it when it is already open. */
  const toggleGroupSearch = useCallback((label: string): void => {
    setGroupSearch((current) => (current?.label === label ? null : { label, query: '' }));
  }, []);
  /** Update the open group's search; stable so closed groups keep bailing out. */
  const changeGroupSearch = useCallback((label: string, next: string): void => {
    setGroupSearch({ label, query: next });
  }, []);

  const q = query.trim();
  // A search replaces the loaded list; an empty box shows the normal page.
  const visibleItems = useMemo(() => (q ? (searchRows ?? EMPTY_HISTORY) : items), [q, searchRows, items]);
  // The date grouping is derived per list change, not on every render (a level
  // event, a toast or a hover re-renders this page).
  const groups = useMemo(() => {
    const grouped = new Map<string, HistoryRecord[]>();
    for (const h of visibleItems) {
      const key = dayLabel(h.createdAt);
      const arr = grouped.get(key) ?? [];
      arr.push(h);
      grouped.set(key, arr);
    }
    return grouped;
  }, [visibleItems]);
  // The group search narrows one date group; the list search above still
  // searches the whole history.
  const groupQuery = groupSearch?.query.trim() ?? '';

  return (
    <>
      <h1><T k="pages.dictationTitle" fallback="Welcome back" /></h1>
      <div className="sub">Everything you have dictated, on this device only.</div>
      {feedback ? (
        <div
          className={feedback.kind === 'ok' ? 'page-ok' : 'page-error'}
          role={feedback.kind === 'ok' ? 'status' : 'alert'}
          aria-live={feedback.kind === 'ok' ? 'polite' : 'assertive'}
          data-testid="correction-feedback"
        >
          {feedback.text}
        </div>
      ) : null}

      <PromoBanner
        title="Make whispergod sound like"
        emphasis="you"
        subtitle="Set up different writing styles for different apps."
        cta="Start now"
        onCta={onGoStyles}
      />

      <div className="wg-split" style={{ marginTop: 20 }}>
        <div>
          <div className="wg-listhead">
            <Eyebrow>Your dictations</Eyebrow>
            <label className="wg-search">
              <Icon name="search" size={15} />
              <input
                ref={searchRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search dictations"
                aria-label="Search dictations"
                data-testid="history-search"
              />
            </label>
          </div>
          {q && !searching ? (
            <div className="sub" style={{ marginBottom: 8 }}>
              {formatNumber(searchRows?.length ?? 0)} match{(searchRows?.length ?? 0) === 1 ? '' : 'es'} in
              the whole history
              {(searchRows?.length ?? 0) >= HISTORY_SEARCH_LIMIT ? ` — showing the newest ${HISTORY_SEARCH_LIMIT}.` : ''}
            </div>
          ) : null}
          {visibleItems.length === 0 ? (
            q && (searching || searchRows === null) ? (
              <EmptyState
                title="Searching the whole history…"
                hint="The search covers every dictation, including the raw ASR text."
              />
            ) : q ? (
              <EmptyState
                title={`No dictations match “${query}”`}
                hint="Try a different word or clear the search."
                actions={
                  <Button variant="subtle" onClick={() => setQuery('')}>
                    Clear search
                  </Button>
                }
              />
            ) : (
              <EmptyState title="No dictations yet." hint="Hold your shortcut and speak.">
                <DictationIllustration size={88} />
              </EmptyState>
            )
          ) : (
            [...groups.entries()].map(([label, rows]) => (
              <HistoryGroupBlock
                key={label}
                label={label}
                rows={rows}
                open={groupSearch?.label === label}
                query={groupSearch?.label === label ? groupQuery : ''}
                correctingId={correctingId}
                draft={draft}
                onToggleSearch={toggleGroupSearch}
                onQueryChange={changeGroupSearch}
                onCopy={copyRow}
                onCreateTasks={createTasksFromRow}
                onStartCorrect={startCorrect}
                onRemove={removeRow}
                onDraftChange={setDraft}
                onCancelCorrect={cancelCorrect}
                onSaveCorrect={saveCorrect}
              />
            ))
          )}
        </div>

        <aside className="wg-rail">
          <Card className="wg-statcard">
            <img className="wg-statcard__art" src={statArt} alt="" aria-hidden="true" />
            <StatBlock
              items={[
                { value: formatNumber(stats?.totalWords ?? 0), label: 'total words' },
                { value: `${stats?.avgWpm ?? 0}`, label: 'words / min' },
                { value: `${streak}`, label: 'day streak' },
              ]}
            />
          </Card>
          <Card>
            <Eyebrow>Voice profile</Eyebrow>
            <div className="k" style={{ marginTop: 6 }}>
              {profile?.headline || 'Not generated yet'}
            </div>
            <div className="d">{profile?.persona || 'Generate one from the Insights tab.'}</div>
          </Card>
          <UpcomingCard calendar={calendar} onOpenSettings={onOpenCalendarSettings} />
        </aside>
      </div>
    </>
  );
}

/** Display categories for the Style screen (our styles are "My Voice" presets). */
/**
 * The tabs on the Styles page: everything, one per category, and the fallback
 * style (the one used when no style is selected).
 */
const STYLE_TABS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'all', label: 'All' },
  ...STYLE_CATEGORIES.map((c) => ({ id: c.id, label: c.label })),
  { id: 'fallback', label: 'Fallback style' },
];

/**
 * The styles in one tab.
 *
 * The category is a field the user set, not a guess over the name and the
 * prompt: a style that was never filed is shown under Other.
 */
function stylesInCategory(styles: Style[], category: string): Style[] {
  if (category === 'all') return styles;
  if (category === 'fallback') return styles.filter((s) => s.isDefault);
  if (category === 'other') return styles.filter((s) => !s.category || s.category === 'other');
  return styles.filter((s) => s.category === category);
}

function StylesPage({
  prefill = null,
  onPrefillConsumed,
}: {
  /** A style to open in the editor, handed over from the Transforms page. */
  prefill?: Style | null;
  onPrefillConsumed?: () => void;
} = {}) {
  const [styles, setStyles] = useState<Style[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [draftId, setDraftId] = useState('');
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [isDefault, setIsDefault] = useState(false);
  const [category, setCategory] = useState<Style['category']>('other');
  const [error, setError] = useState<string | null>(null);
  const [routing, setRouting] = useState<RoutingRule[]>([]);
  const [routeMatch, setRouteMatch] = useState('');
  const [routeStyle, setRouteStyle] = useState('');
  const [routeMode, setRouteMode] = useState<'dictation' | 'lens'>('dictation');
  const [tab, setTab] = useState('all');
  /** The formatting settings, so the page can show what is actually in force. */
  const [formatting, setFormatting] = useState<Settings['formatting'] | null>(null);

  const refresh = () => {
    void window.whispergod.listStyles().then(setStyles);
    void window.whispergod.getSettings().then((s) => {
      setActiveId(s.formatting.styleId);
      setFormatting(s.formatting);
      setRouting(s.routing);
    });
  };
  useEffect(refresh, []);

  // A style handed over from the Transforms page opens in the editor.
  useEffect(() => {
    if (!prefill) return;
    setDraftId(prefill.id);
    setName(prefill.name);
    setPrompt(prefill.prompt);
    setIsDefault(prefill.isDefault);
    setCategory(prefill.category ?? 'other');
    setError(null);
    onPrefillConsumed?.();
  }, [prefill, onPrefillConsumed]);

  /**
   * The style a dictation would actually use: the selected style, else the
   * fallback style, else the freeform instruction in Settings. A per-app
   * routing rule can still override it for a matching app.
   */
  const effectiveStyle = styles.find((s) => s.id === activeId) ?? styles.find((s) => s.isDefault) ?? null;
  const formattingOn = formatting?.enabled ?? false;
  const formattingStatus = !formattingOn
    ? 'Formatting is off: dictations are pasted exactly as they were spoken.'
    : effectiveStyle
      ? `Formatting is on: dictations are rewritten in the ${effectiveStyle.name} style.`
      : 'Formatting is on, but no style is selected: the freeform style in Settings is used.';

  const saveRouting = async (next: RoutingRule[]) => {
    setRouting(next);
    try {
      await window.whispergod.setSettings({ routing: next });
    } catch (err) {
      setError((err as Error).message);
      try {
        const s = await window.whispergod.getSettings();
        setRouting(s.routing);
      } catch {
        /* ignore reload failure; the error above is already surfaced */
      }
    }
  };

  const addRoute = () => {
    if (!routeMatch.trim()) return;
    void saveRouting([
      ...routing,
      { id: crypto.randomUUID(), match: routeMatch.trim(), styleId: routeStyle || null, mode: routeMode === 'lens' ? 'lens' : null, enabled: true },
    ]);
    setRouteMatch('');
  setRouteMode('dictation');
    setRouteStyle('');
  };

  const resetDraft = () => {
    setDraftId('');
    setName('');
    setPrompt('');
    setIsDefault(false);
    setCategory('other');
  };

  const edit = (s: Style) => {
    setDraftId(s.id);
    setName(s.name);
    setPrompt(s.prompt);
    setIsDefault(s.isDefault);
    setCategory(s.category ?? 'other');
  };

  const save = async () => {
    if (!name.trim()) {
      setError('A style needs a name.');
      return;
    }
    if (!prompt.trim()) {
      setError('A style needs a prompt: without one it is never applied to anything.');
      return;
    }
    setError(null);
    const now = new Date().toISOString();
    const existing = styles.find((s) => s.id === draftId);
    try {
      await window.whispergod.upsertStyle({
        id: draftId || crypto.randomUUID(),
        name: name.trim(),
        prompt,
        isDefault,
        category,
        createdAt: existing?.createdAt ?? now,
        modifiedAt: now,
      });
      resetDraft();
      refresh();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const setActive = async (id: string | null) => {
    try {
      const s = await window.whispergod.getSettings();
      const next = await window.whispergod.setSettings({ formatting: { ...s.formatting, styleId: id } });
      setActiveId(next.formatting.styleId);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const remove = async (id: string) => {
    if (!(await confirmDelete('this style'))) return;
    try {
      await window.whispergod.deleteStyle(id);
      if (activeId === id) await setActive(null);
      const pruned = routing.filter((r) => r.styleId !== id);
      if (pruned.length !== routing.length) await saveRouting(pruned);
      refresh();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const shownStyles = stylesInCategory(styles, tab);

  return (
    <>
      <h1><T k="pages.stylesTitle" fallback="Styles" /></h1>
      <div className="sub">
        <T
          k="pages.stylesSubtitle"
          fallback="Your writing voices. The active style is applied whenever formatting is on, and a per-app routing rule can override it for a matching app."
        />
      </div>

      <PromoBanner
        title="Make whispergod sound like"
        emphasis="you"
        subtitle="Set up different writing styles for different apps."
        cta="Add a style"
        onCta={() => document.getElementById('wg-style-form')?.scrollIntoView({ behavior: 'smooth' })}
      />

      {error ? <div className="page-error">{error}</div> : null}

      <div className="card">
        <label className="field">
          <span>Active style</span>
          <select value={activeId ?? ''} onChange={(e) => void setActive(e.target.value || null)}>
            <option value="">None — use the default style</option>
            {styles.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
                {s.isDefault ? ' (fallback)' : ''}
              </option>
            ))}
          </select>
        </label>
        <div className="d">{formattingStatus}</div>
      </div>

      <div className="card" id="wg-style-form">
        <div className="grid-2">
          <label className="field">
            <span>Name</span>
            <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Slack" />
          </label>
          <label className="field">
            <span>Category</span>
            <select value={category ?? 'other'} onChange={(e) => setCategory(e.target.value as Style['category'])}>
              {STYLE_CATEGORIES.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="field">
          <span>Prompt (instruction to the formatter)</span>
          <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Rewrite as a short, casual chat message…" />
        </label>
        <div className="row">
          <label className="toggle">
            <input type="checkbox" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)} /> Fallback style
          </label>
          <div style={{ display: 'flex', gap: 8 }}>
            {draftId ? (
              <button className="btn ghost" onClick={resetDraft}>
                Cancel
              </button>
            ) : null}
            <button className="btn" onClick={save}>
              {draftId ? 'Save' : 'Add style'}
            </button>
          </div>
        </div>
        <div className="d">The fallback style is used when no style is selected above.</div>
      </div>

      <div style={{ margin: '4px 0 12px' }}>
        <Tabs
          items={STYLE_TABS.map((c) => ({ id: c.id, label: c.label }))}
          active={tab}
          onChange={setTab}
        />
      </div>

      {styles.length === 0 ? (
        <EmptyState title="No styles yet" hint="Name a style and add it using the form above." />
      ) : shownStyles.length === 0 ? (
        <EmptyState title="No styles in this category" hint="Try another category or add a new style above." />
      ) : (
        <div className="card">
          {shownStyles.map((s) => (
            <div className="row" key={s.id}>
              <div>
                <div className="k">
                  {s.name} {activeId === s.id ? <span className="badge ok">active</span> : null}
                  {s.isDefault ? <span className="badge info">fallback style</span> : null}
                  {!s.prompt.trim() ? <span className="badge warn">no prompt</span> : null}
                </div>
                <div className="d">
                  {s.prompt.slice(0, 140)}
                  {s.prompt.length > 140 ? '…' : ''}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button className="btn ghost" onClick={() => edit(s)}>
                  Edit
                </button>
                {activeId !== s.id ? (
                  <button className="btn ghost" onClick={() => void setActive(s.id)}>
                    Use
                  </button>
                ) : null}
                <button className="btn danger" onClick={() => void remove(s.id)}>
                  Delete
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="card">
        <h3 style={{ marginTop: 0 }}>Per-app routing</h3>
        <div className="sub">Apply a style automatically in matching apps (substring or glob). Use <code>{CODING_AGENT_MATCH}</code> to match every known coding agent at once (Cursor, VS Code, a terminal…).</div>
        {routing.length === 0 ? (
          <EmptyState title="No routing rules" hint="Add a rule below to apply a style automatically in matching apps." />
        ) : (
          routing.map((r, idx) => (
            <div className="row" key={r.id}>
              <div>
                <div className="k">
                  {r.match} → {styles.find((s) => s.id === r.styleId)?.name ?? 'Active style (global)'}{' '}
                  {r.mode === 'lens' ? <span className="badge">Lens</span> : null}
                  {r.enabled ? <span className="badge ok">on</span> : <span className="badge">off</span>}
                </div>
              </div>
              <div className="row" style={{ gap: 8 }}>
                <button
                  className="btn ghost"
                  onClick={() => void saveRouting(routing.map((x, i) => (i === idx ? { ...x, enabled: !x.enabled } : x)))}
                >
                  {r.enabled ? 'Disable' : 'Enable'}
                </button>
                <button className="btn danger" onClick={() => void saveRouting(routing.filter((_, i) => i !== idx))}>
                  Delete
                </button>
              </div>
            </div>
          ))
        )}
        <div className="grid-2">
          <label className="field">
            <span>App pattern</span>
            <input type="text" value={routeMatch} onChange={(e) => setRouteMatch(e.target.value)} placeholder="cursor" />
          </label>          <label className="field">
            <span>Style</span>
            <select value={routeStyle} onChange={(e) => setRouteStyle(e.target.value)}>
              <option value="">Active style (global)</option>
              {styles.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Mode</span>
            <select value={routeMode} onChange={(e) => setRouteMode(e.target.value as 'dictation' | 'lens')}>
              <option value="dictation">Dictation</option>
              <option value="lens">Lens — ask about the screen</option>
            </select>
          </label>
        </div>
        <div className="row">
          <button className="btn" onClick={addRoute}>
            Add rule
          </button>
        </div>
      </div>
    </>
  );
}

/** Which tasks the list shows. */
type TaskFilter = 'all' | 'open' | 'done';

/** The order the task list is shown in. */
type TaskSort = 'priority' | 'due' | 'newest' | 'oldest';

/** The native date picker, dressed like the other inputs. */
const DUE_INPUT_STYLE = {
  width: 'auto',
  background: 'var(--muted)',
  border: '1px solid var(--border)',
  borderRadius: 8,
  color: 'var(--foreground)',
  padding: '5px 8px',
  fontSize: 12,
  fontFamily: 'inherit',
} as const;

/** The meeting a task came from: a button that opens that meeting. */
const MEETING_BADGE_STYLE = {
  maxWidth: 220,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
} as const;

/** Today, as the YYYY-MM-DD the due-date picker stores. */
function todayIso(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

/**
 * One task row, memoised.
 *
 * The add box shares `TasksPage`; without a memo boundary each keystroke rebuilt
 * every row element (120 rows measured at ~7 ms per character). The row gets
 * primitives plus stable callbacks and bails out on unrelated typing.
 */
const TaskRow = memo(function TaskRow({
  todo: t,
  meetingTitle,
  overdue,
  onToggle,
  onUpdate,
  onRemove,
  onOpenMeeting,
}: {
  todo: Todo;
  meetingTitle: string | undefined;
  overdue: boolean;
  onToggle: (todo: Todo) => void;
  onUpdate: (todo: Todo, patch: Partial<Todo>) => void;
  onRemove: (id: string) => void;
  onOpenMeeting: (id: string) => void;
}) {
  return (
    <div className="row">
      <label className="toggle" style={{ flex: 1, minWidth: 0 }}>
        <input type="checkbox" checked={t.status === 'done'} onChange={() => onToggle(t)} />
        <span
          title={t.title}
          style={{
            textDecoration: t.status === 'done' ? 'line-through' : 'none',
            color: t.status === 'done' ? 'var(--muted-foreground)' : 'var(--foreground)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {t.title}
          {overdue ? (
            <span className="badge warn" style={{ marginLeft: 6, textDecoration: 'none' }}>
              <T k="pages.tasks.overdue" fallback="overdue" />
            </span>
          ) : null}
        </span>
      </label>
      {t.meetingId ? (
        <button
          className="btn ghost"
          onClick={() => onOpenMeeting(t.meetingId!)}
          title="Open the meeting this task came from"
          data-testid={`task-meeting-${t.id}`}
          style={MEETING_BADGE_STYLE}
        >
          {meetingTitle ?? 'Meeting'}
        </button>
      ) : null}
      <select
        value={t.priority ?? 'normal'}
        onChange={(e) => onUpdate(t, { priority: e.target.value as TodoPriority })}
        aria-label={`Priority of ${t.title}`}
        data-testid={`task-priority-${t.id}`}
        style={{ width: 'auto' }}
      >
        {TODO_PRIORITIES.map((p) => (
          <option key={p} value={p}>
            <T k={`pages.tasks.priority.${p}`} fallback={p.charAt(0).toUpperCase() + p.slice(1)} />
          </option>
        ))}
      </select>
      <input
        type="date"
        value={t.dueDate ?? ''}
        onChange={(e) => onUpdate(t, { dueDate: e.target.value || null })}
        aria-label={`Due date of ${t.title}`}
        data-testid={`task-due-${t.id}`}
        style={DUE_INPUT_STYLE}
      />
      <button className="btn danger" onClick={() => onRemove(t.id)}>
        Delete
      </button>
    </div>
  );
});

function TasksPage() {
  const [todos, setTodos] = useState<Todo[]>([]);
  const [meetings, setMeetings] = useState<MeetingListItem[]>([]);
  const [title, setTitle] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<TaskFilter>('all');
  const [sort, setSort] = useState<TaskSort>('priority');
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(
    () =>
      void window.whispergod
        .listTodos()
        .then(setTodos)
        .catch((err: unknown) => setError((err as Error).message)),
    [],
  );
  // The meeting titles are only labels on the task rows, so a failure here
  // must not break the list.
  const refreshMeetings = () =>
    void window.whispergod
      .listMeetings(200)
      .then(setMeetings)
      .catch(() => undefined);

  useEffect(() => {
    refresh();
    refreshMeetings();
    const offMeeting = window.whispergod.onMeetingUpdate((update) => {
      refresh();
      // The titles are only labels: a new segment does not change them.
      if (update.kind !== 'segment') refreshMeetings();
    });
    // An Automation can create a task from a finished dictation, and that path
    // sends no meeting event — without this the task stays invisible until the
    // page is remounted.
    const offDictation = window.whispergod.onDictationUpdate((update) => {
      if (update.status === 'idle' && update.text) refresh();
    });
    return () => {
      offMeeting();
      offDictation();
    };
  }, []);

  const add = async () => {
    setError(null);
    if (!title.trim()) return;
    const now = new Date().toISOString();
    try {
      await window.whispergod.upsertTodo({
        id: crypto.randomUUID(),
        meetingId: null,
        title: title.trim(),
        status: 'open',
        sortOrder: 0,
        dueDate: null,
        priority: 'normal',
        createdAt: now,
        modifiedAt: now,
      });
      setTitle('');
      refresh();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  /** Save the changed fields of a task and reload the list. */
  const update = useCallback(
    async (t: Todo, patch: Partial<Todo>) => {
      setError(null);
      try {
        await window.whispergod.upsertTodo({ ...t, ...patch, modifiedAt: new Date().toISOString() });
        refresh();
      } catch (err) {
        setError((err as Error).message);
      }
    },
    [refresh],
  );

  const toggle = useCallback(
    async (t: Todo) => {
      await update(t, { status: t.status === 'open' ? 'done' : 'open' });
    },
    [update],
  );

  const remove = useCallback(
    async (id: string) => {
      if (!(await confirmDelete('this task'))) return;
      setError(null);
      try {
        await window.whispergod.deleteTodo(id);
        refresh();
      } catch (err) {
        setError((err as Error).message);
      }
    },
    [refresh],
  );

  /** Open the meeting a task was extracted from. */
  const openMeeting = useCallback(async (id: string) => {
    try {
      await window.whispergod.openMeeting(id);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  // Every one of these is derived from the loaded data or a toolbar choice. They
  // used to run on every render, including each keystroke in the "Add a task"
  // box, which re-filtered and re-sorted both the open and done lists.
  const openCount = useMemo(() => todos.filter((t) => t.status === 'open').length, [todos]);
  const q = query.trim().toLowerCase();
  const meetingTitles = useMemo(
    () => new Map(meetings.map((m) => [m.id, m.title || 'Untitled meeting'])),
    [meetings],
  );
  const matched = useMemo(
    () =>
      todos.filter((t) => {
        if (filter === 'open' && t.status !== 'open') return false;
        if (filter === 'done' && t.status !== 'done') return false;
        return !q || t.title.toLowerCase().includes(q);
      }),
    [todos, filter, q],
  );
  // Done tasks sink to the bottom whatever the sort is; the sort only orders the
  // tasks inside each group.
  const compare = useCallback(
    (a: Todo, b: Todo): number => {
      switch (sort) {
        case 'priority':
          return todoPriorityRank(b.priority) - todoPriorityRank(a.priority);
        case 'due':
          if (a.dueDate && b.dueDate) return a.dueDate.localeCompare(b.dueDate);
          if (a.dueDate) return -1;
          if (b.dueDate) return 1;
          return 0;
        case 'newest':
          return b.createdAt.localeCompare(a.createdAt);
        case 'oldest':
          return a.createdAt.localeCompare(b.createdAt);
      }
    },
    [sort],
  );
  const shown = useMemo(
    () => [
      ...matched.filter((t) => t.status === 'open').sort(compare),
      ...matched.filter((t) => t.status === 'done').sort(compare),
    ],
    [matched, compare],
  );
  // The list can be empty because there is nothing yet, or because the filter
  // and the search hide everything.
  const emptyTitle = q
    ? `No tasks match “${query.trim()}”`
    : filter === 'open'
      ? 'No open tasks'
      : filter === 'done'
        ? 'No done tasks'
        : 'No tasks';
  const emptyHint = q ? 'Try a different word, or clear the search.' : 'Try a different filter.';

  return (
    <>
      <h1><T k="pages.tasksTitle" fallback="Tasks" /></h1>
      <div className="sub">{openCount} open · action items from meetings, notes and dictations appear here.</div>

      {error ? <div className="page-error">{error}</div> : null}

      <div className="card">
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Add a task…"
            style={{ flex: 1 }}
            data-testid="tasks-add-input"
          />
          <button className="btn" type="submit">
            Add
          </button>
        </form>
      </div>

      <div className="card-head" style={{ marginBottom: 12 }}>
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search tasks…"
          data-testid="tasks-search"
          style={{ flex: 1, minWidth: 0 }}
        />
        <select
          value={filter}
          onChange={(e) => setFilter(e.target.value as TaskFilter)}
          aria-label="Filter tasks"
          data-testid="tasks-filter"
          style={{ width: 'auto' }}
        >
          <option value="all"><T k="pages.tasks.filterAll" fallback="All tasks" /></option>
          <option value="open"><T k="pages.tasks.filterOpen" fallback="Open only" /></option>
          <option value="done"><T k="pages.tasks.filterDone" fallback="Done only" /></option>
        </select>
        <select
          value={sort}
          onChange={(e) => setSort(e.target.value as TaskSort)}
          aria-label="Sort tasks"
          data-testid="tasks-sort"
          style={{ width: 'auto' }}
        >
          <option value="priority"><T k="pages.tasks.sortPriority" fallback="Sort: priority" /></option>
          <option value="due"><T k="pages.tasks.sortDue" fallback="Sort: due date" /></option>
          <option value="newest"><T k="pages.tasks.sortNewest" fallback="Sort: newest first" /></option>
          <option value="oldest"><T k="pages.tasks.sortOldest" fallback="Sort: oldest first" /></option>
        </select>
      </div>

      {todos.length > 0 ? (
        <div className="sub" style={{ marginBottom: 8 }}>
          {shown.length === todos.length
            ? `${todos.length} task${todos.length === 1 ? '' : 's'}`
            : `${shown.length} of ${todos.length} tasks shown`}
        </div>
      ) : null}

      {todos.length === 0 ? (
          <EmptyState title="No tasks yet" hint="Type a task above and press Enter (or Add) to capture it." />
      ) : shown.length === 0 ? (
        <EmptyState
          title={emptyTitle}
          hint={emptyHint}
          actions={
            <Button
              variant="subtle"
              onClick={() => {
                setQuery('');
                setFilter('all');
              }}
            >
              Clear filters
            </Button>
          }
        />
      ) : (
        <div className="card">
          {shown.map((t) => (
            <TaskRow
              key={t.id}
              todo={t}
              meetingTitle={t.meetingId ? meetingTitles.get(t.meetingId) : undefined}
              overdue={t.status === 'open' && Boolean(t.dueDate) && (t.dueDate as string) < todayIso()}
              onToggle={toggle}
              onUpdate={update}
              onRemove={remove}
              onOpenMeeting={openMeeting}
            />
          ))}
        </div>
      )}
    </>
  );
}

/**
 * How many notes the main process returns in one page.
 *
 * The vault is a page, not the whole thing, so the page says how much it
 * shows instead of pretending the vault ends there.
 */
const NOTES_PAGE_SIZE = 500;

/**
 * A note list row. `preview` is already the one-line snippet the list renders
 * (the database sends the first ~200 characters of the body, never the body).
 */
type NoteRow = NoteListItem;

/** A database preview row, flattened once so a render never re-derives it. */
function toNoteRow(row: NoteListItem): NoteRow {
  return { ...row, preview: notePreview(row.preview) };
}

/** A full note (search hit / deep link) as a list row, without keeping the body. */
function noteToRow(note: Note): NoteRow {
  return {
    id: note.id,
    title: note.title,
    pinned: note.pinned,
    folderId: note.folderId,
    createdAt: note.createdAt,
    modifiedAt: note.modifiedAt,
    preview: notePreview(note.content),
  };
}

/**
 * One page of the note vault.
 *
 * The main process takes a limit and an offset, so the page can walk the whole
 * vault rather than only the first page. It projects the rows and only the
 * first ~200 characters of each body, because the list never renders more.
 */
function fetchNotePage(offset: number, limit: number, folderId?: string | null): Promise<NoteRow[]> {
  return window.whispergod.listNotePreviews(limit, offset, folderId).then((rows) => rows.map(toNoteRow));
}

/** Does a note belong in the list while this folder filter is active? */
function noteMatchesFolder(note: { folderId: string | null }, folder: string | null | undefined): boolean {
  if (folder === undefined) return true;
  return note.folderId === folder;
}

const NoteListRow = memo(function NoteListRow({
  note,
  selected,
  folderName,
  onSelect,
}: {
  note: NoteRow;
  selected: boolean;
  folderName: string;
  onSelect: (row: NoteRow) => void;
}) {
  return (
    <button className={`notes-item${selected ? ' active' : ''}`} onClick={() => onSelect(note)}>
      <span className="notes-item-title">
        {note.pinned ? <span className="badge">pinned</span> : null}
        {note.folderId ? <span className="badge">{folderName}</span> : null}
        {note.title || 'Untitled'}
      </span>
      <span className="notes-item-preview">{note.preview}</span>
    </button>
  );
});

const NotesListSidebar = memo(function NotesListSidebar({
  query,
  onQueryChange,
  folderFilter,
  onFolderFilterChange,
  folders,
  folderNames,
  newFolder,
  onNewFolderChange,
  onAddFolder,
  onRemoveFolder,
  shown,
  notesCount,
  vaultLarger,
  loadingMore,
  noteNotice,
  selectedId,
  onOpenRow,
  onNewNote,
  onLoadMore,
}: {
  query: string;
  onQueryChange: (value: string) => void;
  folderFilter: NoteFolderQuery;
  onFolderFilterChange: (value: NoteFolderQuery) => void;
  folders: Folder[];
  folderNames: ReadonlyMap<string, string>;
  newFolder: string;
  onNewFolderChange: (value: string) => void;
  onAddFolder: () => void;
  onRemoveFolder: (id: string) => void;
  shown: NoteRow[];
  notesCount: number;
  vaultLarger: boolean;
  loadingMore: boolean;
  noteNotice: string | null;
  selectedId: string | null;
  onOpenRow: (row: NoteRow) => void;
  onNewNote: () => void;
  onLoadMore: () => void;
}) {
  const q = query.trim();
  const clearQuery = useCallback(() => onQueryChange(''), [onQueryChange]);
  const handleRemoveSelectedFolder = useCallback(
    () => onRemoveFolder(folderFilter),
    [onRemoveFolder, folderFilter],
  );
  const canDeleteFolder = folders.some((f) => f.id === folderFilter);
  return (
    <div className="notes-list">
      <div className="notes-list-head">
        <input type="text" value={query} onChange={(e) => onQueryChange(e.target.value)} placeholder="Search notes…" />
        <button className="btn" onClick={onNewNote}>
          New
        </button>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
        <select
          value={folderFilter}
          onChange={(e) => onFolderFilterChange(e.target.value)}
          style={{ flex: 1, minWidth: 0 }}
          data-testid="notes-folder-filter"
        >
          <option value="all">
            <T k="pages.notes.folderAll" fallback="All notes" />
          </option>
          <option value="none">
            <T k="pages.notes.folderUnfiled" fallback="Unfiled" />
          </option>
          {folders.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
        </select>
        {canDeleteFolder ? (
          <Button variant="danger" onClick={handleRemoveSelectedFolder} data-testid="notes-delete-folder">
            <T k="common.delete" fallback="Delete" />
          </Button>
        ) : null}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
        <input
          type="text"
          value={newFolder}
          onChange={(e) => onNewFolderChange(e.target.value)}
          placeholder="New folder"
          style={{ flex: 1, minWidth: 0 }}
          data-testid="notes-new-folder"
        />
        <Button variant="ghost" onClick={onAddFolder} data-testid="notes-add-folder">
          <T k="pages.notes.addFolder" fallback="Add folder" />
        </Button>
      </div>
      <div className="sub" style={{ marginBottom: 6 }}>
        {q
          ? `${formatNumber(shown.length)} match${shown.length === 1 ? '' : 'es'} in the whole vault`
          : `${formatNumber(notesCount)} note${notesCount === 1 ? '' : 's'}`}
        {vaultLarger && !q ? ` — this page shows the first ${NOTES_PAGE_SIZE}; the vault may hold more.` : ''}
      </div>
      {shown.length === 0 ? (
        <EmptyState
          title={q ? `No notes match “${q}”` : 'No notes yet'}
          hint={q ? 'Try a different word, or clear the search.' : 'Write your first note — or start one here.'}
          actions={
            q ? (
              <Button variant="subtle" onClick={clearQuery}>
                Clear search
              </Button>
            ) : (
              <Button variant="subtle" onClick={onNewNote}>
                New note
              </Button>
            )
          }
        />
      ) : (
        shown.map((n) => (
          <NoteListRow
            key={n.id}
            note={n}
            selected={selectedId === n.id}
            folderName={n.folderId ? (folderNames.get(n.folderId) ?? '') : ''}
            onSelect={onOpenRow}
          />
        ))
      )}
      {vaultLarger ? (
        <div className="row" style={{ marginTop: 8 }}>
          {noteNotice ? (
            <div className="sub" style={{ marginBottom: 0 }}>
              {noteNotice}
            </div>
          ) : (
            <Button variant="subtle" disabled={loadingMore} onClick={onLoadMore}>
              {loadingMore ? 'Loading…' : 'Load more notes'}
            </Button>
          )}
        </div>
      ) : null}
    </div>
  );
});

function NotesPage({ openId = null }: { openId?: string | null } = {}) {
  const toast = useToast();
  const [notes, setNotes] = useState<NoteRow[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [pinned, setPinned] = useState(false);
  const [query, setQuery] = useState('');
  /** The search hits, when a search is running; null when the list is shown. */
  const [searchRows, setSearchRows] = useState<NoteRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [composing, setComposing] = useState(false);
  /** Whether the note is shown rendered instead of as markdown source. */
  const [previewing, setPreviewing] = useState(false);
  const [vaultLarger, setVaultLarger] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [noteNotice, setNoteNotice] = useState<string | null>(null);
  const [folders, setFolders] = useState<Folder[]>([]);
  /** The folder the list is showing: 'all', 'none' (unfiled) or a folder id. */
  const [folderFilter, setFolderFilter] = useState<NoteFolderQuery>('all');
  const [newFolder, setNewFolder] = useState('');
  /** The folder the open note is filed in. */
  const [folderId, setFolderId] = useState<string | null>(null);
  const [creatingTasks, setCreatingTasks] = useState(false);
  const saveTimer = useRef<number | null>(null);
  const dirty = useRef(false);
  const selectedIdRef = useRef<string | null>(null);
  const newNoteIdRef = useRef<string | null>(null);
  /** Out-of-order guards: the page list and the body of the open note. */
  const listSeq = useRef(0);
  const bodySeq = useRef(0);
  /**
   * The creation time of the note open in the editor.
   *
   * A note opened from a citation can be outside the loaded page, and its row
   * carries the creation time the store already has; a save must keep it
   * instead of stamping a new one.
   */
  const openedMetaRef = useRef<{ id: string; createdAt: string } | null>(null);
  /**
   * The note whose body is currently in `content`.
   *
   * The list only carries previews, so opening a row starts with an unknown
   * body and `content` is empty until `getNote` returns. Until then `content`
   * is *not* that note's body: persisting it would silently erase the stored
   * note, so the save path refuses to write it while this is `null` for the
   * open note (see `persist`). A brand-new note has nothing to lose and is
   * allowed to save: `selectedId === null`.
   */
  const [bodyLoadedFor, setBodyLoadedFor] = useState<string | null>(null);
  /** The note whose body is being read, so the editor can show that state. */
  const [bodyLoadingFor, setBodyLoadingFor] = useState<string | null>(null);

  // The store filters on the folder, so the vault is never paged by hand.
  const folder = noteFolderQueryId(folderFilter);
  const folderRef = useRef(folder);
  folderRef.current = folder;
  const notesRef = useRef(notes);
  notesRef.current = notes;
  const folderFilterRef = useRef(folderFilter);
  folderFilterRef.current = folderFilter;
  const folderIdRef = useRef(folderId);
  folderIdRef.current = folderId;
  const newFolderRef = useRef(newFolder);
  newFolderRef.current = newFolder;
  const folderNames = useMemo(() => new Map(folders.map((f) => [f.id, f.name])), [folders]);

  // The list is preview rows: the note bodies stay in main until one is opened.
  const refresh = useCallback(() => {
    const seq = ++listSeq.current;
    void fetchNotePage(0, NOTES_PAGE_SIZE, folderRef.current)
      .then((rows) => {
        if (seq !== listSeq.current) return;
        setNotes(rows);
        // A full page means the vault holds more than the page shows.
        setVaultLarger(rows.length >= NOTES_PAGE_SIZE);
      })
      .catch((err: unknown) => {
        if (seq === listSeq.current) setError((err as Error).message);
      });
  }, []);
  const refreshFolders = useCallback(
    () =>
      void window.whispergod
        .listFolders()
        .then(setFolders)
        .catch(() => undefined),
    [],
  );
  useEffect(() => {
    refresh();
  }, [folderFilter, refresh]);
  useEffect(refreshFolders, [refreshFolders]);

  // Search the whole vault, not the page that happens to be loaded: a note
  // outside the page would be unfindable otherwise.
  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setSearchRows(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void window.whispergod
        .searchNotes(q, NOTES_PAGE_SIZE, 0, folder)
        .then((rows) => {
          // The search returns whole notes; the list only needs the preview.
          if (!cancelled) setSearchRows(rows.map(noteToRow));
        })
        .catch((err: unknown) => {
          if (!cancelled) setError((err as Error).message);
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, folderFilter]);

  // Ask for the next page of the vault.
  const loadMore = useCallback(async () => {
    setLoadingMore(true);
    setNoteNotice(null);
    try {
      const currentNotes = notesRef.current;
      const rows = await fetchNotePage(currentNotes.length, NOTES_PAGE_SIZE, folderRef.current);
      const known = new Set(currentNotes.map((n) => n.id));
      const fresh = rows.filter((n) => !known.has(n.id));
      if (fresh.length === 0) {
        setNoteNotice('There are no older notes to load.');
        setVaultLarger(false);
        return;
      }
      setNotes([...currentNotes, ...fresh]);
      setVaultLarger(currentNotes.length + fresh.length >= NOTES_PAGE_SIZE);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoadingMore(false);
    }
  }, []);
  const handleLoadMore = useCallback(() => {
    void loadMore();
  }, [loadMore]);

  const select = useCallback((id: string | null) => {
    selectedIdRef.current = id;
    setSelectedId(id);
  }, []);

  /**
   * Put the just-saved note in the loaded page without re-reading the vault.
   *
   * The old save path re-fetched every note body on the page on every autosave.
   * Patching the one row keeps the same visible result for an edit; a note that
   * now belongs to another folder leaves this page, and a note created here is
   * inserted where the query orders it (pinned first, then newest-modified).
   */
  const patchNoteRow = (note: Note): void => {
    const row = noteToRow(note);
    setNotes((prev) => {
      if (!noteMatchesFolder(row, folder)) return prev.filter((n) => n.id !== row.id);
      const index = prev.findIndex((n) => n.id === row.id);
      if (index >= 0) {
        const next = prev.slice();
        // The creation time is not edited here, so the existing row's wins.
        next[index] = { ...row, createdAt: prev[index]?.createdAt ?? row.createdAt };
        return next;
      }
      // A new note is inserted where the query orders it (pinned first), and a
      // full page stays full: the oldest row drops off, as a reload would.
      const firstUnpinned = prev.findIndex((n) => !n.pinned);
      const insertAt = firstUnpinned < 0 ? prev.length : firstUnpinned;
      const next = [...prev.slice(0, insertAt), row, ...prev.slice(insertAt)];
      if (next.length > NOTES_PAGE_SIZE) next.length = NOTES_PAGE_SIZE;
      return next;
    });
  };

  /** The latest editor values, so a finished save knows it is still current. */
  const draftRef = useRef({ title, content, pinned, folderId });
  draftRef.current = { title, content, pinned, folderId };

  const persist = async (): Promise<string> => {
    const now = new Date().toISOString();
    const capturedId = selectedId;
    const id = capturedId ?? newNoteIdRef.current ?? crypto.randomUUID();
    // A note opened from the list starts with an empty `content` while its body
    // is read (or after that read failed). Writing it would replace the stored
    // body with `''` — silent data loss — so nothing is saved until the body is
    // actually loaded. The pending edit is not dropped: it stays dirty, and the
    // autosave effect runs again when `openRow` sets the loaded body.
    if (capturedId !== null && bodyLoadedFor !== capturedId) return '';
    const existing = notes.find((n) => n.id === id);
    const opened = openedMetaRef.current;
    const note: Note = {
      id,
      title,
      content,
      pinned,
      folderId,
      createdAt: existing?.createdAt ?? (opened?.id === id ? opened.createdAt : now),
      modifiedAt: now,
    };
    try {
      await window.whispergod.upsertNote(note);
      newNoteIdRef.current = note.id;
      openedMetaRef.current = { id: note.id, createdAt: note.createdAt };
      // Only re-select when the user has not switched away meanwhile.
      if (selectedIdRef.current === capturedId) select(note.id);
      // The body just written is the loaded one, including for a new note.
      if (selectedIdRef.current === note.id) setBodyLoadedFor(note.id);
      patchNoteRow(note);
      // Clear the dirty flag only when the editor still holds exactly what was
      // written: text typed while the write was in flight arms its own save and
      // must not have its pending state cleared here.
      const latest = draftRef.current;
      if (
        selectedIdRef.current === note.id &&
        latest.title === title &&
        latest.content === content &&
        latest.pinned === pinned &&
        latest.folderId === folderId
      ) {
        dirty.current = false;
      }
      return note.id;
    } catch (err) {
      setError((err as Error).message);
      return '';
    }
  };
  const persistRef = useRef(persist);
  useEffect(() => {
    persistRef.current = persist;
  });

  /** Arm the trailing autosave for the current draft. */
  const armAutosave = useCallback(() => {
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      saveTimer.current = null;
      if (!dirty.current) return;
      // `persist` clears `dirty` only after a successful write, so a save it
      // refuses (body not loaded yet) is retried once the body arrives.
      void persistRef.current();
    }, 700);
  }, []);

  const flush = useCallback(() => {
    // Clear the pending timer first: a save that already succeeded may have
    // cleared `dirty`, and a timer left armed would otherwise fire on whichever
    // note is open by then.
    if (saveTimer.current) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (!dirty.current) return;
    // `persist` decides whether the body is safe to write; on a skipped save the
    // note stays dirty and is written once the body is loaded.
    void persistRef.current();
  }, []);

  useEffect(() => {
    if (!dirty.current) return;
    armAutosave();
    return () => {
      if (saveTimer.current) {
        window.clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [title, content, pinned, folderId]);

  useEffect(() => {
    return () => {
      // Cancel a body read that outlives the page (the callback would otherwise
      // touch an unmounted component), then save what can be saved.
      bodySeq.current += 1;
      flush();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Show a whole note in the editor (a search hit or a citation). */
  const openFullNote = (n: Note) => {
    flush();
    newNoteIdRef.current = null;
    dirty.current = false;
    setComposing(false);
    select(n.id);
    setTitle(n.title);
    setContent(n.content);
    setPinned(n.pinned);
    setFolderId(n.folderId);
    setError(null);
    openedMetaRef.current = { id: n.id, createdAt: n.createdAt };
    // The caller already has the body, so it is safe to save straight away.
    bodySeq.current += 1;
    setBodyLoadingFor(null);
    setBodyLoadedFor(n.id);
  };

  /**
   * Open a row of the list.
   *
   * The list holds previews only, so the body is read on demand. The metadata
   * is shown at once and the body lands a tick later. While it is in flight the
   * editor's body is disabled and nothing is persisted (see `persist`): the
   * empty `content` is a placeholder, not this note's body.
   */
  const openRow = useCallback((row: NoteRow) => {
    flush();
    newNoteIdRef.current = null;
    dirty.current = false;
    setComposing(false);
    select(row.id);
    setTitle(row.title);
    setContent('');
    setPinned(row.pinned);
    setFolderId(row.folderId);
    openedMetaRef.current = { id: row.id, createdAt: row.createdAt };
    setError(null);
    setBodyLoadedFor(null);
    setBodyLoadingFor(row.id);
    const seq = ++bodySeq.current;
    void window.whispergod
      .getNote(row.id)
      .then((n) => {
        if (seq !== bodySeq.current || selectedIdRef.current !== row.id) return;
        setBodyLoadingFor(null);
        if (!n) {
          // The row survived but the body did not: keep the guard, so the empty
          // editor can never be saved over the stored note. Reopening the row
          // retries the read.
          setError('That note could not be loaded. Open it again to retry.');
          return;
        }
        // From here `content` is the real body and may be persisted.
        setBodyLoadedFor(row.id);
        if (dirty.current) {
          // The user edited the metadata while the body loaded: their values
          // win. `content` may not change below (an empty note), so the save is
          // re-armed explicitly instead of relying on the autosave effect.
          setContent(n.content);
          armAutosave();
        } else {
          setTitle(n.title);
          setContent(n.content);
          setPinned(n.pinned);
          setFolderId(n.folderId);
        }
      })
      .catch((err: unknown) => {
        if (seq !== bodySeq.current) return;
        setBodyLoadingFor(null);
        setError((err as Error).message);
      });
  }, [armAutosave, flush, select]);

  // A note handed over from the chat (a cited source) is opened here.
  useEffect(() => {
    if (!openId) return;
    let cancelled = false;
    void window.whispergod.getNote(openId).then((n) => {
      if (cancelled || !n) return;
      openFullNote(n);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openId]);

  const newNote = useCallback(() => {
    flush();
    newNoteIdRef.current = null;
    openedMetaRef.current = null;
    dirty.current = false;
    setComposing(true);
    select(null);
    setTitle('');
    setContent('');
    setPinned(false);
    setFolderId(null);
    setError(null);
    // A new note has no stored body to protect: `content` is editable at once.
    bodySeq.current += 1;
    setBodyLoadingFor(null);
    setBodyLoadedFor(null);
  }, [flush, select]);

  const remove = async (id: string) => {
    if (!(await confirmDelete('this note'))) return;
    try {
      await window.whispergod.deleteNote(id);
      if (selectedId === id) {
        dirty.current = false;
        newNote();
      }
      refresh();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  /** Create a folder and file the notes in it. */
  const addFolder = useCallback(async () => {
    const name = newFolderRef.current.trim();
    if (!name) return;
    const now = new Date().toISOString();
    try {
      await window.whispergod.upsertFolder({ id: crypto.randomUUID(), name, createdAt: now, modifiedAt: now });
      setNewFolder('');
      refreshFolders();
    } catch (err) {
      setError((err as Error).message);
    }
  }, [refreshFolders]);
  const handleAddFolder = useCallback(() => {
    void addFolder();
  }, [addFolder]);

  const removeFolder = useCallback(
    async (id: string) => {
      if (!(await confirmDelete('this folder'))) return;
      try {
        await window.whispergod.deleteFolder(id);
        // The notes in it are unfiled now, so the open one must follow.
        if (folderIdRef.current === id) setFolderId(null);
        if (folderFilterRef.current === id) setFolderFilter('all');
        refreshFolders();
        refresh();
      } catch (err) {
        setError((err as Error).message);
      }
    },
    [refresh, refreshFolders],
  );
  const handleRemoveFolder = useCallback(
    (id: string) => {
      void removeFolder(id);
    },
    [removeFolder],
  );

  /**
   * Turn the action items in the note into tasks.
   *
   * The main process does the extraction and reports what it created, so the
   * user sees the tasks it made.
   */
  const createTasks = async () => {
    if (creatingTasks) return;
    setCreatingTasks(true);
    const toastId = toast.push({ kind: 'progress', title: 'Looking for action items…' });
    try {
      // The tasks come from the note as it is now, so save it first. A note
      // that is already saved is left alone, so the vault keeps its order.
      const id = dirty.current
        ? await persistRef.current()
        : (selectedId ?? newNoteIdRef.current ?? '');
      if (!id) {
        toast.update(toastId, { kind: 'error', title: 'The note could not be saved' });
        return;
      }
      const result = await window.whispergod.createTasksFrom({ kind: 'note', id });
      toast.update(toastId, {
        kind: result.created > 0 ? 'success' : 'info',
        title:
          result.created > 0
            ? `Created ${result.created} task${result.created === 1 ? '' : 's'}`
            : result.found > 0
              ? 'Those tasks are already on your list'
              : 'No action items found',
        detail:
          result.created > 0
            ? result.viaModel
              ? `${result.titles.join(' · ')} — the text was sent to your model to find the action items.`
              : result.titles.join(' · ')
            : result.found > 0
              ? 'The action items in this note are already tasks.'
              : 'Write them as a list (lines starting with "- ") or set up a model in Settings.',
      });
    } catch (err) {
      toast.update(toastId, { kind: 'error', title: 'Could not create the tasks', detail: (err as Error).message });
    } finally {
      setCreatingTasks(false);
    }
  };

  // The search hits come from the database; only the unsearched list is the
  // page that was loaded.
  const shown = searchRows ?? notes;
  // Rendering the note is a pure transform of its body, so it is done once per
  // body/preview change instead of on every render of the page.
  const previewHtml = useMemo(() => (previewing ? renderNoteMarkdown(content) : ''), [previewing, content]);
  const editing = composing || selectedId !== null || title.trim() !== '' || content.trim() !== '';
  /**
   * Whether `content` is the open note's real body.
   *
   * A new note (no `selectedId`) is editable at once; an existing note is only
   * editable once `getNote` has returned (or its full body was handed over), so
   * the empty placeholder can never be saved over the stored body.
   */
  const bodyReady = selectedId === null || bodyLoadedFor === selectedId;
  const bodyLoading = selectedId !== null && bodyLoadingFor === selectedId;

  return (
    <>
      <h1><T k="pages.notesTitle" fallback="Notes" /></h1>
      <div className="sub">Free-form notes that live on this device.</div>
      {error ? <div className="page-error">{error}</div> : null}

      <div className="notes">
        <NotesListSidebar
          query={query}
          onQueryChange={setQuery}
          folderFilter={folderFilter}
          onFolderFilterChange={setFolderFilter}
          folders={folders}
          folderNames={folderNames}
          newFolder={newFolder}
          onNewFolderChange={setNewFolder}
          onAddFolder={handleAddFolder}
          onRemoveFolder={handleRemoveFolder}
          shown={shown}
          notesCount={notes.length}
          vaultLarger={vaultLarger}
          loadingMore={loadingMore}
          noteNotice={noteNotice}
          selectedId={selectedId}
          onOpenRow={openRow}
          onNewNote={newNote}
          onLoadMore={handleLoadMore}
        />

        <div className="notes-editor">
          {editing ? (
            <>
              <div className="notes-editor-head">
                <input
                  className="notes-title"
                  type="text"
                  value={title}
                  placeholder="Title"
                  onChange={(e) => {
                    setTitle(e.target.value);
                    dirty.current = true;
                  }}
                />
                <label className="toggle">
                  <input
                    type="checkbox"
                    checked={pinned}
                    onChange={(e) => {
                      setPinned(e.target.checked);
                      dirty.current = true;
                    }}
                  />
                  Pin
                </label>
                <select
                  value={folderId ?? ''}
                  onChange={(e) => {
                    setFolderId(e.target.value || null);
                    dirty.current = true;
                  }}
                  style={{ width: 140 }}
                  data-testid="notes-folder-select"
                >
                  <option value="">Unfiled</option>
                  {folders.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                </select>
                <Button
                  variant="ghost"
                  disabled={creatingTasks || !content.trim()}
                  onClick={() => void createTasks()}
                  data-testid="notes-create-tasks"
                >
                  <T k="pages.notes.createTasks" fallback="Create tasks" />
                </Button>
                {selectedId ? (
                  <button className="btn danger" onClick={() => void remove(selectedId)}>
                    Delete
                  </button>
                ) : null}
                <Button
                  variant="ghost"
                  disabled={!bodyReady}
                  onClick={() => setPreviewing((v) => !v)}
                  data-testid="notes-preview-toggle"
                  title={previewing ? 'Back to editing' : 'Preview the note'}
                >
                  {previewing ? 'Edit' : 'Preview'}
                </Button>
              </div>
              {previewing ? (
                <div
                  className="notes-preview"
                  data-testid="notes-preview"
                  // The markdown renderer escapes the source first, so only the
                  // tags it adds are emitted.
                  dangerouslySetInnerHTML={{ __html: previewHtml }}
                />
              ) : (
                <textarea
                  className="notes-body"
                  value={content}
                  disabled={!bodyReady}
                  placeholder={
                    bodyReady
                      ? 'Write in markdown…'
                      : bodyLoading
                        ? 'Loading the note…'
                        : 'The note body could not be loaded. Open the note again to retry.'
                  }
                  onChange={(e) => {
                    setContent(e.target.value);
                    dirty.current = true;
                  }}
                />
              )}
        </>
      ) : error ? null : (
        <div className="empty">Select a note or create a new one.</div>
      )}
        </div>
      </div>
    </>
  );
}

function Stat({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div className="kpi" title={title}>
      <div className="kpi-value">{value}</div>
      <div className="kpi-label">{label}</div>
    </div>
  );
}

function InsightsPage() {
  const toast = useToast();
  const [data, setData] = useState<Insights | null>(null);
  const [achievements, setAchievements] = useState<Achievement[]>([]);
  const [profile, setProfile] = useState<VoiceProfile | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<'usage' | 'voice'>('usage');

  const refresh = useCallback(() => {
    void window.whispergod
      .getInsights()
      .then((insights) => {
        setData(insights);
        setLoading(false);
      })
      .catch((err: unknown) => {
        setError((err as Error).message);
        setLoading(false);
      });
  }, []);

  useEffect(() => {
    refresh();
    void window.whispergod.getSettings().then((s) => setProfile(s.voiceProfile));
  }, [refresh]);

  // A finished dictation changes every number on this page, so the page
  // re-reads them instead of showing the numbers from the moment it opened.
  useEffect(
    () =>
      window.whispergod.onDictationUpdate((u) => {
        if (u.status === 'idle' && u.text) refresh();
      }),
    [refresh],
  );

  // Derive achievements and celebrate newly-crossed milestones (once per install
  // the baseline is recorded silently so we only toast future unlocks).
  useEffect(() => {
    if (!data) return;
    const list = computeAchievements(data);
    setAchievements(list);
    let raw: string | null = null;
    try {
      raw = window.localStorage.getItem('wg.achievements.seen');
    } catch {
      return;
    }
    const unlockedIds = list.filter((a) => a.unlocked).map((a) => a.id);
    if (raw === null) {
      try {
        window.localStorage.setItem('wg.achievements.seen', JSON.stringify(unlockedIds));
      } catch {
        /* ignore */
      }
      return;
    }
    let seen: string[] = [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      seen = Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      seen = [];
    }
    let fresh: Achievement[] = [];
    try {
      fresh = newlyUnlocked(seen, list);
    } catch {
      /* ignore malformed state */
    }
    for (const a of fresh) {
      toast.push({ kind: 'success', title: `Achievement unlocked · ${a.title}`, detail: a.description });
    }
    if (fresh.length) {
      try {
        window.localStorage.setItem('wg.achievements.seen', JSON.stringify(unlockedIds));
      } catch {
        /* ignore */
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const generate = async () => {
    setBusy(true);
    setError(null);
    try {
      setProfile(await window.whispergod.generateVoiceProfile());
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const fmt = (n: number) => formatNumber(n);
  const maxDay = data ? Math.max(1, ...data.daily.map((d) => d.words)) : 1;
  const maxApp = data ? Math.max(1, ...data.apps.map((a) => a.words)) : 1;
  const savedMin = data ? Math.round(estimateTimeSavedMs(data.totalWords, data.totalMs) / 60_000) : 0;
  // Insights only returns days with activity; backfill the last 30 calendar days
  // so the heatmap and bars stay aligned to the actual timeline.
  const dailyWindow = (() => {
    const byDay = new Map((data?.daily ?? []).map((d) => [d.day, d.words] as const));
    const out: Array<{ day: string; words: number }> = [];
    const today = new Date();
    for (let i = 29; i >= 0; i--) {
      const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      out.push({ day: key, words: byDay.get(key) ?? 0 });
    }
    return out;
  })();

  return (
    <>
      <div className="row" style={{ alignItems: 'flex-start' }}>
        <div>
          <h1><T k="pages.insightsTitle" fallback="Insights" /></h1>
          <div className="sub" style={{ marginBottom: 0 }}>Your dictation, at a glance.</div>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <Button variant="ghost" onClick={refresh} data-testid="insights-refresh">
            <T k="pages.insights.refresh" fallback="Refresh" />
          </Button>
        </div>
      </div>
      {error ? <div className="page-error">{error}</div> : null}

      <div style={{ margin: '4px 0 16px' }}>
        <Tabs
          items={[
            { id: 'usage', label: 'Your usage' },
            { id: 'voice', label: 'Your voice' },
          ]}
          active={tab}
          onChange={(id) => setTab(id as 'usage' | 'voice')}
        />
      </div>

      {data && tab === 'usage' ? (
        <>
          <div className="kpi-grid">
            <Stat label="Total words" value={fmt(data.totalWords)} />
            <Stat label="Dictations" value={fmt(data.total)} />
            <Stat label="Average pace" value={`${data.avgWpm} wpm`} />
            <Stat
              label="Time saved (estimate)"
              value={`${fmt(savedMin)} min`}
              title="An estimate: your word count minus how long you spoke, assuming you would have typed at 40 words per minute."
            />
            <Stat label="Day streak" value={String(data.dayStreak)} />
            <Stat label="Week streak" value={String(data.weekStreak)} />
            <Stat label="Words today" value={fmt(data.wordsToday)} />
            <Stat label="Words this week" value={fmt(data.wordsThisWeek)} />
          </div>

          <div className="card">
            <h2>Words per minute</h2>
            <Gauge value={data.avgWpm} max={200} label="words per minute" />
          </div>

          <div className="card">
            <h2>Activity</h2>
            {data.total === 0 ? (
              <EmptyState title="No activity yet" hint="Dictate or run the Notetaker to see your rhythm here." />
            ) : (
              <Heatmap
                cells={dailyWindow.map((d) => {
                  const ratio = maxDay > 0 ? d.words / maxDay : 0;
                  const level = d.words === 0 ? 0 : ratio > 0.75 ? 4 : ratio > 0.5 ? 3 : ratio > 0.25 ? 2 : 1;
                  return { key: `${d.day} · ${d.words} words`, level };
                })}
              />
            )}
          </div>

          <div className="card">
            <h2>Last 30 days</h2>
            {data.total === 0 ? (
              <EmptyState title="No activity in the last 30 days" hint="Your daily word counts will plot here." />
            ) : (
              <div className="bars">
                {dailyWindow.map((d) => (
                  <div
                    key={d.day}
                    className="bar"
                    style={{ height: `${Math.max(2, Math.round((d.words / maxDay) * 100))}%` }}
                    title={`${d.day}: ${d.words} words`}
                  />
                ))}
              </div>
            )}
          </div>

          <div className="card">
            <h2>Top apps</h2>
            {data.apps.length === 0 ? (
              <EmptyState title="No apps yet" hint="Apps you dictate into will be ranked here." />
            ) : (
              data.apps.map((a) => (
                <div key={a.app} className="hbar-row">
                  <span className="hbar-label" title={a.app}>
                    {a.app}
                  </span>
                  <span className="hbar-track">
                    <span className="hbar-fill" style={{ width: `${Math.round((a.words / maxApp) * 100)}%` }} />
                  </span>
                  <span className="hbar-value">{fmt(a.words)}</span>
                </div>
              ))
            )}
          </div>

          <div className="card">
            <h2>Achievements</h2>
            {achievements.length === 0 ? (
              <Skeleton lines={3} />
            ) : (
              achievements.map((a) => {
                const pct = a.threshold > 0 ? Math.min(100, Math.round((a.progress / a.threshold) * 100)) : 100;
                return (
                  <div className="achievement" key={a.id}>
                    <span className={`achievement__badge${a.unlocked ? ' on' : ''}`} aria-hidden="true">
                      {a.unlocked ? '★' : '☆'}
                    </span>
                    <div className="achievement__main">
                      <div className="k">
                        {a.title}{' '}
                        {a.unlocked ? <span className="badge ok">unlocked</span> : <span className="badge">{pct}%</span>}
                      </div>
                      <div className="d">{a.description}</div>
                      {!a.unlocked ? (
                        <div className="achievement__bar">
                          <span style={{ width: `${pct}%` }} />
                        </div>
                      ) : null}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </>
      ) : loading ? (
        <Skeleton lines={4} />
      ) : tab === 'voice' ? (
        <div className="card">
          <div className="card-head">
            <h2>Voice profile</h2>
            <Button onClick={() => void generate()} disabled={busy}>
              {busy ? 'Generating…' : profile ? 'Regenerate' : 'Generate'}
            </Button>
          </div>
          {profile && (profile.headline || profile.persona) ? (
            <div className="profile">
              {profile.headline ? <div className="profile-headline">{profile.headline}</div> : null}
              {profile.persona ? <p>{profile.persona}</p> : null}
              <div className="profile-tags">
                {profile.superpower ? <span className="tag">{profile.superpower}</span> : null}
                {profile.mostUsedWord ? <span className="tag">Most used: {profile.mostUsedWord}</span> : null}
                {profile.mostRemovedWord ? <span className="tag">Most removed: {profile.mostRemovedWord}</span> : null}
              </div>
              {profile.generatedAt ? (
                <div className="d">Generated on {new Date(profile.generatedAt).toLocaleDateString()}</div>
              ) : null}
            </div>
          ) : (
            <div className="empty">Generate a profile from your dictation history.</div>
          )}
        </div>
      ) : (
        <div className="card">
          <EmptyState
            title="Insights unavailable"
            hint={error ?? 'Your usage could not be loaded. Try again later.'}
          />
        </div>
      )}
    </>
  );
}

/**
 * The longest question the chat accepts.
 *
 * The main process truncates at the same number, so what is typed is what is
 * asked; the composer shows the count.
 */
const CHAT_MAX_QUESTION = 2000;

/**
 * How many turns of a thread the page keeps in memory.
 *
 * The thread is bounded at the source (`chat:turns` returns the newest turns),
 * so a reopened thread shows the same window. There is no "load earlier" yet:
 * older turns are only reachable by reopening the thread after the bound grows
 * or by reading the meeting/note they came from. Appending a new answer keeps
 * the local list inside the same bound, so a long session cannot grow it.
 */
const CHAT_TURN_LIMIT = 50;

const ChatStreamBubble = memo(function ChatStreamBubble({
  onSubscribe,
  onCancel,
}: {
  onSubscribe: (handler: ((chunk: string) => void) | null) => void;
  onCancel: () => void;
}) {
  const [streaming, setStreaming] = useState('');
  const accRef = useRef('');
  const frameRef = useRef<number | null>(null);

  useEffect(() => {
    accRef.current = '';
    setStreaming('');
    const flush = () => {
      frameRef.current = null;
      setStreaming(accRef.current);
    };
    onSubscribe((chunk) => {
      accRef.current += chunk;
      if (frameRef.current === null) {
        frameRef.current =
          typeof window.requestAnimationFrame === 'function'
            ? window.requestAnimationFrame(flush)
            : window.setTimeout(flush, 16);
      }
    });
    return () => {
      onSubscribe(null);
      if (frameRef.current !== null) {
        if (typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(frameRef.current);
        } else {
          window.clearTimeout(frameRef.current);
        }
        frameRef.current = null;
      }
    };
  }, [onSubscribe]);

  return (
    <div className="msg assistant pending">
      {streaming ? streaming : 'Thinking…'}
      <div className="msg-actions">
        <button className="msg-copy" onClick={onCancel} data-testid="chat-stop">
          Stop
        </button>
      </div>
    </div>
  );
});

const ChatTurnItem = memo(function ChatTurnItem({
  turn,
  failed,
  onCopy,
  onOpenCitation,
}: {
  turn: ChatTurn;
  failed: boolean;
  onCopy: (content: string) => void;
  onOpenCitation: (citation: Citation) => void;
}) {
  return (
    <div className={`msg ${turn.role}${failed ? ' msg--failed' : ''}`}>
      <div className="msg-body">
        {/* Only the assistant's answers are Markdown; what the user
            typed is never interpreted. */}
        {turn.role === 'assistant' ? <Markdown text={turn.content} /> : turn.content}
      </div>
      {failed ? <div className="msg-failed">Not sent — the question is back in the box.</div> : null}
      <div className="msg-actions">
        <button
          className="msg-copy"
          aria-label="Copy message"
          data-testid={`chat-copy-${turn.id}`}
          onClick={() => onCopy(turn.content)}
        >
          <T k="pages.chat.copy" fallback="Copy" />
        </button>
      </div>
      {turn.citations.length > 0 ? (
        <div className="cites">
          {turn.citations.map((c, i) => {
            const referenced = c.referenced !== false;
            const openable = Boolean(c.noteId || c.meetingId);
            return (
              <div
                className={`cite${referenced ? '' : ' cite--unused'}${openable ? ' cite--link' : ''}`}
                key={`${turn.id}-${c.noteId ?? c.meetingId ?? i}`}
                role={openable ? 'button' : undefined}
                tabIndex={openable ? 0 : undefined}
                title={openable ? 'Open this source' : undefined}
                onClick={openable ? () => onOpenCitation(c) : undefined}
                onKeyDown={
                  openable
                    ? (e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onOpenCitation(c);
                        }
                      }
                    : undefined
                }
              >
                {referenced ? (
                  <>
                    <span className="cite-idx">[{i + 1}]</span> <strong>{c.title}</strong>
                  </>
                ) : (
                  <>
                    <span className="cite-idx">also retrieved</span> <strong>{c.title}</strong>
                  </>
                )}
                <div className="cite-snippet">{c.snippet}</div>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
});

const ChatTurnList = memo(function ChatTurnList({
  turns,
  failedTurnId,
  onCopy,
  onOpenCitation,
}: {
  turns: ChatTurn[];
  failedTurnId: string | null;
  onCopy: (content: string) => void;
  onOpenCitation: (citation: Citation) => void;
}) {
  if (turns.length === 0) {
    return <div className="empty">Ask about a decision, a name, or an action item from your meetings.</div>;
  }
  return (
    <>
      {turns.map((turn) => (
        <ChatTurnItem
          key={turn.id}
          turn={turn}
          failed={failedTurnId === turn.id}
          onCopy={onCopy}
          onOpenCitation={onOpenCitation}
        />
      ))}
    </>
  );
});

const ChatThreadSidebar = memo(function ChatThreadSidebar({
  totalCount,
  shownThreads,
  activeId,
  threadQuery,
  renamingId,
  renameDraft,
  busy,
  onNewChat,
  onQueryChange,
  onOpenThread,
  onStartRename,
  onSaveRename,
  onCancelRename,
  onRenameDraftChange,
  onRemoveThread,
}: {
  totalCount: number;
  shownThreads: ChatThread[];
  activeId: string | null;
  threadQuery: string;
  renamingId: string | null;
  renameDraft: string;
  busy: boolean;
  onNewChat: () => void;
  onQueryChange: (value: string) => void;
  onOpenThread: (id: string) => void;
  onStartRename: (t: ChatThread) => void;
  onSaveRename: (id: string) => void;
  onCancelRename: () => void;
  onRenameDraftChange: (value: string) => void;
  onRemoveThread: (id: string) => void;
}) {
  const clearQuery = useCallback(() => onQueryChange(''), [onQueryChange]);
  return (
    <div className="chat-threads">
      <div className="notes-list-head">
        <button className="btn" onClick={onNewChat}>
          New chat
        </button>
      </div>
      <input
        type="text"
        className="chat-thread-search"
        value={threadQuery}
        onChange={(e) => onQueryChange(e.target.value)}
        placeholder="Search chats"
        aria-label="Search chats"
        data-testid="chat-thread-search"
      />
      {totalCount === 0 ? (
        <EmptyState title="No conversations yet" hint="Start one with “New chat” above." />
      ) : shownThreads.length === 0 ? (
        <EmptyState
          title={`No conversations match “${threadQuery.trim()}”`}
          hint="Try a different word in the title."
          actions={
            <Button variant="subtle" onClick={clearQuery}>
              Clear search
            </Button>
          }
        />
      ) : (
        shownThreads.map((t) => (
          <div key={t.id} className={`chat-thread-item${activeId === t.id ? ' active' : ''}`}>
            {renamingId === t.id ? (
              <input
                type="text"
                className="chat-thread-rename"
                value={renameDraft}
                autoFocus
                aria-label="Chat name"
                data-testid={`chat-rename-input-${t.id}`}
                onChange={(e) => onRenameDraftChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    onSaveRename(t.id);
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    onCancelRename();
                  }
                }}
                onBlur={() => onSaveRename(t.id)}
              />
            ) : (
              <button className="chat-thread-open" onClick={() => onOpenThread(t.id)}>
                {t.title || 'Untitled'}
              </button>
            )}
            {renamingId === t.id ? null : (
              <button
                className="chat-thread-rename-btn"
                title="Rename"
                aria-label={`Rename ${t.title || 'this chat thread'}`}
                data-testid={`chat-rename-${t.id}`}
                onClick={() => onStartRename(t)}
              >
                &#9998;
              </button>
            )}
            <button
              className="chat-thread-del"
              title="Delete"
              aria-label={`Delete ${t.title || 'this chat thread'}`}
              data-testid={`chat-delete-${t.id}`}
              disabled={busy && activeId === t.id}
              onClick={() => onRemoveThread(t.id)}
            >
              &#10005;
            </button>
          </div>
        ))
      )}
    </div>
  );
});

function ChatPage({ onOpenCitation }: { onOpenCitation: (citation: Citation) => void }) {
  const [threads, setThreads] = useState<ChatThread[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [threadQuery, setThreadQuery] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  /** The question that could not be sent, so it is marked in the list. */
  const [failedTurnId, setFailedTurnId] = useState<string | null>(null);
  /** The request the in-flight answer belongs to, so it can be cancelled. */
  const askRequestId = useRef<string | null>(null);
  const streamListenerRef = useRef<((chunk: string) => void) | null>(null);
  const setStreamListener = useCallback((listener: ((chunk: string) => void) | null) => {
    streamListenerRef.current = listener;
  }, []);

  const refreshThreads = useCallback(
    () =>
      void window.whispergod
        .listChatThreads()
        .then(setThreads)
        .catch(() => undefined),
    [],
  );
  useEffect(refreshThreads, [refreshThreads]);

  // The answer is streamed into ChatStreamBubble without re-rendering ChatPage.
  useEffect(
    () =>
      window.whispergod.onChatDelta((delta) => {
        if (!delta.requestId || delta.requestId !== askRequestId.current) return;
        streamListenerRef.current?.(delta.delta);
      }),
    [],
  );
  const reqSeq = useRef(0);
  /** The end of the message list, so the pane can follow the newest turn. */
  const bottomRef = useRef<HTMLDivElement | null>(null);
  /** Threads deleted while an ask was in flight: the answer must not revive them. */
  const deletedThreads = useRef<Set<string>>(new Set());
  /** The thread the in-flight ask belongs to, so a delete can be matched to it. */
  const askThreadId = useRef<string | null>(null);
  /** The thread being renamed, kept beside the state so a blur cannot double-save. */
  const renamingRef = useRef<string | null>(null);
  const renameDraftRef = useRef(renameDraft);
  renameDraftRef.current = renameDraft;
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  /** True while an IME candidate is open: Enter then confirms the candidate. */
  const composing = useRef(false);
  const copyText = useCopyText();
  const copyTextRef = useRef(copyText);
  copyTextRef.current = copyText;
  const handleCopy = useCallback((text: string) => {
    void copyTextRef.current(text);
  }, []);

  // Follow the newest message: the answer of a long conversation otherwise
  // lands below the fold.
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' });
  }, [turns.length, busy]);

  // The sidebar only shows the threads whose title matches the filter. It is
  // memoised so typing a question in the big box does not re-filter the list.
  const threadFilter = threadQuery.trim().toLowerCase();
  const shownThreads = useMemo(
    () => (threadFilter ? threads.filter((t) => (t.title || '').toLowerCase().includes(threadFilter)) : threads),
    [threads, threadFilter],
  );

  const openThread = useCallback(async (id: string) => {
    const seq = ++reqSeq.current;
    setError(null);
    let loaded: ChatTurn[];
    try {
      loaded = await window.whispergod.listChatTurns(id, CHAT_TURN_LIMIT);
    } catch (err) {
      // The thread did not open: the previous thread's messages must not stay
      // under the newly selected title.
      if (seq === reqSeq.current) setError((err as Error).message);
      return;
    }
    // Ignore stale responses from an out-of-order load.
    if (seq !== reqSeq.current) return;
    setActiveId(id);
    setTurns(loaded);
  }, []);
  const handleOpenThread = useCallback(
    (id: string) => {
      void openThread(id);
    },
    [openThread],
  );

  const newChat = useCallback(() => {
    reqSeq.current += 1;
    setActiveId(null);
    setTurns([]);
    setInput('');
    setError(null);
  }, []);

  const send = async () => {
    const q = input.trim();
    if (!q || busy) return;
    const seq = ++reqSeq.current;
    askThreadId.current = activeId;
    const requestId = crypto.randomUUID();
    askRequestId.current = requestId;
    setBusy(true);
    setError(null);
    setFailedTurnId(null);
    setInput('');
    const optimistic: ChatTurn = {
      id: `pending-${Date.now()}`,
      threadId: activeId ?? 'pending',
      role: 'user',
      content: q,
      citations: [],
      createdAt: new Date().toISOString(),
    };
    setTurns((prev) => [...prev, optimistic]);
    try {
      const ans = await window.whispergod.askChat({ threadId: activeId, question: q, requestId });
      // A thread deleted while the ask was in flight was written back by the
      // main process when it stored the answer: remove it again instead of
      // bringing it back from the dead.
      if (deletedThreads.current.has(ans.threadId)) {
        deletedThreads.current.delete(ans.threadId);
        await window.whispergod.deleteChatThread(ans.threadId);
        refreshThreads();
        return;
      }
      if (seq !== reqSeq.current) return;
      setActiveId(ans.threadId);
      // The answer carries both stored turns, so the thread is not re-read: the
      // question replaces the optimistic row and the answer is appended. The
      // list stays inside the same bound a reopen would return.
      setTurns((prev) => {
        const withoutOptimistic = prev.filter((turn) => turn.id !== optimistic.id);
        const next = [...withoutOptimistic, ans.userTurn, ans.assistantTurn];
        return next.length > CHAT_TURN_LIMIT ? next.slice(-CHAT_TURN_LIMIT) : next;
      });
      refreshThreads();
    } catch (err) {
      if (seq === reqSeq.current) {
        setError((err as Error).message);
        // The question was not answered: it stays in the list, marked as
        // failed, and back in the box, so it can be sent again.
        setFailedTurnId(optimistic.id);
        setInput(q);
      }
    } finally {
      askThreadId.current = null;
      askRequestId.current = null;
      setBusy(false);
    }
  };

  /** Stop the answer in flight. */
  const cancelAsk = useCallback(async (): Promise<void> => {
    const requestId = askRequestId.current;
    if (!requestId) return;
    try {
      await window.whispergod.cancelChat(requestId);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);
  const handleCancelAsk = useCallback(() => {
    void cancelAsk();
  }, [cancelAsk]);

  const removeThread = useCallback(
    async (id: string) => {
      if (!(await confirmDelete('this chat thread'))) return;
      // Arm the guard before the delete lands: an ask that is still running
      // would otherwise store its answer into the thread that is going away.
      const armed = askThreadId.current === id;
      if (armed) deletedThreads.current.add(id);
      try {
        await window.whispergod.deleteChatThread(id);
        if (activeIdRef.current === id) newChat();
        refreshThreads();
      } catch (err) {
        if (armed) deletedThreads.current.delete(id);
        setError((err as Error).message);
      }
    },
    [newChat, refreshThreads],
  );
  const handleRemoveThread = useCallback(
    (id: string) => {
      void removeThread(id);
    },
    [removeThread],
  );

  const startRename = useCallback((t: ChatThread) => {
    renamingRef.current = t.id;
    setRenamingId(t.id);
    setRenameDraft(t.title || '');
  }, []);

  const cancelRename = useCallback(() => {
    renamingRef.current = null;
    setRenamingId(null);
    setRenameDraft('');
  }, []);

  const saveRename = useCallback(
    async (id: string) => {
      // The blur that follows a saved rename must not save it twice.
      if (renamingRef.current !== id) return;
      const title = renameDraftRef.current.trim();
      cancelRename();
      if (!title) return;
      try {
        await window.whispergod.renameChatThread(id, title);
        refreshThreads();
      } catch (err) {
        setError((err as Error).message);
      }
    },
    [cancelRename, refreshThreads],
  );
  const handleSaveRename = useCallback(
    (id: string) => {
      void saveRename(id);
    },
    [saveRename],
  );

  return (
    <>
      <h1><T k="pages.chatTitle" fallback="Chat" /></h1>
      <div className="sub">Ask questions across your meetings and notes.</div>
      {error ? <div className="page-error">{error}</div> : null}

      <div className="chat">
        <ChatThreadSidebar
          totalCount={threads.length}
          shownThreads={shownThreads}
          activeId={activeId}
          threadQuery={threadQuery}
          renamingId={renamingId}
          renameDraft={renameDraft}
          busy={busy}
          onNewChat={newChat}
          onQueryChange={setThreadQuery}
          onOpenThread={handleOpenThread}
          onStartRename={startRename}
          onSaveRename={handleSaveRename}
          onCancelRename={cancelRename}
          onRenameDraftChange={setRenameDraft}
          onRemoveThread={handleRemoveThread}
        />

        <div className="chat-main">
          <div className="chat-messages">
            <ChatTurnList
              turns={turns}
              failedTurnId={failedTurnId}
              onCopy={handleCopy}
              onOpenCitation={onOpenCitation}
            />
            {busy ? <ChatStreamBubble onSubscribe={setStreamListener} onCancel={handleCancelAsk} /> : null}
            <div ref={bottomRef} />
          </div>

          <div className="chat-input">
            <textarea
              value={input}
              placeholder="Ask a question… (Enter to send, Shift+Enter for a new line)"
              maxLength={CHAT_MAX_QUESTION}
              disabled={busy}
              onChange={(e) => setInput(e.target.value)}
              onCompositionStart={() => {
                composing.current = true;
              }}
              onCompositionEnd={() => {
                composing.current = false;
              }}
              onKeyDown={(e) => {
                // While an IME candidate is open, Enter confirms the candidate:
                // it must not send the message.
                if (e.key === 'Enter' && !e.shiftKey && !composing.current) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            <div className="chat-input-foot">
              <span className="d">
                {busy ? 'Waiting for the answer…' : `${input.length}/${CHAT_MAX_QUESTION}`}
              </span>
              <button className="btn" disabled={busy || !input.trim()} onClick={() => void send()}>
                Send
              </button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

function ContactsPage() {
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /**
   * True while a new contact is being composed. Without it the editor is
   * hidden until the first character is typed — and there is no field to type
   * into, so a contact could never be created.
   */
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [aliases, setAliases] = useState('');
  const [notes, setNotes] = useState('');
  /** Free-text filter over the contact list. */
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const saveTimer = useRef<number | null>(null);
  const dirty = useRef(false);
  const selectedIdRef = useRef<string | null>(null);
  const newContactIdRef = useRef<string | null>(null);

  const refresh = () => void window.whispergod.listContacts().then(setContacts);
  useEffect(refresh, []);

  const select = (id: string | null) => {
    selectedIdRef.current = id;
    setSelectedId(id);
  };

  const persist = async () => {
    const now = new Date().toISOString();
    const capturedId = selectedId;
    const id = capturedId ?? newContactIdRef.current ?? crypto.randomUUID();
    const existing = contacts.find((c) => c.id === id);
    const contact: Contact = {
      id,
      name: name.trim(),
      aliases: normalizeAliases(aliases),
      notes,
      createdAt: existing?.createdAt ?? now,
      modifiedAt: now,
    };
    try {
      await window.whispergod.upsertContact(contact);
      newContactIdRef.current = contact.id;
      setCreating(false);
      // Only re-select when the user has not switched away meanwhile.
      if (selectedIdRef.current === capturedId) select(contact.id);
      refresh();
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const persistRef = useRef(persist);
  useEffect(() => {
    persistRef.current = persist;
  });

  const flush = () => {
    if (!dirty.current) return;
    if (saveTimer.current) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    dirty.current = false;
    void persistRef.current();
  };

  useEffect(() => {
    if (!dirty.current) return;
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      dirty.current = false;
      void persistRef.current();
    }, 700);
    return () => {
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, aliases, notes]);

  useEffect(() => {
    return () => flush();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const open = (c: Contact) => {
    flush();
    newContactIdRef.current = null;
    dirty.current = false;
    setCreating(false);
    select(c.id);
    setName(c.name);
    setAliases(c.aliases.join(', '));
    setNotes(c.notes);
    setError(null);
  };

  const newContact = () => {
    flush();
    newContactIdRef.current = null;
    dirty.current = false;
    setCreating(true);
    select(null);
    setName('');
    setAliases('');
    setNotes('');
    setError(null);
  };

  const remove = async (id: string) => {
    if (!(await confirmDelete('this contact'))) return;
    try {
      await window.whispergod.deleteContact(id);
      if (selectedId === id) {
        dirty.current = false;
        newContact();
      }
      refresh();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const editing =
    creating || selectedId !== null || name.trim() !== '' || aliases.trim() !== '' || notes.trim() !== '';

  const q = query.trim().toLowerCase();
  // The editor's fields live in this component, so an un-memoised filter ran
  // (and every row reconciled) on each keystroke while editing a contact.
  const shown = useMemo(
    () =>
      contacts.filter(
        (c) =>
          !q ||
          c.name.toLowerCase().includes(q) ||
          c.aliases.some((a) => a.toLowerCase().includes(q)) ||
          c.notes.toLowerCase().includes(q),
      ),
    [contacts, q],
  );

  return (
    <>
      <h1><T k="pages.contactsTitle" fallback="Contacts" /></h1>
      <div className="sub">People you mention often. Names here improve recognition in dictation and meeting notes.</div>
      {error ? <div className="page-error">{error}</div> : null}

      <div className="notes">
        <div className="notes-list">
          <div className="notes-list-head">
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search contacts…"
              data-testid="contacts-search"
            />
            <button className="btn" onClick={newContact}>
              New contact
            </button>
          </div>
          {shown.length === 0 ? (
            contacts.length === 0 ? (
              <EmptyState title="No contacts yet" hint="Add one with “New contact” above." />
            ) : (
              <EmptyState
                title={`No contacts match “${query.trim()}”`}
                hint="Try a different name, alias or note."
                actions={
                  <Button variant="subtle" onClick={() => setQuery('')}>
                    Clear search
                  </Button>
                }
              />
            )
          ) : (
            shown.map((c) => (
              <button key={c.id} className={`notes-item${selectedId === c.id ? ' active' : ''}`} onClick={() => open(c)}>
                <span className="notes-item-title">{c.name || 'Unnamed'}</span>
                {c.aliases.length ? <span className="notes-item-preview">{c.aliases.join(', ')}</span> : null}
                {/* The note is part of the contact, so it shows in the row: it
                    used to be saved and then vanish from view. */}
                {c.notes.trim() ? (
                  <span className="notes-item-preview">
                    {c.notes.trim().slice(0, 80)}
                    {c.notes.trim().length > 80 ? '…' : ''}
                  </span>
                ) : null}
              </button>
            ))
          )}
        </div>

        <div className="notes-editor">
          {editing ? (
            <>
              <div className="notes-editor-head">
                <input
                  className="notes-title"
                  type="text"
                  value={name}
                  placeholder="Name"
                  onChange={(e) => {
                    setName(e.target.value);
                    dirty.current = true;
                  }}
                />
                {selectedId ? (
                  <button className="btn danger" onClick={() => void remove(selectedId)}>
                    Delete
                  </button>
                ) : null}
              </div>
              <label className="field">
                <span>Aliases (comma separated)</span>
                <input
                  type="text"
                  value={aliases}
                  placeholder="Marc, mark"
                  onChange={(e) => {
                    setAliases(e.target.value);
                    dirty.current = true;
                  }}
                />
              </label>
              <label className="field">
                <span>Notes</span>
                <textarea
                  className="notes-body"
                  value={notes}
                  placeholder="Anything worth remembering about this person…"
                  onChange={(e) => {
                    setNotes(e.target.value);
                    dirty.current = true;
                  }}
                />
              </label>
            </>
          ) : (
            <div className="empty">Select a contact or create a new one.</div>
          )}
        </div>
      </div>
    </>
  );
}

function ScratchpadPage({
  locked = false,
  onOpenSettings,
}: {
  locked?: boolean;
  onOpenSettings?: () => void;
}) {
  return (
    <>
      <h1><T k="pages.scratchpadTitle" fallback="Scratchpad" /></h1>
      <div className="sub">A quick-capture buffer that opens in its own small window.</div>
      {locked ? (
        <div className="card">
          <div className="empty">The scratchpad is locked. Unlock it in Settings → Local restrictions.</div>
          {onOpenSettings ? (
            <Button variant="ghost" onClick={onOpenSettings}>
              Open the setting
            </Button>
          ) : null}
        </div>
      ) : (
        <div className="card">
          <div className="row" style={{ borderBottom: 'none', paddingTop: 0 }}>
            <div>
              <div className="k">Scratchpad window</div>
              <div className="d">Tabs, image drop, and one-click clean-up / summarize / to-dos.</div>
            </div>
            <Button data-testid="open-scratchpad" onClick={() => void window.whispergod.openScratchpad()}>
              Open Scratchpad
            </Button>
          </div>
        </div>
      )}
    </>
  );
}

/** How many audit events the page shows at a time. */
const AUDIT_PAGE_SIZE = 500;

/**
 * How many audit rows the page keeps when the user asks for older ones.
 *
 * The log itself is unbounded (retention prunes it in the store), so the page
 * caps what it holds instead of letting "Load older events" accumulate the
 * whole table in renderer memory. The first page (500, unchanged) still shows.
 */
const AUDIT_MAX_ROWS = 2000;

/**
 * A one-line summary of an event's metadata.
 *
 * The metadata can hold a whole settings object, so the row shows a short
 * summary and keeps the full value in the tooltip.
 */
function auditMetadataSummary(metadata: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(metadata)) {
    if (parts.length >= 3) {
      parts.push('…');
      break;
    }
    const text = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
    parts.push(`${key}=${text.length > 40 ? `${text.slice(0, 40)}…` : text}`);
  }
  return parts.join('  ');
}

function AuditPage() {
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exported, setExported] = useState<string | null>(null);
  /** The free-text search over the log. */
  const [query, setQuery] = useState('');
  /** The search actually applied: the typed query after the debounce. */
  const [appliedQuery, setAppliedQuery] = useState('');
  /** The event type to show; empty means every type. */
  const [type, setType] = useState('');
  /** The date range, as the two date inputs give them. */
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  /** Ignore responses from a filter the list no longer shows. */
  const refreshSeq = useRef(0);

  // The search text is applied after a pause: applying it runs the page query
  // *and* the count query as two full LIKE scans in the main process, so doing
  // it per keystroke is what made the field lag on a large log.
  useEffect(() => {
    const timer = window.setTimeout(() => setAppliedQuery(query), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query]);

  // The filter the log is queried with. A date input gives a day, so the
  // upper bound is the end of that day.
  const filter = useMemo(
    () => ({
      query: appliedQuery.trim() || undefined,
      type: type || undefined,
      from: from ? `${from}T00:00:00.000Z` : undefined,
      to: to ? `${to}T23:59:59.999Z` : undefined,
    }),
    [appliedQuery, type, from, to],
  );

  // The list is a page; the count is the whole log. They used to be the same
  // number, which made the count wrong once the log grew past the page.
  const refresh = useCallback(() => {
    const seq = ++refreshSeq.current;
    void Promise.all([
      window.whispergod.listAudit(AUDIT_PAGE_SIZE, 0, filter),
      window.whispergod.auditCount(filter),
    ])
      .then(([rows, count]) => {
        if (seq !== refreshSeq.current) return;
        setEvents(rows.slice(0, AUDIT_MAX_ROWS));
        setTotal(count);
      })
      .catch((e) => {
        if (seq === refreshSeq.current) setError((e as Error).message);
      });
  }, [filter]);
  useEffect(refresh, [refresh]);

  // Ask for the next page of the log, by offset: the audit channel takes one.
  // The retained list is capped so repeated paging cannot grow without bound.
  const loadMore = async () => {
    if (events.length >= AUDIT_MAX_ROWS) return;
    setLoadingMore(true);
    const seq = refreshSeq.current;
    try {
      const rows = await window.whispergod.listAudit(AUDIT_PAGE_SIZE, events.length, filter);
      // A filter change replaced the list while this page was in flight.
      if (seq !== refreshSeq.current) return;
      if (rows.length === 0) return;
      setEvents((prev) => {
        const known = new Set(prev.map((e) => e.id));
        const merged = [...prev, ...rows.filter((r) => !known.has(r.id))];
        return merged.length > AUDIT_MAX_ROWS ? merged.slice(0, AUDIT_MAX_ROWS) : merged;
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoadingMore(false);
    }
  };

  const doExport = async () => {
    try {
      const result = await window.whispergod.exportAudit();
      setExported(result.path);
      refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const clear = async () => {
    // Clearing destroys the whole compliance log: it asks first, like every
    // other destructive action in the app.
    const confirmed = await confirmDialog({
      title: 'Clear the audit log?',
      body: 'Permanently deletes every recorded event on this device. It cannot be undone.',
      confirmLabel: 'Clear the log',
      destructive: true,
    });
    if (!confirmed) return;
    try {
      await window.whispergod.clearAudit();
      setExported(null);
      refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const showingPart = total !== null && total > events.length;
  const atRowCap = events.length >= AUDIT_MAX_ROWS;
  // `filtering` follows the typed value, not the debounced one, so the Clear
  // button appears as soon as the user starts typing.
  const filtering = Boolean(query.trim() || type || from || to);
  // The label, the metadata summary and its tooltip are pure functions of an
  // event: derive them once per list change instead of on every keystroke in
  // the filters (a 2,000-row page used to stringify every event on each render).
  const auditRows = useMemo(
    () =>
      events.map((event) => ({
        event,
        label: AUDIT_EVENT_LABELS[event.type],
        summary: event.metadata ? auditMetadataSummary(event.metadata) : null,
        tooltip: event.metadata ? JSON.stringify(event.metadata, null, 2) : null,
      })),
    [events],
  );

  return (
    <>
      <h1><T k="pages.auditTitle" fallback="Audit log" /></h1>
        <div className="sub">
          Policy-relevant events recorded on this device.{' '}
          {showingPart
            ? `Showing the newest ${formatNumber(events.length)} of ${formatNumber(total ?? events.length)}.`
            : `${formatNumber(total ?? events.length)} entries.`}
        </div>
      {error ? <div className="page-error">{error}</div> : null}

      <div className="card">
        <div className="grid-2">
          <label className="field">
            <span>Search</span>
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search the type, the detail and the data"
              data-testid="audit-search"
            />
          </label>
          <label className="field">
            <span>Type</span>
            <select value={type} onChange={(e) => setType(e.target.value)} data-testid="audit-type">
              <option value="">Every type</option>
              {AUDIT_EVENT_TYPES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>From</span>
            <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} data-testid="audit-from" />
          </label>
          <label className="field">
            <span>To</span>
            <input type="date" value={to} onChange={(e) => setTo(e.target.value)} data-testid="audit-to" />
          </label>
        </div>
        {filtering ? (
          <div className="row">
            <button
              className="btn ghost"
              onClick={() => {
                setQuery('');
                setAppliedQuery('');
                setType('');
                setFrom('');
                setTo('');
              }}
            >
              Clear the filters
            </button>
          </div>
        ) : null}
      </div>

      <div className="card">
        <div className="card-head">
          <div className="sub" style={{ marginBottom: 0 }}>
            {exported ? `Exported: ${exported}` : 'Export writes a CSV to your user-data folder.'}
          </div>
          <div className="row" style={{ gap: 8 }}>
            <button className="btn" onClick={() => void doExport()}>
              Export CSV
            </button>
            <button className="btn danger" onClick={() => void clear()} disabled={events.length === 0}>
              Clear
            </button>
          </div>
        </div>
      </div>

      {events.length === 0 ? (
        <EmptyState
          title={filtering ? 'No events match these filters' : 'No audit events yet'}
          hint={filtering ? 'Widen the search or clear the filters.' : 'Policy-relevant actions will be recorded here.'}
        />
      ) : (
        <div className="card">
          {auditRows.map(({ event: e, label, summary, tooltip }) => (
            <div className="row" key={e.id}>
              <div style={{ minWidth: 0 }}>
                <div className="k" title={e.type}>
                  {label.label}
                  {label.badge ? <span className={`badge ${label.badge.tone}`}>{label.badge.text}</span> : null}
                </div>
                <div className="d">{e.detail}</div>
                {summary ? (
                  <div
                    className="d"
                    title={tooltip ?? undefined}
                    style={{
                      fontFamily: 'var(--font-mono)',
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {summary}
                  </div>
                ) : null}
              </div>
              <div className="d">{formatDateTime(e.at)}</div>
            </div>
          ))}
        </div>
      )}

          {showingPart ? (
            <div className="row" style={{ marginTop: 10, gap: 10 }}>
              {atRowCap ? (
                <div className="sub" style={{ marginBottom: 0 }}>
                  Showing the newest {formatNumber(events.length)} events. Older entries stay in the log.
                </div>
              ) : (
                <Button variant="subtle" onClick={() => void loadMore()} disabled={loadingMore}>
                  {loadingMore ? 'Loading…' : 'Load older events'}
                </Button>
              )}
            </div>
          ) : null}
    </>
  );
}

/** How many recent automation runs the page lists. */
const AUTOMATION_RUNS_LIMIT = 10;

/** A short, human "when" for a past run ("just now", "4 min ago", "Mar 4"). */
function formatRunWhen(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  const ago = Date.now() - at.getTime();
  if (ago < 60_000) return 'just now';
  if (ago < 3_600_000) return `${Math.floor(ago / 60_000)} min ago`;
  if (ago < 86_400_000) return `${Math.floor(ago / 3_600_000)} h ago`;
  return formatDate(at, { month: 'short', day: 'numeric' });
}

function AutomationsPage() {
  const toast = useToast();
  const [items, setItems] = useState<Automation[]>([]);
  const [history, setHistory] = useState<AutomationRuns>({ runs: [], counts: [] });
  const [notes, setNotes] = useState<NoteListItem[]>([]);
  const [name, setName] = useState('');
  const [trigger, setTrigger] = useState<Automation['trigger']>('dictation_completed');
  const [action, setAction] = useState<Automation['action']>('append_to_note');
  const [targetId, setTargetId] = useState('');
  const [condition, setCondition] = useState('');
  const [template, setTemplate] = useState('{{text}}');
  /** The rule the form is editing, or null when it is adding a new one. */
  const [editingId, setEditingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const noRunsTitle = useTString('pages.automationsNoRunsTitle', 'No runs yet');
  const noRunsHint = useTString(
    'pages.automationsNoRunsHint',
    'When a rule fires it is recorded here, so you can see what your automations have done.',
  );
  const lastRunLabel = useTString('pages.automationsLastRun', 'Last run');
  const runWord = useTString('pages.automationsRunCount', 'run');
  const runsWord = useTString('pages.automationsRunsCount', 'runs');

  const refresh = () =>
    void Promise.all([window.whispergod.listAutomations(), window.whispergod.listAutomationRuns()])
      .then(([rules, runs]) => {
        setItems(rules);
        setHistory(runs);
      })
      .catch((e) => setError((e as Error).message));
  useEffect(() => {
    refresh();
    // The picker only needs a note's title, so it reads the preview list
    // instead of every note body.
    void window.whispergod
      .listNotePreviews()
      .then(setNotes)
      .catch((e) => setError((e as Error).message));
  }, []);

  // How often each rule ran, and when it last did.
  const countsByRule = new Map<string, AutomationRunCount>();
  for (const entry of history.counts) {
    countsByRule.set(entry.automationId, entry);
  }

  const add = async () => {
    if (action === 'append_to_note' && !targetId) {
      setError('Pick a target note for "append to note".');
      return;
    }
    const now = new Date().toISOString();
    const existing = editingId ? items.find((a) => a.id === editingId) : undefined;
    try {
      await window.whispergod.upsertAutomation({
        id: editingId ?? crypto.randomUUID(),
        name: name.trim() || `${trigger} ? ${action}`,
        enabled: existing?.enabled ?? true,
        trigger,
        action,
        targetId: action === 'append_to_note' ? targetId || null : null,
        condition: condition.trim(),
        template: template || '{{text}}',
        createdAt: existing?.createdAt ?? now,
        modifiedAt: now,
      });
      setName('');
      setTargetId('');
      setCondition('');
      setEditingId(null);
      refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  /** Load a rule into the form, so it can be changed. */
  const edit = async (a: Automation) => {
    setError(null);
    setEditingId(a.id);
    setName(a.name);
    setTrigger(a.trigger);
    setAction(a.action);
    setTargetId(a.targetId ?? '');
    setCondition(a.condition ?? '');
    setTemplate(a.template || '{{text}}');
  };

  const cancelEdit = (): void => {
    setEditingId(null);
    setName('');
    setTargetId('');
    setCondition('');
  };

  /** Fire the rule once, so the user can see what it does. */
  const runNow = async (a: Automation) => {
    setError(null);
    try {
      const result = await window.whispergod.runAutomation(a.id);
      if (result.ran) {
        toast.push({ kind: 'success', title: `“${a.name}” ran.`, detail: result.reason });
      } else {
        toast.push({ kind: 'info', title: `“${a.name}” did not run.`, detail: result.reason });
      }
      refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const toggle = async (a: Automation) => {
    try {
      await window.whispergod.upsertAutomation({ ...a, enabled: !a.enabled, modifiedAt: new Date().toISOString() });
      refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const remove = async (id: string) => {
    if (!(await confirmDelete('this automation'))) return;
    try {
      await window.whispergod.deleteAutomation(id);
      refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <>
      <h1><T k="pages.automationsTitle" fallback="Automations" /></h1>
      <div className="sub">Local rules: when something happens, append to a note or create a task.</div>
      {error ? <div className="page-error">{error}</div> : null}

      <div className="card">
        <div className="grid-2">
          <label className="field">
            <span>Name</span>
            <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="Log my thoughts" />
          </label>
          <label className="field">
            <span>When</span>
            <select value={trigger} onChange={(e) => setTrigger(e.target.value as Automation['trigger'])}>
              {AUTOMATION_TRIGGERS.map((t) => (
                <option key={t} value={t}>
                  {AUTOMATION_TRIGGER_LABELS[t]}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Then</span>
            <select value={action} onChange={(e) => setAction(e.target.value as Automation['action'])}>
              {AUTOMATION_ACTIONS.map((a) => (
                <option key={a} value={a}>
                  {AUTOMATION_ACTION_LABELS[a]}
                </option>
              ))}
            </select>
          </label>
          {action === 'append_to_note' ? (
            <label className="field">
              <span>Target note</span>
              <select value={targetId} onChange={(e) => setTargetId(e.target.value)}>
                <option value="">Select a note…</option>
                {notes.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.title || 'Untitled'}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <label className="field">
            <span>
              <T k="pages.automationsCondition" fallback="Only when the text contains" />
            </span>
            <input
              type="text"
              value={condition}
              data-testid="automation-condition"
              onChange={(e) => setCondition(e.target.value)}
              placeholder="e.g. invoice (empty = always run)"
              title="The rule only fires when the text of the trigger contains this. Empty means it always fires."
            />
          </label>
        </div>
        <label className="field">
          <span>{'Template ({{text}}, {{app}}, {{title}}, {{date}})'}</span>
          <textarea className="policy-list" value={template} onChange={(e) => setTemplate(e.target.value)} />
        </label>
        <div className="row">
          {editingId ? (
            <button className="btn ghost" onClick={cancelEdit}>
              Cancel
            </button>
          ) : null}
          <button className="btn" disabled={action === 'append_to_note' && !targetId} onClick={() => void add()}>
            {editingId ? 'Save changes' : 'Add automation'}
          </button>
          {action === 'append_to_note' && !targetId ? (
            <span className="d">Select a target note to enable this automation.</span>
          ) : null}
        </div>
      </div>

      {items.length === 0 ? (
        <EmptyState title="No automations yet" hint="Build one with the form above to run tasks automatically." />
      ) : (
        <div className="card">
          {items.map((a) => {
            const ruleRuns = countsByRule.get(a.id);
            const runCount = ruleRuns?.count ?? 0;
            return (
              <div className="row" key={a.id}>
                <div>
                  <div className="k">
                    {a.name} {a.enabled ? <span className="badge ok">on</span> : <span className="badge">off</span>}
                  </div>
                  <div className="d">
                    {AUTOMATION_TRIGGER_LABELS[a.trigger]} → {AUTOMATION_ACTION_LABELS[a.action]}
                    {a.targetId
                      ? ` · ${notes.find((n) => n.id === a.targetId)?.title || 'a note that no longer exists'}`
                      : ''}
                    {a.condition ? ` · contains “${a.condition}”` : ''}
                  </div>
                  <div className="d" data-testid={`automation-runs-${a.id}`}>
                    {ruleRuns ? (
                      <>
                        {lastRunLabel} {formatRunWhen(ruleRuns.lastRunAt)} · {runCount}{' '}
                        {runCount === 1 ? runWord : runsWord}
                      </>
                    ) : (
                      <T k="pages.automationsNeverRun" fallback="Never run" />
                    )}
                  </div>
                </div>
                <div className="row" style={{ gap: 8 }}>
                  <button className="btn ghost" onClick={() => void edit(a)}>
                    Edit
                  </button>
                  <button
                    className="btn ghost"
                    onClick={() => void runNow(a)}
                    data-testid={`automation-run-${a.id}`}
                    title="Fire this rule once, with a sample text"
                  >
                    Run now
                  </button>
                  <button className="btn ghost" onClick={() => void toggle(a)}>
                    {a.enabled ? 'Disable' : 'Enable'}
                  </button>
                  <button className="btn danger" onClick={() => void remove(a.id)}>
                    Delete
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {history.runs.length === 0 ? (
        <EmptyState title={noRunsTitle} hint={noRunsHint} />
      ) : (
        <div className="card">
          <div className="card-head">
            <div>
              <div className="k">
                <T k="pages.automationsRunsTitle" fallback="Recent runs" />
              </div>
              <div className="d">
                <T
                  k="pages.automationsRunsHint"
                  fallback="Every time a rule fired, newest first. Runs are recorded in the audit log."
                />
              </div>
            </div>
          </div>
          {history.runs.slice(0, AUTOMATION_RUNS_LIMIT).map((run) => (
            <div className="row" key={run.id}>
              <div>
                <div className="k">
                  {run.detail || <T k="pages.automationsUnnamedRun" fallback="Automation" />}
                </div>
                <div className="d">{formatDateTime(run.at)}</div>
              </div>
              <div className="d">{formatRunWhen(run.at)}</div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function SnippetsPage() {
  const [items, setItems] = useState<DictionaryEntry[]>([]);
  const [phrase, setPhrase] = useState('');
  const [expansion, setExpansion] = useState('');
  /** The snippet the form is editing, or null while the form adds a new one. */
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editPhrase, setEditPhrase] = useState('');
  const [editExpansion, setEditExpansion] = useState('');
  /** Free-text filter over the list. */
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  /** The last successful action, so the user gets an answer. */
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = () =>
    void window.whispergod
      .listDictionary()
      .then((all) => setItems(all.filter((e) => e.isSnippet)))
      .catch((e) => setError((e as Error).message));
  useEffect(refresh, []);

  const add = async () => {
    setError(null);
    setNotice(null);
    const trimmedPhrase = phrase.trim();
    const trimmedExpansion = expansion.trim();
    if (!trimmedPhrase || !trimmedExpansion) return;
    // Only one snippet per trigger can fire, so a second one would be a lie.
    if (items.some((s) => s.phrase.trim().toLowerCase() === trimmedPhrase.toLowerCase())) {
      setError(`"${trimmedPhrase}" is already a snippet trigger — only the first snippet with a trigger fires.`);
      return;
    }
    const now = new Date().toISOString();
    try {
      await window.whispergod.upsertDictionary({
        id: crypto.randomUUID(),
        phrase: trimmedPhrase,
        replacement: trimmedExpansion,
        isSnippet: true,
        isStarred: false,
        manualEntry: true,
        source: 'manual',
        frequencyUsed: 0,
        createdAt: now,
        modifiedAt: now,
      });
      setPhrase('');
      setExpansion('');
      setNotice(`Added snippet "${trimmedPhrase}".`);
      refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  /** Load a snippet into the form so it can be changed in place. */
  const startEdit = (snippet: DictionaryEntry) => {
    setEditingId(snippet.id);
    setEditPhrase(snippet.phrase);
    setEditExpansion(snippet.replacement ?? '');
    setError(null);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditPhrase('');
    setEditExpansion('');
  };

  /** Save the edited snippet back under its own id. */
  const saveEdit = async () => {
    const snippet = editingSnippet;
    if (!snippet) return;
    const trimmedPhrase = editPhrase.trim();
    const trimmedExpansion = editExpansion.trim();
    if (!trimmedPhrase || !trimmedExpansion) {
      setError('A snippet needs a trigger phrase and an expansion.');
      return;
    }
    if (items.some((s) => s.id !== snippet.id && s.phrase.trim().toLowerCase() === trimmedPhrase.toLowerCase())) {
      setError(`"${trimmedPhrase}" is already a snippet trigger — only the first snippet with a trigger fires.`);
      return;
    }
    setError(null);
    try {
      await window.whispergod.upsertDictionary({
        ...snippet,
        phrase: trimmedPhrase,
        replacement: trimmedExpansion,
        modifiedAt: new Date().toISOString(),
      });
      cancelEdit();
      setNotice(`Updated "${trimmedPhrase}".`);
      refresh();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const q = query.trim().toLowerCase();
  // The add/edit form shares this component; without the memo a trigger or
  // expansion keystroke re-filtered the whole list.
  const shown = useMemo(
    () =>
      items.filter(
        (s) =>
          !q ||
          s.phrase.toLowerCase().includes(q) ||
          (s.replacement ?? '').toLowerCase().includes(q),
      ),
    [items, q],
  );
  // The snippet the form is editing, or null when there is none (or it is gone).
  const editingSnippet = editingId ? items.find((s) => s.id === editingId) ?? null : null;

  return (
    <>
      <h1><T k="pages.snippetsTitle" fallback="Snippets" /></h1>
      <div className="sub">Say a short phrase to drop in text you type often.</div>
      {error ? <div className="page-error">{error}</div> : null}
      {notice ? (
        <div className="sub" role="status" aria-live="polite">
          {notice}
        </div>
      ) : null}

      <Card>
        {editingSnippet ? (
          <>
            <Field label="Trigger phrase">
              <input
                type="text"
                value={editPhrase}
                onChange={(e) => setEditPhrase(e.target.value)}
                data-testid="snippet-edit-phrase"
              />
            </Field>
            <Field label="Expansion (inserted verbatim)">
              <textarea
                value={editExpansion}
                onChange={(e) => setEditExpansion(e.target.value)}
                rows={3}
                data-testid="snippet-edit-expansion"
              />
            </Field>
            <div style={{ display: 'flex', gap: 8 }}>
              <Button
                onClick={() => void saveEdit()}
                disabled={!editPhrase.trim() || !editExpansion.trim()}
                data-testid="snippet-edit-save"
              >
                <T k="pages.snippets.saveChanges" fallback="Save changes" />
              </Button>
              <Button variant="ghost" onClick={cancelEdit} data-testid="snippet-edit-cancel">
                <T k="pages.snippets.cancel" fallback="Cancel" />
              </Button>
            </div>
          </>
        ) : (
          <>
            <Field label="Trigger phrase">
              <input type="text" value={phrase} onChange={(e) => setPhrase(e.target.value)} placeholder="my intro email" />
            </Field>
            <Field label="Expansion (inserted verbatim)">
              <textarea value={expansion} onChange={(e) => setExpansion(e.target.value)} rows={3} />
            </Field>
            <Button onClick={() => void add()} disabled={!phrase.trim() || !expansion.trim()}>
              Add snippet
            </Button>
          </>
        )}
      </Card>

      <div className="card-head" style={{ marginBottom: 12 }}>
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search snippets"
          data-testid="snippet-search"
          style={{ flex: 1, minWidth: 0 }}
        />
      </div>

      {items.length === 0 ? (
        <EmptyState title="No snippets yet" hint="Add a phrase and its expansion above to reuse long text." />
      ) : shown.length === 0 ? (
        <EmptyState
          title={`No snippets match “${query.trim()}”`}
          hint="Try a different phrase, or clear the search."
          actions={
            <Button variant="subtle" onClick={() => setQuery('')}>
              Clear search
            </Button>
          }
        />
      ) : (
        <Card>
          {shown.map((s) => (
            <div className="row" key={s.id}>
              <div>
                <div className="k">
                  {s.phrase} <span className="d">&rarr;</span> {s.replacement}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <Button variant="ghost" onClick={() => startEdit(s)} data-testid={`snippet-edit-${s.id}`}>
                  <T k="pages.snippets.edit" fallback="Edit" />
                </Button>
                <Button
                  variant="danger"
                  onClick={async () => {
                    if (!(await confirmDelete('this snippet'))) return;
                    setError(null);
                    setNotice(null);
                    try {
                      await window.whispergod.deleteDictionary(s.id);
                      setNotice(`Deleted snippet "${s.phrase}".`);
                      refresh();
                    } catch (err) {
                      setError((err as Error).message);
                    }
                  }}
                >
                  Delete
                </Button>
              </div>
            </div>
          ))}
        </Card>
      )}
    </>
  );
}

function TransformsPage({
  onCreateNew,
  onEditStyle,
}: {
  onCreateNew: () => void;
  /** Open a style in the Styles editor. */
  onEditStyle: (style: Style) => void;
}) {
  const [styles, setStyles] = useState<Style[]>([]);
  const [error, setError] = useState<string | null>(null);
  /** The formatting settings, so the page can show what is actually in force. */
  const [formatting, setFormatting] = useState<Settings['formatting'] | null>(null);
  const emptyTitle = useTString('pages.transformsEmptyTitle', 'No transforms yet');
  const emptyHint = useTString(
    'pages.transformsEmptyHint',
    'Every Style you create becomes a transform you can run on any text selection.',
  );

  const refresh = useCallback(() => {
    void window.whispergod
      .listStyles()
      .then(setStyles)
      .catch((err: unknown) => setError((err as Error).message));
    void window.whispergod
      .getSettings()
      .then((s) => setFormatting(s.formatting))
      .catch(() => undefined);
  }, []);

  useEffect(refresh, [refresh]);

  /** The style a dictation would actually use (the active one, else the fallback). */
  const effectiveStyle =
    styles.find((s) => s.id === (formatting?.styleId ?? null)) ?? styles.find((s) => s.isDefault) ?? null;
  const formattingOn = formatting?.enabled ?? false;
  const formattingStatus = !formattingOn
    ? 'Formatting is off: dictations are pasted exactly as they were spoken.'
    : effectiveStyle
      ? `Formatting is on: dictations are rewritten in the ${effectiveStyle.name} style.`
      : 'Formatting is on, but no style is selected: the freeform style in Settings is used.';

  /** Make a style the one the formatter uses for dictations. */
  const use = async (style: Style): Promise<void> => {
    try {
      const s = await window.whispergod.getSettings();
      const next = await window.whispergod.setSettings({ formatting: { ...s.formatting, styleId: style.id } });
      setFormatting(next.formatting);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const remove = async (style: Style): Promise<void> => {
    if (!(await confirmDelete(`the transform "${style.name}"`))) return;
    try {
      await window.whispergod.deleteStyle(style.id);
      const s = await window.whispergod.getSettings();
      if (s.formatting.styleId === style.id) {
        const next = await window.whispergod.setSettings({ formatting: { ...s.formatting, styleId: null } });
        setFormatting(next.formatting);
      }
      setStyles(await window.whispergod.listStyles());
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <>
      <div className="row" style={{ alignItems: 'flex-start' }}>
        <h1>
          <T k="pages.transformsTitle" fallback="Transforms" /> <Badge>Beta</Badge>
        </h1>
      </div>
      <PromoBanner
        title="Transform works anywhere you write"
        subtitle="Select text in any app and run a transform from the selection menu, or let your active Style rewrite your dictations when formatting is on."
        cta="Manage Styles"
        onCta={onCreateNew}
      />
      <Card>
        <div className="card-head">
          <div>
            <div className="k">Your styles are your transforms</div>
            <div className="d">
              Every Style you create can be applied to a text selection from the status bar&nbsp;⋯ → <em>Selection
              actions…</em>; the active Style is used to format each dictation.
            </div>
          </div>
          <Button variant="ghost" onClick={onCreateNew}>
            Open Styles
          </Button>
        </div>
        <div className="d">{formattingStatus}</div>
      </Card>
      <SectionHeader title="Available transforms" />
      {error ? <div className="page-error">{error}</div> : null}
      {styles.length === 0 ? <EmptyState title={emptyTitle} hint={emptyHint} /> : null}
      <div className="wg-cards">
        {styles.map((s) => (
          <div className="wg-tcard" key={s.id}>
            <div className="wg-tcard__title">
              {s.name} {s.isDefault ? <span className="badge info">fallback style</span> : null}
              {formatting?.styleId === s.id ? <span className="badge ok">active</span> : null}
            </div>
            <div className="wg-tcard__sub">
              {s.prompt ? (s.prompt.length > 140 ? `${s.prompt.slice(0, 140)}…` : s.prompt) : 'No prompt'}
            </div>
            <div className="row" style={{ gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
              <button className="btn ghost" onClick={() => onEditStyle(s)}>
                Edit
              </button>
              <button className="btn ghost" onClick={() => void use(s)} disabled={formatting?.styleId === s.id}>
                Use for dictation
              </button>
              <button className="btn danger" onClick={() => void remove(s)}>
                Delete
              </button>
            </div>
          </div>
        ))}
        <button className="wg-tcard wg-tcard--new" onClick={onCreateNew}>
          <div className="wg-tcard__title">+ Create your own</div>
          <div className="wg-tcard__sub">Add a style in Styles</div>
        </button>
      </div>
    </>
  );
}

/** Split a comma/newline list of mishearings, dropping blanks, duplicates, and the word itself. */
function parseMishearings(raw: string, word: string): string[] {
  const seen = new Set<string>([word.toLowerCase()]);
  const out: string[] = [];
  for (const part of raw.split(/[\n,]/)) {
    const v = part.trim();
    if (!v) continue;
    const key = v.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  return out;
}

/**
 * One dictionary row, memoised.
 *
 * The page maps up to hundreds of entries and the add/edit form shares the
 * component, so an un-memoised row list reconciled every row on each keystroke
 * (~12 ms per character at 300 entries in the render harness). The row receives
 * the entry plus stable callbacks and bails out otherwise.
 */
const DictionaryRow = memo(function DictionaryRow({
  entry: d,
  onSetRewriteMode,
  onToggleStar,
  onStartEdit,
  onDelete,
}: {
  entry: DictionaryEntry;
  onSetRewriteMode: (entry: DictionaryEntry, mode: 'global' | 'off') => void;
  onToggleStar: (entry: DictionaryEntry) => void;
  onStartEdit: (entry: DictionaryEntry) => void;
  onDelete: (entry: DictionaryEntry) => void;
}) {
  return (
    <div className="row">
      <div>
        <div className="k">
          {d.isSnippet ? (
            <>
              {d.phrase} → {d.replacement} <span className="badge new">snippet</span>
            </>
          ) : d.replacement ? (
            <>
              <span className="d">{d.phrase}</span> → {d.replacement}
            </>
          ) : d.source === 'learned' && d.observedSource ? (
            <>
              <span className="d">{d.observedSource}</span> → {d.phrase}{' '}
              <span
                className="badge new"
                title={`Auto-learned from "${d.observedSource}" -> "${d.phrase}"${d.frequencyUsed ? ` · used ${d.frequencyUsed}x` : ''}`}
              >
                ✨ auto-learned
              </span>
              {d.rewriteMode === 'scoped' ? (
                <span
                  className="badge"
                  title="Observed word collides with a common word, so auto-fix is scoped to this context until confirmed again"
                >
                  scoped
                  {d.rewriteApp || d.rewriteLanguage
                    ? `: ${[d.rewriteApp, d.rewriteLanguage?.toUpperCase()].filter(Boolean).join(' · ')}`
                    : ''}
                </span>
              ) : d.rewriteMode === 'off' ? (
                <span className="badge" title="Vocabulary bias only; auto-rewrite paused">
                  prompt only
                </span>
              ) : null}
            </>
          ) : (
            <>
              {d.phrase} <span className="badge">word</span>
              {d.source === 'learned' ? (
                <span className="badge new" title="Auto-learned from your edits">
                  ✨ auto-learned
                </span>
              ) : null}
            </>
          )}
          {d.isStarred ? <span className="badge ok">starred</span> : null}
        </div>
        <div className="d">
          {d.source}
          {d.frequencyUsed > 0 ? ` · used ${d.frequencyUsed}×` : ''}
        </div>
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        {d.source === 'learned' && d.observedSource && !d.isSnippet ? (
          d.rewriteMode === 'scoped' || d.rewriteMode === 'off' ? (
            <button
              className="btn ghost"
              onClick={() => onSetRewriteMode(d, 'global')}
              title="Apply this correction across all apps and languages"
              data-testid={`dictionary-promote-${d.id}`}
            >
              Make global
            </button>
          ) : (
            <button
              className="btn ghost"
              onClick={() => onSetRewriteMode(d, 'off')}
              title="Keep in dictionary without automatically rewriting the misheard word"
              data-testid={`dictionary-pause-${d.id}`}
            >
              Pause auto-fix
            </button>
          )
        ) : null}
        {d.isSnippet ? null : (
          <button
            className="btn ghost"
            onClick={() => onToggleStar(d)}
            title={d.isStarred ? 'Starred' : 'Star'}
            aria-label={d.isStarred ? 'Unstar this entry' : 'Star this entry'}
            data-testid={`dictionary-star-${d.id}`}
          >
            {d.isStarred ? '★' : '☆'}
          </button>
        )}
        <button className="btn ghost" onClick={() => onStartEdit(d)} data-testid={`dictionary-edit-${d.id}`}>
          <T k="pages.dictionary.edit" fallback="Edit" />
        </button>
        <button className="btn danger" onClick={() => onDelete(d)}>
          Delete
        </button>
      </div>
    </div>
  );
});

function DictionaryPage() {
  const [items, setItems] = useState<DictionaryEntry[]>([]);
  const [word, setWord] = useState('');
  const [mishearings, setMishearings] = useState('');
  const [mode, setMode] = useState<'word' | 'snippet'>('word');
  const [trigger, setTrigger] = useState('');
  const [expansion, setExpansion] = useState('');
  /** The entry the form is editing, or null while the form adds a new one. */
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editPhrase, setEditPhrase] = useState('');
  const [editReplacement, setEditReplacement] = useState('');
  /** Free-text filter over the list. */
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<'alpha' | 'frequency' | 'recent'>('alpha');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(
    () =>
      void window.whispergod
        .listDictionary()
        .then(setItems)
        .catch((err: unknown) => setError((err as Error).message)),
    [],
  );
  useEffect(() => {
    refresh();
    return window.whispergod.onDictionaryChanged?.(refresh);
  }, [refresh]);

  const baseEntry = () => {
    const now = new Date().toISOString();
    return {
      isStarred: false,
      manualEntry: true,
      source: 'manual' as const,
      frequencyUsed: 0,
      createdAt: now,
      modifiedAt: now,
    };
  };

  const add = async () => {
    setError(null);
    setNotice(null);
    const existing = new Set(items.map((e) => e.phrase.trim().toLowerCase()));
    try {
      if (mode === 'snippet') {
        const t = trigger.trim();
        const e = expansion.trim();
        if (!t || !e) {
          setError('A snippet needs a trigger phrase and an expansion.');
          return;
        }
        if (existing.has(t.toLowerCase())) {
          setError(`"${t}" is already in your dictionary.`);
          return;
        }
        await window.whispergod.upsertDictionary({
          id: crypto.randomUUID(),
          phrase: t,
          replacement: e,
          isSnippet: true,
          ...baseEntry(),
        });
        setTrigger('');
        setExpansion('');
        setNotice(`Added snippet "${t}".`);
      } else {
        const w = word.trim();
        if (!w) return;
        const variants = parseMishearings(mishearings, w);
        let added = 0;
        if (!existing.has(w.toLowerCase())) {
          await window.whispergod.upsertDictionary({
            id: crypto.randomUUID(),
            phrase: w,
            replacement: null,
            isSnippet: false,
            ...baseEntry(),
          });
          existing.add(w.toLowerCase());
          added += 1;
        }
        for (const v of variants) {
          if (existing.has(v.toLowerCase())) continue;
          await window.whispergod.upsertDictionary({
            id: crypto.randomUUID(),
            phrase: v,
            replacement: w,
            isSnippet: false,
            ...baseEntry(),
          });
          existing.add(v.toLowerCase());
          added += 1;
        }
        setWord('');
        setMishearings('');
        setNotice(
          added > 0
            ? `Added "${w}"${variants.length ? ` with ${variants.length} correction${variants.length === 1 ? '' : 's'}` : ''}. whispergod will favour this spelling when you speak.`
            : `"${w}" is already in your dictionary.`,
        );
      }
      refresh();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const canAdd = mode === 'snippet' ? Boolean(trigger.trim() && expansion.trim()) : Boolean(word.trim());

  /** Load an entry into the form so it can be changed in place. */
  const startEdit = useCallback((entry: DictionaryEntry) => {
    setEditingId(entry.id);
    setEditPhrase(entry.phrase);
    setEditReplacement(entry.replacement ?? '');
    setError(null);
    setNotice(null);
  }, []);

  const cancelEdit = () => {
    setEditingId(null);
    setEditPhrase('');
    setEditReplacement('');
  };

  /** Save the edited entry back under its own id. */
  const saveEdit = async () => {
    const entry = items.find((e) => e.id === editingId);
    if (!entry) return;
    const phrase = editPhrase.trim();
    if (!phrase) {
      setError('An entry needs a phrase.');
      return;
    }
    const replacement = editReplacement.trim();
    if (entry.isSnippet && !replacement) {
      setError('A snippet needs an expansion.');
      return;
    }
    const clash = items.find((e) => e.id !== entry.id && e.phrase.trim().toLowerCase() === phrase.toLowerCase());
    if (clash) {
      setError(`"${phrase}" is already in your dictionary.`);
      return;
    }
    try {
      await window.whispergod.upsertDictionary({
        ...entry,
        phrase,
        replacement: replacement === '' ? null : replacement,
        modifiedAt: new Date().toISOString(),
      });
      setNotice(`Updated "${phrase}".`);
      cancelEdit();
      refresh();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const setRewriteMode = useCallback(
    async (entry: DictionaryEntry, rewriteMode: 'global' | 'off') => {
      try {
        await window.whispergod.upsertDictionary({
          ...entry,
          rewriteMode,
          rewriteApp: rewriteMode === 'global' ? null : entry.rewriteApp ?? null,
          rewriteLanguage: rewriteMode === 'global' ? null : entry.rewriteLanguage ?? null,
          modifiedAt: new Date().toISOString(),
        });
        refresh();
      } catch (err) {
        setError((err as Error).message);
      }
    },
    [refresh],
  );

  /** Starred entries are kept first when the recognition prompt runs out of budget. */
  const toggleStar = useCallback(
    async (entry: DictionaryEntry) => {
      try {
        await window.whispergod.upsertDictionary({
          ...entry,
          isStarred: !entry.isStarred,
          modifiedAt: new Date().toISOString(),
        });
        refresh();
      } catch (err) {
        setError((err as Error).message);
      }
    },
    [refresh],
  );

  const deleteEntry = useCallback(
    async (entry: DictionaryEntry) => {
      if (!(await confirmDelete('this entry'))) return;
      void window.whispergod
        .deleteDictionary(entry.id)
        .then(refresh)
        .catch((err: unknown) => setError((err as Error).message));
    },
    [refresh],
  );

  // The list shows the entries that actually apply: the same gate the
  // recognition prompt and the correction pass use, so a phrase that can
  // never fire is not listed as if it could. `selectDictionary` builds a map
  // over every entry; it used to run on every keystroke in the add/edit form,
  // which shares this component. It is derived from `items` alone.
  const applicable = useMemo(() => selectDictionary(items), [items]);
  const editingEntry = editingId ? items.find((e) => e.id === editingId) ?? null : null;
  const q = query.trim().toLowerCase();
  const shown = useMemo(
    () =>
      applicable
        .filter(
          (e) =>
            !q ||
            e.phrase.toLowerCase().includes(q) ||
            (e.replacement ?? '').toLowerCase().includes(q),
        )
        .sort((a, b) => {
          if (sort === 'frequency') {
            return b.frequencyUsed - a.frequencyUsed || a.phrase.localeCompare(b.phrase);
          }
          if (sort === 'recent') {
            return b.modifiedAt.localeCompare(a.modifiedAt) || a.phrase.localeCompare(b.phrase);
          }
          return a.phrase.localeCompare(b.phrase);
        }),
    [applicable, q, sort],
  );
  const hiddenCount = items.length - applicable.length;

  return (
    <>
      <h1><T k="pages.dictionaryTitle" fallback="Dictionary" /></h1>
      <div className="sub">
        Teach whispergod the words you want. Add a word, then optionally list the ways it comes out wrong.
      </div>
      {error ? <div className="page-error">{error}</div> : null}
      {notice ? (
        <div className="sub" role="status" aria-live="polite">
          {notice}
        </div>
      ) : null}

      <DismissibleHero
        id="dictionary"
        title="Spell it once,"
        emphasis="and it sticks."
        body="Add the names and jargon you use so they come out right every time — recognition is biased toward your word, and corrections clean up the rest."
        chips={['Qwen', 'whispergod', 'OpenRouter', 'SQLite']}
      />

      <div className="card">
        {editingEntry ? (
          <>
            <div className="sub" style={{ marginBottom: 10 }}>
              <T k="pages.dictionary.editing" fallback="Editing an entry." />
            </div>
            <label className="field">
              <span>
                {editingEntry.isSnippet ? (
                  <T k="pages.dictionary.triggerPhrase" fallback="Trigger phrase" />
                ) : (
                  <T k="pages.dictionary.phrase" fallback="Phrase" />
                )}
              </span>
              <input
                type="text"
                value={editPhrase}
                onChange={(e) => setEditPhrase(e.target.value)}
                data-testid="dictionary-edit-phrase"
              />
            </label>
            <label className="field">
              <span>
                {editingEntry.isSnippet ? (
                  <T k="pages.dictionary.expansion" fallback="Expansion (inserted verbatim)" />
                ) : (
                  <T k="pages.dictionary.replacement" fallback="Replacement (empty for a plain word)" />
                )}
              </span>
              {editingEntry.isSnippet ? (
                <textarea
                  value={editReplacement}
                  onChange={(e) => setEditReplacement(e.target.value)}
                  rows={3}
                  data-testid="dictionary-edit-replacement"
                />
              ) : (
                <input
                  type="text"
                  value={editReplacement}
                  onChange={(e) => setEditReplacement(e.target.value)}
                  data-testid="dictionary-edit-replacement"
                />
              )}
            </label>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                className="btn"
                disabled={!editPhrase.trim()}
                onClick={() => void saveEdit()}
                data-testid="dictionary-edit-save"
              >
                <T k="pages.dictionary.saveChanges" fallback="Save changes" />
              </button>
              <button className="btn ghost" onClick={cancelEdit} data-testid="dictionary-edit-cancel">
                <T k="pages.dictionary.cancel" fallback="Cancel" />
              </button>
            </div>
          </>
        ) : (
          <>
            <div style={{ marginBottom: 12 }}>
              <Tabs
                items={[
                  { id: 'word', label: 'Word' },
                  { id: 'snippet', label: 'Snippet' },
                ]}
                active={mode}
                onChange={(id) => {
                  setMode(id as 'word' | 'snippet');
                  setError(null);
                  setNotice(null);
                }}
              />
            </div>

            {mode === 'word' ? (
              <>
                <label className="field">
                  <span>Word you want</span>
                  <input type="text" value={word} onChange={(e) => setWord(e.target.value)} placeholder="e.g. Qwen" />
                </label>
                <label className="field">
                  <span>Also fix these mishearings (comma or new line separated)</span>
                  <textarea
                    value={mishearings}
                    onChange={(e) => setMishearings(e.target.value)}
                    placeholder="e.g. Quen, Quint, Quent"
                    rows={3}
                    data-testid="dictionary-mishearings"
                  />
                </label>
              </>
            ) : (
              <div className="grid-2">
                <label className="field">
                  <span>Trigger phrase</span>
                  <input type="text" value={trigger} onChange={(e) => setTrigger(e.target.value)} placeholder="e.g. my signature" />
                </label>
                <label className="field">
                  <span>Expansion (inserted verbatim)</span>
                  <textarea
                    value={expansion}
                    onChange={(e) => setExpansion(e.target.value)}
                    placeholder="e.g. Best, Alex"
                    rows={3}
                    data-testid="dictionary-expansion"
                  />
                </label>
              </div>
            )}

            <div className="row">
              <button className="btn" disabled={!canAdd} onClick={add}>
                {mode === 'snippet' ? 'Add snippet' : 'Add word'}
              </button>
            </div>
          </>
        )}
      </div>

      <div className="card-head" style={{ marginBottom: 12 }}>
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search words and snippets"
          data-testid="dictionary-search"
          style={{ flex: 1, minWidth: 0 }}
        />
        <select
          value={sort}
          onChange={(e) => setSort(e.target.value as 'alpha' | 'frequency' | 'recent')}
          data-testid="dictionary-sort"
          style={{ width: 'auto' }}
        >
          <option value="alpha">A–Z</option>
          <option value="frequency">Most used</option>
          <option value="recent">Recently changed</option>
        </select>
        <button className="btn ghost" onClick={refresh} data-testid="dictionary-refresh">
          <T k="pages.dictionary.refresh" fallback="Refresh" />
        </button>
      </div>

      {applicable.length === 0 ? (
        <EmptyState title="No entries yet" hint="Add a word or snippet above, or learn from your dictation history." />
      ) : shown.length === 0 ? (
        <EmptyState
          title={`No entries match “${query.trim()}”`}
          hint="Try a different word, or clear the search."
          actions={
            <Button variant="subtle" onClick={() => setQuery('')}>
              Clear search
            </Button>
          }
        />
      ) : (
        <div className="card">
          {hiddenCount > 0 ? (
            <div className="sub" style={{ marginBottom: 8 }}>
              {hiddenCount} duplicate {hiddenCount === 1 ? 'entry is' : 'entries are'} hidden — only the first spelling of a
              phrase applies.
            </div>
          ) : null}
          {shown.map((d) => (
            <DictionaryRow
              key={d.id}
              entry={d}
              onSetRewriteMode={setRewriteMode}
              onToggleStar={toggleStar}
              onStartEdit={startEdit}
              onDelete={deleteEntry}
            />
          ))}
        </div>
      )}
    </>
  );
}

/**
 * Navigation target prefix for "open the hub's Settings at a section".
 *
 * The main process sends `settings:<sectionId>` over the hub-navigation
 * channel, so the status bar can send the user straight to a section.
 */
const SETTINGS_TARGET_PREFIX = 'settings:';

const SETTINGS_SECTIONS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 's-general', label: 'General' },
  { id: 's-shortcuts', label: 'Shortcuts' },
  { id: 's-local', label: 'Local restrictions' },
  { id: 's-system', label: 'System' },
  { id: 's-performance', label: 'Performance & storage' },
  { id: 's-corrections', label: 'Smart learning' },
  { id: 's-notetaker', label: 'Notetaker' },
  { id: 's-calendar', label: 'Calendar' },
  { id: 's-vibe', label: 'Vibe coding' },
  { id: 's-experimental', label: 'Diagnostics' },
  { id: 's-mcp', label: 'MCP' },
  { id: 's-privacy', label: 'Data and Privacy' },
];

/** Two-pane Settings modal: a section list on the left, scrollable content right. */
const SettingsModal = memo(function SettingsModal({
  open,
  onClose,
  section = null,
}: {
  open: boolean;
  onClose: () => void;
  /** Open directly at this section (a deep link, e.g. `s-calendar`). */
  section?: string | null;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [active, setActive] = useState('s-general');
  const trapRef = useFocusTrap<HTMLDivElement>(open);

  // A deep link opens the modal at one section. The section cards render only
  // once the settings draft has loaded, so the scroll target may not exist on
  // the first frame and is looked for a little longer.
  useEffect(() => {
    if (!open) return;
    const target = section && SETTINGS_SECTIONS.some((s) => s.id === section) ? section : null;
    setActive(target ?? 's-general');
    if (!target) {
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
      return;
    }
    let attempts = 0;
    const timer = window.setInterval(() => {
      const el = scrollRef.current?.querySelector(`#${target}`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        window.clearInterval(timer);
        return;
      }
      attempts += 1;
      if (attempts >= 30) window.clearInterval(timer);
    }, 60);
    return () => window.clearInterval(timer);
  }, [open, section]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  // Move focus into the dialog while open, and restore it to the trigger on close.
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    return () => previous?.focus?.();
  }, [open]);

  if (!open) return null;

  const go = (id: string): void => {
    setActive(id);
    const root = scrollRef.current;
    const el = root?.querySelector(`#${id}`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    else if (root) root.scrollTop = 0;
  };

  return (
    <div className="wg-settings-backdrop" onPointerDown={onClose}>
      <div
        className="wg-settings-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        ref={trapRef}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <button className="wg-settings-close" aria-label="Close settings" onClick={onClose}>
          &#10005;
        </button>
        <aside className="wg-settings-nav" aria-label="Settings sections">
          <div className="wg-settings-nav__group">
            <Eyebrow>App</Eyebrow>
            {SETTINGS_SECTIONS.map((s) => (
              <button
                key={s.id}
                className={`wg-settings-nav__item${active === s.id ? ' on' : ''}`}
                data-testid={`settings-nav-${s.id}`}
                onClick={() => go(s.id)}
              >
                {s.label}
              </button>
            ))}
          </div>
          <div className="wg-settings-nav__foot"><VersionBadge /></div>
        </aside>
        <div className="wg-settings-content" ref={scrollRef}>
          <SettingsSections onClose={onClose} />
        </div>
      </div>
    </div>
  );
});

type SettingsDraft = Omit<Settings, 'formatting' | 'limits' | 'llm'> & {
  formatting: Omit<Settings['formatting'], 'timeoutMs'> & { timeoutMs: number | '' };
  /** `''` means "no limit set" (unlimited). */
  limits: Omit<Settings['limits'], 'weeklyWords'> & { weeklyWords: number | '' };
  llm: Omit<Settings['llm'], 'temperature' | 'maxTokens'> & {
    temperature: number | '';
    maxTokens: number | '';
  };
};

/** A keep-alive window the local server understands: 30m, 1h, 0, -1. */
const KEEP_ALIVE_PATTERN = /^(0|-1|\d{1,5}\s*[smhd])$/i;

function toDraft(settings: Settings): SettingsDraft {
  return {
    ...settings,
    formatting: { ...settings.formatting, timeoutMs: settings.formatting.timeoutMs },
    limits: { ...settings.limits, weeklyWords: settings.limits.weeklyWords ?? '' },
    llm: { ...settings.llm, temperature: settings.llm.temperature, maxTokens: settings.llm.maxTokens },
  };
}

function fromDraft(draft: SettingsDraft): Settings {
  const { formatting, limits, llm, ...rest } = draft;
  const parsed = Number(formatting.timeoutMs);
  // The same floor the sanitiser applies: a timeout below it aborts the
  // formatting call before it can answer, so the draft would not survive the
  // save and the number on screen would not be the number in use.
  const timeoutMs =
    Number.isFinite(parsed) && parsed > 0
      ? Math.max(MIN_FORMATTING_TIMEOUT_MS, Math.trunc(parsed))
      : DEFAULT_SETTINGS.formatting.timeoutMs;
  const parsedLimit = Number(limits.weeklyWords);
  const weeklyWords =
    limits.weeklyWords === '' || !Number.isFinite(parsedLimit) || parsedLimit <= 0
      ? null
      : Math.floor(parsedLimit);
  const temperature = llm.temperature === '' ? NaN : Number(llm.temperature);
  const maxTokens = llm.maxTokens === '' ? NaN : Number(llm.maxTokens);
  const keepAlive = llm.keepAlive.trim();
  return {
    ...rest,
    formatting: { ...formatting, timeoutMs },
    limits: { ...limits, weeklyWords },
    llm: {
      ...llm,
      temperature: Number.isFinite(temperature)
        ? Math.min(2, Math.max(0, temperature))
        : DEFAULT_SETTINGS.llm.temperature,
      maxTokens: Number.isFinite(maxTokens)
        ? Math.min(200_000, Math.max(1, Math.trunc(maxTokens)))
        : DEFAULT_SETTINGS.llm.maxTokens,
      keepAlive: KEEP_ALIVE_PATTERN.test(keepAlive.replace(/\s+/g, ''))
        ? keepAlive.replace(/\s+/g, '')
        : DEFAULT_SETTINGS.llm.keepAlive,
    },
  };
}

/** Sentinel for "this leaf is identical to the base" (null is a real value). */
const UNCHANGED = Symbol('unchanged');

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The leaves of `draft` that differ from `base` — i.e. the edits the user made.
 *
 * Returns {@link UNCHANGED} when the two are identical. Nested objects are
 * compared leaf by leaf so a partial section can be sent without carrying the
 * untouched sub-keys along.
 */
function valuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!valuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!Object.prototype.hasOwnProperty.call(b, k) || !valuesEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

function changedLeaves(draft: unknown, base: unknown): unknown {
  if (isPlainObject(draft) && isPlainObject(base)) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(draft)) {
      const changed = changedLeaves(value, base[key]);
      if (changed !== UNCHANGED) out[key] = changed;
    }
    return Object.keys(out).length ? out : UNCHANGED;
  }
  return valuesEqual(draft, base) ? UNCHANGED : draft;
}

/** Speech-to-text model store + whisper.cpp runtime manager (Settings → System). */
const ModelManagerCard = memo(function ModelManagerCard({
  local,
  languageSetting,
  edit,
}: {
  local: Settings['asr']['localWhisperCpp'];
  languageSetting: Settings['asr']['language'];
  edit: (mutate: (current: SettingsDraft) => SettingsDraft) => void;
}) {
  const toast = useToast();
  const [models, setModels] = useState<DownloadedModel[]>([]);
  const [runtime, setRuntime] = useState<RuntimeStatus | null>(null);
  const [progress, setProgress] = useState<Record<string, ModelProgress>>({});
  const [error, setError] = useState<string | null>(null);
  const binaryPathLabel = useTString('settings.runtime.binaryPath', 'Server binary');
  const modelPathLabel = useTString('settings.runtime.modelPath', 'Model file');
  const activeModelLabel = useTString('settings.runtime.activeModel', 'In use');

  const refresh = () => {
    void window.whispergod.listModels().then(setModels).catch(() => undefined);
    void window.whispergod.getRuntimeStatus().then(setRuntime).catch(() => undefined);
  };
  useEffect(refresh, []);
  useEffect(
    () =>
      window.whispergod.onModelProgress((p) => {
        // A cancelled download is not an error and does not linger in the list.
        if (p.phase === 'cancelled') {
          setProgress((prev) => {
            const next = { ...prev };
            delete next[p.id];
            return next;
          });
          return;
        }
        setProgress((prev) => ({ ...prev, [p.id]: p }));
        if (p.phase === 'error') setError(p.message ?? 'Download failed');
        if (p.phase === 'done' || p.phase === 'runtime-done') refresh();
      }),
    [],
  );

  const byId = new Map(models.map((m) => [m.id, m]));
  const setLocal = (patch: Partial<Settings['asr']['localWhisperCpp']>): void =>
    edit((d) => ({ ...d, asr: { ...d.asr, localWhisperCpp: { ...d.asr.localWhisperCpp, ...patch } } }));
  // The model in use can only transcribe English. When the user asked for
  // another language, the dictation would come back empty - so say so.
  const language = resolveEffectiveLanguage(languageSetting, null);
  const languageLabel = DICTATION_LANGUAGES.find((l) => l.code === language)?.label ?? language;
  const englishOnlyModel = language !== 'en' && !isMultilingualModel(local.modelPath);
  const pct = (p?: ModelProgress): number =>
    p && p.totalBytes && p.totalBytes > 0 ? Math.min(100, Math.round(((p.receivedBytes ?? 0) / p.totalBytes) * 100)) : 0;

  const download = async (id: string): Promise<void> => {
    setError(null);
    try {
      const m = await window.whispergod.downloadModel(id);
      setLocal({ modelPath: m.path });
      refresh();
    } catch (err) {
      // A cancelled download is the user's own doing, not a failure: the
      // progress entry already says so.
      if (progress[id]?.phase === 'cancelled') {
        setProgress((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
        return;
      }
      setError((err as Error).message);
    }
  };
  const remove = async (id: string): Promise<void> => {
    try {
      await window.whispergod.removeModel(id);
      if (byId.get(id)?.path === local.modelPath) setLocal({ modelPath: '' });
      refresh();
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const installRuntime = async (variant: 'cpu' | 'cuda', force = false): Promise<void> => {
    setError(null);
    try {
      const path = await window.whispergod.installRuntime(variant, force);
      setLocal({ binaryPath: path });
      toast.push({ kind: 'success', title: variant === 'cuda' ? 'whisper.cpp (GPU) installed' : 'whisper.cpp installed' });
      refresh();
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const browseModel = async (): Promise<void> => {
    try {
      const p = await window.whispergod.pickModelFile('gguf');
      if (p) setLocal({ modelPath: p });
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const browseBinary = async (): Promise<void> => {
    const p = await window.whispergod.pickModelFile('binary');
    if (p) setLocal({ binaryPath: p });
  };

  const runtimeProgress = progress['runtime'];
  const installingRuntime = runtimeProgress?.phase === 'installing-runtime' || runtimeProgress?.phase === 'extracting';
  /**
   * Which build the runtime is.
   *
   * The managed runtime keeps each build in its own directory, so the card can
   * say what it is. A binary the user pointed at themselves is 'custom': the
   * app does not guess whether it is a GPU build from its path.
   */
  const variant: 'cpu' | 'cuda' | 'custom' = runtime?.installed ? runtime.variant : 'custom';
  const usingGpu = variant === 'cuda';
  const gpu = runtime?.gpu;
  const recId = recommendedModelId();
  /** What the Models card says about where the transcription runs. */
  const runtimeNote = !runtime?.installed
    ? 'Transcription runs on your CPU. Smaller models are dramatically faster; a large model can take many seconds. Install the GPU runtime if you have an NVIDIA GPU.'
    : variant === 'cuda'
      ? 'GPU runtime active — even large models transcribe in well under a second.'
      : variant === 'cpu'
        ? 'Transcription runs on your CPU. Smaller models are dramatically faster; a large model can take many seconds. Install the GPU runtime if you have an NVIDIA GPU.'
        : 'Transcription runs on the whisper.cpp server you pointed at. The app cannot tell whether it is a CPU or a GPU build.';

  return (
    <>
      {error ? <div className="page-error">{error}</div> : null}

      <div className="card" style={{ marginTop: 0 }}>
        <div className="card-head">
          <div style={{ minWidth: 0 }}>
            <div className="k">
              whisper.cpp runtime{' '}
              {runtime?.installed && variant !== 'custom' ? (
                <span className={`badge${usingGpu ? ' ok' : ''}`}>{usingGpu ? 'GPU' : 'CPU'}</span>
              ) : null}
              {runtime?.installed && variant === 'custom' ? <span className="badge">custom build</span> : null}
            </div>
            <div className="d" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {runtime?.installed
                ? `Installed (${runtime.source}) · ${runtime.path}`
                : 'Not installed. Download the local server to run models on this device.'}
            </div>
            {gpu?.nvidia ? (
              <div className="d">
                GPU detected: {gpu.name}. The GPU runtime is roughly 10-85× faster.
              </div>
            ) : null}
          </div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            {gpu?.nvidia ? (
              <button className="btn" disabled={installingRuntime} onClick={() => void installRuntime('cuda', usingGpu)}>
                {installingRuntime ? 'Installing…' : usingGpu ? 'Reinstall GPU runtime' : 'Install GPU runtime'}
              </button>
            ) : null}
            <button
              className="btn ghost"
              disabled={installingRuntime}
              onClick={() => void installRuntime('cpu', runtime?.installed && !usingGpu)}
            >
              {installingRuntime ? 'Installing…' : runtime?.installed && !usingGpu ? 'Reinstall CPU' : 'Install CPU'}
            </button>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', marginTop: 10 }}>
          <label className="field" style={{ marginBottom: 0, flex: 1, minWidth: 0 }}>
            <span>{binaryPathLabel}</span>
            <input
              type="text"
              value={local.binaryPath}
              placeholder="Path to whisper-server"
              onChange={(e) => setLocal({ binaryPath: e.target.value })}
              data-testid="setting-runtime-binary-path"
            />
          </label>
          <button className="btn ghost" onClick={() => void browseBinary()} data-testid="setting-runtime-binary-browse">
            Browse…
          </button>
        </div>
        {installingRuntime ? (
          <div className="model-bar">
            <span style={{ width: `${pct(runtimeProgress)}%` }} />
          </div>
        ) : null}
      </div>

      <div className="card">
        <div className="card-head">
          <h3 style={{ margin: 0 }}>Models</h3>
        </div>
        <div className="sub">{runtimeNote}</div>
        <div className="sub" data-testid="model-engine-hint">
          Looking for Parakeet TDT 0.6B v3 or Qwen3-ASR 0.6B? They are engines of their own — choose them in{' '}
          <strong>Engine</strong> above.
        </div>
        {local.modelPath ? (
          <div
            style={{
              color: 'var(--fg-muted)',
              fontSize: 12,
              marginBottom: 8,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
            title={local.modelPath}
            data-testid="model-active-path"
          >
            {activeModelLabel}: {local.modelPath}
          </div>
        ) : null}
        {englishOnlyModel ? (
          // The model in use can only transcribe English, and the user asked
          // for another language: say so, and offer the way out.
          <div className="page-error" data-testid="model-language-warning">
            <div>
              The model in use only transcribes English, but the dictation language is {languageLabel}. A
              Spanish meeting would come back empty.
            </div>
            <div className="row" style={{ gap: 8, marginTop: 8 }}>
              <button className="btn" onClick={() => void download('large-v3-turbo')} data-testid="model-use-multilingual">
                Use Whisper Large v3 Turbo
              </button>
            </div>
          </div>
        ) : null}
        {ASR_MODELS.map((m) => {
          const onDisk = byId.get(m.id);
          const p = progress[m.id];
          const active = Boolean(onDisk && onDisk.path === local.modelPath);
          const downloading = p?.phase === 'downloading';
          return (
            <div className="model-row" key={m.id} data-testid={`model-${m.id}`}>
              <div className="model-row__main">
                <div className="k">
                  {m.name}{' '}
                  {m.id === recId ? <span className="badge new">recommended</span> : null}
                  {m.multilingual ? <span className="badge info">multilingual</span> : <span className="badge">English</span>}
                  {active ? <span className="badge ok">active</span> : null}
                </div>
                <div className="d">
                  {formatModelSize(m.sizeMb)} · {m.params} · speed {m.speed}/5 · quality {m.quality}/5
                </div>
                {downloading ? (
                  <div className="model-bar">
                    <span style={{ width: `${pct(p)}%` }} />
                  </div>
                ) : null}
              </div>
              <div className="model-row__actions">
                {downloading ? (
                  <>
                    <span className="d">{pct(p)}%</span>
                    <button className="btn ghost" onClick={() => void window.whispergod.cancelModelDownload(m.id)}>
                      Cancel
                    </button>
                  </>
                ) : onDisk ? (
                  <>
                    {!active ? (
                      <button className="btn ghost" onClick={() => setLocal({ modelPath: onDisk.path })}>
                        Use
                      </button>
                    ) : null}
                    <button className="btn danger" onClick={() => void remove(m.id)}>
                      Delete
                    </button>
                  </>
                ) : (
                  <button className="btn" onClick={() => void download(m.id)}>
                    Download
                  </button>
                )}
              </div>
            </div>
          );
        })}
        <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', marginTop: 8 }}>
          <label className="field" style={{ marginBottom: 0, flex: 1, minWidth: 0 }}>
            <span>{modelPathLabel}</span>
            <input
              type="text"
              value={local.modelPath}
              placeholder="Path to a whisper.cpp model (.bin or .gguf)"
              onChange={(e) => setLocal({ modelPath: e.target.value })}
              data-testid="setting-runtime-model-path"
            />
          </label>
          <button className="btn ghost" onClick={() => void browseModel()} data-testid="setting-runtime-model-browse">
            Browse…
          </button>
        </div>
      </div>

      <div className="grid-2">
        <label className="field">
          <span>Server port</span>
          <input type="number" value={local.port} onChange={(e) => setLocal({ port: Number(e.target.value) || 8178 })} />
        </label>
          <label className="field">
            <span>Threads (0 = auto)</span>
            <input
              type="number"
              min={0}
              value={local.threads}
              onChange={(e) => {
                const n = Number(e.target.value);
                setLocal({ threads: Number.isFinite(n) && n >= 0 ? n : 0 });
              }}
            />
          </label>
      </div>
      <label className="field">
        <span>Extra server args (space-separated)</span>
        <input
          type="text"
          value={local.extraArgs.join(' ')}
          onChange={(e) => setLocal({ extraArgs: e.target.value.split(/\s+/).filter(Boolean) })}
          placeholder="--no-timestamps"
        />
      </label>
    </>
  );
});

/**
 * The speech.cpp models + runtime manager (Settings → System).
 *
 * speech.cpp runs the Parakeet and Qwen3-ASR GGUF models, which whisper.cpp
 * cannot load: the two engines sit side by side and the provider above picks
 * which one dictation uses. One server loads one recognition model at a time.
 */
const SpeechCppModelCard = memo(function SpeechCppModelCard({
  local,
  languageSetting,
  edit,
}: {
  local: Settings['asr']['localSpeechCpp'];
  languageSetting: Settings['asr']['language'];
  edit: (mutate: (current: SettingsDraft) => SettingsDraft) => void;
}) {
  const toast = useToast();
  const [models, setModels] = useState<DownloadedModel[]>([]);
  const [runtime, setRuntime] = useState<SpeechRuntimeStatus | null>(null);
  const [progress, setProgress] = useState<Record<string, ModelProgress>>({});
  const [error, setError] = useState<string | null>(null);

  const refresh = (): void => {
    void window.whispergod.listModels().then(setModels).catch(() => undefined);
    void window.whispergod.getSpeechRuntimeStatus().then(setRuntime).catch(() => undefined);
  };
  useEffect(refresh, []);
  useEffect(
    () =>
      window.whispergod.onModelProgress((p) => {
        // Only the speech.cpp runtime and the speech models belong to this card.
        if (p.id !== 'speech-runtime' && !SPEECH_CPP_MODELS.some((m) => m.id === p.id)) return;
        if (p.phase === 'cancelled') {
          setProgress((prev) => {
            const next = { ...prev };
            delete next[p.id];
            return next;
          });
          return;
        }
        setProgress((prev) => ({ ...prev, [p.id]: p }));
        if (p.phase === 'error') setError(p.message ?? 'Download failed');
        if (p.phase === 'done' || p.phase === 'runtime-done') refresh();
      }),
    [],
  );

  const setLocal = (patch: Partial<Settings['asr']['localSpeechCpp']>): void =>
    edit((d) => ({ ...d, asr: { ...d.asr, localSpeechCpp: { ...d.asr.localSpeechCpp, ...patch } } }));
  const byId = new Map(models.map((m) => [m.id, m]));
  const pct = (p?: ModelProgress): number =>
    p && p.totalBytes && p.totalBytes > 0 ? Math.min(100, Math.round(((p.receivedBytes ?? 0) / p.totalBytes) * 100)) : 0;

  const download = async (id: string): Promise<void> => {
    setError(null);
    try {
      const m = await window.whispergod.downloadModel(id);
      setLocal({ modelPath: m.path });
      refresh();
    } catch (err) {
      if (progress[id]?.phase === 'cancelled') {
        setProgress((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
        return;
      }
      setError((err as Error).message);
    }
  };
  const remove = async (id: string): Promise<void> => {
    try {
      await window.whispergod.removeModel(id);
      if (byId.get(id)?.path === local.modelPath) setLocal({ modelPath: '' });
      refresh();
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const installRuntime = async (): Promise<void> => {
    setError(null);
    try {
      const path = await window.whispergod.installSpeechRuntime();
      setLocal({ binaryPath: path });
      toast.push({ kind: 'success', title: 'speech.cpp installed' });
      refresh();
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const browseModel = async (): Promise<void> => {
    try {
      const p = await window.whispergod.pickModelFile('gguf', 'speech-cpp');
      if (p) setLocal({ modelPath: p });
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const browseBinary = async (): Promise<void> => {
    try {
      const p = await window.whispergod.pickModelFile('binary', 'speech-cpp');
      if (p) setLocal({ binaryPath: p });
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const runtimeProgress = progress['speech-runtime'];
  const installingRuntime = runtimeProgress?.phase === 'installing-runtime' || runtimeProgress?.phase === 'extracting';
  const language = resolveEffectiveLanguage(languageSetting, null);

  return (
    <>
      {error ? <div className="page-error">{error}</div> : null}

      <div className="card" style={{ marginTop: 0 }}>
        <div className="card-head">
          <div style={{ minWidth: 0 }}>
            <div className="k">
              speech.cpp runtime{' '}
              {runtime?.installed ? <span className="badge ok">Vulkan</span> : null}
              {runtime?.installed && runtime.source === 'configured' ? <span className="badge">custom build</span> : null}
            </div>
            <div className="d" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {runtime?.installed
                ? `Installed (${runtime.source}) · ${runtime.path}`
                : 'Not installed. Download the local server to run Parakeet and Qwen3-ASR on this device.'}
            </div>
            <div className="d">
              On Windows speech.cpp renders through Vulkan, which current GPU drivers install. Without it the
              server cannot start.
            </div>
          </div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button className="btn" disabled={installingRuntime} onClick={() => void installRuntime()} data-testid="speech-runtime-install">
              {installingRuntime ? 'Installing…' : runtime?.installed ? 'Reinstall speech.cpp' : 'Install speech.cpp'}
            </button>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', marginTop: 10 }}>
          <label className="field" style={{ marginBottom: 0, flex: 1, minWidth: 0 }}>
            <span>Server binary</span>
            <input
              type="text"
              value={local.binaryPath}
              placeholder="Path to the speech executable"
              onChange={(e) => setLocal({ binaryPath: e.target.value })}
              data-testid="speech-binary-path"
            />
          </label>
          <button className="btn ghost" onClick={() => void browseBinary()} data-testid="speech-binary-browse">
            Browse…
          </button>
        </div>
        {installingRuntime ? (
          <div className="model-bar">
            <span style={{ width: `${pct(runtimeProgress)}%` }} />
          </div>
        ) : null}
      </div>

      <div className="card">
        <div className="card-head">
          <h3 style={{ margin: 0 }}>Parakeet and Qwen3-ASR models</h3>
        </div>
        <div className="sub">
          Both models are multilingual and run entirely on this device. speech.cpp keeps one recognition model
          loaded per server, so the model marked active is the one dictation uses.
        </div>
        {local.modelPath ? (
          <div
            style={{
              color: 'var(--fg-muted)',
              fontSize: 12,
              marginBottom: 8,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
            title={local.modelPath}
            data-testid="speech-model-active-path"
          >
            In use: {local.modelPath}
          </div>
        ) : null}
        {SPEECH_CPP_MODELS.map((m) => {
          const onDisk = byId.get(m.id);
          const p = progress[m.id];
          const active = Boolean(onDisk && onDisk.path === local.modelPath);
          const downloading = p?.phase === 'downloading';
          return (
            <div className="model-row" key={m.id} data-testid={`speech-model-${m.id}`}>
              <div className="model-row__main">
                <div className="k">
                  {m.name}{' '}
                  {m.recommended ? <span className="badge new">recommended</span> : null}
                  <span className="badge info">multilingual</span>
                  {active ? <span className="badge ok">active</span> : null}
                </div>
                <div className="d">
                  {formatModelSize(m.sizeMb)} · {m.params} · {m.quant ?? 'GGUF'} · speed {m.speed}/5 · quality{' '}
                  {m.quality}/5
                </div>
                <div className="d">
                  {m.id === 'parakeet-tdt-0.6b-v3'
                    ? '25 European languages, with punctuation and capitals. No custom-vocabulary bias.'
                    : '30 languages, including Spanish, English, Portuguese, Chinese and Japanese. Takes a prompt of names and terms.'}
                </div>
                {downloading ? (
                  <div className="model-bar">
                    <span style={{ width: `${pct(p)}%` }} />
                  </div>
                ) : null}
              </div>
              <div className="model-row__actions">
                {downloading ? (
                  <>
                    <span className="d">{pct(p)}%</span>
                    <button className="btn ghost" onClick={() => void window.whispergod.cancelModelDownload(m.id)}>
                      Cancel
                    </button>
                  </>
                ) : onDisk ? (
                  <>
                    {!active ? (
                      <button className="btn ghost" onClick={() => setLocal({ modelPath: onDisk.path })}>
                        Use
                      </button>
                    ) : null}
                    <button className="btn danger" onClick={() => void remove(m.id)}>
                      Delete
                    </button>
                  </>
                ) : (
                  <button className="btn" onClick={() => void download(m.id)}>
                    Download
                  </button>
                )}
              </div>
            </div>
          );
        })}
        <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', marginTop: 8 }}>
          <label className="field" style={{ marginBottom: 0, flex: 1, minWidth: 0 }}>
            <span>Model file</span>
            <input
              type="text"
              value={local.modelPath}
              placeholder="Path to a speech.cpp model (.gguf)"
              onChange={(e) => setLocal({ modelPath: e.target.value })}
              data-testid="speech-model-path"
            />
          </label>
          <button className="btn ghost" onClick={() => void browseModel()} data-testid="speech-model-browse">
            Browse…
          </button>
        </div>
      </div>

      <div className="grid-2">
        <label className="field">
          <span>Server port</span>
          <input
            type="number"
            value={local.port}
            onChange={(e) => setLocal({ port: Number(e.target.value) || 8179 })}
            data-testid="speech-port"
          />
        </label>
        <label className="field">
          <span>Threads (0 = auto)</span>
          <input
            type="number"
            min={0}
            value={local.threads}
            onChange={(e) => {
              const n = Number(e.target.value);
              setLocal({ threads: Number.isFinite(n) && n >= 0 ? n : 0 });
            }}
          />
        </label>
      </div>
      <label className="field">
        <span>Extra server args (space-separated)</span>
        <input
          type="text"
          value={local.extraArgs.join(' ')}
          onChange={(e) => setLocal({ extraArgs: e.target.value.split(/\s+/).filter(Boolean) })}
          placeholder="--device cpu"
        />
      </label>
      <div className="sub" style={{ marginTop: 0 }}>
        Dictation language: {DICTATION_LANGUAGES.find((l) => l.code === language)?.label ?? language}. Both models
        detect the language themselves; a language they do not list is refused by the server.
      </div>
    </>
  );
});

/**
 * Local neural cleanup tagger manager (Settings → System).
 *
 * Manages download/removal of `yapp-tidy` (quantized ModernBERT ONNX) used by
 * Fast Local dictation cleanup inside WhisperGodHelper on Windows.
 */
const CleanupModelCard = memo(function CleanupModelCard({
  taggerEnabled,
  helperAvailable,
  edit,
}: {
  taggerEnabled: boolean;
  helperAvailable: boolean;
  edit: (mutate: (current: SettingsDraft) => SettingsDraft) => void;
}) {
  const toast = useToast();
  const [downloaded, setDownloaded] = useState<Map<string, DownloadedModel>>(() => new Map());
  const [progress, setProgress] = useState<Record<string, ModelProgress>>({});
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    void window.whispergod
      .listModels()
      .then((rows) => setDownloaded(new Map(rows.map((r) => [r.id, r]))))
      .catch(() => undefined);
  }, []);

  useEffect(refresh, [refresh]);
  useEffect(
    () =>
      window.whispergod.onModelProgress((p) => {
        setProgress((prev) => ({ ...prev, [p.id]: p }));
        if (p.phase === 'error') setError(p.message ?? 'Download failed');
        if (p.phase === 'done' || p.phase === 'cancelled') refresh();
      }),
    [refresh],
  );

  const download = async (id: string) => {
    setError(null);
    try {
      await window.whispergod.downloadModel(id);
      refresh();
      toast.push({ kind: 'success', title: 'Cleanup model installed' });
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const remove = async (id: string) => {
    setError(null);
    try {
      await window.whispergod.removeModel(id);
      refresh();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const pct = (p?: ModelProgress): number =>
    p && p.totalBytes && p.totalBytes > 0 ? Math.min(100, Math.round(((p.receivedBytes ?? 0) / p.totalBytes) * 100)) : 0;

  return (
    <div style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
      <div className="row" style={{ marginBottom: 6 }}>
        <div>
          <div className="k">Local English neural tagger (Yapp Tidy)</div>
          <div className="d">
            Strips fillers, stutters, and self-corrections (“Tuesday, no wait, Thursday”) in ~30 ms without Ollama or LLM hallucination.
            Spanish uses fast local rules &amp; ITN alongside this.
          </div>
        </div>
        <label className="toggle">
          <input
            type="checkbox"
            checked={taggerEnabled}
            data-testid="setting-tagger-enabled"
            onChange={(e) => edit((d) => ({ ...d, formatting: { ...d.formatting, taggerEnabled: e.target.checked } }))}
          />
        </label>
      </div>
      {!helperAvailable ? (
        <div className="sub" style={{ marginBottom: 8 }}>
          The neural tagger requires the native Windows helper; deterministic EN/ES cleanup and ITN still run locally.
        </div>
      ) : null}
      {error ? <div className="page-error">{error}</div> : null}
      {CLEANUP_MODELS.map((m) => {
        const installed = downloaded.get(m.id);
        const p = progress[m.id];
        const busy = p?.phase === 'downloading';
        return (
          <div className="row" key={m.id}>
            <div>
              <div className="k">
                {m.name}{' '}
                {installed ? <span className="badge ok">downloaded</span> : null}
              </div>
              <div className="d">
                {formatModelSize(m.sizeMb)} &middot; {m.params} &middot; {m.languages.join(', ').toUpperCase()}
                {busy ? ` · Downloading ${pct(p)}%` : ''}
              </div>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              {busy ? (
                <button className="btn ghost" onClick={() => void window.whispergod.cancelModelDownload(m.id)}>
                  Cancel
                </button>
              ) : installed ? (
                <button className="btn ghost" data-testid={`remove-cleanup-${m.id}`} onClick={() => void remove(m.id)}>
                  Remove
                </button>
              ) : (
                <button className="btn" data-testid={`download-cleanup-${m.id}`} onClick={() => void download(m.id)}>
                  Download ({formatModelSize(m.sizeMb)})
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
});

/**
 * Settings → Calendar: a read-only `.ics` subscription.
 *
 * whispergod is local-first (see `docs/DECISIONS.md`), so there is no account
 * and no OAuth: a calendar is a feed the user points at, and the feed is read
 * on this device.
 */
const CalendarSettingsCard = memo(function CalendarSettingsCard({
  calendar,
  edit,
}: {
  calendar: Settings['calendar'];
  edit: (mutate: (current: SettingsDraft) => SettingsDraft) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ events: number; error?: string } | null>(null);

  const setCalendar = (patch: Partial<Settings['calendar']>): void =>
    edit((d) => ({ ...d, calendar: { ...d.calendar, ...patch } }));

  const refresh = async (): Promise<void> => {
    setBusy(true);
    try {
      // Read the feed the user is editing now, not the one that may still be
      // waiting for the settings debounce to save it.
      setResult(
        await window.whispergod.refreshCalendar({
          enabled: calendar.enabled,
          url: calendar.url,
          filePath: calendar.filePath,
        }),
      );
    } catch (err) {
      setResult({ events: 0, error: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" id="s-calendar">
      <h3 style={{ marginTop: 0 }}>Calendar</h3>
      <div className="sub" style={{ marginTop: 0 }}>
        No account and no OAuth: a calendar is an <code>.ics</code> feed you point at — a URL or a local
        file. A private feed URL contains a secret, and it is stored on this device with your other settings.
      </div>
      <div className="row">
        <span>Read a calendar feed</span>
        <label className="toggle">
          <input
            type="checkbox"
            checked={calendar.enabled}
            data-testid="setting-calendar-enabled"
            onChange={(e) => setCalendar({ enabled: e.target.checked })}
          />
        </label>
      </div>
      <div className="grid-2">
        <label className="field">
          <span>Feed URL</span>
          <input
            type="text"
            value={calendar.url}
            placeholder="https://example.com/calendar.ics"
            onChange={(e) => setCalendar({ url: e.target.value })}
          />
        </label>
        <label className="field">
          <span>Local file</span>
          <input
            type="text"
            value={calendar.filePath}
            placeholder="C:\\Users\\me\\calendar.ics"
            onChange={(e) => setCalendar({ filePath: e.target.value })}
          />
        </label>
        <label className="field">
          <span>Pre-read lead time (minutes)</span>
          <input
            type="number"
            min={0}
            value={calendar.prereadMinutes}
            onChange={(e) => {
              const n = Number(e.target.value);
              setCalendar({ prereadMinutes: Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0 });
            }}
          />
        </label>
        <label className="field">
          <span>Refresh every (minutes)</span>
          <input
            type="number"
            min={1}
            value={calendar.refreshMinutes}
            onChange={(e) => {
              const n = Number(e.target.value);
              setCalendar({ refreshMinutes: Number.isFinite(n) && n > 0 ? Math.floor(n) : 1 });
            }}
          />
        </label>
      </div>
      <div className="row" style={{ gap: 8 }}>
        <span className="d">
          {calendar.enabled
            ? 'The URL is used when it is set; the local file is the fallback.'
            : 'Turn the calendar on to read the feed.'}
        </span>
        <button
          className="btn"
          disabled={busy || !calendar.enabled}
          data-testid="setting-calendar-refresh"
          onClick={() => void refresh()}
        >
          {busy ? 'Reading…' : 'Refresh now'}
        </button>
      </div>
      {result?.error ? <div className="page-error">{result.error}</div> : null}
      {result && !result.error ? (
        <div className="sub" style={{ marginBottom: 0 }}>
          Read {result.events} event{result.events === 1 ? '' : 's'} from the feed.
        </div>
      ) : null}
    </div>
  );
});

/** Settings → Shortcuts actions, in display order. */
const SHORTCUT_ACTIONS: ReadonlyArray<{ key: keyof Settings['shortcuts']; label: string; hint?: string }> = [
  { key: 'standby', label: 'Standby', hint: 'Pauses every dictation trigger. This shortcut always works, so you can get back out.' },
  { key: 'pushToTalk', label: 'Hold to dictate', hint: 'Requires the native helper; otherwise this acts as a toggle.' },
  { key: 'toggle', label: 'Toggle dictation' },
  { key: 'command', label: 'Command mode' },
  { key: 'cancel', label: 'Cancel dictation' },
  { key: 'meeting', label: 'Start/stop Notetaker' },
  { key: 'undo', label: 'Undo last paste' },
  { key: 'pasteLast', label: 'Paste last dictation' },
  { key: 'copyLast', label: 'Copy last dictation' },
];

/** The name of a shortcut action, for the conflict message. */
function shortcutActionLabel(action: string): string {
  return SHORTCUT_ACTIONS.find((a) => a.key === action)?.label ?? action;
}

const KEY_NAMES: Record<string, string> = {
  Space: 'Space',
  CapsLock: 'CapsLock',
  Escape: 'Escape',
  Enter: 'Enter',
  NumpadEnter: 'Enter',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Insert: 'Insert',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backquote: '`',
};

/** The single non-modifier key of a keyboard event as an Electron token, or null. */
function acceleratorKeyFromEvent(e: KeyboardEvent): string | null {
  const code = e.code;
  if (KEY_NAMES[code]) return KEY_NAMES[code];
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  return null;
}

/** Compose an Electron accelerator from a key event, or null when incomplete. */
function acceleratorFromEvent(e: KeyboardEvent): string | null {
  const key = acceleratorKeyFromEvent(e);
  if (!key) return null;
  const mods: string[] = [];
  if (e.ctrlKey || e.metaKey) mods.push('CommandOrControl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  return [...mods, key].join('+');
}

function prettyAcceleratorPart(part: string): string {
  const mac = window.whispergod.platform === 'darwin';
  switch (part.toLowerCase()) {
    case 'commandorcontrol':
    case 'cmdorctrl':
    case 'control':
    case 'ctrl':
      return mac ? '⌘' : 'Ctrl';
    case 'command':
    case 'cmd':
    case 'super':
    case 'meta':
      return mac ? '⌘' : 'Win';
    case 'alt':
    case 'option':
      return mac ? '⌥' : 'Alt';
    case 'shift':
      return mac ? '⇧' : 'Shift';
    case 'capslock':
      return 'Caps Lock';
    default:
      return part;
  }
}

/** The accelerator as one readable string ("Ctrl+Shift+M"). */
function prettyAccelerator(accelerator: string): string {
  return accelerator
    .split('+')
    .filter(Boolean)
    .map((part) => prettyAcceleratorPart(part))
    .join('+');
}

function ShortcutKeys({ accelerator }: { accelerator: string }) {  return (
    <>
      {accelerator
        .split('+')
        .filter(Boolean)
        .map((part, i) => (
          <Keycap key={`${part}-${i}`}>{prettyAcceleratorPart(part)}</Keycap>
        ))}
    </>
  );
}

/** Click-to-record shortcut field: press a combo to set, Backspace clears, Esc cancels. */
function ShortcutInput({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  const [recording, setRecording] = useState(false);

  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent): void => {
      e.preventDefault();
      e.stopPropagation();
      const bare = !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
      if (e.key === 'Escape' && bare) {
        setRecording(false);
        return;
      }
      if ((e.key === 'Backspace' || e.key === 'Delete') && bare) {
        onChange('');
        setRecording(false);
        return;
      }
      const accelerator = acceleratorFromEvent(e);
      if (!accelerator) return;
      if (!isSafeAccelerator(accelerator)) return;
      onChange(accelerator);
      setRecording(false);
    };
    // Capture phase so the combo is not swallowed by other handlers.
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [recording, onChange]);

  useEffect(() => {
    if (!recording) return;
    const stop = (): void => setRecording(false);
    window.addEventListener('blur', stop);
    return () => window.removeEventListener('blur', stop);
  }, [recording]);

  return (
    <button
      type="button"
      className={`shortcut-input${recording ? ' recording' : ''}`}
      data-testid="shortcut-input"
      aria-label={recording ? 'Recording shortcut, press keys' : 'Set shortcut'}
      onClick={() => setRecording((r) => !r)}
      onBlur={() => setRecording(false)}
    >
      {recording ? (
        <span className="d">Press keys…</span>
      ) : value ? (
        <ShortcutKeys accelerator={value} />
      ) : (
        <span className="d">Click to set</span>
      )}
    </button>
  );
}

/**
 * The microphones the system offers.
 *
 * The dictation used to be locked to the system default: the setting had no
 * control at all, and the status bar's "Microphone…" entry only opened the hub.
 */
const MicrophonePicker = memo(function MicrophonePicker({
  value,
  onChange,
}: {
  value: string;
  onChange: (id: string) => void;
}) {
  const [devices, setDevices] = useState<Array<{ id: string; label: string }>>([]);

  useEffect(() => {
    let cancelled = false;
    const read = (): void => {
      void navigator.mediaDevices
        .enumerateDevices()
        .then((list) => {
          if (cancelled) return;
          const mics = list
            .filter((d) => d.kind === 'audioinput')
            .map((d) => ({ id: d.deviceId, label: d.label.trim() || 'Microphone' }));
          setDevices(mics);
        })
        .catch(() => undefined);
    };
    read();
    // The device list changes when a headset is plugged in, and the labels
    // only appear once the microphone has been used.
    navigator.mediaDevices.addEventListener?.('devicechange', read);
    return () => {
      cancelled = true;
      navigator.mediaDevices.removeEventListener?.('devicechange', read);
    };
  }, []);

  return (
    <label className="field">
      <span>Microphone</span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        data-testid="setting-microphone"
      >
        <option value="auto">System default</option>
        {devices.map((d) => (
          <option key={d.id} value={d.id}>
            {d.label}
          </option>
        ))}
      </select>
    </label>
  );
});

function SettingsSections({ onClose }: { onClose?: () => void }) {
  const toast = useToast();
  const [draft, setDraft] = useState<SettingsDraft | null>(null);
  const [saved, setSaved] = useState(false);
  /** True while the "unload models" request is in flight (the button stays disabled). */
  const [unloadingModels, setUnloadingModels] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [blockAppsText, setBlockAppsText] = useState('');
  /**
   * Whether the native helper is running. Some settings only do something when
   * it is, so the section has to say so instead of promising.
   */
  const [helperStatus, setHelperStatus] = useState<HelperStatusInfo | null>(null);
  const [excludeAppsText, setExcludeAppsText] = useState('');
  /** What this build can do here: the platform and the native helper. */
  const [capabilities, setCapabilities] = useState<AppCapabilities | null>(null);
  /** The microphones this machine has; their names need the microphone permission. */
  const [mics, setMics] = useState<Array<{ id: string; label: string }>>([]);
  const wordsThisWeek = useWordsThisWeek();
  const draftRef = useRef<SettingsDraft | null>(null);
  const persistedRef = useRef<Settings | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    void window.whispergod
      .helperStatus()
      .then(setHelperStatus)
      .catch(() => setHelperStatus(null));
  }, []);

  /**
   * Persist only the top-level sections that actually changed — and within
   * them only the leaves the user edited — so edits made concurrently through
   * other surfaces (Status bar, Styles, voice profile) are never clobbered by a
   * stale full-object save.
   */
  const save = (next: SettingsDraft): Promise<void> => {
    const full = fromDraft(next);
    const base = persistedRef.current;
    const patch: Partial<Settings> = {};
    if (!base) {
      Object.assign(patch, full);
    } else {
      for (const key of Object.keys(full) as (keyof Settings)[]) {
        const changed = changedLeaves(full[key], base[key]);
        if (changed !== UNCHANGED) {
          (patch as Record<string, unknown>)[key] = changed;
        }
      }
    }
    if (Object.keys(patch).length === 0) return Promise.resolve();
    return window.whispergod.setSettings(patch).then((savedSettings) => {
      const next = savedSettings ?? full;
      persistedRef.current = next;
      publishHubSettings(next);
    });
  };

  const flush = () => {
    if (!saveTimer.current) return;
    clearTimeout(saveTimer.current);
    saveTimer.current = null;
    const current = draftRef.current;
    if (!current) return;
    save(current)
      .then(() => setSaveError(null))
      .catch((e) => setSaveError((e as Error).message));
  };

  useEffect(() => {
    let cancelled = false;
    void window.whispergod.getSettings().then((loaded) => {
      if (cancelled) return;
      // A settings change may have arrived while this was in flight; the
      // broadcast is newer than the snapshot, so prefer it.
      const live = persistedRef.current ?? loaded;
      const next = toDraft(live);
      draftRef.current = next;
      persistedRef.current = live;
      setDraft(next);
      setBlockAppsText(live.policy.blockApps.join('\n'));
      setExcludeAppsText(live.audio.excludeApps.join('\n'));
    });
    return () => {
      flush();
      cancelled = true;
      if (savedTimer.current) clearTimeout(savedTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The microphones this machine has. The names only appear once the
  // microphone permission has been granted; without it the list is empty and
  // only the system default can be picked.
  useEffect(() => {
    if (!navigator.mediaDevices) return;
    let cancelled = false;
    const list = async (): Promise<void> => {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        if (cancelled) return;
        setMics(
          devices
            .filter((d) => d.kind === 'audioinput')
            .map((d) => ({ id: d.deviceId, label: d.label || 'Microphone' })),
        );
      } catch {
        /* enumeration is best-effort */
      }
    };
    void list();
    try {
      navigator.mediaDevices.addEventListener('devicechange', list);
      return () => {
        cancelled = true;
        navigator.mediaDevices.removeEventListener('devicechange', list);
      };
    } catch {
      return () => {
        cancelled = true;
      };
    }
  }, []);

  // What this build can do here: the Caps Lock shortcuts need the native
  // helper, which only exists on Windows.
  useEffect(() => {
    let cancelled = false;
    void window.whispergod
      .getAppCapabilities()
      .then((caps) => {
        if (!cancelled) setCapabilities(caps);
      })
      .catch(() => undefined);
    const off = window.whispergod.onHelperStatus((available) => {
      setCapabilities((prev) => (prev ? { ...prev, helperAvailable: available } : prev));
    });
    return () => {
      cancelled = true;
      off();
    };
  }, []);

  // Rebase the draft when settings change somewhere else (e.g. the status bar
  // menu switches the dictation language). Leaves the user edited keep their
  // draft value, every other leaf adopts the new persisted value — so an
  // in-modal edit never reverts an out-of-modal change to the same section.
  useEffect(
    () =>
      subscribeHubSettings((live) => {
        const base = persistedRef.current;
        const current = draftRef.current;
        if (base && current) {
          // The broadcast of our own save carries the object we just persisted:
          // rebasing it rebuilt a whole draft and re-rendered every settings
          // section for nothing. Likewise, skip the state write when the rebased
          // draft is value-equal to what is already on screen.
          if (live === base) return;
          const edited = changedLeaves(fromDraft(current), base);
          const rebased = toDraft(mergeSettings(live, edited === UNCHANGED ? {} : edited) as Settings);
          if (valuesEqual(rebased, current)) {
            persistedRef.current = live;
            return;
          }
          draftRef.current = rebased;
          setDraft(rebased);
        }
        persistedRef.current = live;
      }),
    [],
  );

  // Debounced save. It always persists the *current* draft, so a rebase that
  // landed in the meantime (a settings change made elsewhere) is not persisted
  // from a stale snapshot.
  const scheduleSave = useCallback(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      const current = draftRef.current;
      if (!current) return;
      save(current)
        .then(() => {
          setSaveError(null);
          setSaved(true);
          if (savedTimer.current) clearTimeout(savedTimer.current);
          savedTimer.current = setTimeout(() => setSaved(false), 1200);
        })
        .catch((e) => setSaveError((e as Error).message));
    }, 400);
  }, []);

  const edit = useCallback(
    (mutate: (current: SettingsDraft) => SettingsDraft) => {
      const current = draftRef.current;
      if (!current) return;
      const next = mutate(current);
      draftRef.current = next;
      setDraft(next);
      scheduleSave();
    },
    [scheduleSave],
  );
  const handleMicChange = useCallback(
    (id: string) => edit((d) => ({ ...d, micDeviceId: id })),
    [edit],
  );

  const setShortcut = (key: keyof Settings['shortcuts'], next: string): void =>
    edit((d) => ({ ...d, shortcuts: { ...d.shortcuts, [key]: next } }));

  /** Bind Caps Lock for single-key dictation; push-to-talk and toggle are mutually exclusive. */
  const useCapsLock = (mode: 'hold' | 'tap'): void =>
    edit((d) => {
      const shortcuts = { ...d.shortcuts };
      if (mode === 'hold') {
        shortcuts.pushToTalk = 'CapsLock';
        if (shortcuts.toggle.toLowerCase() === 'capslock') shortcuts.toggle = '';
      } else {
        shortcuts.toggle = 'CapsLock';
        if (shortcuts.pushToTalk.toLowerCase() === 'capslock') shortcuts.pushToTalk = '';
      }
      return { ...d, shortcuts };
    });

  const draftShortcuts = draft?.shortcuts;
  const shortcutConflicts = useMemo(
    () => (draftShortcuts ? describeShortcutConflicts({ ...DEFAULT_SETTINGS, shortcuts: draftShortcuts }) : []),
    [draftShortcuts],
  );

  if (!draft) return <Skeleton lines={6} />;
  /** The native helper owns the hotkeys when it is running. */
  const helperOwnsHotkeys = helperStatus?.available === true;

  // Caps Lock is grabbed by the native helper, so the buttons only make sense
  // where the helper exists. Offering them elsewhere would silently unbind
  // the dictation shortcut.
  const capsLockAvailable = capabilities?.platform === 'win32' && capabilities.helperAvailable === true;
  const capsLockReason = !capabilities
    ? 'Caps Lock shortcuts need the native helper (Windows only).'
    : capabilities.platform !== 'win32'
      ? 'Caps Lock shortcuts need the native helper, which ships for Windows only.'
      : 'Caps Lock shortcuts need the native helper, which is not running.';

  /**
   * The engine selector names the model each local engine runs.
   *
   * speech.cpp serves two models, so each is its own option: someone looking
   * for Parakeet should find "Parakeet TDT 0.6B v3" in the engine list, not
   * have to know that one provider happens to host two models.
   */
  const speechModelForPath = (path: string): (typeof SPEECH_CPP_MODELS)[number] | undefined => {
    const base = path.split(/[\\/]/).pop() ?? '';
    return SPEECH_CPP_MODELS.find((m) => m.file === base);
  };
  const selectedSpeechModel =
    speechModelForPath(draft.asr.localSpeechCpp.modelPath) ??
    SPEECH_CPP_MODELS.find((m) => m.recommended) ??
    SPEECH_CPP_MODELS[0]!;
  const customSpeechModel = Boolean(
    draft.asr.localSpeechCpp.modelPath && !speechModelForPath(draft.asr.localSpeechCpp.modelPath),
  );
  const engineValue =
    draft.asr.provider === 'openai-compatible'
      ? 'openai-compatible'
      : draft.asr.provider === 'local-whisper-cpp'
        ? 'local-whisper-cpp'
        : customSpeechModel
          ? 'speech-cpp:custom'
          : `speech-cpp:${selectedSpeechModel.id}`;
  const changeEngine = async (value: string): Promise<void> => {
    if (value === 'local-whisper-cpp' || value === 'openai-compatible') {
      edit((d) => ({ ...d, asr: { ...d.asr, provider: value as Settings['asr']['provider'] } }));
      return;
    }
    if (value === 'speech-cpp:custom') {
      edit((d) => ({ ...d, asr: { ...d.asr, provider: 'local-speech-cpp' } }));
      return;
    }
    const id = value.startsWith('speech-cpp:') ? value.slice('speech-cpp:'.length) : '';
    let modelPath = '';
    try {
      modelPath = id ? await window.whispergod.modelPath(id) : '';
    } catch {
      // A missing path only means the model was never downloaded: the card
      // below offers the download.
      modelPath = '';
    }
    edit((d) => ({
      ...d,
      asr: {
        ...d.asr,
        provider: 'local-speech-cpp',
        localSpeechCpp: modelPath ? { ...d.asr.localSpeechCpp, modelPath } : d.asr.localSpeechCpp,
      },
    }));
  };

  return (
    <>
      {saveError ? <div className="page-error">{saveError}</div> : null}
      <div className="sub" style={{ marginTop: 0 }}>
        Speech-to-text and the formatting model are separate. Both can run locally or in the cloud.{' '}
        {saved ? <span className="badge ok">saved</span> : null}
      </div>

      <div className="card" id="s-system">
        <h3 style={{ marginTop: 0 }}>Speech-to-text</h3>
        <label className="field">
          <span>Engine</span>
          <select
            value={engineValue}
            onChange={(e) => void changeEngine(e.target.value)}
            data-testid="setting-asr-engine"
          >
            <option value="local-whisper-cpp">Local — Whisper (whisper.cpp)</option>
            {SPEECH_CPP_MODELS.map((m) => (
              <option key={m.id} value={`speech-cpp:${m.id}`}>
                Local — {m.name} (speech.cpp)
              </option>
            ))}
            {customSpeechModel ? <option value="speech-cpp:custom">Local — speech.cpp (custom model)</option> : null}
            <option value="openai-compatible">Cloud — OpenAI-compatible (/audio/transcriptions)</option>
          </select>
        </label>
        <div className="sub" style={{ marginTop: 0, marginBottom: 12 }}>
          Whisper models run on whisper.cpp. Parakeet TDT 0.6B v3 and Qwen3-ASR 0.6B run on speech.cpp. Both
          engines are local and offline.
        </div>
        <div className="grid-2">
          <label className="field">
            <span>Dictation language</span>
            <select
              value={draft.asr.language}
              onChange={(e) => edit((d) => ({ ...d, asr: { ...d.asr, language: e.target.value } }))}
              data-testid="setting-asr-language"
            >
              {DICTATION_LANGUAGES.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label}
                </option>
              ))}
            </select>
          </label>
          <MicrophonePicker
            value={draft.micDeviceId}
            onChange={handleMicChange}
          />
        </div>

        <label className="field">
          <span>Dictation language</span>
          <select
            value={draft.asr.language}
            data-testid="setting-dictation-language"
            onChange={(e) => edit((d) => ({ ...d, asr: { ...d.asr, language: e.target.value } }))}
          >
            {DICTATION_LANGUAGES.map((l) => (
              <option key={l.code} value={l.code}>
                {l.label}
              </option>
            ))}
            {draft.asr.language && !DICTATION_LANGUAGES.some((l) => l.code === draft.asr.language) ? (
              // A language set by hand is kept rather than silently dropped.
              <option value={draft.asr.language}>{draft.asr.language}</option>
            ) : null}
          </select>
        </label>
        <div className="sub" style={{ marginTop: 0, marginBottom: 12 }}>
          The language the dictation is recognised in, and the language the Notetaker transcribes and writes in.
        </div>

        {draft.asr.provider === 'local-whisper-cpp' ? (
          <ModelManagerCard
            local={draft.asr.localWhisperCpp}
            languageSetting={draft.asr.language}
            edit={edit}
          />
        ) : draft.asr.provider === 'local-speech-cpp' ? (
          <SpeechCppModelCard
            local={draft.asr.localSpeechCpp}
            languageSetting={draft.asr.language}
            edit={edit}
          />
        ) : (
          <div className="grid-2">
            <label className="field">
              <span>Base URL</span>
              <input
                type="text"
                value={draft.asr.openai.baseUrl}
                onChange={(e) => edit((d) => ({ ...d, asr: { ...d.asr, openai: { ...d.asr.openai, baseUrl: e.target.value } } }))}
                data-testid="settings-asr-base-url"
              />
            </label>
            <label className="field">
              <span>Model</span>
              <input
                type="text"
                list="asr-cloud-models"
                value={draft.asr.openai.model}
                onChange={(e) => edit((d) => ({ ...d, asr: { ...d.asr, openai: { ...d.asr.openai, model: e.target.value } } }))}
              />
              <datalist id="asr-cloud-models">
                <option value="whisper-1" />
                <option value="gpt-4o-transcribe" />
                <option value="gpt-4o-mini-transcribe" />
              </datalist>
            </label>
            <label className="field">
              <span>API key</span>
              <input
                type="password"
                value={draft.asr.openai.apiKey}
                onChange={(e) => edit((d) => ({ ...d, asr: { ...d.asr, openai: { ...d.asr.openai, apiKey: e.target.value } } }))}
              />
            </label>
          </div>
        )}

        <label className="field" style={{ marginTop: 18 }}>
          <span>
            <input
              type="checkbox"
              checked={draft.asr.fallback.enabled}
              onChange={(e) => edit((d) => ({ ...d, asr: { ...d.asr, fallback: { ...d.asr.fallback, enabled: e.target.checked } } }))}
            />{' '}
            Back up speech-to-text with a second provider
          </span>
        </label>
        {draft.asr.fallback.enabled ? (
          <div className="grid-2">
            <label className="field">
              <span>Backup base URL</span>
              <input
                type="text"
                value={draft.asr.fallback.baseUrl}
                onChange={(e) => edit((d) => ({ ...d, asr: { ...d.asr, fallback: { ...d.asr.fallback, baseUrl: e.target.value } } }))}
                placeholder="https://api.openai.com/v1"
              />
            </label>
            <label className="field">
              <span>Backup model</span>
              <input
                type="text"
                value={draft.asr.fallback.model}
                onChange={(e) => edit((d) => ({ ...d, asr: { ...d.asr, fallback: { ...d.asr.fallback, model: e.target.value } } }))}
                placeholder="whisper-1"
              />
            </label>
            <label className="field">
              <span>Backup API key</span>
              <input
                type="password"
                value={draft.asr.fallback.apiKey}
                onChange={(e) => edit((d) => ({ ...d, asr: { ...d.asr, fallback: { ...d.asr.fallback, apiKey: e.target.value } } }))}
              />
            </label>
          </div>
        ) : null}
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0 }}>Dictation cleanup &amp; formatting</h3>
        <label className="field">
          <span>Dictation cleanup mode</span>
          <select
            value={draft.formatting.mode ?? 'local'}
            data-testid="setting-formatting-mode"
            onChange={(e) =>
              edit((d) => ({ ...d, formatting: { ...d.formatting, mode: e.target.value as FormattingMode } }))
            }
          >
            <option value="local">Fast Local — ONNX tagger + EN/ES ITN rules (no Ollama / no LLM)</option>
            <option value="hybrid">Hybrid — Fast Local default + LLM only for custom My Voice styles</option>
            <option value="llm">Generative LLM — Ollama / OpenRouter for every dictation</option>
          </select>
        </label>
        <div className="sub" style={{ marginTop: 0 }}>
          {(draft.formatting.mode ?? 'local') === 'local'
            ? 'Ollama is not called for dictation. The LLM settings below apply only to Chat, Screen Lens, Command Mode, and Notetaker summaries.'
            : (draft.formatting.mode ?? 'local') === 'hybrid'
              ? 'Default dictation stays instant and local; custom styles (Email, Notes, Code prompt) use the LLM below.'
              : 'Every non-trivial dictation calls the generative LLM below.'}
        </div>
        {(draft.formatting.mode ?? 'local') !== 'llm' ? (
          <CleanupModelCard
            taggerEnabled={draft.formatting.taggerEnabled ?? true}
            helperAvailable={capabilities?.helperAvailable === true}
            edit={edit}
          />
        ) : null}
        <h4 style={{ marginTop: 16, marginBottom: 10 }}>Generative LLM (Styles, Chat, Lens &amp; Summaries)</h4>
        <label className="field">
          <span>Provider</span>
          <select
            value={draft.llm.provider}
            onChange={(e) => edit((d) => ({ ...d, llm: { ...d.llm, provider: e.target.value as Settings['llm']['provider'] } }))}
          >
            <option value="local">Local (Ollama / LM Studio / llama.cpp)</option>
            <option value="openrouter">OpenRouter</option>
            <option value="openai-compatible">OpenAI-compatible</option>
          </select>
        </label>
        <div className="grid-2">
          <label className="field">
            <span>Base URL</span>
            <input
              type="text"
              value={draft.llm.baseUrl}
              onChange={(e) => edit((d) => ({ ...d, llm: { ...d.llm, baseUrl: e.target.value } }))}
              placeholder="http://127.0.0.1:11434/v1"
            />
          </label>
          <label className="field">
            <span>Model</span>
            <input
              type="text"
              value={draft.llm.model}
              onChange={(e) => edit((d) => ({ ...d, llm: { ...d.llm, model: e.target.value } }))}
              list="llm-local-models"
              placeholder="qwen3.5:0.8b"
            />
            <datalist id="llm-local-models">
              <option value="qwen3.5:0.8b" />
              <option value="qwen3.5:2b" />
              <option value="gemma4:e2b" />
            </datalist>
          </label>
          <label className="field">
            <span>API key</span>
            <input
              type="password"
              value={draft.llm.apiKey}
              onChange={(e) => edit((d) => ({ ...d, llm: { ...d.llm, apiKey: e.target.value } }))}
              placeholder="sk-or-… (OpenRouter)"
            />
          </label>
          <label className="field">
            <span>Formatting timeout (ms)</span>
            <input
              type="number"
              value={draft.formatting.timeoutMs}
              onChange={(e) => {
                const raw = e.target.value;
                edit((d) => ({ ...d, formatting: { ...d.formatting, timeoutMs: raw === '' ? '' : Number(raw) } }));
              }}
            />
          </label>
          <label className="field">
            <span>Temperature (0–2)</span>
            <input
              type="number"
              min={0}
              max={2}
              step={0.1}
              data-testid="setting-llm-temperature"
              value={draft.llm.temperature}
              onChange={(e) => {
                const raw = e.target.value;
                edit((d) => ({ ...d, llm: { ...d.llm, temperature: raw === '' ? '' : Number(raw) } }));
              }}
            />
          </label>
          <label className="field">
            <span>Max output tokens</span>
            <input
              type="number"
              min={1}
              max={200000}
              step={1000}
              data-testid="setting-llm-max-tokens"
              value={draft.llm.maxTokens}
              onChange={(e) => {
                const raw = e.target.value;
                edit((d) => ({ ...d, llm: { ...d.llm, maxTokens: raw === '' ? '' : Number(raw) } }));
              }}
            />
          </label>
        </div>

        <div className="row" style={{ marginTop: 14 }}>
          <span>Warm the model in the background</span>
          <label className="toggle">
            <input
              type="checkbox"
              checked={draft.llm.keepWarm}
              data-testid="setting-llm-keep-warm"
              onChange={(e) => edit((d) => ({ ...d, llm: { ...d.llm, keepWarm: e.target.checked } }))}
            />
          </label>
        </div>
        <div className="sub" style={{ marginTop: 0, marginBottom: 8 }}>
          Re-loads the local model while you use whispergod, so the first dictation after a pause is not slowed by a
          cold model load. Local servers only.
        </div>
        <label className="field">
          <span>Keep the model loaded for (30m, 1h, 0 to turn off)</span>
          <input
            type="text"
            data-testid="setting-llm-keep-alive"
            value={draft.llm.keepAlive}
            onChange={(e) => edit((d) => ({ ...d, llm: { ...d.llm, keepAlive: e.target.value } }))}
          />
        </label>
        <div className="sub" style={{ marginTop: 0, marginBottom: 0 }}>
          How long a local server keeps the model in memory after the last request. Other servers ignore it.
        </div>

        <div className="row" style={{ marginTop: 14 }}>
          <span>Fallback provider</span>
          <label className="toggle">
            <input
              type="checkbox"
              checked={draft.llm.fallback.enabled}
              onChange={(e) =>
                edit((d) => ({ ...d, llm: { ...d.llm, fallback: { ...d.llm.fallback, enabled: e.target.checked } } }))
              }
            />
            Use fallback provider
          </label>
        </div>
        <div className="grid-2">
          <label className="field">
            <span>Fallback base URL</span>
            <input
              type="text"
              value={draft.llm.fallback.baseUrl}
              onChange={(e) =>
                edit((d) => ({ ...d, llm: { ...d.llm, fallback: { ...d.llm.fallback, baseUrl: e.target.value } } }))
              }
              placeholder="https://openrouter.ai/api/v1"
            />
          </label>
          <label className="field">
            <span>Fallback model</span>
            <input
              type="text"
              value={draft.llm.fallback.model}
              onChange={(e) => edit((d) => ({ ...d, llm: { ...d.llm, fallback: { ...d.llm.fallback, model: e.target.value } } }))}
              placeholder="anthropic/claude-3.5-haiku"
            />
          </label>
          <label className="field">
            <span>Fallback API key</span>
            <input
              type="password"
              value={draft.llm.fallback.apiKey}
              onChange={(e) => edit((d) => ({ ...d, llm: { ...d.llm, fallback: { ...d.llm.fallback, apiKey: e.target.value } } }))}
              placeholder="sk-or-…"
            />
          </label>
        </div>
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0 }}>Behaviour</h3>
        <div className="row">
          <span>Format dictated text</span>
          <label className="toggle">
            <input
              type="checkbox"
              checked={draft.formatting.enabled}
              onChange={(e) => edit((d) => ({ ...d, formatting: { ...d.formatting, enabled: e.target.checked } }))}
            />
          </label>
        </div>
        <div className="row">
          <span>Remove filler words</span>
          <label className="toggle">
            <input
              type="checkbox"
              checked={draft.formatting.removeFillers}
              onChange={(e) => edit((d) => ({ ...d, formatting: { ...d.formatting, removeFillers: e.target.checked } }))}
            />
          </label>
        </div>
        <div className="row">
          <span>Punctuate and capitalise</span>
          <label className="toggle">
            <input
              type="checkbox"
              checked={draft.formatting.punctuate}
              onChange={(e) => edit((d) => ({ ...d, formatting: { ...d.formatting, punctuate: e.target.checked } }))}
              data-testid="setting-punctuate"
            />
          </label>
        </div>
        <div className="sub" style={{ marginTop: 0 }}>
          Turn it off to keep the raw text — useful for code and shell commands.
        </div>
        <label className="field" style={{ marginTop: 14 }}>
          <span>Output locale</span>
          <input
            type="text"
            value={draft.formatting.locale}
            onChange={(e) => edit((d) => ({ ...d, formatting: { ...d.formatting, locale: e.target.value } }))}
            placeholder="es-419"
            data-testid="setting-output-locale"
          />
          <span className="d">Leave empty to derive it from the detected language.</span>
        </label>
        <div className="row">
        <div className="row">
          <span>Apply dictionary corrections</span>
          <label className="toggle">
            <input
              type="checkbox"
              checked={draft.formatting.applyDictionary}
              onChange={(e) => edit((d) => ({ ...d, formatting: { ...d.formatting, applyDictionary: e.target.checked } }))}
            />
          </label>
        </div>
          <span>Apply dictionary corrections</span>
          <label className="toggle">
            <input
              type="checkbox"
              checked={draft.formatting.applyDictionary}
              onChange={(e) => edit((d) => ({ ...d, formatting: { ...d.formatting, applyDictionary: e.target.checked } }))}
            />
          </label>
        </div>
        <div className="row">
          <span>Expand snippets</span>
          <label className="toggle">
            <input
              type="checkbox"
              checked={draft.formatting.applySnippets}
              data-testid="setting-apply-snippets"
              onChange={(e) => edit((d) => ({ ...d, formatting: { ...d.formatting, applySnippets: e.target.checked } }))}
            />
          </label>
        </div>
        <label className="field" style={{ marginTop: 14 }}>
          <span>Style preference (optional)</span>
          <textarea
            value={draft.formatting.style}
            onChange={(e) => edit((d) => ({ ...d, formatting: { ...d.formatting, style: e.target.value } }))}
            placeholder="e.g. Keep it terse and informal. Never use semicolons."
          />
        </label>
      </div>

      <div className="card" id="s-performance">
        <h3 style={{ marginTop: 0 }}>Performance & storage</h3>
        <div className="sub">The fast, small choices are the defaults; every one of them is reversible.</div>
        <div className="row">
          <span>
            Skip the model for very short dictations
            <div className="d">
              A word or two is capitalised and punctuated locally instead of waiting for the formatting model.
            </div>
          </span>
          <label className="toggle">
            <input
              type="checkbox"
              data-testid="setting-skip-trivial"
              checked={draft.formatting.skipTrivial ?? true}
              onChange={(e) => edit((d) => ({ ...d, formatting: { ...d.formatting, skipTrivial: e.target.checked } }))}
            />
          </label>
        </div>
        <div className="row">
          <span>
            Send only the matched excerpt to chat
            <div className="d">
              Chat sends the passage a question is about instead of the start of every source document.
            </div>
          </span>
          <label className="toggle">
            <input
              type="checkbox"
              data-testid="setting-focused-sources"
              checked={draft.chat.focusedSources ?? true}
              onChange={(e) => edit((d) => ({ ...d, chat: { ...d.chat, focusedSources: e.target.checked } }))}
            />
          </label>
        </div>
        <label className="field">
          <span>Chat history turns (0–50)</span>
          <input
            type="number"
            min={0}
            max={50}
            step={1}
            data-testid="setting-chat-history-turns"
            value={draft.chat.historyTurns ?? 6}
            onChange={(e) => {
              const raw = e.target.value;
              const turns = raw === '' ? 0 : Math.max(0, Math.min(50, Math.trunc(Number(raw))));
              edit((d) => ({ ...d, chat: { ...d.chat, historyTurns: Number.isFinite(turns) ? turns : 6 } }));
            }}
          />
        </label>
        <div className="sub" style={{ marginTop: 0 }}>
          How many earlier turns of a chat the answer is written against.
        </div>
        <div className="row">
          <span>
            Summarise long meetings in parts
            <div className="d">
              A transcript that does not fit one model window is summarised in chunks and merged instead of being
              truncated.
            </div>
          </span>
          <label className="toggle">
            <input
              type="checkbox"
              data-testid="setting-chunked-summary"
              checked={draft.meetings.chunkedSummary ?? true}
              onChange={(e) => edit((d) => ({ ...d, meetings: { ...d.meetings, chunkedSummary: e.target.checked } }))}
            />
          </label>
        </div>
        <label className="field">
          <span>Meeting recording quality</span>
          <select
            data-testid="setting-audio-sample-rate"
            value={String(draft.meetings.audioSampleRate ?? 16_000)}
            onChange={(e) =>
              edit((d) => ({
                ...d,
                meetings: { ...d.meetings, audioSampleRate: e.target.value === '48000' ? 48_000 : 16_000 },
              }))
            }
          >
            <option value="16000">16 kHz — smaller files (recommended)</option>
            <option value="48000">48 kHz — full fidelity</option>
          </select>
        </label>
        <div className="sub" style={{ marginTop: 0 }}>
          Only the saved recording is affected: transcription always uses 16 kHz.
        </div>
        <label className="field">
          <span>Model context window in tokens (0 = automatic)</span>
          <input
            type="number"
            min={0}
            step={1000}
            data-testid="setting-context-tokens"
            value={draft.llm.contextTokens ?? 0}
            onChange={(e) => {
              const raw = e.target.value;
              const tokens = raw === '' ? 0 : Math.max(0, Math.trunc(Number(raw)));
              edit((d) => ({ ...d, llm: { ...d.llm, contextTokens: Number.isFinite(tokens) ? tokens : 0 } }));
            }}
          />
        </label>
        <div className="sub" style={{ marginTop: 0 }}>
          How much of a source a prompt may use. 0 picks a safe default for the provider (4,096 local, 32,768
          remote).
        </div>
        <label className="field">
          <span>Keep history and recordings for this many days (0 = keep forever)</span>
          <input
            type="number"
            min={0}
            max={3650}
            step={1}
            data-testid="setting-retention-days"
            value={draft.retentionDays ?? 0}
            onChange={(e) => {
              const raw = e.target.value;
              const days = raw === '' ? 0 : Math.max(0, Math.min(3650, Math.trunc(Number(raw))));
              edit((d) => ({ ...d, retentionDays: Number.isFinite(days) ? days : 0 }));
            }}
          />
        </label>
        <div className="sub" style={{ marginTop: 0 }}>
          Older dictations, audit entries and meeting recordings are pruned at startup once this is set.
        </div>
        <div className="row" style={{ gap: 8, marginTop: 8 }}>
          <div>
            <div className="k">Models in memory</div>
            <div className="d">Frees the loaded speech and formatting models. The next dictation loads them again.</div>
          </div>
          <button
            className="btn ghost"
            data-testid="setting-unload-models"
            disabled={unloadingModels}
            onClick={() => {
              if (unloadingModels) return;
              setUnloadingModels(true);
              void window.whispergod
                .unloadModels()
                .then((result) => {
                  toast.push({
                    kind: result.ok ? 'success' : 'info',
                    title: result.ok ? 'Models unloaded' : 'Nothing to unload',
                    detail: result.message,
                  });
                })
                .catch((err: unknown) => {
                  toast.push({ kind: 'error', title: 'Could not unload the models', detail: (err as Error).message });
                })
                .finally(() => setUnloadingModels(false));
            }}
          >
            {unloadingModels ? 'Unloading…' : 'Unload models now'}
          </button>
        </div>
      </div>

      <div className="card" id="s-corrections">
        <h3 style={{ marginTop: 0 }}>Smart learning</h3>
        <div className="sub" style={{ marginTop: 0 }}>
          Automatically watches what you correct right after dictation and adds durable words,
          acronyms, and proper nouns to your Dictionary — <strong>100% locally</strong> via
          anchored field readback and an offline English/Spanish phonetic gate.
        </div>
        <div className="row">
          <span>Auto-add corrected words to Dictionary</span>
          <label className="toggle">
            <input
              type="checkbox"
              checked={draft.decisions.observe}
              onChange={(e) => edit((d) => ({ ...d, decisions: { ...d.decisions, observe: e.target.checked } }))}
              data-testid="setting-observe"
            />
          </label>
        </div>
        <div className="row">
          <span>Optional remote classifier (OpenRouter Decisions)</span>
          <label className="toggle">
            <input
              type="checkbox"
              checked={draft.decisions.enabled}
              onChange={(e) => edit((d) => ({ ...d, decisions: { ...d.decisions, enabled: e.target.checked } }))}
            />
          </label>
        </div>
        <div className="sub" style={{ marginTop: 0 }}>
          Off by default: only needed if you want a remote judge to review candidates. When off,
          everything runs locally on your machine with zero network calls.
        </div>
        <div className="grid-2">
          <label className="field">
            <span>Provider</span>
            <select
              value={draft.decisions.provider}
              onChange={(e) =>
                edit((d) => ({
                  ...d,
                  decisions: { ...d.decisions, provider: e.target.value as Settings['decisions']['provider'] },
                }))
              }
            >
              <option value="openrouter">OpenRouter Decisions API</option>
            </select>
          </label>
          <label className="field">
            <span>Base URL</span>
            <input
              type="text"
              value={draft.decisions.baseUrl}
              onChange={(e) => edit((d) => ({ ...d, decisions: { ...d.decisions, baseUrl: e.target.value } }))}
              placeholder="https://openrouter.ai"
            />
          </label>
          <label className="field">
            <span>Model</span>
            <input
              type="text"
              list="decisions-models"
              value={draft.decisions.model}
              onChange={(e) => edit((d) => ({ ...d, decisions: { ...d.decisions, model: e.target.value } }))}
            />
            <datalist id="decisions-models">
              <option value="typesafe/jev-1.13" />
              <option value="inception/mercury-decide" />
            </datalist>
          </label>
          <label className="field">
            <span>API key</span>
            <input
              type="password"
              value={draft.decisions.apiKey}
              onChange={(e) => edit((d) => ({ ...d, decisions: { ...d.decisions, apiKey: e.target.value } }))}
              placeholder="sk-or-… (or OPENROUTER_API_KEY in .env)"
            />
          </label>
          <label className="field">
            <span>Learn threshold (0–1)</span>
            <input
              type="number"
              min={0}
              max={1}
              step={0.05}
              value={draft.decisions.learnThreshold}
              onChange={(e) =>
                edit((d) => ({
                  ...d,
                  decisions: { ...d.decisions, learnThreshold: e.target.value === '' ? 0 : Number(e.target.value) },
                }))
              }
            />
          </label>
          <label className="field">
            <span>Observation window (ms)</span>
            <input
              type="number"
              min={0}
              step={1000}
              value={draft.decisions.observeWindowMs}
              onChange={(e) =>
                edit((d) => ({
                  ...d,
                  decisions: { ...d.decisions, observeWindowMs: e.target.value === '' ? 0 : Number(e.target.value) },
                }))
              }
            />
          </label>
        </div>
      </div>

      <div className="card" id="s-general">
        <h3 style={{ marginTop: 0 }}>General</h3>
        <label className="field">
          <span>Appearance</span>
          <select value={draft.theme} onChange={(e) => edit((d) => ({ ...d, theme: e.target.value as Settings['theme'] }))}>
            <option value="system">Match system</option>
            <option value="light">Light</option>
            <option value="dark">Dark</option>
          </select>
        </label>
        <label className="field">
          <span>App language</span>
          <select
            value={draft.uiLocale}
            data-testid="setting-language"
            onChange={(e) => edit((d) => ({ ...d, uiLocale: e.target.value }))}
          >
            {SUPPORTED_LOCALES.map((l) => (
              <option key={l.id} value={l.id}>
                {l.label}
              </option>
            ))}
          </select>
        </label>
        <div className="sub">The language the interface is shown in, in every window.</div>
        <div className="sub">Where the live dictation UI appears while you speak.</div>
        <div className="row">
          <span>
            Dictation in place (overlay near the caret)
            <div className="d">Where the live dictation UI appears while you speak.</div>
          </span>
          <label className="toggle">
            <input
              type="checkbox"
              checked={draft.dictationInPlace}
              data-testid="setting-dictation-in-place"
              onChange={(e) => edit((d) => ({ ...d, dictationInPlace: e.target.checked }))}
            />
          </label>
        </div>
        <div className="row">
          <span>Copy to clipboard if no text field is focused</span>
          <label className="toggle">
            <input
              type="checkbox"
              checked={draft.clipboardFallback}
              data-testid="setting-clipboard-fallback"
              onChange={(e) => edit((d) => ({ ...d, clipboardFallback: e.target.checked }))}
            />
          </label>
        </div>
        <div className="row">
          <span>Play sounds</span>
          <label className="toggle">
            <input
              type="checkbox"
              checked={draft.sounds}
              onChange={(e) => edit((d) => ({ ...d, sounds: e.target.checked }))}
            />
          </label>
        </div>
        <div className="row">
          <span>Mute other audio while dictating</span>
          <label className="toggle">
            <input
              type="checkbox"
              checked={draft.audio.muteWhileDictating}
              disabled={helperStatus !== null && !helperStatus.available}
              title={
                helperStatus !== null && !helperStatus.available
                  ? 'The native helper is not running, so other audio cannot be muted. Build the helper (npm run helper:build) to enable this.'
                  : 'Silences the other audio on the machine while a dictation is running.'
              }
              onChange={(e) =>
                edit((d) => ({ ...d, audio: { ...d.audio, muteWhileDictating: e.target.checked } }))
              }
            />
          </label>
        </div>
        {helperStatus !== null && !helperStatus.available ? (
          <div className="d">
            The native helper is not running
            {helperStatus.reason ? ` (${helperStatus.reason})` : ''}, so this does nothing yet. Build it with
            <code> npm run helper:build</code>.
          </div>
        ) : null}
        <label className="field">
          <span>Never mute these apps (comma or newline separated)</span>
          <textarea
            className="policy-list"
            data-testid="setting-exclude-apps"
            value={excludeAppsText}
            placeholder={'zoom\nteams'}
            onChange={(e) => {
              const raw = e.target.value;
              setExcludeAppsText(raw);
              edit((d) => ({ ...d, audio: { ...d.audio, excludeApps: normalizeAliases(raw) } }));
            }}
          />
        </label>
        <div className="sub" style={{ marginTop: 0, marginBottom: 0 }}>
          While you dictate, the other apps on this computer are muted so the recording is not polluted. These apps
          are left alone - a call you are on keeps its audio.
        </div>
        <div className="row">
          <span>Launch whispergod at login</span>
          <label className="toggle">
            <input
              type="checkbox"
              checked={draft.launchAtLogin}
              onChange={(e) => edit((d) => ({ ...d, launchAtLogin: e.target.checked }))}
            />
          </label>
        </div>
        <label className="field">
          <span>Weekly word limit (blank = no limit)</span>
          <input
            type="number"
            min={0}
            step={1000}
            data-testid="setting-weekly-word-limit"
            value={draft.limits.weeklyWords}
            placeholder="No limit"
            onChange={(e) => {
              const raw = e.target.value;
              edit((d) => ({ ...d, limits: { ...d.limits, weeklyWords: raw === '' ? '' : Number(raw) } }));
            }}
          />
        </label>
        <div className="row">
          <div>
            <div className="k">Weekly limit</div>
            <div className="d">
              A cap you set for yourself, so a stuck hotkey cannot burn hours of local compute.
              {wordsThisWeek === null ? '' : ` ${formatNumber(wordsThisWeek)} words dictated this week.`}
            </div>
          </div>
          {draft.limits.weeklyWords === '' ? null : (
            <button
              className="btn ghost"
              onClick={() => edit((d) => ({ ...d, limits: { ...d.limits, weeklyWords: '' } }))}
            >
              No limit
            </button>
          )}
        </div>
        <div className="row">
          <div>
            <div className="k">Status bar position</div>
            <div className="d">
              The bar is docked to the edge of the screen, so it never covers what you are dictating into. Drag
              its grip to move it somewhere else.
              {draft.flowBarPosition ? ' It is where you left it.' : ''}
            </div>
          </div>
          {draft.flowBarPosition ? (
            <button
              className="btn ghost"
              data-testid="setting-flowbar-reset"
              onClick={() => edit((d) => ({ ...d, flowBarPosition: null }))}
            >
              Dock it again
            </button>
          ) : null}
        </div>
      </div>

      <div className="card" id="s-experimental">
        <h3 style={{ marginTop: 0 }}>Diagnostics</h3>
        <div className="sub">Open the surfaces that are still settling, and the guided tour.</div>
        <div className="row" style={{ gap: 8 }}>
          <button className="btn ghost" data-testid="setting-context-menu" onClick={() => void window.whispergod.openContextMenu()}>
            Show selection menu
          </button>
          <button
            className="btn ghost"
            data-testid="setting-take-tour"
            onClick={() => {
              // The tour rings the sidebar, and this modal covers it: the tour
              // would ring a rectangle over the modal. Close it first.
              onClose?.();
              void window.whispergod.startTour(buildWelcomeTour());
            }}
          >
            Take the tour
          </button>
          <button className="btn ghost" onClick={() => void window.whispergod.showAccessibilityDrop()}>
            Show permission widget
          </button>
        </div>
      </div>

      <div className="card" id="s-notetaker">
        <h3 style={{ marginTop: 0 }}>Notetaker</h3>
        <div className="sub">
          Meeting capture runs on this device. The Notetaker has its own window (
          {prettyAccelerator(draft.shortcuts.meeting)}).
        </div>
        <div className="row">
          <span>Lock the scratchpad</span>
          <label className="toggle">
            <input
              type="checkbox"
              checked={draft.policy.scratchpadLocked}
              onChange={(e) => edit((d) => ({ ...d, policy: { ...d.policy, scratchpadLocked: e.target.checked } }))}
            />
          </label>
        </div>
        <label className="field">
          <span>Microphone</span>
          <select
            value={draft.micDeviceId}
            data-testid="setting-mic-device"
            onChange={(e) => edit((d) => ({ ...d, micDeviceId: e.target.value }))}
          >
            <option value="auto">System default</option>
            {mics.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
            {draft.micDeviceId && draft.micDeviceId !== 'auto' && !mics.some((m) => m.id === draft.micDeviceId) ? (
              // A device that is not plugged in any more is kept, not dropped.
              <option value={draft.micDeviceId}>{draft.micDeviceId}</option>
            ) : null}
          </select>
        </label>
        <div className="sub" style={{ marginTop: 0, marginBottom: 12 }}>
          The microphone the meeting records from. Dictation records from the same one.
        </div>
        <label className="field">
          <span>Language the meeting is transcribed in</span>
          <select
            value={draft.asr.language}
            data-testid="setting-notetaker-language"
            onChange={(e) => edit((d) => ({ ...d, asr: { ...d.asr, language: e.target.value } }))}
          >
            {DICTATION_LANGUAGES.map((l) => (
              <option key={l.code} value={l.code}>
                {l.label}
              </option>
            ))}
            {draft.asr.language && !DICTATION_LANGUAGES.some((l) => l.code === draft.asr.language) ? (
              <option value={draft.asr.language}>{draft.asr.language}</option>
            ) : null}
          </select>
        </label>
        <div className="sub" style={{ marginTop: 0, marginBottom: 12 }}>
          The meeting is transcribed and written in the dictation language set under Speech-to-text.
        </div>
        <div className="sub" style={{ marginBottom: 0 }}>
          Per-app dictation routing is managed on the <strong>Transforms</strong> screen: a rule can match one app or
          every coding agent.
        </div>
      </div>

      <CalendarSettingsCard calendar={draft.calendar} edit={edit} />

      <div className="card" id="s-privacy">
        <h3 style={{ marginTop: 0 }}>Data and Privacy</h3>
        <div className="row">
          <span>Save app/URL context alongside history</span>
          <label className="toggle">
            <input
              type="checkbox"
              checked={draft.captureContext}
              onChange={(e) => edit((d) => ({ ...d, captureContext: e.target.checked }))}
            />
          </label>
        </div>
        <PrivacyCard />
      </div>

      <div className="card" id="s-shortcuts">
        <h3 style={{ marginTop: 0 }}>Shortcuts</h3>
        <div className="sub">
          Click a shortcut, then press the key combination. Esc cancels; Backspace clears. Letters, digits,
          F1–F24 and arrows are supported; every combo needs a modifier, or must be a function key. On Windows,
          Caps Lock can be bound on its own (needs the native helper — Caps Lock will no longer toggle case).
        </div>
        <div className="row" style={{ justifyContent: 'space-between', gap: 12, marginBottom: 12 }}>
          <div>
            <div className="k">Standby</div>
            <div className="d">
              Ignore dictation hotkeys, the tray button and the status bar until you turn this off.
            </div>
          </div>
          <label className="toggle">
            <input
              type="checkbox"
              data-testid="standby-toggle"
              checked={draft.standby}
              onChange={(e) => edit((d) => ({ ...d, standby: e.target.checked }))}
            />
          </label>
        </div>
        {shortcutConflicts.length ? (
          <div className="page-error">
            {shortcutConflicts
              .map(
                (c) =>
                  `More than one action uses “${c.accelerator}” (${c.actions.join(', ')}). ${
                    helperOwnsHotkeys
                      ? 'With the native helper both of them fire.'
                      : `Without the native helper only “${shortcutActionLabel(c.winner)}” fires.`
                  }`,
              )
              .join(' ')}
          </div>
        ) : null}
        <div className="shortcut-list">
          {SHORTCUT_ACTIONS.map((a) => (
            <div className="shortcut-row" key={a.key} data-testid={`shortcut-row-${a.key}`}>
              <div className="shortcut-row__label">
                <div className="k">{a.label}</div>
                {a.hint ? <div className="d">{a.hint}</div> : null}
              </div>
              <ShortcutInput value={draft.shortcuts[a.key] as string} onChange={(next) => setShortcut(a.key, next)} />
            </div>
          ))}
        </div>
        <div className="row" style={{ gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
          <span className="d" style={{ marginRight: 4 }}>Single-key shortcut:</span>
          {capsLockAvailable ? (
            <>
              <button className="btn ghost" data-testid="capslock-hold" onClick={() => useCapsLock('hold')}>
                Caps Lock · hold to dictate
              </button>
              <button className="btn ghost" data-testid="capslock-tap" onClick={() => useCapsLock('tap')}>
                Caps Lock · tap to toggle
              </button>
            </>
          ) : (
            <span className="d" data-testid="capslock-unavailable">
              {capsLockReason}
            </span>
          )}
          <button
            className="btn ghost"
            onClick={() => edit((d) => ({ ...d, shortcuts: { ...DEFAULT_SETTINGS.shortcuts } }))}
          >
            Reset to defaults
          </button>
        </div>
      </div>

      <div className="card" id="s-local">
        <h3 style={{ marginTop: 0 }}>Local restrictions</h3>
        <div className="sub">The app deny-list is enforced locally: dictation is refused in matched apps.</div>
        <div className="row">
          <span>Block dictation in listed apps</span>
          <label className="toggle">
            <input
              type="checkbox"
              checked={draft.policy.blockAppsEnabled}
              onChange={(e) => edit((d) => ({ ...d, policy: { ...d.policy, blockAppsEnabled: e.target.checked } }))}
            />
          </label>
        </div>
        <label className="field">
          <span>Blocked apps (comma or newline separated; <code>*</code> wildcards allowed)</span>
          <textarea
            className="policy-list"
            value={blockAppsText}
            placeholder={'slack\ngame*'}
            onChange={(e) => {
              const raw = e.target.value;
              setBlockAppsText(raw);
              edit((d) => ({ ...d, policy: { ...d.policy, blockApps: normalizeAliases(raw) } }));
            }}
          />
        </label>
        <div className="row">
          <span>Lock the scratchpad</span>
          <label className="toggle">
            <input
              type="checkbox"
              checked={draft.policy.scratchpadLocked}
              onChange={(e) => edit((d) => ({ ...d, policy: { ...d.policy, scratchpadLocked: e.target.checked } }))}
            />
          </label>
        </div>
        <div className="row">
          <span>Record policy events in the audit log</span>
          <label className="toggle">
            <input
              type="checkbox"
              checked={draft.policy.auditEnabled}
              onChange={(e) => edit((d) => ({ ...d, policy: { ...d.policy, auditEnabled: e.target.checked } }))}
            />
          </label>
        </div>
      </div>

      <McpCard />
    </>
  );
}

const McpCard = memo(function McpCard() {
  const [info, setInfo] = useState<McpInfo | null>(null);
  const [bridge, setBridge] = useState<BridgeInfo | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const copiedTimer = useRef<number | null>(null);

  useEffect(() => {
    void window.whispergod
      .getMcpInfo()
      .then(setInfo)
      .catch((e) => setError((e as Error).message));
    void window.whispergod
      .getBridgeInfo()
      .then(setBridge)
      .catch((e) => setError((e as Error).message));
    return () => {
      if (copiedTimer.current) window.clearTimeout(copiedTimer.current);
    };
  }, []);

  const copy = async () => {
    if (!info) return;
    try {
      await navigator.clipboard.writeText(info.config);
      setCopied(true);
      if (copiedTimer.current) window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard unavailable */
    }
  };

  return (
    <div className="card" id="s-mcp">
      <div className="card-head">
        <h3 style={{ marginTop: 0, marginBottom: 0 }}>Local MCP server</h3>
        <button className="btn" onClick={() => void copy()} disabled={!info}>
          {copied ? 'Copied' : 'Copy config'}
        </button>
      </div>
      <div className="sub">
        Let external agents (for example Claude Desktop) read your meetings, notes and dictations. Requires Node 22.6+.
      </div>
      {error ? <div className="page-error">{error}</div> : null}
      {info ? (
        <>
          <pre className="code-block">{info.config}</pre>
          <div className="sub" style={{ marginBottom: 0 }}>
            Database: <code>{info.dbPath}</code>
          </div>
        </>
      ) : (
        <Skeleton lines={3} />
      )}
      {bridge ? (
        <div className="sub" style={{ marginBottom: 0 }}>
          Live bridge (agents spawned by editors): <code>{bridge.command}</code>{' '}
          &middot; socket <code>{bridge.socket}</code>
        </div>
      ) : null}
    </div>
  );
});

const PrivacyCard = memo(function PrivacyCard() {
  const toast = useToast();

  const exportAll = async () => {
    try {
      const r = await window.whispergod.exportData();
      if (r.saved) toast.push({ kind: 'success', title: 'Data exported', detail: r.path });
    } catch (err) {
      toast.push({ kind: 'error', title: 'Export failed', detail: (err as Error).message });
    }
  };

  const exportAudit = async () => {
    try {
      const r = await window.whispergod.exportAudit();
      toast.push({ kind: 'success', title: 'Audit log exported', detail: `${r.count} events saved.` });
    } catch (err) {
      toast.push({ kind: 'error', title: 'Export failed', detail: (err as Error).message });
    }
  };

  /**
   * Delete every local artefact.
   *
   * This is the one action in the app that cannot be undone, so it asks
   * first and says exactly what goes.
   */
  const eraseAll = async () => {
    const confirmed = await confirmDialog({
      title: 'Delete all local data?',
      body:
        'This permanently deletes your history, dictionary, notes, tasks, meetings, recordings and settings on this device. It cannot be undone.',
      confirmLabel: 'Delete everything',
      destructive: true,
    });
    if (!confirmed) return;
    try {
      await window.whispergod.eraseLocalData();
      toast.push({ kind: 'success', title: 'All local data deleted.' });
    } catch (err) {
      toast.push({ kind: 'error', title: 'Could not delete the data', detail: (err as Error).message });
    }
  };

  return (
    <>
      <div className="row">
        <div>
          <div className="k">Dictation audio</div>
          <div className="d">
            Not kept: a dictation is transcribed and the audio is discarded. A Notetaker recording does keep its
            audio, next to the meeting.
          </div>
        </div>
      </div>
      <div className="row">
        <div>
          <div className="k">Audit log</div>
          <div className="d">Export a CSV of policy and access events recorded on this device.</div>
        </div>
        <button className="btn ghost" onClick={() => void exportAudit()}>
          Export CSV
        </button>
      </div>
      <div className="row">
        <div>
          <div className="k">Export all data</div>
          <div className="d">Download history, notes, meetings, dictionary and settings as a JSON file (API keys redacted).</div>
        </div>
        <button className="btn ghost" data-testid="export-data" onClick={() => void exportAll()}>
          Export my data
        </button>
      </div>
      <div className="row">
        <div>
          <div className="k">Delete all local data</div>
          <div className="d">
            Erase your history, dictionary, notes, tasks, meetings, recordings and settings from this device.
          </div>
        </div>
        <button className="btn danger" data-testid="erase-data" onClick={() => void eraseAll()}>
          Delete all local data
        </button>
      </div>
    </>
  );
});

// ---------------------------------------------------------------------------
// Memoised page boundaries
// ---------------------------------------------------------------------------
/**
 * The Hub shell's own state (sidebar collapsed, account menu open, settings
 * modal, style prefill) used to re-render the page that happened to be mounted:
 * the pages are plain function components inside `HubShell`, so toggling the
 * account menu reconciled a 200-row History/Meetings list for no reason. Each
 * page's props are stable `useCallback`s, so a memo boundary makes chrome-only
 * interactions cost the chrome and nothing else. Pages still unmount on tab
 * change (their IPC subscriptions are intentionally not kept alive).
 */
const HistoryPageMemo = memo(HistoryPage);
const MeetingsPageMemo = memo(MeetingsPage);
const TasksPageMemo = memo(TasksPage);
const NotesPageMemo = memo(NotesPage);
const InsightsPageMemo = memo(InsightsPage);
const ChatPageMemo = memo(ChatPage);
const ContactsPageMemo = memo(ContactsPage);
const AuditPageMemo = memo(AuditPage);
const AutomationsPageMemo = memo(AutomationsPage);
const SnippetsPageMemo = memo(SnippetsPage);
const TransformsPageMemo = memo(TransformsPage);
const DictionaryPageMemo = memo(DictionaryPage);
const StylesPageMemo = memo(StylesPage);
