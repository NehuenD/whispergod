/** Typed names for the semantic design tokens (see tokens.css). */
export const tokens = {
  background: 'var(--background)',
  backgroundSecondary: 'var(--background-secondary)',
  backgroundTertiary: 'var(--background-tertiary)',
  card: 'var(--card)',
  popover: 'var(--popover)',
  primary: 'var(--primary)',
  primaryForeground: 'var(--primary-foreground)',
  foreground: 'var(--foreground)',
  foregroundSecondary: 'var(--foreground-secondary)',
  foregroundTertiary: 'var(--foreground-tertiary)',
  muted: 'var(--muted)',
  mutedForeground: 'var(--muted-foreground)',
  accent: 'var(--accent)',
  border: 'var(--border)',
  ring: 'var(--ring)',
  destructive: 'var(--destructive)',
  info: 'var(--info)',
  success: 'var(--success)',
  warning: 'var(--warning)',
} as const;

export type ThemeName = 'light' | 'dark';

/** Apply the theme to <html> (sets data-theme + color-scheme). */
export function applyTheme(theme: ThemeName): void {
  const root = document.documentElement;
  root.setAttribute('data-theme', theme);
  root.style.colorScheme = theme;
}

export const radii = {
  control: 'var(--radius-control)',
  card: 'var(--radius-card)',
  modal: 'var(--radius-modal)',
  pill: 'var(--radius-pill)',
} as const;
