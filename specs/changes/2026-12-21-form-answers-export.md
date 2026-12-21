# 2026-12-21 — Form Answers Export (CSV / Markdown)

## Summary

Added an **Export** button with a dropdown (CSV / Markdown) to the form answers
page (`/forms/:formId/answers`). The export is fully client-side: it serializes
the already-loaded `FormAnswerRecord[]` (plus the form's schema for column
order/labels) and triggers a browser download. No API or database changes.

Export shape (both formats):

- Metadata columns first: `submitted_at` (ISO 8601), `submitted_via`,
  `source_slug`, `submitted_by` (falls back to `submitter_name`).
- One column per schema field, ordered by the field's `order` (ties broken by
  name), using the field `label` as the column header.
- Answer values not present in the form's schema (e.g. fields deleted after
  submission) are appended as extra columns sorted by name.
- Value serialization: `null` → empty, booleans → `true`/`false`, arrays joined
  with `"; "`, uploaded-file values → their `name`, other objects → JSON.
- CSV: RFC-style quoting (doubled inner quotes), CRLF line endings, UTF-8 BOM
  for Excel compatibility. Filename: `{form.slug}-answers-{YYYY-MM-DD}.csv`.
- Markdown: pipe table with `\|` escaping and newlines rendered as `<br>`,
  preceded by an `# {form.name}` title. Filename: `...-{YYYY-MM-DD}.md`.

The Export button only renders when the form is loaded and at least one answer
exists. UI text follows the page's existing `language` (en/de) pattern.

## Files Added

- `src/lib/formAnswersExport.ts` — pure export helpers:
  `buildFormAnswersCsv`, `buildFormAnswersMarkdown`,
  `buildFormAnswersExport`, `downloadFormAnswersExport`.
- `tests/formAnswersExport.test.mjs` — unit tests (header/column ordering,
  CSV escaping round-trip, value serialization, BOM, Markdown escaping,
  filename/mime types).

## Files Changed

- `src/pages/FormAnswers.tsx` — added the Export dropdown
  (`@/components/ui/dropdown-menu`) in the page header actions, wired to
  `downloadFormAnswersExport`, with success/error toasts.

## Impact Analysis

- **Database:** none.
- **Runtime:** frontend only; export runs in the browser over data already
  fetched by `getFormAnswers` — no additional API calls.
- **API surface:** none.
- **Core vs. plugin boundary:** core-only change; no hooks, no plugin surface.
