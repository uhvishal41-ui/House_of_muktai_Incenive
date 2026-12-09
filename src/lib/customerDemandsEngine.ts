import type {
  CustomerDemandRole,
  CustomerRequirement,
  DemandKpiSummary,
  DemandMainStatus,
  DemandSection,
  DemandSlaInfo,
  DemandSmartGroup,
  DemandSubStage,
  EffectiveDemandRoleContext,
} from '../types/customerDemands';

export const DEMAND_SECTIONS: readonly DemandSection[] = [
  'Menswear',
  'Ladieswear',
  'Kidswear',
  'Hosiery',
  'Handloom',
  'Footwear',
  'Jewellery',
] as const;

export const DEMAND_MAIN_STATUSES: readonly DemandMainStatus[] = [
  'Pending Review',
  'Under Process',
  'Ready at Branch',
  'Closed / Purchased',
  'Cancelled',
] as const;

export const DEMAND_SUB_STAGES: readonly Exclude<DemandSubStage, ''>[] = [
  'Vendor Sourcing',
  'Photo Shared for Customer Approval',
  'Order Placed with Vendor',
  'Stock Received at HO',
  'Dispatched to Branch',
] as const;

export const HOUSE_OF_MUKTAI_BRANCH_OPTIONS: ReadonlyArray<{
  branchId: string;
  branchName: string;
}> = [
  { branchId: 'BARAMATI_MIDC', branchName: 'BARAMATI MIDC' },
  { branchId: 'BARAMATI_MOTIBAGH', branchName: 'BARAMATI MOTIBAGH' },
  { branchId: 'BEED', branchName: 'BEED' },
  { branchId: 'BHOSARI', branchName: 'BHOSARI' },
  { branchId: 'DHARASHIV', branchName: 'DHARASHIV' },
  { branchId: 'INDAPUR', branchName: 'INDAPUR' },
  { branchId: 'LONAND', branchName: 'LONAND' },
  { branchId: 'PANDHARPUR', branchName: 'PANDHARPUR' },
  { branchId: 'PARANDA', branchName: 'PARANDA' },
  { branchId: 'RASHIN', branchName: 'RASHIN' },
  { branchId: 'SHRIGONDA', branchName: 'SHRIGONDA' },
  { branchId: 'SUPA', branchName: 'SUPA' },
];

export const DEMAND_SLA_HOURS = 48;
export const MAX_DEMAND_IMAGE_DATA_URL_LENGTH = 92000;
export const MAX_APPROVAL_PHOTOS = 3;

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'this',
  'that',
  'need',
  'want',
  'urgent',
  'customer',
  'demand',
  'required',
  'require',
  'order',
  'size',
  'color',
  'colour',
  'piece',
  'pieces',
  'pcs',
  'set',
  'new',
  'good',
  'best',
  'quality',
  'design',
  'pattern',
  'fabric',
  'cloth',
  'looking',
  'please',
  'same',
  'like',
  'type',
  'style',
  'small',
  'medium',
  'large',
  'extra',
  'free',
  'inch',
  'cm',
]);

/**
 * Normalizes and validates an Indian 10-digit customer mobile number.
 * Returns normalized 10-digit string or null if invalid.
 */
export function normalizeTenDigitMobile(raw: string): string | null {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 10) return digits;
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  return null;
}

/**
 * Normalizes a dedicated Customer Demands Login ID (e.g. CRM01, PM_LADIES, BM_BEED).
 * Returns uppercase 3-32 char identifier or null if invalid.
 */
export function normalizeDemandLoginId(raw: string): string | null {
  const cleaned = String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .replace(/__P\d+$/i, '')
    .slice(0, 32);
  if (cleaned.length < 3) return null;
  return cleaned;
}

/**
 * Generates the next sequential human-readable ticket number (e.g., REQ-1001).
 */
export function generateNextTicketNumber(
  existingTickets: ReadonlyArray<{ ticketNumber?: string }>,
): string {
  let maxNum = 1000;
  for (const t of existingTickets) {
    const match = String(t.ticketNumber || '').match(/^REQ-(\d+)$/i);
    if (match) {
      const n = Number(match[1]);
      if (Number.isFinite(n) && n > maxNum) {
        maxNum = n;
      }
    }
  }
  return `REQ-${maxNum + 1}`;
}

