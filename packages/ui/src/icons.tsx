/**
 * Original line-icon set for whispergod (24×24, stroke = currentColor).
 * Small, dependency-free, and drawn for this project (no third-party artwork).
 */

const PATHS: Record<string, string[]> = {
  mic: ['M12 2a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z', 'M5 11a7 7 0 0 0 14 0', 'M12 18v4', 'M8 22h8'],
  notetaker: ['M4 6h11a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z', 'M17 10l5-3v10l-5-3Z'],
  insights: ['M4 20V10', 'M10 20V4', 'M16 20v-7', 'M22 20H2'],
  dictionary: ['M4 5a2 2 0 0 1 2-2h13v18H6a2 2 0 0 1-2-2Z', 'M19 3v18'],
  snippets: ['M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z', 'M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z', 'M20 4 8.5 15.5', 'M14.5 14.5 20 20'],
  style: ['M4 7V5h16v2', 'M12 5v14', 'M9 19h6'],
  transforms: ['M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9Z', 'M19 15l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8Z'],
  scratchpad: ['M6 3h11a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6Z', 'M6 3a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2', 'M9 3v18'],
  tasks: ['M4 6l2 2 3-3', 'M4 14l2 2 3-3', 'M13 7h7', 'M13 15h7'],
  notes: ['M6 3h12v18l-3-2-3 2-3-2-3 2Z', 'M9 8h6', 'M9 12h6'],
  chat: ['M4 5h16v11H8l-4 4Z'],
  contacts: ['M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z', 'M3 19a6 6 0 0 1 12 0', 'M17 8h4', 'M17 12h4'],
  audit: ['M12 3l7 3v5c0 4-3 7-7 8-4-1-7-4-7-8V6Z', 'M9 12l2 2 4-4'],
  org: ['M4 21V4h10v17', 'M14 9h6v12', 'M7 8h2', 'M7 12h2', 'M7 16h2'],
  automations: ['M13 2 4 14h7l-1 8 9-12h-7Z'],
  settings: [
    'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
    'M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-2.7 1.1V21a2 2 0 1 1-4 0v-.1A1.6 1.6 0 0 0 7 19.4l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.6 1.6 0 0 0 3 14a2 2 0 1 1 0-4h.1A1.6 1.6 0 0 0 4.6 8L4.5 7.9a2 2 0 1 1 2.8-2.8l.1.1A1.6 1.6 0 0 0 10 4.6V4a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 2.7 1.1l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0 1.1 2.7H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1Z',
  ],
  help: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 .9-1 1.7', 'M12 17h.01'],
  bell: ['M6 9a6 6 0 1 1 12 0c0 5 2 6 2 6H4s2-1 2-6Z', 'M10.5 20a1.5 1.5 0 0 0 3 0'],
  panel: ['M4 4h16v16H4Z', 'M9 4v16'],
  user: ['M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z', 'M4 21a8 8 0 0 1 16 0'],
  invite: ['M12 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z', 'M5 20a7 7 0 0 1 11-5.7', 'M18 8v6', 'M15 11h6'],
  gift: ['M4 11h16v9H4Z', 'M2 7h20v4H2Z', 'M12 7v13', 'M12 7c-1-3-5-3-5-1s3 1 5 1c2 0 5-.5 5-1s-4-2-5 1'],
  search: ['M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z', 'M21 21l-4.3-4.3'],
  plus: ['M12 5v14', 'M5 12h14'],
  calendar: ['M4 5h16v16H4Z', 'M4 9h16', 'M8 3v4', 'M16 3v4'],
};

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 18, className = '' }: { name: IconName | string; size?: number; className?: string }) {
  const paths = PATHS[name] ?? PATHS['help'] ?? [];
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      {paths.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}
