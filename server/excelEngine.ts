import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import ExcelJS from 'exceljs';
import { COMPANY_BRAND } from '../src/lib/companyBrand.ts';
import {
  classifyImportPeriod,
  parseDmyToIsoStrict,
  parseExcelDateCellToIso,
} from '../src/lib/incentiveEngine.ts';
import type {
  ExcelColumnMapping,
  ExcelParseResponse,
  ParsedExcelRow,
} from '../src/types/incentive.ts';

// Keep Sale Amt / Sale Qty columns for per-section sales & incentive reporting; only ignore unrelated invoice/revenue columns
const SALES_HEADER_REGEX = /\b(total\s*sales|net\s*sales|gross\s*sales|revenue|turnover|bill\s*value|invoice\s*amt)\b/i;

const SALE_AMT_COLUMN_REGEX = /\bsales?\s*(?:net\s*|gross\s*|total\s*)?(amt|amount)\b/i;
const SALE_QTY_COLUMN_REGEX = /\bsales?\s*(?:net\s*|total\s*)?(qty|quantity)\b/i;

const KNOWN_HEADER_SIGNALS = [
  /^date$/i,
  /^bill\s*date$/i,
  /incentive\s*date/i,
  /business\s*date/i,
  /^name$/i,
  /^site\s*name$/i,
  /^sales\s*person$/i,
  /sales\s*person\s*name/i,
  /salesman\s*no/i,
  /^person[\s_-]*no\.?$/i,
  /sell[\s_-]*(id|code|no)/i,
  /sale[\s_-]*(id|code|no)/i,
  /emp(loyee)?[\s_-]*(id|code|no)/i,
  /branch/i,
  /incentive/i,
  /^sum\s*of\s*sale/i,
  /^sum\s*of\s*incentive$/i,
  /old\s+(?:item\s+)?incentive/i,
  /new\s*items?\s*sale/i,
  /old\s*items?\s*sale/i,
  /other\s*items?\s*sale/i,
  /\bsales?\s*(?:net\s*)?(amt|amount|qty|quantity)\b/i,
];

function extractCellPrimitive(value: ExcelJS.CellValue): string | number | null {
  if (value === null || value === undefined) return null;

  if (value instanceof Date) {
    return formatDateIST(value);
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  if (typeof value === 'boolean') {
    return value ? 'TRUE' : 'FALSE';
  }

  if (typeof value === 'object') {
    if ('result' in value && value.result !== undefined && value.result !== null) {
      return extractCellPrimitive(value.result as ExcelJS.CellValue);
    }
    if ('richText' in value && Array.isArray(value.richText)) {
      return value.richText.map((part) => part.text).join('').trim() || null;
    }
    if ('text' in value && typeof value.text === 'string') {
      return value.text.trim() || null;
    }
  }

  return null;
}

export function formatDateIST(date: Date): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(date);
}

function isSlabGroupBannerRow(worksheet: ExcelJS.Worksheet, rowNumber: number): boolean {
  if (rowNumber < 1) return false;
  const row = worksheet.getRow(rowNumber);
  const labels: string[] = [];
  row.eachCell({ includeEmpty: false }, (cell) => {
    const val = String(extractCellPrimitive(cell.value) ?? '').trim();
    if (val && !labels.includes(val)) labels.push(val);
  });
  if (labels.length < 2) return false;
  const hasDateText = labels.some((t) => /(\d{1,4}[/-]\d{1,2}[/-]\d{2,4})/.test(t) || /\bas\s*on\b/i.test(t));
  if (hasDateText) return false;
  const slabMatches = labels.filter((t) =>
    /(0\.?50?|5%|old|qty\.?\s*wise|new\s*items?|other\s*items?|incentive)/i.test(t),
  );
  return slabMatches.length >= 2;
}

function extractBannerMetadata(worksheet: ExcelJS.Worksheet, headerRowNumber: number): {
  reportTitle: string;
  reportDateRangeText: string;
  detectedFromDate: string | null;
  detectedToDate: string | null;
} {
  const bannerTexts: string[] = [];
  for (let r = 1; r < headerRowNumber; r++) {
    if (r === headerRowNumber - 1 && isSlabGroupBannerRow(worksheet, r)) {
      continue;
    }
    const row = worksheet.getRow(r);
    const seenInRow = new Set<string>();
    row.eachCell({ includeEmpty: false }, (cell) => {
      const val = String(extractCellPrimitive(cell.value) ?? '').trim();
      if (val && !seenInRow.has(val)) {
        seenInRow.add(val);
        bannerTexts.push(val);
      }
    });
  }

  let reportTitle = '';
  let reportDateRangeText = '';
  let detectedFromDate: string | null = null;
  let detectedToDate: string | null = null;

  for (const text of bannerTexts) {
    // Match "As On :-01-10-2026 To 31-10-2026", "2026-10-01 to 2026-10-31", etc.
    const rangeMatch = text.match(
      /(\d{1,4}[/-]\d{1,2}[/-]\d{2,4})\s*(?:to|–|—)\s*(\d{1,4}[/-]\d{1,2}[/-]\d{2,4})/i,
    );
    if (rangeMatch) {
      reportDateRangeText = text;
      detectedFromDate = parseDmyToIsoStrict(rangeMatch[1]);
      detectedToDate = parseDmyToIsoStrict(rangeMatch[2]);
      continue;
    }

    // Match hyphen-separated date range with spaces around hyphen: "01-10-2026 - 31-10-2026"
    const spacedHyphenMatch = text.match(
      /(\d{1,4}[/-]\d{1,2}[/-]\d{2,4})\s+-\s+(\d{1,4}[/-]\d{1,2}[/-]\d{2,4})/,
    );
    if (spacedHyphenMatch) {
      reportDateRangeText = text;
      detectedFromDate = parseDmyToIsoStrict(spacedHyphenMatch[1]);
      detectedToDate = parseDmyToIsoStrict(spacedHyphenMatch[2]);
      continue;
    }

    const singleMatch = text.match(/(\d{1,4}[/-]\d{1,2}[/-]\d{2,4})/);
    if (singleMatch && !reportDateRangeText) {
      reportDateRangeText = text;
      detectedFromDate = parseDmyToIsoStrict(singleMatch[1]);
      detectedToDate = detectedFromDate;
      continue;
    }

    if (/as\s*on|period|from|date/i.test(text) && !reportDateRangeText) {
      reportDateRangeText = text;
      continue;
    }

    if (!reportTitle) {
      reportTitle = text;
    }
  }

  return { reportTitle, reportDateRangeText, detectedFromDate, detectedToDate };
}

