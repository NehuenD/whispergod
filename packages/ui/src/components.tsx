import { memo, useEffect, useRef, useState } from 'react';
import type { ButtonHTMLAttributes, ReactNode } from 'react';

type ButtonVariant = 'primary' | 'ghost' | 'subtle' | 'danger';
type ButtonSize = 'md' | 'icon';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  pill?: boolean;
}

export const Button = memo(function Button({
  variant = 'primary',
  size = 'md',
  pill,
  className = '',
  ...rest
}: ButtonProps) {
  const classes = [
    'wg-btn',
    variant !== 'primary' ? `wg-btn--${variant}` : '',
    size === 'icon' ? 'wg-btn--icon' : '',
    pill ? 'wg-btn--pill' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');
  return <button className={classes} {...rest} />;
});

export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`wg-card ${className}`.trim()}>{children}</div>;
}

export function CardHead({ children }: { children: ReactNode }) {
  return <div className="wg-card__head">{children}</div>;
}

export const Eyebrow = memo(function Eyebrow({ children }: { children: ReactNode }) {
  return <div className="wg-eyebrow">{children}</div>;
});

export const Badge = memo(function Badge({ children, tone }: { children: ReactNode; tone?: 'ok' | 'accent' }) {
  return <span className={`wg-badge${tone ? ` wg-badge--${tone}` : ''}`}>{children}</span>;
});

export function Switch({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="wg-switch"
      onClick={() => onChange(!checked)}
    />
  );
}

export function Keycap({ children }: { children: ReactNode }) {
  return <span className="wg-keycap">{children}</span>;
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="wg-field">
      <span>{label}</span>
      {children}
    </label>
  );
}

export interface TabItem {
  id: string;
  label: string;
  /** A short marker shown after the label (e.g. "Beta" for a provisional tab). */
  badge?: string;
}

export function Tabs({
  items,
  active,
  onChange,
}: {
  items: TabItem[];
  active: string;
  onChange: (id: string) => void;
}) {
  return (
    <div className="wg-tabs" role="tablist">
      {items.map((item) => (
        <button
          key={item.id}
          role="tab"
          aria-selected={active === item.id}
          className="wg-tab"
          onClick={() => onChange(item.id)}
        >
          {item.label}
          {item.badge ? <span className="wg-badge">{item.badge}</span> : null}
        </button>
      ))}
    </div>
  );
}

