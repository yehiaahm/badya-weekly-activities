// Reads the university's student list (Student ID ↔ university email) from an Excel or CSV file.
// Shared by the admin page (preview before upload) and the server tests. Pure TypeScript + fflate,
// so it runs in the browser, on Node and on Cloudflare Workers.
import { strFromU8, unzipSync } from 'fflate';
import { EMAIL_RE, STUDENT_ID_RE } from './validation.ts';

export interface RosterEntry {
  studentId: string;
  email: string;
  name: string;
}

export interface RosterParseResult {
  entries: RosterEntry[];
  /** Header text (or column letter) of the columns that were used. */
  columns: { studentId: string; email: string; name: string | null };
  /** Rows that had data but no usable Student ID + email pair (row numbers are 1-based, as in Excel). */
  skipped: { row: number; reason: string }[];
  /** Student IDs that appeared more than once; the first row wins. */
  duplicates: string[];
}

export const MAX_ROSTER_ENTRIES = 20_000;

export function normalizeRosterId(value: string): string {
  return value.trim().toUpperCase();
}

export function normalizeRosterEmail(value: string): string {
  return value.trim().toLowerCase();
}

// ------------------------------------------------------------------- CSV

/** RFC 4180-ish CSV: quoted fields, "" escapes, CRLF/LF, and ; or tab separators (Excel in some locales). */
export function parseCsv(text: string): string[][] {
  const source = text.replace(/^﻿/, '');
  const lineEnd = source.search(/\r?\n/);
  const firstLine = lineEnd === -1 ? source : source.slice(0, lineEnd);
  const separator = [',', ';', '\t'].map((sep) => [sep, firstLine.split(sep).length] as const).sort((a, b) => b[1] - a[1])[0][0];

  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (quoted) {
      if (char === '"' && source[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"' && field === '') quoted = true;
    else if (char === separator) {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += char;
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

// ------------------------------------------------------------------ XLSX

function decodeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Text of every <t> inside a fragment (shared and inline strings can be split into formatted runs). */
function textRuns(xml: string): string {
  let text = '';
  for (const match of xml.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) text += decodeXml(match[1]);
  return text;
}

function columnIndex(letters: string): number {
  let index = 0;
  for (const letter of letters) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index - 1;
}

/** Excel stores numbers like 20231045 as-is, but long ones can come back as 2.0231045E7. */
function numberText(raw: string): string {
  if (/^-?\d+(\.\d+)?E[+-]?\d+$/i.test(raw)) {
    const value = Number(raw);
    if (Number.isSafeInteger(value)) return String(value);
  }
  return raw;
}

/** First worksheet of an .xlsx file as rows of cell text. */
export function parseXlsx(data: Uint8Array): string[][] {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(data);
  } catch {
    throw new Error('This file is not a valid Excel (.xlsx) workbook.');
  }
  const read = (name: string) => (files[name] ? strFromU8(files[name]) : '');

  // Find the first sheet through the workbook relationships; fall back to the first worksheet file.
  let sheetPath = 'xl/worksheets/sheet1.xml';
  const firstSheet = /<sheet\b[^>]*\br:id="([^"]+)"/.exec(read('xl/workbook.xml'));
  if (firstSheet) {
    for (const rel of read('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\b[^>]*>/g)) {
      if (!rel[0].includes(`Id="${firstSheet[1]}"`)) continue;
      const target = /\bTarget="([^"]+)"/.exec(rel[0])?.[1];
      if (target) sheetPath = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
    }
  }
  const fallback = Object.keys(files).find((name) => /^xl\/worksheets\/[^/]+\.xml$/.test(name)) ?? '';
  const sheet = read(sheetPath) || read(fallback);
  if (!sheet) throw new Error('No worksheet was found in this Excel file.');

  const shared = [...read('xl/sharedStrings.xml').matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((m) => textRuns(m[1]));

  const rows: string[][] = [];
  for (const rowMatch of sheet.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const rowNumber = Number(/\br="(\d+)"/.exec(rowMatch[1])?.[1] ?? rows.length + 1);
    const row: string[] = [];
    let nextColumn = 0;
    for (const cell of (rowMatch[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cell[1];
      const ref = /\br="([A-Z]+)\d*"/.exec(attrs)?.[1];
      const column = ref ? columnIndex(ref) : nextColumn;
      nextColumn = column + 1;
      const type = /\bt="([^"]+)"/.exec(attrs)?.[1] ?? 'n';
      const body = cell[2] ?? '';
      const raw = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      let value = '';
      if (type === 's') value = shared[Number(raw)] ?? '';
      else if (type === 'inlineStr') value = textRuns(body);
      else if (raw !== undefined) value = type === 'n' ? numberText(raw) : decodeXml(raw);
      row[column] = value;
    }
    rows[rowNumber - 1] = Array.from(row, (value) => value ?? '');
  }
  return Array.from(rows, (row) => row ?? []);
}

// ------------------------------------------------------------- detection

const ID_HEADER = /student|\bid\b|code|number|رقم|كود|الرقم/i;
const NAME_HEADER = /name|اسم/i;
const SKIP_HEADER = /phone|mobile|tel|هاتف|موبايل|تليفون|جوال|mail|بريد|ايميل|إيميل/i;

const isEmail = (value: string) => EMAIL_RE.test(normalizeRosterEmail(value));
const isStudentId = (value: string) => !value.includes('@') && STUDENT_ID_RE.test(normalizeRosterId(value));
const looksLikeName = (value: string) => /\p{L}/u.test(value) && /\s/.test(value.trim()) && !value.includes('@');

function columnLabel(header: string, index: number): string {
  const text = header.trim();
  if (text) return text;
  let name = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return `Column ${name}`;
}

/**
 * Finds the Student ID, email and (optional) name columns — by header words in English or Arabic,
 * or by what the cells look like — and returns the clean, de-duplicated pairs.
 */
export function rosterFromRows(rows: string[][]): RosterParseResult {
  const width = Math.max(0, ...rows.map((row) => row.length));
  const headerRow = rows.findIndex((row) => row.some((cell) => cell.trim() !== ''));
  const hasHeader = headerRow >= 0 && !rows[headerRow].some(isEmail);
  const headerText = (index: number) => (hasHeader ? (rows[headerRow][index] ?? '') : '');
  const sample = rows.slice(0, 300);
  const score = (index: number, test: (value: string) => boolean) =>
    sample.reduce((total, row) => total + (row[index] && test(row[index]) ? 1 : 0), 0);
  const best = (candidates: number[], test: (value: string) => boolean) =>
    candidates.reduce<number | null>((top, index) => (score(index, test) > (top === null ? 0 : score(top, test)) ? index : top), null);

  const columns = Array.from({ length: width }, (_, index) => index);
  const emailColumn = best(columns, isEmail);
  if (emailColumn === null) {
    throw new Error('No column of email addresses was found. The file needs a Student ID column and an email column.');
  }

  const others = columns.filter((index) => index !== emailColumn && !SKIP_HEADER.test(headerText(index)));
  const idByHeader = others.filter((index) => ID_HEADER.test(headerText(index)) && !NAME_HEADER.test(headerText(index)));
  const idColumn = best(idByHeader, isStudentId) ?? best(others, isStudentId);
  if (idColumn === null) throw new Error('No Student ID column was found next to the email column.');

  const nameCandidates = others.filter((index) => index !== idColumn);
  const nameColumn = nameCandidates.find((index) => NAME_HEADER.test(headerText(index))) ?? best(nameCandidates, looksLikeName);

  const entries: RosterEntry[] = [];
  const seen = new Set<string>();
  const duplicates: string[] = [];
  const skipped: { row: number; reason: string }[] = [];
  rows.forEach((row, index) => {
    if (hasHeader && index === headerRow) return;
    if (!row.some((cell) => cell.trim() !== '')) return;
    const studentId = normalizeRosterId(row[idColumn] ?? '');
    const email = normalizeRosterEmail(row[emailColumn] ?? '');
    if (!isStudentId(studentId)) {
      skipped.push({ row: index + 1, reason: studentId ? `Invalid Student ID "${studentId}"` : 'No Student ID' });
    } else if (!isEmail(email)) {
      skipped.push({ row: index + 1, reason: email ? `Invalid email "${email}"` : 'No email' });
    } else if (seen.has(studentId)) {
      duplicates.push(studentId);
    } else {
      seen.add(studentId);
      entries.push({ studentId, email, name: nameColumn === null ? '' : (row[nameColumn] ?? '').trim().slice(0, 100) });
    }
  });

  return {
    entries,
    columns: {
      studentId: columnLabel(headerText(idColumn), idColumn),
      email: columnLabel(headerText(emailColumn), emailColumn),
      name: nameColumn === null ? null : columnLabel(headerText(nameColumn), nameColumn),
    },
    skipped,
    duplicates,
  };
}

/** Reads an uploaded .xlsx or .csv file. Throws an Error with a message fit for the admin. */
export function parseRosterFile(fileName: string, data: Uint8Array): RosterParseResult {
  const isZip = data[0] === 0x50 && data[1] === 0x4b; // "PK": an .xlsx file is a zip archive
  if (/\.xls$/i.test(fileName) && !isZip) {
    throw new Error('Old .xls files are not supported. In Excel, use File → Save As → Excel Workbook (.xlsx) or CSV.');
  }
  const rows = isZip ? parseXlsx(data) : parseCsv(new TextDecoder().decode(data));
  return rosterFromRows(rows);
}