function detectHeaderRow(worksheet: ExcelJS.Worksheet): number {
  let bestRow = 1;
  let bestScore = -1;
  let bestLabelCount = 0;
  const maxScan = Math.min(10, worksheet.rowCount);

  for (let r = 1; r <= maxScan; r++) {
    const row = worksheet.getRow(r);
    const labels: string[] = [];
    row.eachCell({ includeEmpty: false }, (cell) => {
      const val = String(extractCellPrimitive(cell.value) ?? '').trim();
      if (val) labels.push(val);
    });
    if (labels.length < 3) continue;

    let score = 0;
    for (const label of labels) {
      if (KNOWN_HEADER_SIGNALS.some((rx) => rx.test(label))) {
        score += 3;
      }
    }
    if (score > bestScore || (score === bestScore && labels.length > bestLabelCount)) {
      bestScore = score;
      bestLabelCount = labels.length;
      bestRow = r;
    }
  }

  return bestRow;
}

function suggestColumnMapping(headers: string[]): ExcelColumnMapping {
  const findHeader = (patterns: RegExp[], exclude: string[] = []): string => {
    for (const pattern of patterns) {
      const match = headers.find((h) => !exclude.includes(h) && pattern.test(h));
      if (match) return match;
    }
    return '';
  };

  const businessDate = findHeader([
    /^date$/i,
    /^bill\s*date$/i,
    /incentive\s*date/i,
    /business\s*date/i,
    /bill\s*date/i,
    /txn\s*date/i,
    /entry\s*date/i,
    /report\s*date/i,
    /\bdate\b/i,
  ]);
  const empIdExplicit = findHeader([
    /emp(loyee)?[\s_-]*(id|code|no)/i,
    /staff[\s_-]*(id|code|no)/i,
    /login[\s_-]*id/i,
  ]);
  const saleIdExplicit = findHeader(
    [
      /sell[\s_-]*(id|code|no)/i,
      /sale[\s_-]*(id|code|no)/i,
      /salesman\s*no/i,
      /salesman\s*id/i,
      /sales[\s_-]*(id|code|no)/i,
      /^person[\s_-]*no\.?$/i,
      /person[\s_-]*(no\.?|id|code)/i,
    ],
    [empIdExplicit].filter(Boolean),
  );
  const employeeId = empIdExplicit || saleIdExplicit;
  const saleId = empIdExplicit && saleIdExplicit ? saleIdExplicit : '';

  const employeeName = findHeader([
    /^sales\s*person$/i,
    /sales\s*person\s*name/i,
    /salesman\s*name/i,
    /emp(loyee)?[\s_-]*name/i,
    /staff[\s_-]*name/i,
    /\bsales\s*person\b/i,
  ]);
  const branchCode = findHeader(
    [/^name$/i, /^site\s*name$/i, /branch[\s_-]*(code|id|name)?/i, /\bsite\b/i, /store/i, /location/i],
    [employeeName, employeeId, saleId].filter(Boolean),
  );

  const used = [businessDate, employeeId, saleId, employeeName, branchCode].filter(Boolean);
  const saleMetricCols = headers.filter(
    (h) => SALE_AMT_COLUMN_REGEX.test(h) || SALE_QTY_COLUMN_REGEX.test(h),
  );
  const excludeForIncentives = [...used, ...saleMetricCols];

  // Exact incentive component matching (supports standard ERP slabs + Pivot group banners, while ignoring Sale Qty / Sale Amt columns)
  const comp1 = findHeader(
    [
      /new\s*items?\s*sale/i,
      /incentive\s*new\s*quantity\s*wise/i,
      /qty\.?\s*wise/i,
      /new\s*quantity/i,
      /component\s*1/i,
    ],
    excludeForIncentives,
  );
  const comp2 = findHeader(
    [/old\s*items?\s*sale/i, /5%\s*old/i, /old\s+(?:item\s+)?incentive/i, /component\s*2/i],
    [...excludeForIncentives, comp1].filter(Boolean),
  );
  const comp3 = findHeader(
    [
      /other\s*items?\s*sale/i,
      /0\.?50?\s*%?\s*(?:incentive)?/i,
      /incentive\s*[-–]?\s*0\.?50?%/i,
      /component\s*3/i,
    ],
    [...excludeForIncentives, comp1, comp2].filter(Boolean),
  );

  // Pair each section's preceding Sale Amt & Sale Qty columns in actual left-to-right column order
  // (works whether sheets order slabs as New/Old/0.50 OR 0.50/5% OLD/Qty. Wise, and whether Amt or Qty comes first)
  const sectionsByColIdx = (
    [
      { slot: 1 as const, col: comp1, idx: comp1 ? headers.indexOf(comp1) : -1 },
      { slot: 2 as const, col: comp2, idx: comp2 ? headers.indexOf(comp2) : -1 },
      { slot: 3 as const, col: comp3, idx: comp3 ? headers.indexOf(comp3) : -1 },
    ] as const
  )
    .filter((item) => item.idx > 0)
    .sort((a, b) => a.idx - b.idx);

  const pairedSaleCols: Record<1 | 2 | 3, { amt: string; qty: string }> = {
    1: { amt: '', qty: '' },
    2: { amt: '', qty: '' },
    3: { amt: '', qty: '' },
  };
  const usedSaleCols: string[] = [];
  let afterIdx = -1;
  for (const sec of sectionsByColIdx) {
    const startIdx = Math.max(0, afterIdx + 1);
    const slice = headers.slice(startIdx, sec.idx).filter((h) => !usedSaleCols.includes(h));
    const amt = slice.find((h) => SALE_AMT_COLUMN_REGEX.test(h)) || '';
    const qty = slice.find((h) => SALE_QTY_COLUMN_REGEX.test(h)) || '';
    if (amt) usedSaleCols.push(amt);
    if (qty) usedSaleCols.push(qty);
    pairedSaleCols[sec.slot] = { amt, qty };
    afterIdx = sec.idx;
  }

  const allExcludedForFallback = [...used, comp1, comp2, comp3, ...usedSaleCols].filter(Boolean);
  const remainingCandidates = headers.filter(
    (h) =>
      !allExcludedForFallback.includes(h) &&
      !SALES_HEADER_REGEX.test(h) &&
      !SALE_AMT_COLUMN_REGEX.test(h) &&
      !SALE_QTY_COLUMN_REGEX.test(h),
  );

  return {
    businessDate,
    employeeId,
    ...(saleId ? { saleId } : {}),
    employeeName,
    branchCode,
    component1: comp1 || remainingCandidates[0] || '',
    component2: comp2 || remainingCandidates[1] || '',
    component3: comp3 || remainingCandidates[2] || '',
    saleAmt1: pairedSaleCols[1].amt,
    saleQty1: pairedSaleCols[1].qty,
    saleAmt2: pairedSaleCols[2].amt,
    saleQty2: pairedSaleCols[2].qty,
    saleAmt3: pairedSaleCols[3].amt,
    saleQty3: pairedSaleCols[3].qty,
  };
}