/** Dark photographic hero with a serif-italic emphasis word and a pill CTA. */
export function PromoBanner({
  title,
  emphasis,
  subtitle,
  cta,
  onCta,
  secondaryCta,
  onSecondaryCta,
  icons,
}: {
  title: string;
  emphasis?: string;
  subtitle?: string;
  cta?: string;
  onCta?: () => void;
  /** A second, quieter action next to the CTA. */
  secondaryCta?: string;
  onSecondaryCta?: () => void;
  /** A row of small illustrations floated above the copy. */
  icons?: ReactNode;
}) {
  return (
    <div className="wg-promo">
      {icons ? <div className="wg-promo__icons">{icons}</div> : null}
      <div className="wg-promo__copy">
        <div className="wg-promo__title">
          {title}
          {emphasis ? <em> {emphasis}</em> : null}
        </div>
        {subtitle ? <div className="wg-promo__sub">{subtitle}</div> : null}
        {cta || secondaryCta ? (
          <div className="wg-promo__actions">
            {cta ? (
              <button className="wg-promo__cta" onClick={onCta}>
                {cta}
              </button>
            ) : null}
            {secondaryCta ? (
              <button className="wg-promo__cta wg-promo__cta--ghost" onClick={onSecondaryCta}>
                {secondaryCta}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function StatBlock({ items }: { items: Array<{ value: string; label: string }> }) {
  return (
    <div className="wg-statblock">
      {items.map((it) => (
        <div className="wg-statblock__item" key={it.label}>
          <div className="wg-statblock__value">{it.value}</div>
          <div className="wg-statblock__label">{it.label}</div>
        </div>
      ))}
    </div>
  );
}

export const SectionHeader = memo(function SectionHeader({ title, action }: { title: string; action?: ReactNode }) {
  return (
    <div className="wg-sectionheader">
      <span className="wg-eyebrow">{title}</span>
      {action}
    </div>
  );
});

export function DateGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="wg-dategroup">
      <SectionHeader title={label} />
      <div className="wg-dategroup__rows">{children}</div>
    </div>
  );
}

export const ListRow = memo(function ListRow({
  title,
  meta,
  actions,
  children,
}: {
  title: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="wg-listrow">
      <div className="wg-listrow__main">
        <div className="wg-listrow__title">{title}</div>
        {meta ? <div className="wg-listrow__meta">{meta}</div> : null}
        {children}
      </div>
      {actions ? <div className="wg-listrow__actions">{actions}</div> : null}
    </div>
  );
});

/** Semi-arc gauge (e.g. words-per-minute with a percentile). */
export function Gauge({ value, max, label }: { value: number; max: number; label?: string }) {
  const pct = max > 0 ? Math.min(1, Math.max(0, value / max)) : 0;
  const length = Math.PI * 40;
  return (
    <svg className="wg-gauge" viewBox="0 0 100 58" width="132" height="76" role="img" aria-label={label}>
      <path d="M10 50 A40 40 0 0 1 90 50" fill="none" stroke="var(--border)" strokeWidth="8" strokeLinecap="round" />
      <path
        d="M10 50 A40 40 0 0 1 90 50"
        fill="none"
        stroke="var(--accent)"
        strokeWidth="8"
        strokeLinecap="round"
        strokeDasharray={`${pct * length} ${length}`}
      />
      <text x="50" y="44" textAnchor="middle" className="wg-gauge__value">
        {value}
      </text>
    </svg>
  );
}

/** GitHub-style heatmap grid; each cell level is 0..4. */
export function Heatmap({ cells }: { cells: Array<{ key: string; level: number }> }) {
  return (
    <div className="wg-heatmap" role="img">
      {cells.map((c) => (
        <span key={c.key} className={`wg-heatmap__cell l${Math.max(0, Math.min(4, c.level))}`} title={c.key} />
      ))}
    </div>
  );
}

export const EmptyState = memo(function EmptyState({
  title,
  hint,
  actions,
  children,
}: {
  title: string;
  hint?: string;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="wg-empty">
      <div className="wg-empty__title">{title}</div>
      {hint ? <div className="wg-empty__hint">{hint}</div> : null}
      {actions ? <div className="wg-empty__actions">{actions}</div> : null}
      {children}
    </div>
  );
});

/** Light explainer hero with a serif headline, example chips and a CTA. Dismissible per id. */
export function DismissibleHero({
  id,
  title,
  emphasis,
  body,
  chips,
  cta,
  onCta,
}: {
  id: string;
  title: string;
  emphasis?: string;
  body?: string;
  chips?: string[];
  cta?: string;
  onCta?: () => void;
}) {
  const key = `wg.hero.dismissed.${id}`;
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(key) === '1';
    } catch {
      return false;
    }
  });
  if (hidden) return null;
  return (
    <div className="wg-hero">
      <button
        className="wg-hero__close"
        aria-label="Dismiss"
        onClick={() => {
          try {
            localStorage.setItem(key, '1');
          } catch {
            /* ignore */
          }
          setHidden(true);
        }}
      >
        &#10005;
      </button>
      <div className="wg-hero__title">
        {title}
        {emphasis ? <em> {emphasis}</em> : null}
      </div>
      {body ? <div className="wg-hero__body">{body}</div> : null}
      {chips && chips.length > 0 ? (
        <div className="wg-hero__chips">
          {chips.map((c) => (
            <span className="wg-chip" key={c}>
              {c}
            </span>
          ))}
        </div>
      ) : null}
      {cta ? (
        <button className="wg-hero__cta" onClick={onCta}>
          {cta}
        </button>
      ) : null}
    </div>
  );
}

/** Shimmering placeholder used while a panel's data loads. */
export function Skeleton({ lines = 3, className = '' }: { lines?: number; className?: string }) {
  return (
    <div className={`wg-skeleton-group ${className}`.trim()} role="status" aria-busy="true" aria-label="Loading">
      {Array.from({ length: Math.max(1, lines) }).map((_, i) => (
        <div
          key={i}
          className="wg-skeleton wg-skeleton--line"
          style={{ width: lines > 1 && i === lines - 1 ? '62%' : '100%' }}
        />
      ))}
    </div>
  );
}

/**
 * Focus management for modal surfaces: moves focus inside when `active`,
 * traps Tab within the container, and (optionally) handles Escape. Returns
 * the ref to attach to the container element. Does not restore focus — callers own
 * that so they can return focus to the element that opened them.
 */
export function useFocusTrap<T extends HTMLElement>(active: boolean, onEscape?: () => void) {
  const ref = useRef<T | null>(null);
  const escapeRef = useRef(onEscape);
  escapeRef.current = onEscape;

  useEffect(() => {
    if (!active) return;
    const node = ref.current;
    if (!node) return;

    const tabbable = (): HTMLElement[] =>
      Array.from(
        node.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.offsetParent !== null || el === document.activeElement);

    tabbable()[0]?.focus();

    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        escapeRef.current?.();
        return;
      }
      if (e.key !== 'Tab') return;
      const items = tabbable();
      if (items.length === 0) {
        e.preventDefault();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first?.focus();
      }
    };

    node.addEventListener('keydown', onKey);
    return () => node.removeEventListener('keydown', onKey);
  }, [active]);

  return ref;
}

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

