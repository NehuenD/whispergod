import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { I18nProvider } from '@whispergod/ui';

/**
 * The app's language, read from the settings.
 *
 * The locale lives in the settings rather than in a renderer's local storage,
 * so every window - the hub, the status bar, the overlay, the Notetaker - shows
 * the same language, and changing it in Settings changes it everywhere.
 */
export function useAppLocale(): string {
  const [locale, setLocale] = useState('en');
  useEffect(() => {
    let cancelled = false;
    const apply = (settings: { uiLocale?: string }): void => {
      if (!cancelled && settings.uiLocale) setLocale(settings.uiLocale);
    };
    void window.whispergod.getSettings().then(apply).catch(() => undefined);
    // The settings broadcast reaches every window, so a language change in the
    // hub reaches the surfaces that are already open.
    return window.whispergod.onSettingsChanged(apply);
  }, []);
  return locale;
}

/**
 * Wrap a renderer surface in the app's locale.
 *
 * Without this the `useLocale()` hook falls back to a no-op: the surface can
 * read a locale but cannot change one, and it never follows the app's choice.
 */
export function AppLocaleProvider({ children }: { children: ReactNode }) {
  const locale = useAppLocale();
  return <I18nProvider locale={locale}>{children}</I18nProvider>;
}
