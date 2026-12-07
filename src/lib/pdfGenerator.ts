import { jsPDF } from 'jspdf';
import { COMPANY_BRAND, DEFAULT_EMPLOYEE_PASSWORD } from './companyBrand';
import { formatMonthLabel, formatQty, formatShortDate, getTodayIST } from './format';
import {
  getSalarySlipDeductionBreakdown,
  getSalarySlipEarningBreakdown,
  paiseToIndianWords,
} from './salarySlipEngine';
import type {
  Employee,
  IncentiveAdjustment,
  PayoutRecord,
  SalarySlip,
} from '../types/incentive';

function formatRsPdf(paise: number): string {
  const neg = paise < 0;
  const rupees = Math.abs(paise) / 100;
  const formatted = new Intl.NumberFormat('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(rupees);
  return `${neg ? '-' : ''}Rs. ${formatted}`;
}

let cachedLogoDataUrl: string | null | undefined = undefined;

async function loadBrandLogoPngDataUrl(): Promise<string | null> {
  if (cachedLogoDataUrl !== undefined) return cachedLogoDataUrl;
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    cachedLogoDataUrl = null;
    return null;
  }

  const tryLoad = (url: string): Promise<string | null> =>
    new Promise((resolve) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          const size = 256;
          canvas.width = size;
          canvas.height = size;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            resolve(null);
            return;
          }
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, size, size);
          ctx.drawImage(img, 0, 0, size, size);
          resolve(canvas.toDataURL('image/png'));
        } catch {
          resolve(null);
        }
      };
      img.onerror = () => resolve(null);
      img.src = url;
    });

  const pngAttempt = await tryLoad(COMPANY_BRAND.logoPngPath);
  if (pngAttempt) {
    cachedLogoDataUrl = pngAttempt;
    return pngAttempt;
  }
  const webpAttempt = await tryLoad(COMPANY_BRAND.logoWebpPath);
  cachedLogoDataUrl = webpAttempt;
  return webpAttempt;
}

/**
 * Draws the official House of Muktai / SHRIMUKTAI MART PRIVATE LIMITED letterhead
 * with embedded corporate logo, crimson-to-saffron ribbon, legal name & registered Baramati address.
 * Returns the bottom Y coordinate below the letterhead.
 */
function drawCorporateLetterhead(params: {
  doc: jsPDF;
  logoDataUrl: string | null;
  documentTitle: string;
  rightMetaTop: string;
  rightMetaBottom: string;
  margin: number;
}): number {
  const { doc, logoDataUrl, documentTitle, rightMetaTop, rightMetaBottom, margin } = params;
  const pageWidth = doc.internal.pageSize.getWidth();

  // Top Brand Accent Strip (Corporate Navy + Muted Gold)
  doc.setFillColor(15, 31, 61); // #0F1F3D
  doc.rect(0, 0, pageWidth * 0.72, 3.2, 'F');
  doc.setFillColor(184, 146, 58); // #B8923A
  doc.rect(pageWidth * 0.72, 0, pageWidth * 0.28, 3.2, 'F');

  // Clean White Executive Letterhead Band
  doc.setFillColor(255, 255, 255);
  doc.rect(0, 3.2, pageWidth, 31.8, 'F');

  const logoSize = 22;
  const logoX = margin;
  const logoY = 7.5;
  let textStartX = margin;

  if (logoDataUrl) {
    doc.setDrawColor(226, 232, 240);
    doc.setFillColor(255, 255, 255);
    doc.roundedRect(logoX, logoY, logoSize, logoSize, 2, 2, 'FD');
    doc.addImage(logoDataUrl, 'PNG', logoX + 1, logoY + 1, logoSize - 2, logoSize - 2);
    textStartX = logoX + logoSize + 4.5;
  }

  // Brand Name & Corporate Legal Entity
  doc.setTextColor(15, 31, 61);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(15);
  doc.text(COMPANY_BRAND.brandNameUpper, textStartX, 13.5);

  doc.setTextColor(154, 118, 37); // #9A7625 Muted Gold
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.8);
  doc.text(COMPANY_BRAND.legalName, textStartX, 18.8);

  doc.setTextColor(71, 85, 105);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.6);
  doc.text(COMPANY_BRAND.addressLine1, textStartX, 23.6);
  doc.text(COMPANY_BRAND.addressLine2, textStartX, 27.6);

  // Right Document Meta Block
  doc.setTextColor(15, 31, 61);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  doc.text(documentTitle, pageWidth - margin, 13.5, { align: 'right' });

  doc.setTextColor(154, 118, 37);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.2);
  doc.text(rightMetaTop, pageWidth - margin, 19.2, { align: 'right' });

  doc.setTextColor(100, 116, 139);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.8);
  doc.text(rightMetaBottom, pageWidth - margin, 24.4, { align: 'right' });

  // Crisp Divider Hairline
  doc.setDrawColor(203, 213, 225);
  doc.setLineWidth(0.35);
  doc.line(margin, 34.5, pageWidth - margin, 34.5);

  return 40;
}

function drawCorporateFooter(params: {
  doc: jsPDF;
  margin: number;
  note: string;
  pageNumber?: number;
  totalPages?: number;
}) {
  const { doc, margin, note, pageNumber, totalPages } = params;
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const lineY = pageHeight - 17;

  doc.setDrawColor(226, 232, 240);
  doc.setLineWidth(0.3);
  doc.line(margin, lineY, pageWidth - margin, lineY);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.5);
  doc.setTextColor(51, 65, 85);
  doc.text(`${COMPANY_BRAND.brandName} · ${COMPANY_BRAND.legalName}`, margin, lineY + 4.8);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7);
  doc.setTextColor(100, 116, 139);
  doc.text(`${COMPANY_BRAND.fullAddress}`, margin, lineY + 8.8);
  doc.text(note, margin, lineY + 12.6);

  if (pageNumber && totalPages) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(100, 116, 139);
    doc.text(`Page ${pageNumber} of ${totalPages}`, pageWidth - margin, lineY + 4.8, {
      align: 'right',
    });
  }
}

export interface EmployeeSlipPdfInput {
  employeeName: string;
  employeeId: string;
  branchName: string;
  designation?: string;
  periodTitle: string;
  periodBadge: string;
  slab1SaleAmtPaise: number;
  slab1SaleQty: number;
  slab1IncentivePaise: number;
  slab2SaleAmtPaise: number;
  slab2SaleQty: number;
  slab2IncentivePaise: number;
  slab3SaleAmtPaise: number;
  slab3SaleQty: number;
  slab3IncentivePaise: number;
  totalSaleAmtPaise: number;
  totalSaleQty: number;
  grossIncentivePaise: number;
  adjustments?: IncentiveAdjustment[];
  payout?: PayoutRecord | null;
  fileName: string;
}

