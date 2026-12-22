/**
 * The bucket a style belongs to. The Styles page filters on this field, so a
 * style is in exactly the category the user put it in.
 */
export type StyleCategory = 'personal' | 'work' | 'email' | 'other';

/** Every category a style can be filed under, in tab order. */
export const STYLE_CATEGORIES: ReadonlyArray<{ id: StyleCategory; label: string }> = [
  { id: 'personal', label: 'Personal messages' },
  { id: 'work', label: 'Work messages' },
  { id: 'email', label: 'Email' },
  { id: 'other', label: 'Other' },
];

/**
 * A "My Voice" style: a named, reusable writing-style instruction applied to
 * dictated text (and to polish/Command Mode).
 *
 * `isDefault` does not mean "the style that is active": the active style is
 * `settings.formatting.styleId`. It means "the style used when no style is
 * selected", so the UI calls it the *fallback* style.
 */
export interface Style {
  id: string;
  name: string;
  /** The instruction injected into the formatting prompt. */
  prompt: string;
  /** The style used when no style is selected (the fallback). */
  isDefault: boolean;
  /** The category the style is filed under; null when it was never filed. */
  category: StyleCategory | null;
  createdAt: string;
  modifiedAt: string;
}

/** Built-in starter styles offered on first run. */
export const STARTER_STYLES: Array<Pick<Style, 'name' | 'prompt' | 'category'>> = [
  {
    name: 'Default',
    prompt: 'Clean up my speech into clear, natural written text. Keep my wording and tone.',
    category: 'other',
  },
  {
    name: 'Email',
    prompt:
      'Format as a well-structured email: a short greeting, a clear body, and a sign-off. Keep it professional but warm.',
    category: 'email',
  },
  {
    name: 'Code prompt',
    prompt:
      'This is a prompt for a coding assistant. Preserve technical terms, file names, variable names and code identifiers exactly. Keep it terse and imperative.',
    category: 'work',
  },
  {
    name: 'Chat',
    prompt: 'Rewrite as a short, casual chat message. Lowercase is fine, no greeting or sign-off.',
    category: 'personal',
  },
  {
    name: 'Notes',
    prompt: 'Capture this as concise structured notes: short lines or bullets, no filler.',
    category: 'work',
  },
];