/**
 * Computes 48-hour SLA escalation status for a customer demand ticket.
 * Any open ticket with >= 48 hours elapsed without a logged update is flagged as "SLA Delayed".
 */
export function computeDemandSla(
  ticket: Pick<CustomerRequirement, 'status' | 'createdAt' | 'lastActivityAt' | 'activityLog'>,
  nowMs: number = Date.now(),
): DemandSlaInfo {
  if (ticket.status === 'Closed / Purchased' || ticket.status === 'Cancelled') {
    return {
      isDelayed: false,
      elapsedHours: 0,
      overdueHours: 0,
      label: 'Closed',
    };
  }

  const refIso = ticket.lastActivityAt || ticket.createdAt;
  const refMs = Date.parse(refIso);
  if (!Number.isFinite(refMs)) {
    return {
      isDelayed: false,
      elapsedHours: 0,
      overdueHours: 0,
      label: 'On Track',
    };
  }

  const elapsedHours = Math.max(0, Math.floor((nowMs - refMs) / (1000 * 60 * 60)));
  const isDelayed = elapsedHours >= DEMAND_SLA_HOURS;
  const overdueHours = isDelayed ? Math.max(1, elapsedHours - DEMAND_SLA_HOURS) : 0;

  return {
    isDelayed,
    elapsedHours,
    overdueHours,
    label: isDelayed ? 'SLA Delayed' : elapsedHours >= 36 ? 'Due Soon' : 'On Track',
  };
}

/**
 * Extracts normalized domain keywords from a ticket's product title & description
 * for Smart Demand Grouping ("Club Similar Demands").
 */
export function extractDemandKeywords(productTitle: string, productDescription: string): string[] {
  const combined = `${productTitle || ''} ${productDescription || ''}`
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ');
  const tokens = combined
    .split(/\s+/)
    .map((tok) => tok.trim())
    .filter((tok) => tok.length >= 3 && !STOP_WORDS.has(tok) && !/^\d+$/.test(tok));

  // Deduplicate while preserving priority (title keywords first)
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const tok of tokens) {
    // Simple plural normalization (sarees -> saree, kurtas -> kurta)
    const stem = tok.endsWith('ies')
      ? `${tok.slice(0, -3)}y`
      : tok.length > 4 && tok.endsWith('s') && !tok.endsWith('ss')
        ? tok.slice(0, -1)
        : tok;
    if (!seen.has(stem)) {
      seen.add(stem);
      unique.push(stem);
    }
  }
  return unique.slice(0, 12);
}

/**
 * Groups open demands (Pending Review / Under Process) across branches within the same section
 * whenever they share matching product keywords so Purchase Managers can place bulk vendor orders.
 */