/**
 * A tooltip: a label that appears on hover and on keyboard focus.
 *
 * The label is also the accessible name, so a tooltip never carries
 * information that is only visible to a mouse user.
 */
export function Tooltip({
  label,
  children,
  placement = 'top',
}: {
  label: string;
  children: ReactNode;
  placement?: 'top' | 'bottom';
}) {
  const [open, setOpen] = useState(false);
  return (
    <span
      className="wg-tooltip-wrap"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
    >
      <span className="wg-tooltip-target" tabIndex={0} aria-label={label}>
        {children}
      </span>
      {open ? <span className={`wg-tooltip wg-tooltip--${placement}`}>{label}</span> : null}
    </span>
  );
}

/** A round initial-based avatar. */
export function Avatar({ name, src, size = 32 }: { name: string; src?: string | null; size?: number }) {
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');
  return (
    <span className="wg-avatar" style={{ width: size, height: size, fontSize: size * 0.4 }} title={name}>
      {src ? <img src={src} alt="" /> : initials || '·'}
    </span>
  );
}

/** A determinate progress bar. */
export function Progress({
  value,
  max = 100,
  label,
}: {
  value: number;
  max?: number;
  label?: string;
}) {
  const pct = max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0;
  return (
    <div
      className="wg-progress"
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={Math.round(value)}
    >
      <span className="wg-progress__fill" style={{ width: `${pct}%` }} />
    </div>
  );
}