function isBlankMarker(val: string | number | null | undefined): boolean {
  if (val === null || val === undefined) return false;
  const s = String(val).trim().toLowerCase();
  return s === '(blank)' || s === 'blank';
}

function isSummaryRowMarker(val: string | number | null | undefined): boolean {
  if (val === null || val === undefined) return false;
  const s = String(val).trim().toLowerCase();
  return (
    s === 'grand total' ||
    s === 'sub total' ||
    s === 'subtotal' ||
    s === 'total' ||
    s === 'branch total' ||
    /\btotal$/i.test(s)
  );
}

function parseCsvTextToMatrix(csvText: string): string[][] {
  const cleaned = csvText.charCodeAt(0) === 0xfeff ? csvText.slice(1) : csvText;
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentField = '';
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
          currentField += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        currentField += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      currentRow.push(currentField.trim());
      currentField = '';
    } else if (ch === '\r') {
      if (cleaned[i + 1] === '\n') i += 1;
      currentRow.push(currentField.trim());
      if (currentRow.some((cell) => cell.length > 0)) {
        rows.push(currentRow);
      }
      currentRow = [];
      currentField = '';
    } else if (ch === '\n') {
      currentRow.push(currentField.trim());
      if (currentRow.some((cell) => cell.length > 0)) {
        rows.push(currentRow);
      }
      currentRow = [];
      currentField = '';
    } else {
      currentField += ch;
    }
  }

  currentRow.push(currentField.trim());
  if (currentRow.some((cell) => cell.length > 0)) {
    rows.push(currentRow);
  }
  return rows;
}

function isBlankCellValue(val: string | number | null | undefined): boolean {
  if (val === null || val === undefined) return true;
  return String(val).trim() === '';
}

