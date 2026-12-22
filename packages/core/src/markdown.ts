import type { Meeting, MeetingSegment } from './meeting.js';

/** Escape the characters that could open a tag or an attribute. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Only these schemes may appear in a rendered link. */
const SAFE_LINK = /^(https?:|mailto:)/i;

/**
 * Render note markdown to HTML.
 *
 * A small renderer, not a full one: headings, paragraphs, bullet and numbered
 * lists, block quotes, fenced and inline code, bold, italic and links. The
 * source is HTML-escaped first, so a note can never inject markup - only the
 * tags this function adds are emitted, and a link with an unknown scheme is
 * left as plain text.
 */
export function renderNoteMarkdown(source: string): string {
  const text = typeof source === 'string' ? source : '';
  if (!text.trim()) return '';

  const blocks: string[] = [];
  const lines = escapeHtml(text).split(/\r?\n/);
  let i = 0;

  const flushParagraph = (buffer: string[]): void => {
    if (buffer.length === 0) return;
    blocks.push(`<p>${inline(buffer.join(' '))}</p>`);
    buffer.length = 0;
  };

  const paragraph: string[] = [];
  while (i < lines.length) {
    const line = lines[i] ?? '';
    // A fenced code block: the content is shown verbatim.
    if (/^\s*```/.test(line)) {
      flushParagraph(paragraph);
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i] ?? '')) {
        code.push(lines[i] ?? '');
        i += 1;
      }
      i += 1; // the closing fence
      blocks.push(`<pre><code>${code.join('\n')}</code></pre>`);
      continue;
    }
    // A heading.
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph(paragraph);
      const level = heading[1]?.length ?? 1;
      blocks.push(`<h${level}>${inline(heading[2] ?? '')}</h${level}>`);
      i += 1;
      continue;
    }
    // A block quote.
    if (/^\s*&gt;\s?/.test(line)) {
      flushParagraph(paragraph);
      const quote: string[] = [];
      while (i < lines.length && /^\s*&gt;\s?/.test(lines[i] ?? '')) {
        quote.push((lines[i] ?? '').replace(/^\s*&gt;\s?/, ''));
        i += 1;
      }
      blocks.push(`<blockquote>${inline(quote.join(' '))}</blockquote>`);
      continue;
    }
    // A list.
    if (/^\s*[-*]\s+/.test(line) || /^\s*\d+\.\s+/.test(line)) {
      flushParagraph(paragraph);
      const ordered = /^\s*\d+\.\s+/.test(line);
      const items: string[] = [];
      while (i < lines.length) {
        const item = lines[i] ?? '';
        const match = ordered ? /^\s*\d+\.\s+(.*)$/.exec(item) : /^\s*[-*]\s+(.*)$/.exec(item);
        if (!match) break;
        items.push(`<li>${inline(match[1] ?? '')}</li>`);
        i += 1;
      }
      blocks.push(`<${ordered ? 'ol' : 'ul'}>${items.join('')}</${ordered ? 'ol' : 'ul'}>`);
      continue;
    }
    // A blank line ends the paragraph.
    if (!line.trim()) {
      flushParagraph(paragraph);
      i += 1;
      continue;
    }
    paragraph.push(line.trim());
    i += 1;
  }
  flushParagraph(paragraph);

  return blocks.join('\n');
}

/** The inline markup of one line of already-escaped text. */
function inline(text: string): string {
  return text
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>')
    .replace(/(^|[^_\w])_([^_]+)_/g, '$1<em>$2</em>')
    .replace(/\[([^\]]*)\]\(([^)\s]*)\)/g, (match, label: string, url: string) =>
      SAFE_LINK.test(url) ? `<a href="${url}" rel="noreferrer noopener">${label}</a>` : match,
    );
}

/** Collapse newlines and strip leading heading markers before interpolation. */
function sanitizeHeadingText(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/^#+\s*/, '').trim();
}

/** Render a meeting as a self-contained Markdown document. */
export function meetingToMarkdown(meeting: Meeting, segments: MeetingSegment[]): string {
  const title = sanitizeHeadingText(meeting.title?.trim() || '') || 'Untitled meeting';
  const lines: string[] = [];
  lines.push(`# ${title}`);
  lines.push('');
  lines.push(`_${new Date(meeting.createdAt).toLocaleString()}_`);
  if (meeting.durationMs > 0) {
    const total = Math.round(meeting.durationMs / 1000);
    lines.push(`_Duration: ${Math.floor(total / 60)}m ${total % 60}s_`);
  }
  lines.push('');

  lines.push('## Summary');
  lines.push('');
  lines.push(meeting.summary?.trim() || '_No summary._');
  lines.push('');

  lines.push('## Action items');
  lines.push('');
  lines.push(meeting.actionItems?.trim() || '_None._');
  lines.push('');

  if (meeting.notes?.trim()) {
    lines.push('## Notes');
    lines.push('');
    lines.push(meeting.notes.trim());
    lines.push('');
  }

  lines.push('## Transcript');
  lines.push('');
  const ordered = [...segments].filter((s) => s.isFinal && s.text.trim()).sort((a, b) => a.startMs - b.startMs);
  if (ordered.length > 0) {
    for (const s of ordered) {
      const speaker = s.speaker ? sanitizeHeadingText(s.speaker) : '';
      lines.push(speaker ? `**${speaker}:** ${s.text.trim()}` : s.text.trim());
      lines.push('');
    }
  } else {
    lines.push(meeting.transcript?.trim() || '_No transcript._');
    lines.push('');
  }

  return `${lines.join('\n').trim()}\n`;
}