/** A segmented control: a small set of mutually exclusive options. */
export function SegmentedControl({
  items,
  value,
  onChange,
  label,
}: {
  items: Array<{ id: string; label: string }>;
  value: string;
  onChange: (id: string) => void;
  label?: string;
}) {
  return (
    <div className="wg-segmented" role="group" aria-label={label}>
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="radio"
          aria-checked={value === item.id}
          className={`wg-segmented__item${value === item.id ? ' is-on' : ''}`}
          onClick={() => onChange(item.id)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

/** A hairline separator. */
export function Divider({ vertical = false }: { vertical?: boolean }) {
  return <div className={vertical ? 'wg-divider wg-divider--vertical' : 'wg-divider'} role="separator" />;
}

/**
 * A settings row: a title, a subtitle, the current value and a Change button
 * that reveals the control.
 *
 * The row is the shape the plan asks for - the control is hidden until the
 * user asks for it, so a long list of settings reads as a list of values
 * rather than a wall of inputs.
 */
export function SettingsRow({
  label,
  subtitle,
  value,
  children,
  onChange,
  testId,
}: {
  label: string;
  /** The line under the title that says what the setting is for. */
  subtitle?: string;
  /** The current value, shown until the control is revealed. */
  value?: ReactNode;
  /** The control the Change button reveals. */
  children: ReactNode;
  /** Called when the control's value changes. */
  onChange?: () => void;
  testId?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="wg-settingsrow" data-testid={testId}>
      <div className="wg-settingsrow__label">
        <div className="wg-settingsrow__title">{label}</div>
        {subtitle ? <div className="wg-settingsrow__sub">{subtitle}</div> : null}
      </div>
      <div className="wg-settingsrow__value">{value}</div>
      <button
        type="button"
        className="wg-btn wg-btn--subtle"
        aria-expanded={open}
        onClick={() => {
          setOpen((was) => !was);
          onChange?.();
        }}
      >
        {open ? 'Done' : 'Change'}
      </button>
      {open ? <div className="wg-settingsrow__control">{children}</div> : null}
    </div>
  );
}

/** A scroll container that fades its content at the edges. */
export function ScrollShadow({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <div className={`wg-scrollshadow ${className}`.trim()}>
      <div className="wg-scrollshadow__inner">{children}</div>
    </div>
  );
}

/** A tile for a media item (an image with a caption). */
export function MediaTile({
  src,
  alt,
  caption,
  onClick,
}: {
  src: string;
  alt: string;
  caption?: string;
  onClick?: () => void;
}) {
  return (
    <figure className="wg-mediatile">
      <img src={src} alt={alt} onClick={onClick} />
      {caption ? <figcaption>{caption}</figcaption> : null}
    </figure>
  );
}

/**
 * A mention chip: the name of a person, marked as a mention.
 *
 * The token format and the splitter live in `@whispergod/core` (they are
 * shared with the prompt that asks the model for mentions); this component
 * only renders a name.
 */
export function MentionChip({ name, onClick }: { name: string; onClick?: () => void }) {
  return (
    <span className="wg-mention" onClick={onClick} role={onClick ? 'button' : undefined} tabIndex={onClick ? 0 : undefined}>
      {name}
    </span>
  );
}

/** A page header: a title, an optional subtitle and a row of actions. */
export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
}) {
  return (
    <header className="wg-pageheader">
      <div>
        <h1 className="wg-pageheader__title">{title}</h1>
        {subtitle ? <div className="wg-pageheader__sub">{subtitle}</div> : null}
      </div>
      {actions ? <div className="wg-pageheader__actions">{actions}</div> : null}
    </header>
  );
}

/** A right-hand rail: a narrow column beside the main content. */
export function RightRail({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <aside className={`wg-rail ${className}`.trim()}>{children}</aside>;
}

/**
 * A split pane: a main column and a rail beside it.
 *
 * The rail collapses under the content on a narrow window, so the layout
 * never squeezes the content to nothing.
 */
export function SplitPane({
  main,
  rail,
  railWidth = 320,
}: {
  main: ReactNode;
  rail: ReactNode;
  railWidth?: number;
}) {
  return (
    <div className="wg-split" style={{ ['--wg-rail-w' as string]: `${railWidth}px` }}>
      <div className="wg-split__main">{main}</div>
      <RightRail>{rail}</RightRail>
    </div>
  );
}

/** The app shell: a title bar, a sidebar and the content column. */
export function AppShell({
  titlebar,
  sidebar,
  children,
}: {
  titlebar?: ReactNode;
  sidebar?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="wg-shell">
      {titlebar ? <div className="wg-shell__titlebar">{titlebar}</div> : null}
      <div className="wg-shell__body">
        {sidebar ? <div className="wg-shell__sidebar">{sidebar}</div> : null}
        <div className="wg-shell__content">{children}</div>
      </div>
    </div>
  );
}

/**
 * A windowed list: only the rows in view are rendered.
 *
 * The rows have a fixed height, which is what makes the windowing cheap -
 * there is no measuring pass and no layout thrash.
 */
export function VirtualizedList({
  items,
  itemHeight,
  height,
  renderItem,
  overscan = 4,
}: {
  items: Array<{ id: string }>;
  itemHeight: number;
  height: number;
  renderItem: (item: { id: string }, index: number) => ReactNode;
  overscan?: number;
}) {
  const [scrollTop, setScrollTop] = useState(0);
  const total = items.length * itemHeight;
  const first = Math.max(0, Math.floor(scrollTop / itemHeight) - overscan);
  const visible = Math.ceil(height / itemHeight) + overscan * 2;
  const rows = items.slice(first, first + visible);
  return (
    <div className="wg-vlist" style={{ height }} onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}>
      <div style={{ height: total, position: 'relative' }}>
        <div style={{ position: 'absolute', top: first * itemHeight, left: 0, right: 0 }}>
          {rows.map((item, index) => (
            <div key={item.id} style={{ height: itemHeight }}>
              {renderItem(item, first + index)}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}