function parseLooseNumericValue(val: string | number | null | undefined): number | null {
  if (val === null || val === undefined) return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  const cleaned = String(val).replace(/[₹,\s]/g, '').trim();
  if (!cleaned) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

function autoCorrectSwappedSaleColumns(
  rows: ParsedExcelRow[],
  mapping: ExcelColumnMapping,
): string[] {
  if (rows.length === 0) return [];
  const swappedSections: string[] = [];

  const sections: Array<{
    label: string;
    amtKey: 'saleAmt1' | 'saleAmt2' | 'saleAmt3';
    qtyKey: 'saleQty1' | 'saleQty2' | 'saleQty3';
    incKey: 'component1' | 'component2' | 'component3';
  }> = [
    { label: 'New Items Sale', amtKey: 'saleAmt1', qtyKey: 'saleQty1', incKey: 'component1' },
    { label: 'Old Items Sale', amtKey: 'saleAmt2', qtyKey: 'saleQty2', incKey: 'component2' },
    { label: 'Other Items Sale', amtKey: 'saleAmt3', qtyKey: 'saleQty3', incKey: 'component3' },
  ];

  for (const sec of sections) {
    const amtCol = mapping[sec.amtKey];
    const qtyCol = mapping[sec.qtyKey];
    const incCol = mapping[sec.incKey];
    if (!amtCol || !qtyCol) continue;

    let absAmtSum = 0;
    let absQtySum = 0;
    let absIncSum = 0;

    for (const r of rows) {
      const a = parseLooseNumericValue(r.raw[amtCol]);
      const q = parseLooseNumericValue(r.raw[qtyCol]);
      const inc = incCol ? parseLooseNumericValue(r.raw[incCol]) : null;
      if (a !== null) absAmtSum += Math.abs(a);
      if (q !== null) absQtySum += Math.abs(q);
      if (inc !== null) absIncSum += Math.abs(inc);
    }

    // In apparel retail ERP exports, Sale Amount (INR) is orders of magnitude larger than Sale Quantity (pcs).
    // If the column labeled "Sale Quantity" sums to >= 15x the column labeled "Sale Amount",
    // the two columns were pasted in (Qty, Amt) order under (Amt, Qty) headers — swap automatically!
    const clearlySwapped =
      (absAmtSum > 0 && absQtySum > 0 && absQtySum / absAmtSum >= 15) ||
      (absAmtSum === 0 && absQtySum > 0 && absIncSum > 0 && absQtySum > absIncSum * 5);

    if (clearlySwapped) {
      mapping[sec.amtKey] = qtyCol;
      mapping[sec.qtyKey] = amtCol;
      swappedSections.push(sec.label);
    }
  }

  return swappedSections;
}

export async function parseExcelBuffer(
  buffer: Buffer,
  fileName: string,
  requestedSheet?: string,
): Promise<ExcelParseResponse> {
  const fileSha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const isZipBuffer = buffer.length >= 2 && buffer[0] === 0x50 && buffer[1] === 0x4b;
  const isCsvFile = fileName.toLowerCase().endsWith('.csv') || !isZipBuffer;

  const workbook = new ExcelJS.Workbook();
  if (isCsvFile) {
    const csvText = buffer.toString('utf8');
    const matrix = parseCsvTextToMatrix(csvText);
    if (matrix.length === 0) {
      throw new Error('The uploaded CSV file is empty.');
    }
    const ws = workbook.addWorksheet('CSV Sheet');
    for (const r of matrix) {
      ws.addRow(r.map((cell) => (cell === '' ? null : cell)));
    }
  } else {
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  }

  const availableSheets = workbook.worksheets.map((ws) => ws.name);
  if (availableSheets.length === 0) {
    throw new Error('The uploaded Excel workbook contains no worksheets.');
  }

  const worksheet = requestedSheet
    ? workbook.getWorksheet(requestedSheet) || workbook.worksheets[0]
    : workbook.worksheets[0];

  const headerRowNumber = detectHeaderRow(worksheet);
  const banner = extractBannerMetadata(worksheet, headerRowNumber);
  const periodClassification = classifyImportPeriod(
    banner.detectedFromDate,
    banner.detectedToDate,
    banner.reportDateRangeText,
  );
  const headerRow = worksheet.getRow(headerRowNumber);

  const rawHeaders: { colIndex: number; name: string }[] = [];
  const excludedSalesColumns: string[] = [];

  // Extract ordered slab group labels from Row (headerRowNumber - 1) if this workbook uses a 2-row Pivot group header
  const orderedSlabGroupLabels: string[] = [];
  if (headerRowNumber > 1 && isSlabGroupBannerRow(worksheet, headerRowNumber - 1)) {
    const groupRow = worksheet.getRow(headerRowNumber - 1);
    groupRow.eachCell({ includeEmpty: false }, (cell) => {
      const txt = String(extractCellPrimitive(cell.value) ?? '').trim();
      if (txt && !orderedSlabGroupLabels.includes(txt)) {
        orderedSlabGroupLabels.push(txt);
      }
    });
  }

  // First pass: collect raw header labels and count duplicates so repeated metric headers get their exact slab banner prefix
  const rawHeaderCells: Array<{ colNumber: number; label: string }> = [];
  const totalLabelCounts = new Map<string, number>();
  headerRow.eachCell({ includeEmpty: false }, (cell, colNumber) => {
    const label = String(extractCellPrimitive(cell.value) ?? '').trim();
    if (!label) return;
    if (SALES_HEADER_REGEX.test(label)) {
      if (!excludedSalesColumns.includes(label)) {
        excludedSalesColumns.push(label);
      }
      return;
    }
    rawHeaderCells.push({ colNumber, label });
    totalLabelCounts.set(label, (totalLabelCounts.get(label) || 0) + 1);
  });

  const isIdentityColumnLabel = (lbl: string): boolean =>
    /^(site\s*name|branch|name|bill\s*date|date|sales\s*person|sales\s*person\s*name|person\s*no\.?|salesman\s*no|emp)/i.test(
      lbl,
    );

  const seenHeaderCounts = new Map<string, number>();
  for (const { colNumber, label } of rawHeaderCells) {
    const prevCount = seenHeaderCounts.get(label) || 0;
    seenHeaderCounts.set(label, prevCount + 1);
    const totalCount = totalLabelCounts.get(label) || 1;
    let uniqueName: string;
    if (
      totalCount > 1 &&
      !isIdentityColumnLabel(label) &&
      orderedSlabGroupLabels.length >= totalCount
    ) {
      uniqueName = `${orderedSlabGroupLabels[prevCount]} — ${label}`;
    } else {
      uniqueName = prevCount === 0 ? label : `${label} (${prevCount + 1})`;
    }
    rawHeaders.push({ colIndex: colNumber, name: uniqueName });
  }

  if (rawHeaders.length === 0) {
    throw new Error(`Row ${headerRowNumber} does not contain recognizable column headers.`);
  }

  const headers = rawHeaders.map((h) => h.name);
  const suggestedMapping = suggestColumnMapping(headers);
  const rows: ParsedExcelRow[] = [];
  let rawTotalRows = 0;
  let skippedBlankRows = 0;
  let skippedSummaryRows = 0;

  const numericMappedCols = [
    suggestedMapping.component1,
    suggestedMapping.component2,
    suggestedMapping.component3,
    suggestedMapping.saleAmt1,
    suggestedMapping.saleQty1,
    suggestedMapping.saleAmt2,
    suggestedMapping.saleQty2,
    suggestedMapping.saleAmt3,
    suggestedMapping.saleQty3,
  ].filter((c): c is string => Boolean(c));

  for (let rowIdx = headerRowNumber + 1; rowIdx <= worksheet.rowCount; rowIdx++) {
    const row = worksheet.getRow(rowIdx);
    const record: Record<string, string | number | null> = {};
    let hasAnyValue = false;

    for (const h of rawHeaders) {
      const val = extractCellPrimitive(row.getCell(h.colIndex).value);
      record[h.name] = val;
      if (val !== null && String(val).trim() !== '') {
        hasAnyValue = true;
      }
    }

    if (!hasAnyValue) continue;
    rawTotalRows += 1;

    const dateCell = suggestedMapping.businessDate ? record[suggestedMapping.businessDate] : null;
    const empIdCell = suggestedMapping.employeeId ? record[suggestedMapping.employeeId] : null;
    const saleIdCell = suggestedMapping.saleId ? record[suggestedMapping.saleId] : null;
    const empNameCell = suggestedMapping.employeeName ? record[suggestedMapping.employeeName] : null;
    const branchCell = suggestedMapping.branchCode ? record[suggestedMapping.branchCode] : null;

    if (
      isSummaryRowMarker(branchCell) ||
      isSummaryRowMarker(empNameCell) ||
      isSummaryRowMarker(empIdCell) ||
      isSummaryRowMarker(saleIdCell) ||
      isSummaryRowMarker(dateCell)
    ) {
      skippedSummaryRows += 1;
      continue;
    }

    // Detect unlabeled Grand Total / Footer summary rows (all Date/Branch/Employee/ID columns blank, only numeric totals present)
    const allIdentityBlank =
      isBlankCellValue(dateCell) &&
      isBlankCellValue(branchCell) &&
      isBlankCellValue(empNameCell) &&
      isBlankCellValue(empIdCell) &&
      isBlankCellValue(saleIdCell);
    if (
      allIdentityBlank &&
      numericMappedCols.some((col) => parseLooseNumericValue(record[col]) !== null)
    ) {
      skippedSummaryRows += 1;
      continue;
    }

    const bothIdsBlankMarker = suggestedMapping.saleId
      ? (isBlankMarker(empIdCell) && (saleIdCell === null || isBlankMarker(saleIdCell))) ||
        (isBlankMarker(saleIdCell) && (empIdCell === null || isBlankMarker(empIdCell)))
      : isBlankMarker(empIdCell);

    if (
      bothIdsBlankMarker ||
      isBlankMarker(empNameCell) ||
      isBlankMarker(branchCell)
    ) {
      skippedBlankRows += 1;
      continue;
    }

    rows.push({
      rowNumber: rowIdx,
      raw: record,
    });
  }

  // Auto-detect and fix per-section swapped Sale Amount / Sale Quantity columns (e.g. Qty pasted under Sale Amount header)
  const swappedSaleSections = autoCorrectSwappedSaleColumns(rows, suggestedMapping);

  // If the workbook includes a Date column, derive period span directly from row Date values
  let finalImportType = periodClassification.importType;
  let finalPeriodStart = periodClassification.periodStart;
  let finalPeriodEnd = periodClassification.periodEnd;
  let finalDetectedFromDate = banner.detectedFromDate;
  let finalDetectedToDate = banner.detectedToDate;
  let finalDateValidationError = periodClassification.errorMessage;
  let finalReportDateRangeText = banner.reportDateRangeText;

  if (suggestedMapping.businessDate) {
    const validRowDates: string[] = [];
    for (const r of rows) {
      const iso = parseExcelDateCellToIso(r.raw[suggestedMapping.businessDate]);
      if (iso) validRowDates.push(iso);
    }
    if (validRowDates.length > 0) {
      validRowDates.sort();
      const minDate = validRowDates[0];
      const maxDate = validRowDates[validRowDates.length - 1];
      finalImportType = 'DAILY';
      finalPeriodStart = minDate;
      finalPeriodEnd = maxDate;
      finalDetectedFromDate = minDate;
      finalDetectedToDate = maxDate;
      finalDateValidationError = null;
      finalReportDateRangeText =
        minDate === maxDate ? minDate : `${minDate} to ${maxDate}`;
    }
  }

  return {
    fileName,
    fileSha256,
    sheetName: worksheet.name,
    availableSheets,
    headerRowNumber,
    reportTitle: banner.reportTitle,
    reportDateRangeText: finalReportDateRangeText,
    importType: finalImportType,
    periodStart: finalPeriodStart,
    periodEnd: finalPeriodEnd,
    detectedFromDate: finalDetectedFromDate,
    detectedToDate: finalDetectedToDate,
    dateValidationError: finalDateValidationError,
    rawTotalRows,
    skippedBlankRows,
    skippedSummaryRows,
    headers,
    excludedSalesColumns,
    suggestedMapping,
    ...(swappedSaleSections.length > 0 ? { swappedSaleSections } : {}),
    totalRows: rows.length,
    rows,
  };
}

function isoToDmy(iso: string): string {
  const [y, m, d] = iso.split('-');
  return `${d}-${m}-${y}`;
}

export async function buildSampleTemplateWorkbook(
  periodStartIso: string,
  sampleRows: Array<{
    branchName: string;
    salesPersonName: string;
    salesmanNo: string;
    component1: number;
    component2: number;
    component3: number;
    saleAmt1?: number;
    saleQty1?: number;
    saleAmt2?: number;
    saleQty2?: number;
    saleAmt3?: number;
    saleQty3?: number;
  }>,
  periodEndIso?: string,
  bannerOverride?: string,
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'House of Muktai Incentive System';
  workbook.created = new Date();

  const startDmy = isoToDmy(periodStartIso);
  const endDmy = isoToDmy(periodEndIso || periodStartIso);

  const sheet = workbook.addWorksheet('Final Report');

  // Row 1: Exact House of Muktai ERP Banner Format
  sheet.mergeCells('A1:C1');
  sheet.getCell('A1').value = 'Final Report incentive All Branches';
  sheet.getCell('A1').font = { bold: true, size: 11 };
  sheet.getCell('A1').alignment = { horizontal: 'center' };
  sheet.getCell('A1').fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FFFCD5B4' },
  };

  sheet.mergeCells('D1:L1');
  sheet.getCell('D1').value =
    bannerOverride !== undefined ? bannerOverride : `As On :-${startDmy} To ${endDmy}`;
  sheet.getCell('D1').font = { bold: true, size: 11 };
  sheet.getCell('D1').alignment = { horizontal: 'center' };

  // Row 2: Exact 12-Column Headers (with Sale Amt & Sale Qty for each incentive slab)
  const headerRow = sheet.addRow([
    'NAME',
    'Sales Person Name',
    'Salesman No',
    'Sale Amt',
    'Sale Qty',
    'New Items Sale',
    'Sale Amt',
    'Sale Qty',
    'Old Items Sale',
    'Sale Amt',
    'Sale Qty',
    'Other Items Sale',
  ]);
  headerRow.font = { bold: true };
  sheet.columns = [
    { width: 22 },
    { width: 28 },
    { width: 14 },
    { width: 14 },
    { width: 12 },
    { width: 26 },
    { width: 14 },
    { width: 12 },
    { width: 20 },
    { width: 14 },
    { width: 12 },
    { width: 18 },
  ];

  for (const row of sampleRows) {
    sheet.addRow([
      row.branchName,
      row.salesPersonName,
      Number.isFinite(Number(row.salesmanNo)) && row.salesmanNo.trim() !== ''
        ? Number(row.salesmanNo)
        : row.salesmanNo,
      row.saleAmt1 ?? 0,
      row.saleQty1 ?? 0,
      row.component1,
      row.saleAmt2 ?? 0,
      row.saleQty2 ?? 0,
      row.component2,
      row.saleAmt3 ?? 0,
      row.saleQty3 ?? 0,
      row.component3,
    ]);
  }

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}

