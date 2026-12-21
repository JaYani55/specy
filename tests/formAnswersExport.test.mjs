/**
 * Unit tests for the form-answers export helpers
 * (src/lib/formAnswersExport.ts) backing the Export dropdown on the
 * /forms/:formId/answers page — CSV escaping/round-tripping and Markdown
 * table rendering for the value shapes stored in FormAnswerRecord.answers.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFormAnswersCsv,
  buildFormAnswersMarkdown,
  buildFormAnswersExport,
} from '../src/lib/formAnswersExport.ts';

const form = {
  id: 'form-1',
  name: 'Contact Form',
  slug: 'contact-form',
  schema: {
    message: { name: 'message', type: 'textarea', label: 'Your message', order: 2 },
    email: { name: 'email', type: 'email', label: 'E-Mail', order: 1 },
    topics: { name: 'topics', type: 'multi-select', label: 'Topics', options: ['a', 'b'], order: 3 },
  },
};

const answers = [
  {
    id: 'a1',
    form_id: 'form-1',
    submitted_by: 'user-1',
    submitter_name: null,
    answers: {
      email: 'a@example.com',
      message: 'Line1\nLine2, with "quotes" and, commas',
      topics: ['a', 'b'],
    },
    source_slug: 'landing',
    submitted_via: 'share',
    ip_address: null,
    user_agent: null,
    created_at: '2026-01-02T03:04:05.000Z',
  },
  {
    id: 'a2',
    form_id: 'form-1',
    submitted_by: null,
    submitter_name: 'Anonymous',
    answers: {
      email: 'b@example.com',
      message: 'ok | pipe',
      // Unregistered field (not in form.schema) must still get a column.
      extra_field: { name: 'upload.png', path: 'x', url: 'u', bucket: 'b', content_type: null, size: 1 },
    },
    source_slug: null,
    submitted_via: 'api',
    ip_address: null,
    user_agent: null,
    created_at: '2026-01-03T03:04:05.000Z',
  },
];

test('CSV export renders header with metadata + schema-ordered field columns', () => {
  const csv = buildFormAnswersCsv(form, answers).replace(/^\uFEFF/, '');
  const lines = csv.split('\r\n').filter(Boolean);
  assert.equal(lines.length, 3);
  const header = lines[0].split(',');
  assert.deepEqual(header.slice(0, 4), ['submitted_at', 'submitted_via', 'source_slug', 'submitted_by']);
  // Schema order: email (1) before message (2) before topics (3), labels as headers.
  const fieldHeaders = header.slice(4);
  assert.deepEqual(fieldHeaders, ['E-Mail', 'Your message', 'Topics', 'extra_field']);
});

test('CSV export escapes quotes, commas and newlines so cells round-trip', () => {
  const csv = buildFormAnswersCsv(form, answers).replace(/^\uFEFF/, '');
  const row1 = csv.split('\r\n').filter(Boolean)[1];
  // The whole multi-line cell is quoted with doubled inner quotes.
  assert.ok(row1.includes('"Line1\nLine2, with ""quotes"" and, commas"'));
  // Array values joined with "; "; trailing empty cell from the extra_field column (row 2's unregistered field).
  assert.ok(row1.endsWith('a; b,'));
});

test('CSV export serializes booleans, file values and nulls', () => {
  const csv = buildFormAnswersCsv(
    { ...form, schema: { consent: { name: 'consent', type: 'checkbox', label: 'Consent' } } },
    [{
      ...answers[0],
      answers: { consent: true, file: { name: 'doc.pdf', path: 'p', url: 'u', bucket: 'b', content_type: null, size: null }, empty: null },
    }],
  );
  const row = csv.split('\r\n').filter(Boolean)[1];
  assert.ok(row.includes('true'));
  assert.ok(row.includes('doc.pdf'));
});

test('CSV export starts with UTF-8 BOM', () => {
  assert.ok(buildFormAnswersCsv(form, answers).startsWith('\uFEFF'));
});

test('Markdown export renders a pipe table with escaped pipes and <br> newlines', () => {
  const md = buildFormAnswersMarkdown(form, answers);
  const lines = md.split('\n');
  assert.ok(lines[0].startsWith('| submitted_at |'));
  assert.match(lines[1], /^\| --- \|/);
  const row2 = lines[3];
  assert.ok(row2.includes('ok \\| pipe'));
  assert.ok(md.includes('Line1<br>Line2, with "quotes" and, commas'));
});

test('buildFormAnswersExport returns correct filename, mime type and Markdown title', () => {
  const date = new Date().toISOString().slice(0, 10);
  const csv = buildFormAnswersExport('csv', form, answers);
  assert.equal(csv.filename, `contact-form-answers-${date}.csv`);
  assert.equal(csv.mimeType, 'text/csv;charset=utf-8');

  const md = buildFormAnswersExport('markdown', form, answers);
  assert.equal(md.filename, `contact-form-answers-${date}.md`);
  assert.equal(md.mimeType, 'text/markdown;charset=utf-8');
  assert.ok(md.content.startsWith('# Contact Form\n\n| submitted_at |'));
});
