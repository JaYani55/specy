import type { FormAnswerRecord, FormAnswerValue, FormRecord } from '@/types/forms';

export type FormAnswersExportFormat = 'csv' | 'markdown';

interface ExportColumn {
  key: string;
  header: string;
}

const METADATA_COLUMNS: ExportColumn[] = [
  { key: '__submitted_at', header: 'submitted_at' },
  { key: '__submitted_via', header: 'submitted_via' },
  { key: '__source_slug', header: 'source_slug' },
  { key: '__submitted_by', header: 'submitted_by' },
];

const serializeValue = (value: FormAnswerValue): string => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) return value.map((entry) => serializeValue(entry as FormAnswerValue)).join('; ');
  if (typeof value === 'object') {
    if ('name' in value && typeof (value as { name: unknown }).name === 'string') {
      return (value as { name: string }).name;
    }
    return JSON.stringify(value);
  }
  return String(value);
};

const escapeCsvCell = (value: string): string => {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
};

const escapeMarkdownCell = (value: string): string => (
  value
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, '<br>')
);

const buildColumns = (form: FormRecord, answers: FormAnswerRecord[]): ExportColumn[] => {
  const schemaFields = Object.entries(form.schema ?? {})
    .map(([name, definition]) => ({ name, order: definition.order ?? Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => (a.order === b.order ? a.name.localeCompare(b.name) : a.order - b.order));

  const fieldColumns = schemaFields.map((field) => ({
    key: field.name,
    header: form.schema[field.name]?.label || field.name,
  }));

  const extraFieldNames = new Set<string>();
  for (const answer of answers) {
    for (const fieldName of Object.keys(answer.answers ?? {})) {
      if (!form.schema?.[fieldName]) extraFieldNames.add(fieldName);
    }
  }

  return [
    ...METADATA_COLUMNS,
    ...fieldColumns,
    ...[...extraFieldNames].sort().map((name) => ({ key: name, header: name })),
  ];
};

const getCellValue = (answer: FormAnswerRecord, column: ExportColumn): string => {
  switch (column.key) {
    case '__submitted_at':
      return new Date(answer.created_at).toISOString();
    case '__submitted_via':
      return answer.submitted_via;
    case '__source_slug':
      return answer.source_slug ?? '';
    case '__submitted_by':
      return answer.submitted_by ?? answer.submitter_name ?? '';
    default:
      return serializeValue(answer.answers?.[column.key] ?? null);
  }
};

export const buildFormAnswersCsv = (form: FormRecord, answers: FormAnswerRecord[]): string => {
  const columns = buildColumns(form, answers);
  const lines = [
    columns.map((column) => escapeCsvCell(column.header)).join(','),
    ...answers.map((answer) => columns
      .map((column) => escapeCsvCell(getCellValue(answer, column)))
      .join(',')),
  ];
  // BOM so Excel detects UTF-8 correctly.
  return `\uFEFF${lines.join('\r\n')}\r\n`;
};

export const buildFormAnswersMarkdown = (form: FormRecord, answers: FormAnswerRecord[]): string => {
  const columns = buildColumns(form, answers);
  const header = `| ${columns.map((column) => escapeMarkdownCell(column.header)).join(' | ')} |`;
  const separator = `| ${columns.map(() => '---').join(' | ')} |`;
  const rows = answers.map((answer) => (
    `| ${columns.map((column) => escapeMarkdownCell(getCellValue(answer, column))).join(' | ')} |`
  ));
  return [header, separator, ...rows].join('\n');
};

export const buildFormAnswersExport = (
  format: FormAnswersExportFormat,
  form: FormRecord,
  answers: FormAnswerRecord[],
): { content: string; mimeType: string; filename: string } => {
  const date = new Date().toISOString().slice(0, 10);
  const extension = format === 'csv' ? 'csv' : 'md';
  const base = form.slug || form.id;

  if (format === 'csv') {
    return {
      content: buildFormAnswersCsv(form, answers),
      mimeType: 'text/csv;charset=utf-8',
      filename: `${base}-answers-${date}.csv`,
    };
  }

  return {
    content: `# ${form.name}\n\n${buildFormAnswersMarkdown(form, answers)}\n`,
    mimeType: 'text/markdown;charset=utf-8',
    filename: `${base}-answers-${date}.md`,
  };
};

export const downloadFormAnswersExport = (
  format: FormAnswersExportFormat,
  form: FormRecord,
  answers: FormAnswerRecord[],
): void => {
  const { content, mimeType, filename } = buildFormAnswersExport(format, form, answers);
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
};
