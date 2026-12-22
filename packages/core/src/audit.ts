export type AuditEventType =
  | 'dictation_blocked'
  | 'settings_changed'
  | 'dictionary_upsert'
  | 'dictionary_delete'
  | 'dictionary_import'
  | 'meeting_export'
  | 'meeting_import'
  | 'automation_fired'
  | 'automation_target_missing'
  | 'audit_export'
  | 'audit_cleared'
  | 'data_erased'
  | 'data_export';

/** Every event type, in the order the filter control lists them. */
export const AUDIT_EVENT_TYPES: readonly AuditEventType[] = [
  'dictation_blocked',
  'settings_changed',
  'dictionary_upsert',
  'dictionary_delete',
  'meeting_export',
  'meeting_import',
  'automation_fired',
  'automation_target_missing',
  'audit_export',
  'audit_cleared',
  'data_erased',
  'data_export',
];

/**
 * How the audit log is narrowed down.
 *
 * The log grows with every action, so it has to be searchable: a free-text
 * query over the type, the detail and the metadata, an event type, and a
 * date range.
 */
export interface AuditFilter {
  /** Free text, matched against the type, the detail and the metadata. */
  query?: string;
  /** Only events of this type; empty means every type. */
  type?: string;
  /** Only events at or after this ISO timestamp. */
  from?: string;
  /** Only events at or before this ISO timestamp. */
  to?: string;
}

export interface AuditEvent {
  id: string;
  /** ISO timestamp. */
  at: string;
  type: AuditEventType;
  detail: string;
  metadata: Record<string, unknown> | null;
}

/** How an audit event type is shown to the user. */
export interface AuditEventLabel {
  /** The human label for the event. */
  label: string;
  /** A short badge, for the events worth spotting in a long log. */
  badge?: { text: string; tone: 'info' | 'warn' };
}

/**
 * A human label for every audit event type.
 *
 * The raw enum is a machine name: it is what the log stores and what a
 * support request should quote, but it is not what a person should read.
 */
export const AUDIT_EVENT_LABELS: Record<AuditEventType, AuditEventLabel> = {
  dictation_blocked: { label: 'Dictation blocked', badge: { text: 'blocked', tone: 'warn' } },
  settings_changed: { label: 'Settings changed', badge: { text: 'changed', tone: 'info' } },
  dictionary_upsert: { label: 'Dictionary entry added' },
  dictionary_delete: { label: 'Dictionary entry deleted' },
  meeting_export: { label: 'Meeting exported', badge: { text: 'export', tone: 'info' } },
  meeting_import: { label: 'Meeting imported', badge: { text: 'import', tone: 'info' } },
  automation_fired: { label: 'Automation ran' },
  automation_target_missing: { label: 'Automation target missing', badge: { text: 'missing', tone: 'warn' } },
  audit_export: { label: 'Audit log exported', badge: { text: 'export', tone: 'info' } },
  audit_cleared: { label: 'Audit log cleared', badge: { text: 'cleared', tone: 'warn' } },
  data_export: { label: 'Data exported', badge: { text: 'export', tone: 'info' } },
  data_erased: { label: 'All local data deleted', badge: { text: 'deleted', tone: 'warn' } },
  dictionary_import: { label: 'Dictionary imported', badge: { text: 'import', tone: 'info' } },
};

function csvField(value: string): string {
  // Neutralize CSV formula injection: prefix a single quote when the field
  // begins with a formula/special character recognized by spreadsheet apps.
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Serialize audit events as RFC-4180 CSV (header included). */
export function auditToCsv(events: AuditEvent[]): string {
  // The event id is the first column so an exported row can be traced back to
  // a record in the log.
  const header = 'id,at,type,detail,metadata';
  const rows = events.map((e) =>
    [e.id, e.at, e.type, e.detail, e.metadata ? JSON.stringify(e.metadata) : ''].map(csvField).join(','),
  );
  // RFC 4180 separates records with CRLF.
  return [header, ...rows].join('\r\n');
}
