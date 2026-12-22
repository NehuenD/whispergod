/**
 * Original asset slots.
 *
 * All artwork here is original to whispergod. This
 * module is the single registry of asset "slots" — where an icon, illustration,
 * logo, sound, lottie or font belongs — plus the shipped originals. Open slots
 * exist so future art can drop in without hunting through renderers.
 */

export type AssetKind =
  | 'logo'
  | 'app-logo'
  | 'icon'
  | 'illustration'
  | 'sound'
  | 'lottie'
  | 'font'
  | 'video';

export interface AssetSlot {
  id: string;
  kind: AssetKind;
  description: string;
  status: 'shipped' | 'slot-open';
}

/** Every asset slot in the product. `slot-open` entries have no art yet. */
export const ASSET_SLOTS: readonly AssetSlot[] = [
  { id: 'logo.mark', kind: 'logo', description: 'App mark: rounded square + equalizer bars.', status: 'shipped' },
  { id: 'logo.app', kind: 'app-logo', description: 'The app-logo family: the mark alone, the mark with the wordmark, and the tray variant.', status: 'shipped' },
  { id: 'illustration.empty.dictation', kind: 'illustration', description: 'Empty state for the Dictation home.', status: 'shipped' },
  { id: 'illustration.empty.meetings', kind: 'illustration', description: 'Empty state for the Notetaker.', status: 'shipped' },
  { id: 'illustration.first-summary', kind: 'illustration', description: 'First-summary celebration (CSS-built today).', status: 'shipped' },
  { id: 'illustration.stats.dictation', kind: 'illustration', description: 'Dictation stats-card artwork: a speaker at a microphone (transparent PNG in the hub renderer).', status: 'shipped' },
  { id: 'illustration.marketing', kind: 'illustration', description: 'Onboarding/marketing illustration: the mark over a page of text.', status: 'shipped' },
  { id: 'art.tray', kind: 'app-logo', description: 'The tray glyph (16px-friendly variant of the mark).', status: 'shipped' },
  { id: 'video.promo', kind: 'video', description: 'A short product video; the poster frame ships as SVG.', status: 'slot-open' },
  { id: 'sound.pack', kind: 'sound', description: 'Status bar cues, synthesized with Web Audio (no files).', status: 'shipped' },
  { id: 'icon.custom-set', kind: 'icon', description: 'Custom named icon set beyond lucide.', status: 'shipped' },
  { id: 'lottie.celebration', kind: 'lottie', description: 'Optional lottie for celebrations.', status: 'slot-open' },
  { id: 'font.display', kind: 'font', description: 'Display serif for hero headlines (original face).', status: 'slot-open' },
];

/** The app mark: a rounded square with three equalizer bars. */
export function LogoMark({ size = 22, className = '' }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" className={className} aria-hidden="true">
      <rect x="1.5" y="1.5" width="29" height="29" rx="8.5" stroke="currentColor" strokeWidth="2.4" />
      <g stroke="currentColor" strokeWidth="2.8" strokeLinecap="round">
        <path d="M11 13v6" />
        <path d="M16 9.5v13" />
        <path d="M21 13v6" />
      </g>
    </svg>
  );
}

/** Empty-state illustration for the Dictation home. */
export function DictationIllustration({ size = 96 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 96 96" fill="none" aria-hidden="true">
      <rect x="34" y="16" width="28" height="44" rx="14" stroke="currentColor" strokeWidth="2.6" />
      <path d="M26 46a22 22 0 0 0 44 0" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" />
      <path d="M48 68v10M38 80h20" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" />
      <g stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" opacity="0.55">
        <path d="M20 38v8M14 40v4M76 38v8M82 40v4" />
      </g>
    </svg>
  );
}

/** Empty-state illustration for the Notetaker. */
export function MeetingIllustration({ size = 96 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 96 96" fill="none" aria-hidden="true">
      <rect x="16" y="22" width="64" height="46" rx="10" stroke="currentColor" strokeWidth="2.6" />
      <circle cx="34" cy="40" r="6" stroke="currentColor" strokeWidth="2.4" />
      <circle cx="58" cy="40" r="6" stroke="currentColor" strokeWidth="2.4" />
      <path d="M26 58c4-5 12-5 16 0M50 58c4-5 12-5 16 0" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
      <path d="M48 68v8M38 76h20" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" />
    </svg>
  );
}

/**
 * The app-logo family: the mark alone or with the wordmark.
 *
 * The wordmark is the product's own name set in the UI font, so there is no
 * font file to ship.
 */
export function AppLogo({ size = 22, withWordmark = false }: { size?: number; withWordmark?: boolean }) {
  return (
    <span className="wg-applogo">
      <LogoMark size={size} />
      {withWordmark ? (
        <span className="wg-applogo__word">
          whisper<span>god</span>
        </span>
      ) : null}
    </span>
  );
}

/**
 * The tray glyph: the mark simplified to two bars, so it stays legible at the
 * 16 pixels the Windows tray gives it.
 */
export function TrayIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="1" y="1" width="14" height="14" rx="4" stroke="currentColor" strokeWidth="1.5" />
      <g stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
        <path d="M5 6.5v3" />
        <path d="M8 4.5v7" />
        <path d="M11 6.5v3" />
      </g>
    </svg>
  );
}

/** The marketing illustration: the mark over a page of dictated text. */
export function MarketingIllustration({ size = 120 }: { size?: number }) {
  return (
    <svg width={size} height={size * 0.75} viewBox="0 0 120 90" fill="none" aria-hidden="true">
      <rect x="18" y="10" width="84" height="70" rx="8" stroke="currentColor" strokeWidth="2.2" />
      <g stroke="currentColor" strokeWidth="2" strokeLinecap="round" opacity="0.5">
        <path d="M30 26h46M30 36h60M30 46h52M30 56h38" />
      </g>
      <g stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
        <path d="M74 30v10M82 24v22M90 30v10" />
      </g>
      <path d="M66 62h34" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
      <path d="M83 55l7 7-7 7" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