export async function buildDateColumnTemplateWorkbook(
  defaultDateIso: string,
  sampleRows: Array<{
    dateIso?: string;
    branchName: string;
    salesPersonName: string;
    salesmanNo: string;
    saleId?: string;
    component1: number;
    component2: number;
    component3: number;
    saleAmt1?: number;
    saleQty1?: number;
    saleAmt2?: number;
    saleQty2?: number;
    saleAmt3?: number;
    saleQty3?: number;
  }>,
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'House of Muktai Incentive System';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('Incentive Upload');

  const headerRow = sheet.addRow([
    'Date',
    'Branch Name',
    'Employee Name',
    'Employee ID',
    'Sales ID',
    'Sale Amount',
    'Sale Quantity',
    'New Items Sale',
    'Sale Amount',
    'Sale Quantity',
    'Old Items Sale',
    'Sale Amount',
    'Sale Quantity',
    'Other Items Sale',
  ]);
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow.height = 24;
  headerRow.eachCell((cell) => {
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF0F172A' },
    };
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
  });
  // Highlight Date column header so staff know every row uploads by its Date cell
  headerRow.getCell(1).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF9F1239' },
  };

  sheet.columns = [
    { width: 15 },
    { width: 22 },
    { width: 28 },
    { width: 15 },
    { width: 15 },
    { width: 14 },
    { width: 12 },
    { width: 18 },
    { width: 14 },
    { width: 12 },
    { width: 18 },
    { width: 14 },
    { width: 12 },
    { width: 18 },
  ];

  for (const row of sampleRows) {
    const empIdVal =
      Number.isFinite(Number(row.salesmanNo)) && row.salesmanNo.trim() !== ''
        ? Number(row.salesmanNo)
        : row.salesmanNo;
    const rawSaleId = (row.saleId ?? '').trim();
    const saleIdVal =
      rawSaleId !== '' && Number.isFinite(Number(rawSaleId))
        ? Number(rawSaleId)
        : rawSaleId;
    const added = sheet.addRow([
      row.dateIso || defaultDateIso,
      row.branchName,
      row.salesPersonName,
      empIdVal,
      saleIdVal,
      row.saleAmt1 ?? 0,
      row.saleQty1 ?? 0,
      row.component1,
      row.saleAmt2 ?? 0,
      row.saleQty2 ?? 0,
      row.component2,
      row.saleAmt3 ?? 0,
      row.saleQty3 ?? 0,
      row.component3,
    ]);
    added.getCell(1).numFmt = '@';
  }

  sheet.views = [{ state: 'frozen', ySplit: 1 }];

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}