export async function downloadEmployeeIncentiveSlipPdf(
  input: EmployeeSlipPdfInput,
): Promise<void> {
  const logoDataUrl = await loadBrandLogoPngDataUrl();
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const margin = 15;
  const contentW = pageWidth - margin * 2;

  let y = drawCorporateLetterhead({
    doc,
    logoDataUrl,
    documentTitle: 'INCENTIVE & SALES SLIP',
    rightMetaTop: input.periodBadge,
    rightMetaBottom: `Generated: ${new Date().toLocaleDateString('en-IN')}`,
    margin,
  });

  // Employee Identity Box
  doc.setDrawColor(226, 232, 240);
  doc.setFillColor(248, 250, 252);
  doc.roundedRect(margin, y, contentW, 28, 2, 2, 'FD');

  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.text(input.employeeName, margin + 4.5, y + 8);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.8);
  doc.setTextColor(71, 85, 105);
  doc.text(`Employee ID: ${input.employeeId}`, margin + 4.5, y + 15);
  doc.text(`Branch: ${input.branchName}`, margin + 4.5, y + 21.5);

  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.text(input.periodTitle, pageWidth - margin - 4.5, y + 8, { align: 'right' });
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(71, 85, 105);
  doc.text(
    `Designation: ${input.designation || 'Sales Executive'}`,
    pageWidth - margin - 4.5,
    y + 15,
    { align: 'right' },
  );
  const incPct =
    input.totalSaleAmtPaise > 0
      ? ((input.grossIncentivePaise / input.totalSaleAmtPaise) * 100).toFixed(2)
      : '0.00';
  doc.text(`Incentive / Sale Ratio: ${incPct}%`, pageWidth - margin - 4.5, y + 21.5, {
    align: 'right',
  });

  // Table Section Title
  y += 36;
  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.text('Sales & Incentive Breakdown (3 Slabs)', margin, y);
  y += 4;

  // Table Header
  doc.setFillColor(15, 31, 61);
  doc.rect(margin, y, contentW, 9, 'F');
  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.text('Slab / Category', margin + 3.5, y + 6);
  doc.text('Sale Amount', margin + 96, y + 6, { align: 'right' });
  doc.text('Sale Qty', margin + 128, y + 6, { align: 'right' });
  doc.text('Incentive Earned', pageWidth - margin - 3.5, y + 6, { align: 'right' });
  y += 9;

  const rows = [
    {
      label: '1. New Items Sale',
      amt: input.slab1SaleAmtPaise,
      qty: input.slab1SaleQty,
      inc: input.slab1IncentivePaise,
    },
    {
      label: '2. Old Items Sale',
      amt: input.slab2SaleAmtPaise,
      qty: input.slab2SaleQty,
      inc: input.slab2IncentivePaise,
    },
    {
      label: '3. Other Items Sale',
      amt: input.slab3SaleAmtPaise,
      qty: input.slab3SaleQty,
      inc: input.slab3IncentivePaise,
    },
  ];

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  rows.forEach((row, idx) => {
    if (idx % 2 === 1) {
      doc.setFillColor(248, 250, 252);
      doc.rect(margin, y, contentW, 9.5, 'F');
    }
    doc.setDrawColor(226, 232, 240);
    doc.line(margin, y + 9.5, pageWidth - margin, y + 9.5);
    doc.setTextColor(15, 23, 42);
    doc.text(row.label, margin + 3.5, y + 6.3);
    doc.text(formatRsPdf(row.amt), margin + 96, y + 6.3, { align: 'right' });
    doc.text(formatQty(row.qty), margin + 128, y + 6.3, { align: 'right' });
    doc.setFont('helvetica', 'bold');
    doc.text(formatRsPdf(row.inc), pageWidth - margin - 3.5, y + 6.3, { align: 'right' });
    doc.setFont('helvetica', 'normal');
    y += 9.5;
  });

  // Gross Total Row
  doc.setFillColor(241, 245, 249);
  doc.rect(margin, y, contentW, 10.5, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  doc.setTextColor(15, 23, 42);
  doc.text('Gross Total', margin + 3.5, y + 7);
  doc.text(formatRsPdf(input.totalSaleAmtPaise), margin + 96, y + 7, { align: 'right' });
  doc.text(formatQty(input.totalSaleQty), margin + 128, y + 7, { align: 'right' });
  doc.setTextColor(15, 31, 61);
  doc.text(formatRsPdf(input.grossIncentivePaise), pageWidth - margin - 3.5, y + 7, {
    align: 'right',
  });
  y += 16;

  // Adjustments Section
  const activeAdjs = (input.adjustments || []).filter((a) => a.status === 'ACTIVE');
  let adjustmentsNetPaise = 0;
  for (const adj of activeAdjs) {
    adjustmentsNetPaise += adj.type === 'BONUS' ? adj.amountPaise : -adj.amountPaise;
  }

  if (activeAdjs.length > 0) {
    doc.setTextColor(15, 23, 42);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.text('Bonus / Deductions / Advance Adjustments', margin, y);
    y += 4;

    doc.setFillColor(248, 250, 252);
    doc.rect(margin, y, contentW, 8, 'F');
    doc.setFontSize(8.5);
    doc.setTextColor(71, 85, 105);
    doc.text('Type', margin + 3.5, y + 5.5);
    doc.text('Reason / Remarks', margin + 44, y + 5.5);
    doc.text('Amount', pageWidth - margin - 3.5, y + 5.5, { align: 'right' });
    y += 8;

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    for (const adj of activeAdjs) {
      const signed = adj.type === 'BONUS' ? adj.amountPaise : -adj.amountPaise;
      doc.setTextColor(15, 23, 42);
      doc.text(adj.type.replace('_', ' '), margin + 3.5, y + 5.5);
      doc.text(adj.reason.slice(0, 62), margin + 44, y + 5.5);
      doc.setTextColor(signed >= 0 ? 22 : 185, signed >= 0 ? 101 : 28, signed >= 0 ? 52 : 28);
      doc.text(`${signed >= 0 ? '+' : ''}${formatRsPdf(signed)}`, pageWidth - margin - 3.5, y + 5.5, {
        align: 'right',
      });
      doc.setDrawColor(226, 232, 240);
      doc.line(margin, y + 8, pageWidth - margin, y + 8);
      y += 8;
    }
    y += 6;
  }

  // Net Payable Summary Band
  const netPayablePaise = input.grossIncentivePaise + adjustmentsNetPaise;
  doc.setFillColor(15, 31, 61);
  doc.roundedRect(margin, y, contentW, 19, 2, 2, 'F');
  doc.setFillColor(184, 146, 58);
  doc.rect(margin, y, 2.5, 19, 'F');
  doc.setTextColor(203, 213, 225);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.8);
  doc.text('NET PAYABLE INCENTIVE', margin + 6, y + 7.5);
  doc.text(
    activeAdjs.length > 0
      ? `Gross ${formatRsPdf(input.grossIncentivePaise)} ${adjustmentsNetPaise >= 0 ? '+' : ''} Adjustments ${formatRsPdf(adjustmentsNetPaise)}`
      : 'No adjustments or deductions applied',
    margin + 6,
    y + 13.8,
  );
  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  doc.text(formatRsPdf(netPayablePaise), pageWidth - margin - 5, y + 11.8, { align: 'right' });
  y += 25;

  // Payout Settlement Box
  if (input.payout) {
    doc.setDrawColor(226, 232, 240);
    doc.setFillColor(248, 250, 252);
    doc.roundedRect(margin, y, contentW, 20, 2, 2, 'FD');
    doc.setTextColor(15, 23, 42);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.5);
    doc.text(`Payout Status: ${input.payout.status}`, margin + 4.5, y + 7.5);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    doc.setTextColor(71, 85, 105);
    const modeLine = `Payment Mode: ${input.payout.paymentMode || '—'}   |   Ref: ${input.payout.paymentReference || '—'}   |   Paid Date: ${input.payout.paidAt ? formatShortDate(input.payout.paidAt.slice(0, 10)) : '—'}`;
    doc.text(modeLine, margin + 4.5, y + 14.5);
    y += 26;
  }

  // Authorized Signatory Area
  const sigY = Math.min(264, Math.max(y + 16, 246));
  doc.setDrawColor(203, 213, 225);
  doc.line(pageWidth - margin - 62, sigY, pageWidth - margin, sigY);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.setTextColor(51, 65, 85);
  doc.text('Authorized Signatory', pageWidth - margin, sigY + 4.5, { align: 'right' });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  doc.setTextColor(100, 116, 139);
  doc.text(COMPANY_BRAND.legalName, pageWidth - margin, sigY + 8.5, { align: 'right' });

  drawCorporateFooter({
    doc,
    margin,
    note: 'Official Computer-Generated Incentive Statement. For any discrepancy, raise a ticket via the Employee Portal.',
    pageNumber: 1,
    totalPages: 1,
  });

  doc.save(input.fileName);
}