export function buildSmartDemandGroups(
  tickets: ReadonlyArray<CustomerRequirement>,
): DemandSmartGroup[] {
  const openTickets = tickets.filter(
    (t) => t.status === 'Pending Review' || t.status === 'Under Process',
  );
  if (openTickets.length < 2) return [];

  // Map each ticket to its title keywords (higher signal) and full keywords
  const bySection = new Map<DemandSection, CustomerRequirement[]>();
  for (const t of openTickets) {
    const arr = bySection.get(t.section) || [];
    arr.push(t);
    bySection.set(t.section, arr);
  }

  const groups: DemandSmartGroup[] = [];

  for (const [section, sectionTickets] of bySection.entries()) {
    if (sectionTickets.length < 2) continue;

    // Build keyword frequency across distinct tickets in this section
    const keywordToTickets = new Map<string, CustomerRequirement[]>();
    const ticketKeywordsMap = new Map<string, Set<string>>();

    for (const t of sectionTickets) {
      const kws = extractDemandKeywords(t.productTitle, t.productDescription);
      const kwSet = new Set(kws);
      ticketKeywordsMap.set(t.docId, kwSet);
      for (const kw of kwSet) {
        const list = keywordToTickets.get(kw) || [];
        list.push(t);
        keywordToTickets.set(kw, list);
      }
    }

    // Sort candidate keywords by most tickets first, then longer/more specific keyword
    const candidateKeywords = Array.from(keywordToTickets.entries())
      .filter(([, list]) => list.length >= 2)
      .sort((a, b) => b[1].length - a[1].length || b[0].length - a[0].length);

    const assignedDocIds = new Set<string>();

    for (const [primaryKw, matchedList] of candidateKeywords) {
      const available = matchedList.filter((t) => !assignedDocIds.has(t.docId));
      if (available.length < 2) continue;

      // Find all shared keywords among this cluster
      const sharedKws: string[] = [primaryKw];
      for (const otherKw of ticketKeywordsMap.get(available[0].docId) || []) {
        if (otherKw === primaryKw) continue;
        const count = available.filter((t) => ticketKeywordsMap.get(t.docId)?.has(otherKw)).length;
        if (count >= 2 && sharedKws.length < 3) {
          sharedKws.push(otherKw);
        }
      }

      for (const t of available) assignedDocIds.add(t.docId);
      const branchNames = Array.from(new Set(available.map((t) => t.branchName))).sort();
      const titleLabel = sharedKws
        .slice(0, 2)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' · ');

      groups.push({
        groupId: `${section}__${primaryKw}`,
        section,
        groupTitle: `${titleLabel} (${section})`,
        matchedKeywords: sharedKws,
        tickets: available,
        branchNames,
        totalCount: available.length,
      });
    }
  }

  return groups.sort(
    (a, b) => b.totalCount - a.totalCount || b.branchNames.length - a.branchNames.length,
  );
}

/**
 * Builds a polite, pre-filled Marathi WhatsApp message and `https://wa.me/...` URL
 * for CRM to notify the customer in one click.
 */
export function buildMarathiWhatsAppMessage(
  ticket: Pick<
    CustomerRequirement,
    'customerName' | 'productTitle' | 'branchName' | 'ticketNumber' | 'status' | 'subStage'
  >,
): string {
  const name = ticket.customerName.trim();
  const product = ticket.productTitle.trim();
  const branch = ticket.branchName.trim();
  const ref = ticket.ticketNumber.trim();

  if (ticket.status === 'Ready at Branch') {
    return (
      `नमस्कार ${name} जी,\n` +
      `House of Muktai मधून आपले स्वागत आहे!\n\n` +
      `आपली खास मागणी "${product}" (तिकीट क्र. ${ref}) आमच्या ${branch} शाखेत उपलब्ध झाली आहे.\n` +
      `कृपया आपल्या सोयीनुसार ${branch} शाखेला भेट देऊन खरेदी पूर्ण करावी.\n\n` +
      `आपली प्रतीक्षा करीत आहोत. धन्यवाद!\n` +
      `— House of Muktai (${branch})`
    );
  }

  if (ticket.subStage === 'Photo Shared for Customer Approval') {
    return (
      `नमस्कार ${name} जी,\n` +
      `House of Muktai (${branch}) मधून संपर्क साधत आहोत.\n\n` +
      `आपल्या "${product}" (तिकीट क्र. ${ref}) या मागणीसाठी आमच्या खरेदी विभागाने काही उत्तम पर्यायांचे फोटो शोधले आहेत.\n` +
      `कृपया पाठवलेले फोटो पाहून आपली पसंती कळवावी, जेणेकरून आम्ही तात्काळ ऑर्डर बुक करून आपल्यासाठी माल मागवू शकू.\n\n` +
      `धन्यवाद!\n` +
      `— House of Muktai CRM`
    );
  }

  return (
    `नमस्कार ${name} जी,\n` +
    `House of Muktai (${branch}) मधून आपल्या मागणीचा अपडेट:\n\n` +
    `वस्तू: ${product} (तिकीट क्र. ${ref})\n` +
    `सध्याची स्थिती: ${ticket.subStage || ticket.status}\n\n` +
    `माल उपलब्ध होताच आम्ही आपल्याला पुन्हा कळवू. धन्यवाद!`
  );
}