export async function buildErrorReportWorkbook(
  rows: Array<{
    rowNumber: number;
    businessDate: string;
    employeeId: string;
    branchCode: string;
    component1Rupees: string;
    component2Rupees: string;
    component3Rupees: string;
    validationStatus: string;
    errorMessage: string;
  }>,
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'House of Muktai Incentive System';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('Validation Error Report');
  sheet.columns = [
    { header: 'Row #', key: 'rowNumber', width: 10 },
    { header: 'Period / Date', key: 'businessDate', width: 24 },
    { header: 'Salesman No', key: 'employeeId', width: 16 },
    { header: 'Branch (NAME)', key: 'branchCode', width: 22 },
    { header: 'New Items Sale', key: 'component1Rupees', width: 22 },
    { header: 'Old Items Sale', key: 'component2Rupees', width: 20 },
    { header: 'Other Items Sale', key: 'component3Rupees', width: 20 },
    { header: 'Status', key: 'validationStatus', width: 22 },
    { header: 'Issue / Resolution Notes', key: 'errorMessage', width: 52 },
  ];

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF0F172A' },
  };

  for (const row of rows) {
    sheet.addRow(row);
  }

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}

export interface ManagementBranchRowInput {
  branchName: string;
  staffCount: number;
  totalSaleAmtRupees: number;
  totalSaleQty: number;
  newItemsIncRupees: number;
  oldItemsIncRupees: number;
  otherItemsIncRupees: number;
  grossIncentiveRupees: number;
  incentivePctOfSale: number;
  adjustmentsNetRupees: number;
  netPayableRupees: number;
  paidCount: number;
}

export interface ManagementEmployeeRowInput {
  branchName: string;
  employeeId: string;
  employeeName: string;
  saleAmt1Rupees: number;
  saleQty1: number;
  inc1Rupees: number;
  saleAmt2Rupees: number;
  saleQty2: number;
  inc2Rupees: number;
  saleAmt3Rupees: number;
  saleQty3: number;
  inc3Rupees: number;
  totalSaleAmtRupees: number;
  totalSaleQty: number;
  grossIncentiveRupees: number;
  adjustmentsNetRupees: number;
  netPayableRupees: number;
  payoutStatus: string;
  paymentMode: string;
  paymentReference: string;
}