export interface BranchSummaryPdfRow {
  branchName: string;
  staffCount: number;
  saleAmtPaise: number;
  saleQty: number;
  grossIncentivePaise: number;
  adjustmentsNetPaise: number;
  netPayablePaise: number;
  paidCount: number;
  incentivePct: number;
}

export async function downloadManagementBranchSummaryPdf(params: {
  monthKey: string;
  rows: BranchSummaryPdfRow[];
}): Promise<void> {
  const logoDataUrl = await loadBrandLogoPngDataUrl();
  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const margin = 14;
  const contentW = pageWidth - margin * 2;

  const drawPageTop = () => {
    const startY = drawCorporateLetterhead({
      doc,
      logoDataUrl,
      documentTitle: '12-BRANCH MANAGEMENT SUMMARY',
      rightMetaTop: `${formatMonthLabel(params.monthKey)} (${params.monthKey})`,
      rightMetaBottom: `Generated: ${new Date().toLocaleDateString('en-IN')}`,
      margin,
    });

    doc.setFillColor(15, 31, 61);
    doc.rect(margin, startY, contentW, 9, 'F');
    doc.setTextColor(255, 255, 255);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.text('Branch', margin + 3, startY + 6);
    doc.text('Staff', margin + 62, startY + 6, { align: 'right' });
    doc.text('Total Sale Amt', margin + 104, startY + 6, { align: 'right' });
    doc.text('Sale Qty', margin + 132, startY + 6, { align: 'right' });
    doc.text('Gross Incentive', margin + 170, startY + 6, { align: 'right' });
    doc.text('Inc %', margin + 192, startY + 6, { align: 'right' });
    doc.text('Adjustments', margin + 224, startY + 6, { align: 'right' });
    doc.text('Net Payable', margin + 256, startY + 6, { align: 'right' });
    doc.text('Paid', pageWidth - margin - 2, startY + 6, { align: 'right' });
    return startY + 9;
  };

  let y = drawPageTop();

  let totStaff = 0;
  let totSaleAmt = 0;
  let totSaleQty = 0;
  let totGross = 0;
  let totAdj = 0;
  let totNet = 0;
  let totPaid = 0;

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);

  params.rows.forEach((r, idx) => {
    totStaff += r.staffCount;
    totSaleAmt += r.saleAmtPaise;
    totSaleQty += r.saleQty;
    totGross += r.grossIncentivePaise;
    totAdj += r.adjustmentsNetPaise;
    totNet += r.netPayablePaise;
    totPaid += r.paidCount;

    if (y > 176) {
      doc.addPage();
      y = drawPageTop();
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8.5);
    }
    if (idx % 2 === 1) {
      doc.setFillColor(248, 250, 252);
      doc.rect(margin, y, contentW, 8.5, 'F');
    }
    doc.setTextColor(15, 23, 42);
    doc.text(r.branchName.slice(0, 26), margin + 3, y + 5.8);
    doc.text(String(r.staffCount), margin + 62, y + 5.8, { align: 'right' });
    doc.text(formatRsPdf(r.saleAmtPaise), margin + 104, y + 5.8, { align: 'right' });
    doc.text(formatQty(r.saleQty), margin + 132, y + 5.8, { align: 'right' });
    doc.text(formatRsPdf(r.grossIncentivePaise), margin + 170, y + 5.8, { align: 'right' });
    doc.text(`${r.incentivePct.toFixed(2)}%`, margin + 192, y + 5.8, { align: 'right' });
    doc.text(formatRsPdf(r.adjustmentsNetPaise), margin + 224, y + 5.8, { align: 'right' });
    doc.setFont('helvetica', 'bold');
    doc.text(formatRsPdf(r.netPayablePaise), margin + 256, y + 5.8, { align: 'right' });
    doc.setFont('helvetica', 'normal');
    doc.text(`${r.paidCount}/${r.staffCount}`, pageWidth - margin - 2, y + 5.8, { align: 'right' });
    doc.setDrawColor(226, 232, 240);
    doc.line(margin, y + 8.5, pageWidth - margin, y + 8.5);
    y += 8.5;
  });

  // Grand Total row
  const grandPct = totSaleAmt > 0 ? (totGross / totSaleAmt) * 100 : 0;
  doc.setFillColor(241, 245, 249);
  doc.rect(margin, y, contentW, 10, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.setTextColor(15, 31, 61);
  doc.text('GRAND TOTAL', margin + 3, y + 6.8);
  doc.setTextColor(15, 23, 42);
  doc.text(String(totStaff), margin + 62, y + 6.8, { align: 'right' });
  doc.text(formatRsPdf(totSaleAmt), margin + 104, y + 6.8, { align: 'right' });
  doc.text(formatQty(totSaleQty), margin + 132, y + 6.8, { align: 'right' });
  doc.text(formatRsPdf(totGross), margin + 170, y + 6.8, { align: 'right' });
  doc.text(`${grandPct.toFixed(2)}%`, margin + 192, y + 6.8, { align: 'right' });
  doc.text(formatRsPdf(totAdj), margin + 224, y + 6.8, { align: 'right' });
  doc.setTextColor(15, 31, 61);
  doc.text(formatRsPdf(totNet), margin + 256, y + 6.8, { align: 'right' });
  doc.setTextColor(15, 23, 42);
  doc.text(`${totPaid}/${totStaff}`, pageWidth - margin - 2, y + 6.8, { align: 'right' });

  const totalPages = doc.getNumberOfPages();
  for (let p = 1; p <= totalPages; p++) {
    doc.setPage(p);
    drawCorporateFooter({
      doc,
      margin,
      note: 'Confidential Management Financial Report — Double-counting-safe monthly branch aggregation.',
      pageNumber: p,
      totalPages,
    });
  }

  doc.save(`house-of-muktai-branch-summary-${params.monthKey}.pdf`);
}

