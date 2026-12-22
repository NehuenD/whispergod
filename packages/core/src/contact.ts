export interface Contact {
  id: string;
  name: string;
  /** Alternative spellings used to recognise this name in dictation. */
  aliases: string[];
  notes: string;
  createdAt: string;
  modifiedAt: string;
}

/** Split a comma/newline separated alias string into a deduped, trimmed list. */
export function normalizeAliases(input: string): string[] {
  return Array.from(new Set(input.split(/[,\n]/).map((s) => s.trim()).filter(Boolean)));
}

/**
 * The recognition vocabulary a contact contributes: the name plus every alias.
 *
 * A contact is a person the user mentions often, so these are the words
 * recognition should be biased toward ("Alex", "Al"). They are vocabulary,
 * not corrections — there is no misheard form to map from — so they are fed to
 * the ASR bias prompt as pinned terms rather than as dictionary entries.
 *
 * Order is stable (contacts in the order given, aliases after the name) and
 * duplicates are dropped case-insensitively so the same person spelled two
 * ways contributes one term.
 */
export function contactVocabulary(contacts: Contact[]): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const contact of contacts) {
    for (const term of [contact.name, ...contact.aliases]) {
      const trimmed = term.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      terms.push(trimmed);
    }
  }
  return terms;
}
