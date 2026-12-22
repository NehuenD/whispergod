import { memo } from 'react';
import type { ReactNode } from 'react';

/**
 * A small, safe Markdown subset for the chat bubble.
 *
 * The assistant's answers are Markdown; the user's messages are not. This
 * renders headings, lists, fenced and inline code, bold, italic and links, and
 * nothing else: no raw HTML is ever interpreted (React escapes the text), and
 * a link is only rendered when its target is an http(s) URL.
 */

/** Only these schemes are ever turned into a link. */
function safeHref(url: string): string | null {
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  return trimmed;
}

/** The inline elements, in the order they are matched. */
const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*)|(_[^_\n]+_)|(\[[^\]\n]+\]\([^)\s]+\))/g;

/** Render the inline part of a line: code, bold, italic and links. */
function renderInline(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let n = 0;
  INLINE.lastIndex = 0;
  let match = INLINE.exec(text);
  while (match) {
    if (match.index > last) out.push(text.slice(last, match.index));
    const [whole, code, bold, italic, underscore, link] = match;
    const id = `${key}-${n++}`;
    if (code) {
      out.push(<code key={id}>{code.slice(1, -1)}</code>);
    } else if (bold) {
      out.push(<strong key={id}>{bold.slice(2, -2)}</strong>);
    } else if (italic) {
      out.push(<em key={id}>{italic.slice(1, -1)}</em>);
    } else if (underscore) {
      out.push(<em key={id}>{underscore.slice(1, -1)}</em>);
    } else if (link) {
      const [, label, target] = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(link) ?? [];
      const href = target ? safeHref(target) : null;
      out.push(
        href ? (
          <a key={id} href={href} target="_blank" rel="noreferrer noopener">
            {label ?? target}
          </a>
        ) : (
          <span key={id}>{label ?? target}</span>
        ),
      );
    } else {
      out.push(whole);
    }
    last = match.index + whole.length;
    match = INLINE.exec(text);
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Is this line a list item, and of which kind? */
function listItem(line: string): { ordered: boolean; text: string } | null {
  const bullet = /^[-*+]\s+(.*)$/.exec(line);
  if (bullet) return { ordered: false, text: bullet[1] ?? '' };
  const numbered = /^\d+[.)]\s+(.*)$/.exec(line);
  if (numbered) return { ordered: true, text: numbered[1] ?? '' };
  return null;
}

/**
 * Render a Markdown document as React elements.
 *
 * Memoised: the chat page re-renders on every keystroke in the question box and
 * on every streamed delta, and parsing the whole conversation again each time
 * was pure work — the text of an existing turn never changes, so the component
 * is skipped.
 */
function MarkdownView({ text }: { text: string }) {
  const lines = text.split('\n');
  const out: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';

    // A fenced code block: the content is shown verbatim.
    if (/^\s*```/.test(line)) {
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i] ?? '')) {
        body.push(lines[i] ?? '');
        i += 1;
      }
      i += 1; // the closing fence
      out.push(
        <pre key={`m${key++}`}>
          <code>{body.join('\n')}</code>
        </pre>,
      );
      continue;
    }

    // A heading.
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = Math.min(6, (heading[1] ?? '#').length);
      const content = renderInline(heading[2] ?? '', `h${key}`);
      out.push(
        <p key={`m${key++}`} className="wg-md-heading" data-level={level}>
          {content}
        </p>,
      );
      i += 1;
      continue;
    }

    // A list: every consecutive item of the same kind is one list.
    const first = listItem(line);
    if (first) {
      const ordered = first.ordered;
      const items: string[] = [];
      while (i < lines.length) {
        const item = listItem(lines[i] ?? '');
        if (!item || item.ordered !== ordered) break;
        items.push(item.text);
        i += 1;
      }
      const children = items.map((item, n) => <li key={`li${key}-${n}`}>{renderInline(item, `li${key}-${n}`)}</li>);
      out.push(
        ordered ? (
          <ol key={`m${key++}`}>{children}</ol>
        ) : (
          <ul key={`m${key++}`}>{children}</ul>
        ),
      );
      continue;
    }

    // A blank line separates the blocks.
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // A paragraph: every line until a blank line or a new block.
    const paragraph: string[] = [];
    while (i < lines.length) {
      const current = lines[i] ?? '';
      if (!current.trim() || listItem(current) || /^(#{1,6})\s+/.test(current) || /^\s*```/.test(current)) break;
      paragraph.push(current);
      i += 1;
    }
    out.push(<p key={`m${key++}`}>{renderInline(paragraph.join('\n'), `p${key}`)}</p>);
  }

  return <div className="wg-md">{out}</div>;
}

/** The exported component: the parser above, skipped when `text` is unchanged. */
export const Markdown = memo(MarkdownView);