export async function downloadCredentialSheetPdf(params: {
  employees: Employee[];
  branchFilterLabel: string;
  portalUrl: string;
}): Promise<void> {
  const logoDataUrl = await loadBrandLogoPngDataUrl();
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const margin = 14;
  const contentW = pageWidth - margin * 2;

  const drawHeader = () => {
    const afterHead = drawCorporateLetterhead({
      doc,
      logoDataUrl,
      documentTitle: 'STAFF CREDENTIAL SHEET',
      rightMetaTop: `Branch: ${params.branchFilterLabel}`,
      rightMetaBottom: 'Confidential · Super Admin Export',
      margin,
    });

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(71, 85, 105);
    doc.text(`Employee Portal URL: ${params.portalUrl}`, margin, afterHead + 1.5);
    doc.text(
      `Generated: ${new Date().toLocaleDateString('en-IN')}`,
      pageWidth - margin,
      afterHead + 1.5,
      { align: 'right' },
    );

    doc.setFillColor(248, 245, 236);
    doc.setDrawColor(217, 194, 125);
    doc.roundedRect(margin, afterHead + 3.5, contentW, 7.5, 1.5, 1.5, 'FD');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.setTextColor(15, 31, 61);
    doc.text(
      `Default First-Time Password: ${DEFAULT_EMPLOYEE_PASSWORD}   |   Staff must set their own password on first login to view incentives.`,
      margin + 3,
      afterHead + 8.3,
    );

    const tableY = afterHead + 13.5;
    doc.setFillColor(15, 31, 61);
    doc.rect(margin, tableY, contentW, 8, 'F');
    doc.setTextColor(255, 255, 255);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.text('Employee ID', margin + 2.5, tableY + 5.5);
    doc.text('Employee Name', margin + 27, tableY + 5.5);
    doc.text('Branch', margin + 84, tableY + 5.5);
    doc.text('Login ID', margin + 124, tableY + 5.5);
    doc.text('Access Status', pageWidth - margin - 2.5, tableY + 5.5, { align: 'right' });
    return tableY + 8;
  };

  let y = drawHeader();
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);

  const sorted = [...params.employees].sort(
    (a, b) => a.branchName.localeCompare(b.branchName) || a.fullName.localeCompare(b.fullName),
  );

  sorted.forEach((emp, idx) => {
    if (y > 268) {
      doc.addPage();
      y = drawHeader();
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8);
    }
    if (idx % 2 === 1) {
      doc.setFillColor(248, 250, 252);
      doc.rect(margin, y, contentW, 8, 'F');
    }
    doc.setTextColor(15, 23, 42);
    doc.text(emp.employeeId.slice(0, 12), margin + 2.5, y + 5.5);
    doc.text(emp.fullName.slice(0, 28), margin + 27, y + 5.5);
    doc.text(emp.branchName.slice(0, 18), margin + 84, y + 5.5);
    doc.setFont('helvetica', 'bold');
    doc.text(emp.loginId, margin + 124, y + 5.5);
    doc.setFont('helvetica', 'normal');
    const accessLabel =
      emp.status === 'INACTIVE'
        ? 'INACTIVE'
        : emp.credentialsProvisioned
          ? emp.mustChangePassword
            ? 'Ready (Pwd Reset)'
            : 'Active Login'
          : 'Not Provisioned';
    doc.text(accessLabel, pageWidth - margin - 2.5, y + 5.5, { align: 'right' });
    doc.setDrawColor(226, 232, 240);
    doc.line(margin, y + 8, pageWidth - margin, y + 8);
    y += 8;
  });

  const totalPages = doc.getNumberOfPages();
  for (let p = 1; p <= totalPages; p++) {
    doc.setPage(p);
    drawCorporateFooter({
      doc,
      margin,
      note: 'Confidential Staff Access Roster — For internal branch distribution only.',
      pageNumber: p,
      totalPages,
    });
  }

  doc.save(`house-of-muktai-staff-logins-${getTodayIST()}.pdf`);
}

export async function loadBrandLogoPngDataUrlPublic(): Promise<string | null> {
  return loadBrandLogoPngDataUrl();
}

