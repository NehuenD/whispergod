import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditToCsv, AUDIT_EVENT_LABELS } from '../src/audit.js';
import type { AuditEvent, AuditEventType } from '../src/audit.js';

function event(over: Partial<AuditEvent>): AuditEvent {
  return { id: 'e', at: '2026-10-12T00:00:00.000Z', type: 'dictation_blocked', detail: 'x', metadata: null, ...over };
}

/** RFC 4180 records are separated by CRLF. */
function rows(csv: string): string[] {
  return csv.split('\r\n');
}

test('auditToCsv writes a header and one row per event', () => {
  const csv = auditToCsv([event({}), event({ id: 'e2', type: 'audit_export' })]);
  const lines = rows(csv);
  assert.equal(lines[0], 'id,at,type,detail,metadata');
  assert.equal(lines.length, 3);
});

test('auditToCsv records the event id in the first column', () => {
  const csv = auditToCsv([event({ id: 'abc123' })]);
  assert.equal(rows(csv)[1], 'abc123,2026-10-12T00:00:00.000Z,dictation_blocked,x,');
});

test('auditToCsv separates records with CRLF', () => {
  const csv = auditToCsv([event({}), event({ id: 'e2' })]);
  assert.ok(csv.includes('\r\n'));
  assert.ok(!/[^\r]\n/.test(csv));
});

test('auditToCsv quotes fields containing commas, quotes or newlines', () => {
  const csv = auditToCsv([event({ detail: 'a, "b"\n c' })]);
  const row = rows(csv)[1] ?? '';
  assert.ok(row.includes('"a, ""b""'));
});

test('auditToCsv serializes metadata as JSON', () => {
  const csv = auditToCsv([event({ metadata: { app: 'Slack' } })]);
  assert.ok(csv.includes('Slack'));
  assert.ok(csv.includes('app'));
  assert.ok(csv.includes('""')); // JSON quotes are CSV-escaped
});

test('auditToCsv handles an empty log', () => {
  assert.equal(auditToCsv([]), 'id,at,type,detail,metadata');
});

test('auditToCsv neutralizes CSV formula injection', () => {
  const lines = rows(
    auditToCsv([
      event({ id: 'a', detail: '=SUM(A1:A2)' }),
      event({ id: 'b', detail: '+1+1' }),
      event({ id: 'c', detail: '-2+3' }),
      event({ id: 'd', detail: '@cmd' }),
      event({ id: 'e', detail: '\tpayload' }),
    ]),
  );
  assert.ok(lines[1]?.includes("'=SUM(A1:A2)"), lines[1]);
  assert.ok(lines[2]?.includes("'+1+1"), lines[2]);
  assert.ok(lines[3]?.includes("'-2+3"), lines[3]);
  assert.ok(lines[4]?.includes("'@cmd"), lines[4]);
  assert.ok(lines[5]?.includes("'\tpayload"), lines[5]);
});

test('auditToCsv still RFC-4180-quotes neutralized fields with commas', () => {
  const lines = rows(auditToCsv([event({ id: 'q', detail: '=HYPERLINK("x","y"),z' })]));
  assert.ok(lines[1]?.includes("'=HYPERLINK"), lines[1]);
  assert.ok(lines[1]?.includes('""'), lines[1]);
  assert.ok(lines[1]?.startsWith('q,'), lines[1]);
});

test('auditToCsv neutralizes fields beginning with a carriage return (C5)', () => {
  const row = rows(auditToCsv([event({ id: 'cr', detail: '\rpayload' })]))[1] ?? '';
  assert.ok(row.includes("'\rpayload"), row);
});

test('every audit event type has a human label', () => {
  const types: AuditEventType[] = [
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
    'data_export',
  ];
  for (const type of types) {
    const label = AUDIT_EVENT_LABELS[type];
    assert.ok(label, `no label for ${type}`);
    assert.ok(label.label.trim().length > 0, `empty label for ${type}`);
    assert.notEqual(label.label, type, `${type} is not humanised`);
  }
});
