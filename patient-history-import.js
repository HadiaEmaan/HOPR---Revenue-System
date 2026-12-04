'use strict';

const ExcelJS = require('exceljs');

const monthNumbers = new Map([
  ['jan', 1], ['january', 1],
  ['feb', 2], ['february', 2], ['feburary', 2], ['febuary', 2],
  ['mar', 3], ['march', 3],
  ['apr', 4], ['april', 4], ['aprill', 4],
  ['may', 5],
  ['jun', 6], ['june', 6],
  ['jul', 7], ['july', 7],
  ['aug', 8], ['august', 8],
  ['sep', 9], ['sept', 9], ['september', 9],
  ['oct', 10], ['october', 10],
  ['nov', 11], ['november', 11],
  ['dec', 12], ['december', 12]
]);

function normalizedHeader(value) {
  return String(value ?? '').trim().toUpperCase().replace(/\s+/g, ' ');
}

function findHeaderRow(sheet) {
  for (let rowNumber = 1; rowNumber <= Math.min(sheet.rowCount, 20); rowNumber += 1) {
    const values = sheet.getRow(rowNumber).values.slice(1).map(normalizedHeader);
    const hasPatient = values.some(value => /\bPATIENT\b/.test(value) || value === 'NAME' || value === 'PATIENT');
    const hasRecordField = values.some(value => /DATE|CONTACT|PHONE|MEMBERSHIP|SESSION/.test(value));
    if (hasPatient && hasRecordField && values.filter(Boolean).length >= 3) {
      return { rowNumber, headers: sheet.getRow(rowNumber).values.slice(1).map(value => String(value ?? '').trim()) };
    }
  }
  return null;
}

function sheetDateContext(sheetName) {
  const cleaned = String(sheetName).trim();
  const explicitYear = cleaned.match(/\b(20\d{2})\b/);
  const withoutParenthetical = cleaned.replace(/\([^)]*\)/g, ' ');
  const dayMonth = withoutParenthetical.match(/(?:^|\b)(\d{1,2})(?:st|nd|rd|th)?\s*([a-z]+)\b/i)
    || cleaned.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)\b/i);
  const monthMatch = withoutParenthetical.match(/\bmonth\s+of\s+([a-z]+)\b/i)
    || withoutParenthetical.match(/\b([a-z]+)\b/i);
  const monthName = dayMonth?.[2]?.toLowerCase() || monthMatch?.[1]?.toLowerCase();
  const month = monthNumbers.get(monthName);
  if (!month) return { date: null, month: null, year: explicitYear ? Number(explicitYear[1]) : null };
  const year = explicitYear
    ? Number(explicitYear[1])
    : month >= 11 ? 2025 : 2026;
  const day = dayMonth ? Number(dayMonth[1]) : null;
  const date = day && day >= 1 && day <= 31
    ? `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    : null;
  return { date, month, year };
}

function validDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (year < 1900 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const result = new Date(Date.UTC(year, month - 1, day));
  if (result.getUTCFullYear() !== year || result.getUTCMonth() !== month - 1 || result.getUTCDate() !== day) return null;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function scopedDate(year, month, day, context) {
  const parsed = validDate(year, month, day);
  return parsed && (year === 2025 || year === 2026) ? parsed : context.date;
}

function preferSheetDate(date, context) {
  if (date && context.date && date.slice(5) === context.date.slice(5)) return context.date;
  return date || context.date;
}

function parseDateCell(cell, context) {
  const value = cell?.value;
  if (value instanceof Date && !Number.isNaN(value.valueOf())) {
    return preferSheetDate(scopedDate(value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate(), context), context);
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value >= 20000 && value <= 100000) {
      const excelDate = new Date(Date.UTC(1899, 11, 30) + Math.round(value * 86400000));
      return preferSheetDate(scopedDate(excelDate.getUTCFullYear(), excelDate.getUTCMonth() + 1, excelDate.getUTCDate(), context), context);
    }
    if (context.month && Number.isInteger(value) && value >= 1 && value <= 31) {
      return preferSheetDate(scopedDate(context.year, context.month, value, context), context);
    }
  }
  const text = String(cell?.text || value || '').trim().replace(/(\d)(st|nd|rd|th)\b/ig, '$1');
  if (!text || text === '-') return context.date;

  let match = text.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (match) return preferSheetDate(scopedDate(Number(match[1]), Number(match[2]), Number(match[3]), context), context);

  match = text.match(/^(\d{1,2})[-/.](\d{1,2})(?:[-/.](\d{2,4}))?$/);
  if (match) {
    const year = match[3] ? Number(match[3].length === 2 ? `20${match[3]}` : match[3]) : context.year;
    return preferSheetDate(scopedDate(year, Number(match[2]), Number(match[1]), context), context);
  }

  match = text.match(/^\s*(\d{1,2})\s+([a-z]+)(?:[,\s]+(\d{4}))?\s*$/i)
    || text.match(/^\s*([a-z]+)\s+(\d{1,2})(?:[,\s]+(\d{4}))?\s*$/i);
  if (match) {
    const firstIsMonth = /^[a-z]+$/i.test(match[1]);
    const day = Number(firstIsMonth ? match[2] : match[1]);
    const monthName = (firstIsMonth ? match[1] : match[2]).toLowerCase();
    return preferSheetDate(scopedDate(match[3] ? Number(match[3]) : context.year, monthNumbers.get(monthName), day, context), context);
  }

  const dayOnly = text.match(/^(\d{1,2})$/);
  if (dayOnly && context.month) return preferSheetDate(scopedDate(context.year, context.month, Number(dayOnly[1]), context), context);
  return null;
}

function displayCell(cell) {
  const value = cell?.value;
  if (value === null || value === undefined || value === '') return '-';
  if (value instanceof Date && !Number.isNaN(value.valueOf())) {
    return `${value.getUTCFullYear()}-${String(value.getUTCMonth() + 1).padStart(2, '0')}-${String(value.getUTCDate()).padStart(2, '0')}`;
  }
  if (typeof value === 'object') {
    if (Array.isArray(value.richText)) return value.richText.map(part => part.text || '').join('').trim() || '-';
    if (value.result !== undefined && value.result !== null) return String(value.result).trim() || '-';
    if (value.text !== undefined) return String(value.text).trim() || '-';
  }
  return String(cell.text || value).trim() || '-';
}

function uniqueFieldName(header, columnNumber, used) {
  const base = header.trim() || `Column ${columnNumber}`;
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base} (${suffix})`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