export function buildMarathiWhatsAppUrl(
  ticket: Pick<
    CustomerRequirement,
    | 'customerName'
    | 'customerMobile'
    | 'productTitle'
    | 'branchName'
    | 'ticketNumber'
    | 'status'
    | 'subStage'
  >,
): string | null {
  const mobile = normalizeTenDigitMobile(ticket.customerMobile);
  if (!mobile) return null;
  const message = buildMarathiWhatsAppMessage(ticket);
  return `https://wa.me/91${mobile}?text=${encodeURIComponent(message)}`;
}

/**
 * Computes Top Summary KPI metrics from loaded tickets.
 */
export function computeDemandKpis(
  tickets: ReadonlyArray<CustomerRequirement>,
  activeMonthKey: string,
  nowMs: number = Date.now(),
): DemandKpiSummary {
  let totalOpen = 0;
  let underProcess = 0;
  let readyAtBranch = 0;
  let slaDelayed = 0;
  let closedThisMonth = 0;

  for (const t of tickets) {
    const isClosed = t.status === 'Closed / Purchased';
    const isCancelled = t.status === 'Cancelled';
    if (!isClosed && !isCancelled) {
      totalOpen += 1;
      if (t.status === 'Under Process') underProcess += 1;
      if (t.status === 'Ready at Branch') readyAtBranch += 1;
      if (computeDemandSla(t, nowMs).isDelayed) slaDelayed += 1;
    }
    if (isClosed) {
      const closedMonth = (t.closedAt || t.updatedAt || '').slice(0, 7);
      if (!activeMonthKey || activeMonthKey === 'ALL' || closedMonth === activeMonthKey || t.monthKey === activeMonthKey) {
        closedThisMonth += 1;
      }
    }
  }

  return {
    totalOpen,
    underProcess,
    readyAtBranch,
    slaDelayed,
    closedThisMonth,
  };
}

export interface DemandRolePermissions {
  canCreateTicket: boolean;
  canUpdatePurchaseWorkflow: boolean;
  canUploadApprovalPhotos: boolean;
  canConfirmBranchArrival: boolean;
  canCloseOrCancel: boolean;
  canSendWhatsApp: boolean;
  canManageRoles: boolean;
  canViewAllSections: boolean;
  canViewAllBranches: boolean;
}

/**
 * Computes exact client-side role capabilities matching firestore.rules 1-to-1.
 */
export function getDemandPermissions(
  roleCtx: Pick<EffectiveDemandRoleContext, 'role' | 'assignedSection' | 'assignedBranchId'>,
  ticket?: Pick<CustomerRequirement, 'section' | 'branchId' | 'status' | 'subStage'>,
): DemandRolePermissions {
  const isTerminal =
    ticket?.status === 'Closed / Purchased' || ticket?.status === 'Cancelled';

  if (roleCtx.role === 'Admin') {
    return {
      canCreateTicket: true,
      canUpdatePurchaseWorkflow: true,
      canUploadApprovalPhotos: true,
      canConfirmBranchArrival: true,
      canCloseOrCancel: true,
      canSendWhatsApp: true,
      canManageRoles: true,
      canViewAllSections: true,
      canViewAllBranches: true,
    };
  }

  if (roleCtx.role === 'CRM') {
    return {
      canCreateTicket: true,
      canUpdatePurchaseWorkflow: false,
      canUploadApprovalPhotos: !isTerminal,
      canConfirmBranchArrival: false,
      canCloseOrCancel: !isTerminal,
      canSendWhatsApp: true,
      canManageRoles: false,
      canViewAllSections: true,
      canViewAllBranches: true,
    };
  }

  if (roleCtx.role === 'Purchase_Manager') {
    const matchesSection = !ticket || ticket.section === roleCtx.assignedSection;
    return {
      canCreateTicket: false,
      canUpdatePurchaseWorkflow: matchesSection && !isTerminal,
      canUploadApprovalPhotos: matchesSection && !isTerminal,
      canConfirmBranchArrival: false,
      canCloseOrCancel: false,
      canSendWhatsApp: false,
      canManageRoles: false,
      canViewAllSections: false,
      canViewAllBranches: true,
    };
  }

  // Branch_Manager
  const matchesBranch = !ticket || ticket.branchId === roleCtx.assignedBranchId;
  return {
    canCreateTicket: false,
    canUpdatePurchaseWorkflow: false,
    canUploadApprovalPhotos: false,
    canConfirmBranchArrival: matchesBranch && !isTerminal && ticket?.status !== 'Ready at Branch',
    canCloseOrCancel: false,
    canSendWhatsApp: false,
    canManageRoles: false,
    canViewAllSections: true,
    canViewAllBranches: false,
  };
}