export async function buildManagementReportWorkbook(params: {
  monthKey: string;
  monthLabel: string;
  branchRows: ManagementBranchRowInput[];
  employeeRows: ManagementEmployeeRowInput[];
}): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = `${COMPANY_BRAND.brandName} — ${COMPANY_BRAND.legalName}`;
  workbook.company = COMPANY_BRAND.legalName;
  workbook.created = new Date();

  const rupeeFmt = '#,##0.00';
  const qtyFmt = '#,##0.##';
  const pctFmt = '0.00"%"';

  const thinBorder: Partial<ExcelJS.Borders> = {
    top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
    bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
    left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
    right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
  };

  // Embed official House of Muktai logo PNG if present on disk
  let logoImageId: number | null = null;
  try {
    const logoAbsPath = path.resolve(process.cwd(), 'public', 'assets', 'aistudio', 'house-of-muktai-logo.png');
    if (fs.existsSync(logoAbsPath)) {
      const logoBuf = fs.readFileSync(logoAbsPath);
      logoImageId = workbook.addImage({
        base64: `data:image/png;base64,${logoBuf.toString('base64')}`,
        extension: 'png',
      });
    }
  } catch {
    logoImageId = null;
  }

  const applySheetLetterhead = (
    sheet: ExcelJS.Worksheet,
    lastColLetter: string,
    reportTitle: string,
  ) => {
    // Row 1: Brand + Legal Entity Banner
    sheet.mergeCells(`B1:${lastColLetter}1`);
    sheet.getCell('A1').fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFFFFFFF' },
    };
    sheet.getCell('A2').fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFFFFFFF' },
    };
    sheet.mergeCells('A1:A2');

    const titleCell = sheet.getCell('B1');
    titleCell.value = `${COMPANY_BRAND.brandNameUpper}  —  ${COMPANY_BRAND.legalName}`;
    titleCell.font = { bold: true, size: 13, color: { argb: 'FFFFFFFF' } };
    titleCell.alignment = { horizontal: 'left', vertical: 'middle', indent: 1 };
    titleCell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF9F1239' },
    };
    sheet.getRow(1).height = 28;

    // Row 2: Registered Address + Report Title & Month
    sheet.mergeCells(`B2:${lastColLetter}2`);
    const addrCell = sheet.getCell('B2');
    addrCell.value = `Registered Office: ${COMPANY_BRAND.fullAddress}   |   ${reportTitle} (${params.monthLabel} / ${params.monthKey})`;
    addrCell.font = { bold: false, size: 9.5, color: { argb: 'FF334155' } };
    addrCell.alignment = { horizontal: 'left', vertical: 'middle', indent: 1, wrapText: true };
    addrCell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFF8FAFC' },
    };
    addrCell.border = {
      bottom: { style: 'medium', color: { argb: 'FFEA580C' } },
    };
    sheet.getRow(2).height = 24;

    if (logoImageId !== null) {
      sheet.addImage(logoImageId, {
        tl: { col: 0.15, row: 0.1 },
        ext: { width: 58, height: 58 },
      });
    }
  };

  // =========================================================================
  // SHEET 1: Branch Summary (12-Branch Management Overview)
  // =========================================================================
  const bSheet = workbook.addWorksheet('Branch Summary', {
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  applySheetLetterhead(bSheet, 'L', '12-Branch Management Incentive Summary');

  const bHeader = bSheet.addRow([
    'Branch Name',
    'Staff Count',
    'Total Sale Amt (Rs)',
    'Total Sale Qty',
    'New Items Sale Inc (Rs)',
    'Old Items Sale Inc (Rs)',
    'Other Items Sale Inc (Rs)',
    'Gross Incentive (Rs)',
    'Incentive % of Sale',
    'Net Adjustments (Rs)',
    'Net Payable (Rs)',
    'Paid Staff',
  ]);
  bHeader.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
  bHeader.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF0F172A' },
  };
  bHeader.alignment = { vertical: 'middle' };
  bHeader.height = 24;

  bSheet.columns = [
    { width: 24 },
    { width: 12 },
    { width: 20 },
    { width: 15 },
    { width: 22 },
    { width: 22 },
    { width: 22 },
    { width: 20 },
    { width: 18 },
    { width: 20 },
    { width: 20 },
    { width: 14 },
  ];

  let totStaff = 0;
  let totSaleAmt = 0;
  let totSaleQty = 0;
  let totC1 = 0;
  let totC2 = 0;
  let totC3 = 0;
  let totGross = 0;
  let totAdj = 0;
  let totNet = 0;
  let totPaid = 0;

  params.branchRows.forEach((br, idx) => {
    totStaff += br.staffCount;
    totSaleAmt += br.totalSaleAmtRupees;
    totSaleQty += br.totalSaleQty;
    totC1 += br.newItemsIncRupees;
    totC2 += br.oldItemsIncRupees;
    totC3 += br.otherItemsIncRupees;
    totGross += br.grossIncentiveRupees;
    totAdj += br.adjustmentsNetRupees;
    totNet += br.netPayableRupees;
    totPaid += br.paidCount;

    const r = bSheet.addRow([
      br.branchName,
      br.staffCount,
      br.totalSaleAmtRupees,
      br.totalSaleQty,
      br.newItemsIncRupees,
      br.oldItemsIncRupees,
      br.otherItemsIncRupees,
      br.grossIncentiveRupees,
      br.incentivePctOfSale,
      br.adjustmentsNetRupees,
      br.netPayableRupees,
      `${br.paidCount}/${br.staffCount}`,
    ]);
    r.height = 20;
    r.eachCell((cell) => {
      cell.border = thinBorder;
      if (idx % 2 === 1) {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      }
    });
    r.getCell(3).numFmt = rupeeFmt;
    r.getCell(4).numFmt = qtyFmt;
    r.getCell(5).numFmt = rupeeFmt;
    r.getCell(6).numFmt = rupeeFmt;
    r.getCell(7).numFmt = rupeeFmt;
    r.getCell(8).numFmt = rupeeFmt;
    r.getCell(9).numFmt = pctFmt;
    r.getCell(10).numFmt = rupeeFmt;
    r.getCell(11).numFmt = rupeeFmt;
  });

  const grandPct = totSaleAmt > 0 ? Math.round((totGross / totSaleAmt) * 10000) / 100 : 0;
  const bTotalRow = bSheet.addRow([
    'GRAND TOTAL',
    totStaff,
    Math.round(totSaleAmt * 100) / 100,
    Math.round(totSaleQty * 100) / 100,
    Math.round(totC1 * 100) / 100,
    Math.round(totC2 * 100) / 100,
    Math.round(totC3 * 100) / 100,
    Math.round(totGross * 100) / 100,
    grandPct,
    Math.round(totAdj * 100) / 100,
    Math.round(totNet * 100) / 100,
    `${totPaid}/${totStaff}`,
  ]);
  bTotalRow.font = { bold: true, color: { argb: 'FF0F172A' } };
  bTotalRow.height = 24;
  bTotalRow.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
    cell.border = {
      top: { style: 'medium', color: { argb: 'FF9F1239' } },
      bottom: { style: 'medium', color: { argb: 'FF9F1239' } },
    };
  });
  [3, 5, 6, 7, 8, 10, 11].forEach((c) => {
    bTotalRow.getCell(c).numFmt = rupeeFmt;
  });
  bTotalRow.getCell(4).numFmt = qtyFmt;
  bTotalRow.getCell(9).numFmt = pctFmt;

  bSheet.addRow([]);
  const bFoot = bSheet.addRow([
    `${COMPANY_BRAND.brandName} · ${COMPANY_BRAND.legalName} — ${COMPANY_BRAND.fullAddress}`,
  ]);
  bFoot.font = { italic: true, size: 8.5, color: { argb: 'FF64748B' } };
  bSheet.views = [{ state: 'frozen', ySplit: 3 }];

  // =========================================================================
  // SHEET 2: Employee Ledger (3 Slabs + Sale Amt + Sale Qty + Payout Details)
  // =========================================================================
  const eSheet = workbook.addWorksheet('Employee Ledger', {
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  applySheetLetterhead(eSheet, 'T', 'Employee Sales, Incentive & Payout Ledger');

  const eHeader = eSheet.addRow([
    'Branch (NAME)',
    'Salesman No',
    'Sales Person Name',
    'New Items Sale Amt',
    'New Items Sale Qty',
    'New Items Sale Incentive',
    'Old Items Sale Amt',
    'Old Items Sale Qty',
    'Old Items Sale Incentive',
    'Other Items Sale Amt',
    'Other Items Sale Qty',
    'Other Items Sale Incentive',
    'Total Sale Amt',
    'Total Sale Qty',
    'Gross Incentive',
    'Adjustments',
    'Net Payable',
    'Payout Status',
    'Payment Mode',
    'Payment Ref',
  ]);
  eHeader.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
  eHeader.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF0F172A' },
  };
  eHeader.alignment = { vertical: 'middle' };
  eHeader.height = 24;

  eSheet.columns = [
    { width: 22 },
    { width: 14 },
    { width: 28 },
    { width: 18 },
    { width: 16 },
    { width: 22 },
    { width: 18 },
    { width: 16 },
    { width: 22 },
    { width: 18 },
    { width: 16 },
    { width: 22 },
    { width: 18 },
    { width: 15 },
    { width: 18 },
    { width: 16 },
    { width: 18 },
    { width: 15 },
    { width: 14 },
    { width: 22 },
  ];

  let eSa1 = 0;
  let eSq1 = 0;
  let eI1 = 0;
  let eSa2 = 0;
  let eSq2 = 0;
  let eI2 = 0;
  let eSa3 = 0;
  let eSq3 = 0;
  let eI3 = 0;
  let eTotSa = 0;
  let eTotSq = 0;
  let eTotGross = 0;
  let eTotAdj = 0;
  let eTotNet = 0;

  params.employeeRows.forEach((emp, idx) => {
    eSa1 += emp.saleAmt1Rupees;
    eSq1 += emp.saleQty1;
    eI1 += emp.inc1Rupees;
    eSa2 += emp.saleAmt2Rupees;
    eSq2 += emp.saleQty2;
    eI2 += emp.inc2Rupees;
    eSa3 += emp.saleAmt3Rupees;
    eSq3 += emp.saleQty3;
    eI3 += emp.inc3Rupees;
    eTotSa += emp.totalSaleAmtRupees;
    eTotSq += emp.totalSaleQty;
    eTotGross += emp.grossIncentiveRupees;
    eTotAdj += emp.adjustmentsNetRupees;
    eTotNet += emp.netPayableRupees;

    const r = eSheet.addRow([
      emp.branchName,
      emp.employeeId,
      emp.employeeName,
      emp.saleAmt1Rupees,
      emp.saleQty1,
      emp.inc1Rupees,
      emp.saleAmt2Rupees,
      emp.saleQty2,
      emp.inc2Rupees,
      emp.saleAmt3Rupees,
      emp.saleQty3,
      emp.inc3Rupees,
      emp.totalSaleAmtRupees,
      emp.totalSaleQty,
      emp.grossIncentiveRupees,
      emp.adjustmentsNetRupees,
      emp.netPayableRupees,
      emp.payoutStatus,
      emp.paymentMode || '—',
      emp.paymentReference || '—',
    ]);
    r.height = 20;
    r.eachCell((cell) => {
      cell.border = thinBorder;
      if (idx % 2 === 1) {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      }
    });
    [4, 6, 7, 9, 10, 12, 13, 15, 16, 17].forEach((c) => {
      r.getCell(c).numFmt = rupeeFmt;
    });
    [5, 8, 11, 14].forEach((c) => {
      r.getCell(c).numFmt = qtyFmt;
    });
  });

  const eTotalRow = eSheet.addRow([
    'GRAND TOTAL',
    `${params.employeeRows.length} Staff`,
    '',
    Math.round(eSa1 * 100) / 100,
    Math.round(eSq1 * 100) / 100,
    Math.round(eI1 * 100) / 100,
    Math.round(eSa2 * 100) / 100,
    Math.round(eSq2 * 100) / 100,
    Math.round(eI2 * 100) / 100,
    Math.round(eSa3 * 100) / 100,
    Math.round(eSq3 * 100) / 100,
    Math.round(eI3 * 100) / 100,
    Math.round(eTotSa * 100) / 100,
    Math.round(eTotSq * 100) / 100,
    Math.round(eTotGross * 100) / 100,
    Math.round(eTotAdj * 100) / 100,
    Math.round(eTotNet * 100) / 100,
    '',
    '',
    '',
  ]);
  eTotalRow.font = { bold: true, color: { argb: 'FF0F172A' } };
  eTotalRow.height = 24;
  eTotalRow.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
    cell.border = {
      top: { style: 'medium', color: { argb: 'FF9F1239' } },
      bottom: { style: 'medium', color: { argb: 'FF9F1239' } },
    };
  });
  [4, 6, 7, 9, 10, 12, 13, 15, 16, 17].forEach((c) => {
    eTotalRow.getCell(c).numFmt = rupeeFmt;
  });
  [5, 8, 11, 14].forEach((c) => {
    eTotalRow.getCell(c).numFmt = qtyFmt;
  });

  eSheet.addRow([]);
  const eFoot = eSheet.addRow([
    `${COMPANY_BRAND.brandName} · ${COMPANY_BRAND.legalName} — ${COMPANY_BRAND.fullAddress}`,
  ]);
  eFoot.font = { italic: true, size: 8.5, color: { argb: 'FF64748B' } };
  eSheet.views = [{ state: 'frozen', ySplit: 3 }];

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}