export function buildEmployeeSalarySlipPdfDoc(
  slip: SalarySlip,
  logoDataUrl: string | null,
): jsPDF {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const margin = 15;
  const contentW = pageWidth - margin * 2;
  const monthLabel = formatMonthLabel(slip.monthKey);

  let y = drawCorporateLetterhead({
    doc,
    logoDataUrl,
    documentTitle: 'MONTHLY SALARY SLIP',
    rightMetaTop: `PAY PERIOD: ${monthLabel.toUpperCase()}`,
    rightMetaBottom: `Generated: ${new Date().toLocaleDateString('en-IN')}`,
    margin,
  });

  // 1. Employee & Statutory Identity Block (2-column executive card; UAN No stacked above PF No)
  const boxH = 46.5;
  doc.setDrawColor(203, 213, 225);
  doc.setFillColor(248, 250, 252);
  doc.roundedRect(margin, y, contentW, boxH, 2, 2, 'FD');

  const midX = margin + contentW * 0.52;
  doc.setDrawColor(226, 232, 240);
  doc.line(midX - 3, y + 4, midX - 3, y + boxH - 4);

  const leftRows: Array<[string, string]> = [
    ['Employee Name', slip.employeeName],
    ['Employee ID', slip.employeeId],
    ['Branch', slip.branchName],
    ['Department', slip.departmentName || '—'],
    ['Designation', slip.designation || '—'],
    ['Date of Joining', slip.dateOfJoining || '—'],
  ];
  const rightRows: Array<[string, string]> = [
    ['Bank Name', slip.bankName || '—'],
    ['Account No', slip.bankAccountMasked || '—'],
    ['IFSC Code', slip.bankIfsc || '—'],
    ['PAN', slip.panNumber || '—'],
    ['UAN No', slip.uanNumber || '—'],
    ['PF No', slip.pfNumber || '—'],
    ['ESIC No', slip.esicNumber || '—'],
  ];

  leftRows.forEach(([label, value], i) => {
    const ry = y + 6.8 + i * 6.4;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.8);
    doc.setTextColor(100, 116, 139);
    doc.text(label, margin + 4, ry);
    doc.setFont('helvetica', i === 0 ? 'bold' : 'normal');
    doc.setTextColor(15, 31, 61);
    doc.text(String(value || '—').slice(0, 32), margin + 33, ry);
  });

  rightRows.forEach(([label, value], i) => {
    const ry = y + 6.6 + i * 5.8;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.8);
    doc.setTextColor(100, 116, 139);
    doc.text(label, midX, ry);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(15, 31, 61);
    doc.text(String(value || '—').slice(0, 34), midX + 24, ry);
  });

  y += boxH + 4;

  // 2. Attendance Summary Strip (6 clean cells)
  const otDisplayLabel =
    slip.overtimeDays && slip.overtimeDays > 0 && !slip.overtimeHours ? 'OT Days' : 'OT Hours';
  const otDisplayValue =
    slip.overtimeDays && slip.overtimeDays > 0 && !slip.overtimeHours
      ? String(slip.overtimeDays)
      : String(slip.overtimeHours);
  const attendanceCols = [
    { label: 'Total Days', value: String(slip.totalDays) },
    { label: 'Paid Days', value: String(slip.paidDays) },
    { label: 'LOP / Absent', value: String(slip.lopDays) },
    { label: 'Weekly Off', value: String(slip.weeklyOffDays) },
    {
      label: slip.presentDays && slip.presentDays > 0 && !slip.paidLeaveDays ? 'Present Days' : 'Paid Leave',
      value:
        slip.presentDays && slip.presentDays > 0 && !slip.paidLeaveDays
          ? String(slip.presentDays)
          : String(slip.paidLeaveDays),
    },
    { label: otDisplayLabel, value: otDisplayValue },
  ];
  const attW = contentW / attendanceCols.length;
  const attH = 13;
  doc.setDrawColor(203, 213, 225);
  doc.setFillColor(255, 255, 255);
  doc.roundedRect(margin, y, contentW, attH, 1.5, 1.5, 'FD');

  attendanceCols.forEach((col, i) => {
    const cx = margin + i * attW;
    if (i > 0) {
      doc.setDrawColor(226, 232, 240);
      doc.line(cx, y, cx, y + attH);
    }
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7);
    doc.setTextColor(100, 116, 139);
    doc.text(col.label, cx + attW / 2, y + 4.7, { align: 'center' });
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9);
    doc.setTextColor(15, 31, 61);
    doc.text(col.value, cx + attW / 2, y + 10.4, { align: 'center' });
  });

  y += attH + 4;

  // 3. Side-by-Side Earnings & Deductions Table
  const halfW = contentW / 2;
  const headerH = 8;

  // Navy Header Bar
  doc.setFillColor(15, 31, 61);
  doc.rect(margin, y, contentW, headerH, 'F');
  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.2);
  doc.text('EARNINGS', margin + 4, y + 5.4);
  doc.text('AMOUNT', margin + halfW - 4, y + 5.4, { align: 'right' });
  doc.text('DEDUCTIONS', margin + halfW + 4, y + 5.4);
  doc.text('AMOUNT', pageWidth - margin - 4, y + 5.4, { align: 'right' });

  // Vertical gold divider in header
  doc.setDrawColor(184, 146, 58);
  doc.setLineWidth(0.4);
  doc.line(margin + halfW, y, margin + halfW, y + headerH);
  y += headerH;

  const earningsRows = getSalarySlipEarningBreakdown(slip, 'en');
  const deductionRows = getSalarySlipDeductionBreakdown(slip, 'en');

  if (deductionRows.length === 0) {
    deductionRows.push(['No Deductions', 0]);
  }

  const maxLines = Math.max(earningsRows.length, deductionRows.length, 5);
  const rowH = maxLines > 12 ? 5.2 : maxLines > 9 ? 5.8 : maxLines > 7 ? 6.4 : 7.2;
  const textBaseline = rowH * 0.68;
  const rowFontSize = maxLines > 12 ? 7.3 : maxLines > 9 ? 7.6 : 8.2;

  for (let i = 0; i < maxLines; i += 1) {
    if (i % 2 === 1) {
      doc.setFillColor(248, 250, 252);
      doc.rect(margin, y, contentW, rowH, 'F');
    }
    doc.setDrawColor(226, 232, 240);
    doc.setLineWidth(0.25);
    doc.rect(margin, y, halfW, rowH, 'S');
    doc.rect(margin + halfW, y, halfW, rowH, 'S');

    const earn = earningsRows[i];
    if (earn) {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(rowFontSize);
      doc.setTextColor(30, 41, 59);
      doc.text(earn[0], margin + 4, y + textBaseline);
      doc.setFont('helvetica', 'bold');
      doc.text(formatRsPdf(earn[1]), margin + halfW - 4, y + textBaseline, { align: 'right' });
    }

    const ded = deductionRows[i];
    if (ded) {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(rowFontSize);
      doc.setTextColor(30, 41, 59);
      doc.text(ded[0], margin + halfW + 4, y + textBaseline);
      doc.setFont('helvetica', 'bold');
      doc.text(formatRsPdf(ded[1]), pageWidth - margin - 4, y + textBaseline, { align: 'right' });
    }

    y += rowH;
  }

  // Gross & Total Deductions Footer Row
  const footerRowH = 8.5;
  doc.setFillColor(241, 245, 249);
  doc.rect(margin, y, contentW, footerRowH, 'F');
  doc.setDrawColor(203, 213, 225);
  doc.rect(margin, y, halfW, footerRowH, 'S');
  doc.rect(margin + halfW, y, halfW, footerRowH, 'S');

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.4);
  doc.setTextColor(15, 31, 61);
  doc.text('GROSS EARNINGS (A)', margin + 4, y + 5.7);
  doc.text(formatRsPdf(slip.grossEarningsPaise), margin + halfW - 4, y + 5.7, { align: 'right' });

  doc.text('TOTAL DEDUCTIONS (B)', margin + halfW + 4, y + 5.7);
  doc.text(formatRsPdf(slip.totalDeductionsPaise), pageWidth - margin - 4, y + 5.7, {
    align: 'right',
  });

  y += footerRowH + 4;

  // 4. Net Payable Highlight Box (Corporate Navy + Heritage Gold)
  const netBoxH = 23;
  doc.setFillColor(15, 31, 61);
  doc.roundedRect(margin, y, contentW, netBoxH, 2, 2, 'F');
  doc.setFillColor(184, 146, 58);
  doc.rect(margin, y, contentW, 1.8, 'F');

  doc.setTextColor(223, 194, 125);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.text('NET SALARY PAYABLE (A - B)', margin + 5, y + 8);

  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14.5);
  doc.text(formatRsPdf(slip.netPayablePaise), pageWidth - margin - 5, y + 9.5, {
    align: 'right',
  });

  doc.setTextColor(226, 232, 240);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.6);
  const wordsText = `In Words: ${paiseToIndianWords(slip.netPayablePaise)}`;
  const wrappedWords = doc.splitTextToSize(wordsText, contentW - 10);
  doc.text(wrappedWords.slice(0, 2), margin + 5, y + 16);

  y += netBoxH + 4;

  // 5. Settlement & Remarks Metadata Strip
  const settlementParts: string[] = [];
  if (slip.paymentMode) settlementParts.push(`Mode: ${slip.paymentMode}`);
  if (slip.paymentDate) settlementParts.push(`Date: ${slip.paymentDate}`);
  if (slip.paymentReference) settlementParts.push(`Ref / UTR: ${slip.paymentReference}`);

  if (settlementParts.length > 0 || slip.remarks) {
    doc.setDrawColor(226, 232, 240);
    doc.setFillColor(248, 250, 252);
    const metaH = slip.remarks ? 15.5 : 10;
    doc.roundedRect(margin, y, contentW, metaH, 1.5, 1.5, 'FD');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.7);
    doc.setTextColor(15, 31, 61);
    doc.text(
      settlementParts.length > 0
        ? `Settlement Details: ${settlementParts.join('   |   ')}`
        : 'Settlement Notes:',
      margin + 4,
      y + 6,
    );
    if (slip.remarks) {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.4);
      doc.setTextColor(71, 85, 105);
      doc.text(`Remarks: ${slip.remarks.slice(0, 120)}`, margin + 4, y + 12);
    }
    y += metaH + 3.5;
  }

  // Authorized computer-generated notice (positioned safely above the corporate footer at y=280)
  doc.setFont('helvetica', 'italic');
  doc.setFontSize(7.3);
  doc.setTextColor(100, 116, 139);
  doc.text(
    'This is a computer-generated confidential salary slip issued by SHRIMUKTAI MART PRIVATE LIMITED and does not require a physical signature.',
    margin,
    Math.min(y + 3.5, 275),
  );

  drawCorporateFooter({
    doc,
    margin,
    note: `Confidential Payroll Statement (${monthLabel}) — Issued strictly for ${slip.employeeName} (${slip.employeeId}).`,
    pageNumber: 1,
    totalPages: 1,
  });

  return doc;
}

