/**
 * Scratchpad document model.
 *
 * The scratchpad is stored as a single string (schema-compatible with the
 * original single-buffer format). To support tabs, the string may be a small
 * JSON envelope: `{ "v": 1, "tabs": [...], "activeId": "..." }`. Anything that
 * is not a valid envelope is treated as one legacy tab whose content is the raw
 * string, so existing data keeps working.
 */

export interface ScratchpadTab {
  id: string;
  title: string;
  content: string;
  updatedAt: string;
}

export interface ScratchpadDoc {
  version: 1;
  tabs: ScratchpadTab[];
  activeId: string;
}

const VERSION = 1;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function coerceTab(value: unknown): ScratchpadTab | null {
  if (!isRecord(value)) return null;
  const id = typeof value.id === 'string' && value.id ? value.id : null;
  if (!id) return null;
  return {
    id,
    title: typeof value.title === 'string' ? value.title : 'Scratch',
    content: typeof value.content === 'string' ? value.content : '',
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : new Date().toISOString(),
  };
}

/** A fresh scratchpad with a single empty tab. */
export function createScratchpadDoc(now = new Date().toISOString()): ScratchpadDoc {
  const tab: ScratchpadTab = { id: 'scratch', title: 'Scratch', content: '', updatedAt: now };
  return { version: VERSION, tabs: [tab], activeId: tab.id };
}

/** Parse stored scratchpad text into a document, migrating legacy strings. */
export function parseScratchpadDoc(raw: string): ScratchpadDoc {
  const text = typeof raw === 'string' ? raw : '';
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (obj && obj.v === VERSION && Array.isArray(obj.tabs)) {
        const tabs = obj.tabs.map(coerceTab).filter((t): t is ScratchpadTab => t !== null);
        if (tabs.length > 0) {
          const requested = typeof obj.activeId === 'string' ? obj.activeId : '';
          const activeId = tabs.some((t) => t.id === requested) ? requested : tabs[0]!.id;
          return { version: VERSION, tabs, activeId };
        }
      }
    } catch {
      /* not an envelope: fall through to the legacy single-tab form */
    }
  }
  const tab: ScratchpadTab = {
    id: 'scratch',
    title: 'Scratch',
    content: text,
    updatedAt: new Date().toISOString(),
  };
  return { version: VERSION, tabs: [tab], activeId: tab.id };
}

/** Serialize a document back into the stored string form. */
export function serializeScratchpadDoc(doc: ScratchpadDoc): string {
  return JSON.stringify({ v: VERSION, tabs: doc.tabs, activeId: doc.activeId });
}

/**
 * The largest scratchpad document that can be stored.
 *
 * The scratchpad is one string in the database, so it has a cap. The
 * renderer needs it too: an image is inlined as a base64 data URL, so the
 * document can outgrow the cap while the image is still "small enough".
 */
export const MAX_SCRATCHPAD_LENGTH = 1_000_000;

/**
 * The largest image that can be inlined in the scratchpad.
 *
 * A base64 data URL is about four thirds of the raw image, and the document
 * has to hold the text as well, so the raw cap is well under a quarter of
 * the document cap. The old 2 MB cap let an image through that the store
 * then refused, and the note was lost.
 */
export const MAX_SCRATCHPAD_IMAGE_BYTES = 700_000;

/** Convenience: the active tab (falling back to the first, then a default). */
export function activeScratchpadTab(doc: ScratchpadDoc): ScratchpadTab {
  const active = doc.tabs.find((t) => t.id === doc.activeId) ?? doc.tabs[0];
  return active ?? { id: 'scratch', title: 'Scratch', content: '', updatedAt: new Date().toISOString() };
}

// ---------------------------------------------------------------------------
// Images
//
// An image pasted into a tab used to be kept inline, as a base64 data URL in
// the text. That made the whole scratchpad document a multi-megabyte string
// that was re-sent on every keystroke, and it overflowed the IPC payload
// cap, so the save was rejected and the text was lost on reopen.
//
// The images are stored on their own and the text keeps a marker instead. The
// marker is derived from the image bytes, so the same picture is stored once
// and the text says which one it means.
// ---------------------------------------------------------------------------

/** One image embedded in a scratchpad tab. */
export interface ScratchpadImage {
  /** A stable id derived from the image bytes. */
  id: string;
  /** The image as a data URL. */
  dataUrl: string;
}

/** The marker that stands in for an inline image in the stored text. */
const IMAGE_MARKER = 'wg-image:';

/** A markdown image whose target is a base64 data URL. */
const DATA_IMAGE = /!\[([^\]]*)\]\(data:([a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)\)/g;

/** A marker in stored text, and the id it names. */
const IMAGE_REFERENCE = /wg-image:([a-f0-9]{16})/g;

/**
 * A stable id for an image, derived from its bytes.
 *
 * Two rounds of a different FNV-1a variant, so the id is stable across saves
 * and does not depend on the order the images were pasted in.
 */
export function scratchpadImageId(dataUrl: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < dataUrl.length; i++) {
    const c = dataUrl.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b + c + i, 0x85ebca6b) >>> 0;
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

/**
 * Split the inline images out of a piece of text.
 *
 * The returned text keeps a marker where each image was; the images are
 * returned separately so they can be stored on their own.
 */
export function splitScratchpadImages(content: string): { content: string; images: ScratchpadImage[] } {
  const images: ScratchpadImage[] = [];
  const seen = new Set<string>();
  const stripped = content.replace(DATA_IMAGE, (_match, alt: string, mime: string, base64: string) => {
    const dataUrl = `data:${mime};base64,${base64}`;
    const id = scratchpadImageId(dataUrl);
    if (!seen.has(id)) {
      seen.add(id);
      images.push({ id, dataUrl });
    }
    return `![${alt}](${IMAGE_MARKER}${id})`;
  });
  return { content: stripped, images };
}

/** Put the stored images back into a piece of text. */
export function joinScratchpadImages(content: string, images: Record<string, string>): string {
  return content.replace(IMAGE_REFERENCE, (marker, id: string) => {
    const dataUrl = images[id];
    return dataUrl ? marker.replace(`${IMAGE_MARKER}${id}`, dataUrl) : marker;
  });
}

/** The ids of the images a stored document refers to. */
export function scratchpadImageIds(content: string): string[] {
  const ids = new Set<string>();
  for (const match of content.matchAll(IMAGE_REFERENCE)) {
    if (match[1]) ids.add(match[1]);
  }
  return [...ids];
}
