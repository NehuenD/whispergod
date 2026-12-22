import i18next from 'i18next';
import { createContext, memo, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

/**
 * i18n scaffold (i18next) with namespaced English catalogs.
 *
 * Adopt the pattern now: every screen's strings live under a namespace in
 * `en`. Only English ships today; additional locales slot into `resources`.
 * `useT()` returns a `t(key, vars?)` bound to the active locale.
 */

export interface LocaleDef {
  id: string;
  label: string;
}

export const SUPPORTED_LOCALES: LocaleDef[] = [
  { id: 'en', label: 'English' },
  { id: 'es', label: 'Español' },
];
export const DEFAULT_LOCALE = 'en';

/** Namespaced English catalog. Keys are `namespace.key`. */
export const en = {
  nav: {
    dictation: 'Dictation',
    notetaker: 'Notetaker',
    insights: 'Insights',
    dictionary: 'Dictionary',
    snippets: 'Snippets',
    style: 'Style',
    transforms: 'Transforms',
    scratchpad: 'Scratchpad',
    tasks: 'Tasks',
    notes: 'Notes',
    chat: 'Chat',
    contacts: 'Contacts',
    audit: 'Audit log',
    automations: 'Automations',
    settings: 'Settings',
  },
  common: {
    save: 'Save',
    cancel: 'Cancel',
    delete: 'Delete',
    open: 'Open',
    close: 'Close',
    settings: 'Settings',
  },
  pages: {
    dictationTitle: 'Welcome back',
    notetakerTitle: 'Notetaker',
    insightsTitle: 'Insights',
    dictionaryTitle: 'Dictionary',
    snippetsTitle: 'Snippets',
    stylesTitle: 'Styles',
    stylesSubtitle:
      'Your writing voices. The active style is applied whenever formatting is on, and a per-app routing rule can override it for a matching app.',
    transformsTitle: 'Transforms',
    scratchpadTitle: 'Scratchpad',
    tasksTitle: 'Tasks',
    notesTitle: 'Notes',
    chatTitle: 'Chat',
    contactsTitle: 'Contacts',
    auditTitle: 'Audit log',
    automationsTitle: 'Automations',
  },
  history: {
    outcomeNoAudio: 'No speech detected',
    outcomeEmpty: 'Empty transcript',
    outcomeBlocked: 'Blocked by policy',
    outcomeQuota: 'Weekly limit reached',
    outcomeError: 'Dictation failed',
    outcomeTimeout: 'Dictation timed out',
    outcomeDismissed: 'Dictation dismissed',
    outcomeProcessing: 'Still processing',
    outcomeFailed: 'Dictation did not complete',
  },
  settings: {
    title: 'Settings',
    language: 'Language',
    appLanguage: 'App language',
  },
  flowBar: {
    ready: 'Ready',
    starting: 'Starting…',
    listening: 'Listening',
    listeningLocked: 'Listening · locked',
    transcribing: 'Transcribing…',
    polishing: 'Polishing…',
    polished: 'Polished',
    couldntPolish: "Couldn't polish",
    cleanedUp: 'Cleaned up',
    pasted: 'Pasted',
    copiedToClipboard: 'Copied to clipboard',
    somethingWentWrong: 'Something went wrong',
    noAudio: 'No audio',
    checkYourApp: 'Check your app',
    cancelled: 'Cancelled',
  },
  overlay: {
    listening: 'Listening',
    listeningLocked: 'Listening · locked',
    formatting: 'Formatting…',
    error: 'Something went wrong',
    done: 'Done',
    copied: 'Copied to clipboard',
    ready: 'Ready',
    speakNow: 'Speak now — release to insert.',
    cleaningUp: 'Cleaning up your words…',
    keepListening: 'Keep listening (lock)',
    unlock: 'Unlock dictation',
    dismiss: 'Dismiss',
  },
  tour: {
    skip: 'Skip',
    back: 'Back',
    next: 'Next',
    done: 'Done',
    keys: 'Esc skips · ← → move between the steps',
  },
  a11y: {
    title: 'Native helper unavailable',
    notInstalled: 'Native helper not installed',
    stopped: 'Native helper stopped',
    body: "Without it, whispergod can't type into other apps, and hold-to-talk degrades to a toggle.",
    notNow: 'Not now',
    settings: 'Settings',
  },
  scratchpad: {
    title: 'Scratchpad',
    saved: 'saved',
    close: 'Close',
    newTab: 'New tab',
    closeTab: 'Close tab',
    placeholder: 'Jot something down… (drop or paste an image to attach it)',
    loading: 'Loading…',
    copy: 'Copy',
    copied: 'Copied',
    clear: 'Clear',
    undo: 'Undo',
    cleanUp: 'Clean up',
    summarize: 'Summarize',
    todos: 'To-dos',
    bullets: 'Bullets',
    dropImage: 'Drop an image to attach it',
    clearConfirm: 'Clear “{title}”? Its text is discarded.',
    closeConfirm: 'Close “{title}”? Its text is discarded.',
    clearTab: 'Clear',
    closeTabAction: 'Close tab',
    cancel: 'Cancel',
    tabN: 'Scratch {n}',
  },
  meeting: {
    untitled: 'Untitled meeting',
    transcript: 'Transcript',
    summary: 'Summary',
    notes: 'Notes',
    copy: 'Copy',
    export: 'Export',
    startRecording: 'Start recording',
    finishing: 'Finishing…',
    stop: 'Stop',
    mute: 'Mute',
    unmute: 'Unmute',
    microphone: 'Microphone',
    systemDefault: 'System default',
    listening: 'Listening… speak or play a meeting.',
    noTranscript: 'No transcript yet.',
    noSummary: 'No summary yet.',
    noMeeting: 'No meeting selected.',
    notesPlaceholder: 'Your notes for this meeting…',
    fullTranscript: 'Full transcript',
    actionItems: 'Action items',
    recordingFrom: 'Recording from {device}',
    micLevel: 'Microphone level',
  },
  menu: {
    polish: 'Polish',
    transforms: 'Transforms',
    noTransforms: 'No transforms yet',
    openApp: 'Open whispergod…',
    fixGrammar: 'Fix grammar & spelling',
    makeShorter: 'Make shorter',
    makeLonger: 'Make longer',
    moreProfessional: 'More professional',
    moreCasual: 'More casual',
  },
} as const;

/**
 * The Spanish catalog.
 *
 * It covers the same namespaces as the English one. A key that is missing
 * here falls back to English rather than showing the key itself.
 */
export const es = {
  nav: {
    dictation: 'Dictado',
    notetaker: 'Notetaker',
    insights: 'Análisis',
    dictionary: 'Diccionario',
    snippets: 'Fragmentos',
    style: 'Estilo',
    transforms: 'Transformaciones',
    scratchpad: 'Borrador',
    tasks: 'Tareas',
    notes: 'Notas',
    chat: 'Chat',
    contacts: 'Contactos',
    audit: 'Registro de actividad',
    automations: 'Automatizaciones',
    settings: 'Ajustes',
  },
  common: {
    save: 'Guardar',
    cancel: 'Cancelar',
    delete: 'Eliminar',
    open: 'Abrir',
    close: 'Cerrar',
    settings: 'Ajustes',
  },
  pages: {
    dictationTitle: 'Bienvenido de nuevo',
    notetakerTitle: 'Notetaker',
    insightsTitle: 'Análisis',
    dictionaryTitle: 'Diccionario',
    snippetsTitle: 'Fragmentos',
    stylesTitle: 'Estilos',
    transformsTitle: 'Transformaciones',
    scratchpadTitle: 'Borrador',
    tasksTitle: 'Tareas',
    notesTitle: 'Notas',
    chatTitle: 'Chat',
    contactsTitle: 'Contactos',
    auditTitle: 'Registro de actividad',
    automationsTitle: 'Automatizaciones',
  },
  history: {
    outcomeNoAudio: 'No se detectó voz',
    outcomeEmpty: 'Transcripción vacía',
    outcomeBlocked: 'Bloqueado por la política',
    outcomeQuota: 'Se alcanzó el límite semanal',
    outcomeError: 'El dictado falló',
    outcomeTimeout: 'El dictado expiró',
    outcomeDismissed: 'Dictado descartado',
    outcomeVerificationFailed: 'La verificación falló',
    outcomeProcessing: 'Aún se está procesando',
    outcomeFailed: 'El dictado no se completó',
  },
  settings: {
    title: 'Ajustes',
    language: 'Idioma',
    appLanguage: 'Idioma de la aplicación',
  },
  flowBar: {
    ready: 'Listo',
    starting: 'Starting…',
    listening: 'Escuchando',
    listeningLocked: 'Escuchando · bloqueado',
    transcribing: 'Transcribiendo…',
    polishing: 'Puliendo…',
    polished: 'Pulido',
    couldntPolish: 'No se pudo pulir',
    cleanedUp: 'Limpio',
    pasted: 'Pegado',
    copiedToClipboard: 'Copiado al portapapeles',
    somethingWentWrong: 'Algo salió mal',
    noAudio: 'Sin audio',
    checkYourApp: 'Revisa la aplicación',
    cancelled: 'Cancelado',
  },
  overlay: {
    listening: 'Escuchando',
    listeningLocked: 'Escuchando · bloqueado',
    formatting: 'Formateando…',
    error: 'Algo salió mal',
    done: 'Listo',
    copied: 'Copiado al portapapeles',
    ready: 'Listo',
    speakNow: 'Habla ahora — suelta para insertar.',
    cleaningUp: 'Limpiando tus palabras…',
    keepListening: 'Seguir escuchando (bloquear)',
    unlock: 'Desbloquear el dictado',
    dismiss: 'Descartar',
  },
  tour: {
    skip: 'Omitir',
    back: 'Atrás',
    next: 'Siguiente',
    done: 'Listo',
    keys: 'Esc omite · ← → cambian de paso',
  },
  a11y: {
    title: 'El ayudante nativo no está disponible',
    notInstalled: 'El ayudante nativo no está instalado',
    stopped: 'El ayudante nativo se ha detenido',
    body: 'Sin él, whispergod no puede escribir en otras aplicaciones y mantener pulsado se convierte en un interruptor.',
    notNow: 'Ahora no',
    settings: 'Ajustes',
  },
  scratchpad: {
    title: 'Borrador',
    saved: 'guardado',
    close: 'Cerrar',
    newTab: 'Pestaña nueva',
    closeTab: 'Cerrar pestaña',
    placeholder: 'Anota algo… (suelta o pega una imagen para adjuntarla)',
    loading: 'Cargando…',
    copy: 'Copiar',
    copied: 'Copiado',
    clear: 'Borrar',
    undo: 'Deshacer',
    cleanUp: 'Limpiar',
    summarize: 'Resumir',
    todos: 'Tareas',
    bullets: 'Viñetas',
    dropImage: 'Suelta una imagen para adjuntarla',
    clearConfirm: '¿Borrar «{title}»? Su texto se descarta.',
    closeConfirm: '¿Cerrar «{title}»? Su texto se descarta.',
    clearTab: 'Borrar',
    closeTabAction: 'Cerrar pestaña',
    cancel: 'Cancelar',
    tabN: 'Borrador {n}',
  },
  meeting: {
    untitled: 'Reunión sin título',
    transcript: 'Transcripción',
    summary: 'Resumen',
    notes: 'Notas',
    copy: 'Copiar',
    export: 'Exportar',
    startRecording: 'Empezar a grabar',
    finishing: 'Terminando…',
    stop: 'Detener',
    mute: 'Silenciar',
    unmute: 'Activar el sonido',
    microphone: 'Micrófono',
    systemDefault: 'Predeterminado del sistema',
    listening: 'Escuchando… habla o reproduce una reunión.',
    noTranscript: 'Todavía no hay transcripción.',
    noSummary: 'Todavía no hay resumen.',
    noMeeting: 'No hay ninguna reunión seleccionada.',
    notesPlaceholder: 'Tus notas sobre esta reunión…',
    fullTranscript: 'Transcripción completa',
    actionItems: 'Tareas pendientes',
    recordingFrom: 'Grabando desde {device}',
    micLevel: 'Nivel del micrófono',
  },
  menu: {
    polish: 'Pulir',
    transforms: 'Transformaciones',
    noTransforms: 'Todavía no hay transformaciones',
    openApp: 'Abrir whispergod…',
    fixGrammar: 'Corregir la gramática y la ortografía',
    makeShorter: 'Acortar',
    makeLonger: 'Ampliar',
    moreProfessional: 'Más profesional',
    moreCasual: 'Más informal',
  },
} as const;

const resources = { en: { translation: en }, es: { translation: es } };

/**
 * The locale the app is showing in right now.
 *
 * The date and number helpers below read it, so every surface formats dates
 * and numbers the same way and in the language the user picked - not in the
 * operating system's language.
 */
let activeLocale = DEFAULT_LOCALE;

export function currentLocale(): string {
  return activeLocale;
}

function toDate(value: Date | string | number): Date | null {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** A date in the active locale. */
export function formatDate(
  value: Date | string | number,
  options?: Intl.DateTimeFormatOptions,
): string {
  const date = toDate(value);
  if (!date) return '';
  return new Intl.DateTimeFormat(activeLocale, options).format(date);
}

/** A date and time in the active locale. */
export function formatDateTime(
  value: Date | string | number,
  options?: Intl.DateTimeFormatOptions,
): string {
  const date = toDate(value);
  if (!date) return '';
  return new Intl.DateTimeFormat(
    activeLocale,
    { dateStyle: 'short', timeStyle: 'short', ...options },
  ).format(date);
}

/** A time in the active locale. */
export function formatTime(
  value: Date | string | number,
  options?: Intl.DateTimeFormatOptions,
): string {
  const date = toDate(value);
  if (!date) return '';
  return new Intl.DateTimeFormat(activeLocale, {
    hour: '2-digit',
    minute: '2-digit',
    ...options,
  }).format(date);
}

/** A number in the active locale (1,234.5 rather than 1.234,5). */
export function formatNumber(value: number, options?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(activeLocale, options).format(value);
}

/** The formatters, bound to the app's language. */
export interface Formatters {
  date: (value: Date | string | number, options?: Intl.DateTimeFormatOptions) => string;
  dateTime: (value: Date | string | number, options?: Intl.DateTimeFormatOptions) => string;
  time: (value: Date | string | number, options?: Intl.DateTimeFormatOptions) => string;
  number: (value: number, options?: Intl.NumberFormatOptions) => string;
}

/**
 * The formatters, bound to the app's language.
 *
 * Use this in a component: it re-renders the component when the language
 * changes, so the dates and numbers on screen follow it.
 */
export function useFormat(): Formatters {
  const { locale, version } = useLocale();
  return useMemo<Formatters>(() => {
    const date = (
      value: Date | string | number,
      options?: Intl.DateTimeFormatOptions,
    ): string => {
      const d = toDate(value);
      if (!d) return '';
      return new Intl.DateTimeFormat(locale, options).format(d);
    };
    const time = (
      value: Date | string | number,
      options?: Intl.DateTimeFormatOptions,
    ): string => {
      const d = toDate(value);
      if (!d) return '';
      return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', ...options }).format(d);
    };
    const dateTime = (
      value: Date | string | number,
      options?: Intl.DateTimeFormatOptions,
    ): string => {
      const d = toDate(value);
      if (!d) return '';
      return new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short', ...options }).format(d);
    };
    const number = (value: number, options?: Intl.NumberFormatOptions): string =>
      new Intl.NumberFormat(locale, options).format(value);
    return { date, dateTime, time, number };
    // version participates so the formatters are rebuilt when i18next finishes
    // initializing and the language changes.
  }, [locale, version]);
}

export function initI18n(locale: string = DEFAULT_LOCALE): Promise<unknown> {
  if (i18next.isInitialized) {
    if (i18next.language !== locale) void i18next.changeLanguage(locale);
    return Promise.resolve();
  }
  return i18next.init({
    lng: locale,
    fallbackLng: DEFAULT_LOCALE,
    resources,
    interpolation: { escapeValue: false },
    returnNull: false,
    initImmediate: false,
  });
}

export interface LocaleContextValue {
  locale: string;
  version: number;
  setLocale: (locale: string) => void;
}

const LocaleContext = createContext<LocaleContextValue | null>(null);
const STORAGE_KEY = 'wg.locale';

function readStoredLocale(): string {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored && SUPPORTED_LOCALES.some((l) => l.id === stored)) return stored;
  } catch {
    /* ignore */
  }
  return DEFAULT_LOCALE;
}