function fieldIndex(headers, pattern) {
  return headers.findIndex(header => pattern.test(normalizedHeader(header)));
}

function rowIsRepeatedHeader(row, headers) {
  const values = row.values.slice(1, headers.length + 1).map(normalizedHeader);
  return headers.every((header, index) => normalizedHeader(header) === values[index]);
}

async function parsePatientWorkbook(input, sourceFilename = 'Patient Record.xlsx') {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.isBuffer(input) ? input : Buffer.from(input));
  const records = [];

  for (const sheet of workbook.worksheets) {
    const header = findHeaderRow(sheet);
    if (!header) continue;

    const headers = header.headers;
    const context = sheetDateContext(sheet.name);
    const patientColumn = fieldIndex(headers, /PATIENT|^NAME$/);
    const contactColumn = fieldIndex(headers, /CONTACT|PHONE/);
    const membershipColumn = fieldIndex(headers, /MEMBERSHIP|MEMBER NO/);
    const dateColumn = fieldIndex(headers, /\bDATE\b/);
    const timeColumn = fieldIndex(headers, /(^TIME$|ENTRY TIME)/);
    const doctorColumn = fieldIndex(headers, /DOCTOR|PHYSIO/);
    const recordType = /^MONTH OF\b/i.test(sheet.name.trim()) ? 'monthly-summary' : 'daily';

    for (let rowNumber = header.rowNumber + 1; rowNumber <= sheet.rowCount; rowNumber += 1) {
      const row = sheet.getRow(rowNumber);
      if (!row.values.slice(1).some(value => value !== null && value !== undefined && String(value).trim() !== '')) continue;
      if (rowIsRepeatedHeader(row, headers)) continue;

      const fields = {};
      const usedNames = new Set();
      headers.forEach((value, index) => {
        const key = uniqueFieldName(String(value ?? ''), index + 1, usedNames);
        fields[key] = displayCell(row.getCell(index + 1));
      });

      const patientName = patientColumn >= 0 ? displayCell(row.getCell(patientColumn + 1)) : '-';
      if (/^(grand\s+)?total$/i.test(patientName)) continue;
      const parsedRecordDate = dateColumn >= 0
        ? parseDateCell(row.getCell(dateColumn + 1), context)
        : context.date;
      const recordDate = parsedRecordDate || context.date;
      const dateHeader = dateColumn >= 0 ? Object.keys(fields)[dateColumn] : 'Date';
      fields[dateHeader] = parsedRecordDate || (dateColumn >= 0 ? displayCell(row.getCell(dateColumn + 1)) : '-') || '-';
      fields.Doctor = doctorColumn >= 0 ? displayCell(row.getCell(doctorColumn + 1)) : '-';

      records.push({
        recordDate,
        recordType,
        sourceSheet: sheet.name.slice(0, 120),
        sourceRow: rowNumber,
        patientName,
        contact: contactColumn >= 0 ? displayCell(row.getCell(contactColumn + 1)) : '-',
        membershipId: membershipColumn >= 0 ? displayCell(row.getCell(membershipColumn + 1)) : '-',
        time: timeColumn >= 0 ? displayCell(row.getCell(timeColumn + 1)) : '-',
        doctor: fields.Doctor,
        fields
      });
    }
  }

  const datedRecords = records.filter(record => record.recordDate);
  return {
    formatVersion: 1,
    sourceFilename: String(sourceFilename).slice(0, 160),
    records,
    summary: {
      totalRecords: records.length,
      dailyRecords: records.filter(record => record.recordType === 'daily').length,
      monthlySummaryRecords: records.filter(record => record.recordType === 'monthly-summary').length,
      undatedRecords: records.length - datedRecords.length,
      dateMin: datedRecords.reduce((min, record) => record.recordDate < min ? record.recordDate : min, datedRecords[0]?.recordDate || null),
      dateMax: datedRecords.reduce((max, record) => record.recordDate > max ? record.recordDate : max, datedRecords[0]?.recordDate || null)
    }
  };
}

module.exports = { parsePatientWorkbook, sheetDateContext };