export async function buildEmployeeSalarySlipPdfBytes(
  slip: SalarySlip,
  cachedLogoDataUrl?: string | null,
): Promise<Uint8Array> {
  const logoDataUrl =
    cachedLogoDataUrl !== undefined ? cachedLogoDataUrl : await loadBrandLogoPngDataUrl();
  const doc = buildEmployeeSalarySlipPdfDoc(slip, logoDataUrl);
  return new Uint8Array(doc.output('arraybuffer'));
}

export async function downloadEmployeeSalarySlipPdf(slip: SalarySlip): Promise<void> {
  const logoDataUrl = await loadBrandLogoPngDataUrl();
  const doc = buildEmployeeSalarySlipPdfDoc(slip, logoDataUrl);
  const safeEmp = slip.employeeId.replace(/[^a-zA-Z0-9_-]/g, '_');
  doc.save(`house-of-muktai-salary-slip-${safeEmp}-${slip.monthKey}.pdf`);
}

/**
 * Builds an executive 1-page Management Cost Quotation PDF for upgrading
 * the House of Muktai Firestore database from Free Tier to Google Cloud Blaze (Pay-As-You-Go).
 */
export function buildCloudDatabaseQuotationPdfDoc(params?: {
  logoDataUrl?: string | null;
  branchCount?: number;
  preparedBy?: string;
}): jsPDF {
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  const margin = 14;
  const pageWidth = doc.internal.pageSize.getWidth();
  const contentWidth = pageWidth - margin * 2;
  const todayStr = getTodayIST();
  const branchCount = params?.branchCount && params.branchCount > 0 ? params.branchCount : 12;
  const refNo = `HOM/IT/DB-UPG/${todayStr.slice(0, 7).replace('-', '')}`;

  let y = drawCorporateLetterhead({
    doc,
    logoDataUrl: params?.logoDataUrl ?? null,
    documentTitle: 'CLOUD DATABASE COST QUOTATION',
    rightMetaTop: `Ref: ${refNo}`,
    rightMetaBottom: `Date: ${formatShortDate(todayStr)}`,
    margin,
  });

  // Proposal Metadata Box
  y += 1.5;
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(203, 213, 225);
  doc.setLineWidth(0.3);
  doc.roundedRect(margin, y, contentWidth, 14.5, 2, 2, 'FD');

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.2);
  doc.setTextColor(15, 31, 61);
  doc.text(`To: The Management, ${COMPANY_BRAND.legalName}`, margin + 3.5, y + 5.2);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.6);
  doc.setTextColor(71, 85, 105);
  doc.text(
    'Subject: Approval for Upgrading Cloud Database (Firestore Free Tier to Google Cloud Blaze Plan)',
    margin + 3.5,
    y + 10.6,
  );

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.8);
  doc.setTextColor(154, 118, 37);
  doc.text('Plan: Google Cloud Blaze (Pay-As-You-Go)', pageWidth - margin - 3.5, y + 5.2, {
    align: 'right',
  });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.4);
  doc.setTextColor(71, 85, 105);
  doc.text('Rs. 0 Fixed Fee | Cancel Anytime | GST Bill', pageWidth - margin - 3.5, y + 10.6, {
    align: 'right',
  });
  y += 19;

  // Section 1: Executive Summary
  const drawSectionHeading = (title: string) => {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.6);
    doc.setTextColor(15, 31, 61);
    doc.text(title, margin, y);
    doc.setDrawColor(184, 146, 58);
    doc.setLineWidth(0.5);
    doc.line(margin, y + 1.4, margin + 28, y + 1.4);
    y += 5.4;
  };

  drawSectionHeading('1. EXECUTIVE SUMMARY & BUSINESS JUSTIFICATION');
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.9);
  doc.setTextColor(51, 65, 85);
  const summaryText = `Currently, the House of Muktai Employee Incentive & Payroll Portal operates on the Firestore Free Tier, which enforces a strict cap of 50,000 reads/day. During month-end Excel uploads (5,000+ records), salary slip publishing, and simultaneous logins across ${branchCount} branches, this free cap gets exhausted and temporarily pauses live access. Upgrading to Google Cloud Blaze (Pay-As-You-Go) removes this hard limit permanently with zero migration fee, zero downtime, and zero data loss.`;
  const summaryLines = doc.splitTextToSize(summaryText, contentWidth);
  doc.text(summaryLines, margin, y);
  y += summaryLines.length * 3.8 + 4;

  // Section 2: Official Unit Rate Card
  drawSectionHeading('2. OFFICIAL GOOGLE CLOUD FIRESTORE UNIT RATE CARD (BLAZE PLAN)');
  const rCols = [40, 48, 50, 44];
  const rHeaders = [
    'Cloud Resource',
    'Daily / Monthly Free Quota',
    'Rate Above Free Limit (USD)',
    'Approx. Rate in INR*',
  ];

  doc.setFillColor(15, 31, 61);
  doc.rect(margin, y - 1.5, contentWidth, 6.5, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.5);
  doc.setTextColor(255, 255, 255);
  let cx = margin;
  for (let i = 0; i < rHeaders.length; i++) {
    const align = i === 3 ? 'right' : 'left';
    const tx = align === 'right' ? cx + rCols[i] - 2.5 : cx + 2.5;
    doc.text(rHeaders[i], tx, y + 2.8, { align });
    cx += rCols[i];
  }
  y += 5;

  const rateRows: [string, string, string, string][] = [
    ['Document Reads', '50,000 / day (~15 Lakh/mo)', '$0.03 - $0.06 / 1,00,000 reads', 'Rs. 2.65 - 5.30 / 1 Lakh'],
    ['Document Writes', '20,000 / day (~6 Lakh/mo)', '$0.09 - $0.18 / 1,00,000 writes', 'Rs. 7.90 - 15.80 / 1 Lakh'],
    ['Document Deletes', '20,000 / day (~6 Lakh/mo)', '$0.01 - $0.02 / 1,00,000 deletes', 'Rs. 0.90 - 1.80 / 1 Lakh'],
    ['Cloud Storage', '1 GiB Total Free', '$0.15 - $0.18 / GiB / month', 'Rs. 13.50 - 16.00 / GB/mo'],
    ['Network Egress', '10 GiB / month Free', '$0.12 / GiB', 'Rs. 10.50 / GB'],
  ];

  rateRows.forEach((row, idx) => {
    const rowH = 6.2;
    if (idx % 2 === 1) {
      doc.setFillColor(248, 250, 252);
      doc.rect(margin, y, contentWidth, rowH, 'F');
    }
    doc.setDrawColor(226, 232, 240);
    doc.setLineWidth(0.2);
    doc.line(margin, y + rowH, margin + contentWidth, y + rowH);

    cx = margin;
    row.forEach((cell, ci) => {
      doc.setFont('helvetica', ci === 0 || ci === 3 ? 'bold' : 'normal');
      doc.setFontSize(7.5);
      doc.setTextColor(ci === 0 || ci === 3 ? 15 : 51, ci === 0 || ci === 3 ? 31 : 65, ci === 0 || ci === 3 ? 61 : 85);
      const align = ci === 3 ? 'right' : 'left';
      const tx = align === 'right' ? cx + rCols[ci] - 2.5 : cx + 2.5;
      doc.text(cell, tx, y + 4.2, { align });
      cx += rCols[ci];
    });
    y += rowH;
  });

  doc.setFont('helvetica', 'italic');
  doc.setFontSize(7);
  doc.setTextColor(100, 116, 139);
  doc.text(
    '*Calculated at approx. 1 USD = Rs. 88. Daily free allowances remain active on Blaze; billing applies strictly above daily free limits.',
    margin,
    y + 3.8,
  );
  y += 9.5;

  // Section 3: Realistic Monthly Cost Projection
  drawSectionHeading(
    `3. REALISTIC MONTHLY COST PROJECTION (${branchCount} BRANCHES | 5,000 - 10,000 RECORDS/MONTH)`,
  );
  const pCols = [38, 66, 24, 22, 32];
  const pHeaders = [
    'Usage Scenario',
    'Estimated Extra Usage (Above Free Tier)',
    'Base Cost',
    'GST (18%)',
    'Total Monthly',
  ];

  doc.setFillColor(15, 31, 61);
  doc.rect(margin, y - 1.5, contentWidth, 6.5, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.4);
  doc.setTextColor(255, 255, 255);
  cx = margin;
  for (let i = 0; i < pHeaders.length; i++) {
    const align = i >= 2 ? 'right' : 'left';
    const tx = align === 'right' ? cx + pCols[i] - 2.5 : cx + 2.5;
    doc.text(pHeaders[i], tx, y + 2.8, { align });
    cx += pCols[i];
  }
  y += 5;

  const projectionRows: [string, string, string, string, string][] = [
    ['Normal Month', '0 - 15 Lakh extra reads, ~2L writes, <1 GB storage', 'Rs. 0 - 120', 'Rs. 0 - 22', 'Rs. 0 - 142'],
    ['Peak / Audit Month', '30 - 50 Lakh extra reads, ~5L writes, ~1.5 GB', 'Rs. 250 - 420', 'Rs. 45 - 76', 'Rs. 295 - 496'],
    ['Growth Buffer (2x-3x)', 'Up to 1 Cr extra reads, 10L writes, 3 GB storage', 'Rs. 550 - 800', 'Rs. 99 - 144', 'Rs. 649 - 944'],
  ];

  projectionRows.forEach((row, idx) => {
    const rowH = 7.2;
    if (idx % 2 === 1) {
      doc.setFillColor(248, 250, 252);
      doc.rect(margin, y, contentWidth, rowH, 'F');
    }
    doc.setDrawColor(226, 232, 240);
    doc.setLineWidth(0.2);
    doc.line(margin, y + rowH, margin + contentWidth, y + rowH);

    cx = margin;
    row.forEach((cell, ci) => {
      doc.setFont('helvetica', ci === 0 || ci === 4 ? 'bold' : 'normal');
      doc.setFontSize(7.5);
      if (ci === 4) {
        doc.setTextColor(15, 31, 61);
      } else {
        doc.setTextColor(ci === 0 ? 15 : 51, ci === 0 ? 31 : 65, ci === 0 ? 61 : 85);
      }
      const align = ci >= 2 ? 'right' : 'left';
      const tx = align === 'right' ? cx + pCols[ci] - 2.5 : cx + 2.5;
      doc.text(cell, tx, y + 4.8, { align });
      cx += pCols[ci];
    });
    y += rowH;
  });
  y += 6.5;

  // Section 4: Recommended Management Budget Sanction
  drawSectionHeading('4. RECOMMENDED MANAGEMENT BUDGET SANCTION');
  const boxH = 21;
  doc.setFillColor(15, 31, 61);
  doc.setDrawColor(184, 146, 58);
  doc.setLineWidth(0.6);
  doc.roundedRect(margin, y, contentWidth, boxH, 2.2, 2.2, 'FD');

  const kpis: { label: string; value: string; sub: string }[] = [
    { label: 'ONE-TIME SETUP FEE', value: 'Rs. 0', sub: 'Zero migration charge' },
    { label: 'EXPECTED MONTHLY', value: 'Rs. 100 - 450', sub: 'Inclusive of 18% GST' },
    { label: 'APPROVED MONTHLY CAP', value: 'Rs. 1,000 / mo', sub: 'With Billing Alerts' },
    { label: 'MAX ANNUAL CEILING', value: 'Rs. 6,000 - 12,000', sub: 'Actual ~Rs. 2.5k - 4.5k/yr' },
  ];

  const colW = contentWidth / 4;
  kpis.forEach((kpi, idx) => {
    const kx = margin + idx * colW;
    if (idx > 0) {
      doc.setDrawColor(51, 74, 114);
      doc.setLineWidth(0.25);
      doc.line(kx, y + 3.5, kx, y + boxH - 3.5);
    }
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.6);
    doc.setTextColor(223, 194, 125); // #DFC27D gold
    doc.text(kpi.label, kx + colW / 2, y + 6.2, { align: 'center' });

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10.2);
    doc.setTextColor(255, 255, 255);
    doc.text(kpi.value, kx + colW / 2, y + 12.8, { align: 'center' });

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(6.8);
    doc.setTextColor(203, 213, 225);
    doc.text(kpi.sub, kx + colW / 2, y + 17.6, { align: 'center' });
  });
  y += boxH + 6.5;

  // Section 5: Financial Controls & Activation
  drawSectionHeading('5. COST GOVERNANCE, FINANCIAL CONTROLS & ACTIVATION REQUIREMENTS');
  const controls = [
    '1. Strictly Pay-As-You-Go: Days with portal usage under 50,000 reads cost Rs. 0 (smart browser caching already active).',
    '2. Automated Budget Alerts: Google Cloud Billing email alerts configured at Rs. 300 (50%), Rs. 600 (80%), and Rs. 1,000 (100%).',
    '3. Direct Official GST Invoice: Billed directly by Google Cloud India (zero vendor markup; company GSTIN eligible for ITC).',
    '4. Instant Zero-Downtime Activation: Corporate Credit/Debit Card linked on Google Cloud Console (~15 mins, no lock-in).',
  ];
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.6);
  doc.setTextColor(51, 65, 85);
  controls.forEach((line) => {
    doc.text(line, margin + 1.5, y);
    y += 4.6;
  });

  // Approval & Sign-Off Block (anchored cleanly above footer)
  const sigY = Math.max(y + 4, 240);
  const sigGap = 4;
  const sigW = (contentWidth - sigGap * 2) / 3;
  const sigH = 29;
  const signBoxes = [
    {
      role: 'PREPARED BY (HR / ADMIN)',
      sub: params?.preparedBy ? params.preparedBy.slice(0, 28) : 'Name, Signature & Date',
    },
    { role: 'REVIEWED BY (ACCOUNTS)', sub: 'Name, Signature & Date' },
    { role: 'APPROVED BY (MANAGEMENT)', sub: 'Director / Authorized Signatory' },
  ];

  signBoxes.forEach((box, idx) => {
    const bx = margin + idx * (sigW + sigGap);
    doc.setFillColor(255, 255, 255);
    doc.setDrawColor(203, 213, 225);
    doc.setLineWidth(0.3);
    doc.roundedRect(bx, sigY, sigW, sigH, 1.8, 1.8, 'FD');

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.9);
    doc.setTextColor(15, 31, 61);
    doc.text(box.role, bx + sigW / 2, sigY + 5.2, { align: 'center' });

    doc.setDrawColor(148, 163, 184);
    doc.setLineWidth(0.25);
    doc.line(bx + 6, sigY + 20.5, bx + sigW - 6, sigY + 20.5);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(6.8);
    doc.setTextColor(100, 116, 139);
    doc.text(box.sub, bx + sigW / 2, sigY + 25.2, { align: 'center' });
  });

  drawCorporateFooter({
    doc,
    margin,
    note: `Internal Budget Proposal (${refNo}) — Google Cloud Firestore Blaze Plan Upgrade for ${COMPANY_BRAND.brandName}.`,
    pageNumber: 1,
    totalPages: 1,
  });

  return doc;
}

export async function downloadCloudDatabaseQuotationPdf(params?: {
  branchCount?: number;
  preparedBy?: string;
}): Promise<void> {
  const logoDataUrl = await loadBrandLogoPngDataUrl();
  const doc = buildCloudDatabaseQuotationPdfDoc({
    logoDataUrl,
    branchCount: params?.branchCount,
    preparedBy: params?.preparedBy,
  });
  doc.save(`House_of_Muktai_Cloud_Database_Quotation_${getTodayIST()}.pdf`);
}