/**
 * Validates required workflow transition fields before submitting to Firestore.
 */
export function validateWorkflowTransition(params: {
  nextStatus: DemandMainStatus;
  nextSubStage: DemandSubStage;
  remark: string;
  vendorExpectedArrivalDate?: string;
  dispatchCourierNote?: string;
  approvalPhotos?: string[];
}): string | null {
  const cleanRemark = params.remark.trim();
  if (cleanRemark.length < 3) {
    return 'Please enter a brief remark / activity log note (minimum 3 characters).';
  }

  if (params.nextStatus === 'Under Process') {
    if (!params.nextSubStage) {
      return 'Please select a Purchase Sub-Stage when status is Under Process.';
    }
    if (
      params.nextSubStage === 'Order Placed with Vendor' &&
      !/^\d{4}-\d{2}-\d{2}$/.test(String(params.vendorExpectedArrivalDate || '').trim())
    ) {
      return 'Expected Arrival Date is required when Order Placed with Vendor is selected.';
    }
    if (
      params.nextSubStage === 'Dispatched to Branch' &&
      String(params.dispatchCourierNote || '').trim().length < 3
    ) {
      return 'Courier / Transport note is required when Dispatched to Branch is selected.';
    }
    if (
      params.nextSubStage === 'Photo Shared for Customer Approval' &&
      (!params.approvalPhotos || params.approvalPhotos.length === 0)
    ) {
      return 'Upload at least 1 market option photo (up to 3) when sharing photos for customer approval.';
    }
  }

  return null;
}

/**
 * Compresses an uploaded browser image File into a lightweight JPEG data URL
 * safely under MAX_DEMAND_IMAGE_DATA_URL_LENGTH (~65KB binary / 92KB base64).
 */
export async function compressDemandImageFile(file: File): Promise<string> {
  if (!file.type.startsWith('image/')) {
    throw new Error('Please upload a valid image file (JPG, PNG, or WebP).');
  }

  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Failed to read selected image file.'));
    reader.readAsDataURL(file);
  });

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Unable to decode selected image.'));
    el.src = dataUrl;
  });

  const maxSide = 820;
  let width = img.naturalWidth || img.width;
  let height = img.naturalHeight || img.height;
  if (width > maxSide || height > maxSide) {
    const ratio = Math.min(maxSide / width, maxSide / height);
    width = Math.max(120, Math.round(width * ratio));
    height = Math.max(120, Math.round(height * ratio));
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Image compression is not supported in this browser.');
  }
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(img, 0, 0, width, height);

  // Try progressive JPEG quality downscaling until cleanly under Firestore field limit
  const qualities = [0.76, 0.64, 0.52, 0.4, 0.3];
  for (const q of qualities) {
    const compressed = canvas.toDataURL('image/jpeg', q);
    if (compressed.length <= MAX_DEMAND_IMAGE_DATA_URL_LENGTH) {
      return compressed;
    }
  }

  // Final dimension scale-down fallback for very detailed high-entropy photos
  canvas.width = Math.max(120, Math.round(width * 0.65));
  canvas.height = Math.max(120, Math.round(height * 0.65));
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  const smallest = canvas.toDataURL('image/jpeg', 0.45);
  if (smallest.length > MAX_DEMAND_IMAGE_DATA_URL_LENGTH) {
    throw new Error('Image is still too large after compression. Please pick a smaller photo.');
  }
  return smallest;
}

export function getCurrentMonthKeyIST(): string {
  const now = new Date();
  const istMs = now.getTime() + 5.5 * 60 * 60 * 1000;
  const ist = new Date(istMs);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

export function getRecentMonthKeys(count = 6): string[] {
  const [yr, mo] = getCurrentMonthKeyIST().split('-').map(Number);
  const keys: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const d = new Date(Date.UTC(yr, mo - 1 - i, 1));
    keys.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  return keys;
}