export interface I18nProviderProps {
  children: ReactNode;
  /**
   * The locale to show, when the host owns it.
   *
   * The app keeps the locale in its settings so every window agrees; a
   * renderer that is not told otherwise falls back to the cached locale.
   */
  locale?: string;
  /** Called when the user picks another locale. */
  onLocaleChange?: (locale: string) => void;
}

export function I18nProvider({ children, locale: controlled, onLocaleChange }: I18nProviderProps) {
  const [cached, setCached] = useState(() => readStoredLocale());
  const [version, bump] = useState(0);
  const locale = controlled ?? cached;
  // The date and number helpers read this, so it is set before the children
  // render - the first frame after a language change is already in it.
  activeLocale = locale;

  useEffect(() => {
    activeLocale = locale;
    let active = true;
    void initI18n(locale).then(() => {
      if (active) bump((n) => n + 1);
    });
    return () => {
      active = false;
    };
  }, [locale]);

  const setLocale = useCallback(
    (next: string) => {
      // The cached locale is a fallback for windows that are not told the
      // app's locale; the host's write is what really persists the choice.
      try {
        localStorage.setItem(STORAGE_KEY, next);
      } catch {
        /* ignore */
      }
      setCached(next);
      onLocaleChange?.(next);
    },
    [onLocaleChange],
  );

  const value = useMemo(() => ({ locale, version, setLocale }), [locale, version, setLocale]);
  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>;
}

const FALLBACK_LOCALE_VALUE: LocaleContextValue = {
  locale: DEFAULT_LOCALE,
  version: 0,
  setLocale: () => undefined,
};

export function useLocale(): LocaleContextValue {
  return useContext(LocaleContext) ?? FALLBACK_LOCALE_VALUE;
}

export type TFn = (key: string, vars?: Record<string, string | number>) => string;

export function useT(): TFn {
  const { locale, version } = useLocale();
  return useCallback((key: string, vars?: Record<string, string | number>) => {
    const value = i18next.t(key, vars);
    return typeof value === 'string' ? value : key;
    // locale and version participate so components re-render when the language
    // changes or i18next finishes initializing.
  }, [locale, version]);
}

/** Translate a key, falling back to the literal English label when untranslated. */
export const T = memo(function T({ k, fallback }: { k: string; fallback?: string }) {
  const t = useT();
  const value = t(k);
  return <>{value === k && fallback ? fallback : value}</>;
});

/** The translated string for a key, falling back to the literal English label. */
export function useTString(k: string, fallback: string): string {
  const t = useT();
  const value = t(k);
  return value === k ? fallback : value;
}
