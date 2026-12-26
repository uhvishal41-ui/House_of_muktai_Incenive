import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getDocsFromServer,
  limit,
  onSnapshot,
  query,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type QueryConstraint,
  type Unsubscribe,
} from 'firebase/firestore';
import {
  auth,
  db,
  FIRESTORE_CACHE_TTL_MS,
  getDocsSmartCached,
  handleFirestoreError,
  invalidateFirestoreCacheKeys,
  OperationType,
} from '../lib/firebase';
import {
  isMonthVisibleToEmployees,
  isSalarySlipMonthVisibleToEmployees,
  resolveCanonicalDepartment,
} from '../lib/departmentLeaderboardEngine';
import {
  buildMissingEmployeeRecordsFromSalaryRows,
  buildSalarySlipId,
  getEffectiveDepartmentId,
  normalizeSalaryPaymentMode,
  type MissingSalaryEmployeeInvalidRow,
  type MissingSalaryEmployeeSaleIdConflict,
  type ParsedSalaryRow,
} from '../lib/salarySlipEngine';
import { buildActiveAuthUidRecord } from '../lib/employeeRecordHelpers';
import { recomputeAndSaveDepartmentRankings } from './departmentVisibilityService';
import type {
  AuditLog,
  Branch,
  DepartmentId,
  Employee,
  MonthlySummary,
  PortalVisibilitySettings,
  PublishedIncentive,
  SalarySlip,
} from '../types/incentive';

const VALID_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const VALID_MONTH_KEY_RE = /^\d{4}-\d{2}$/;
const VALID_DEPT_IDS = new Set<string>([
  'SAREE',
  'LADIES_WEAR',
  'KIDS_WEAR',
  'MENS_WEAR',
  'NON_APPARELS',
]);

function toSafeNonNegInt(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num);
}

function toSafeAttendanceNumber(value: unknown, maxVal: number): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.min(maxVal, Number(num.toFixed(2)));
}

function sanitizeDepartmentId(raw: unknown): DepartmentId | '' {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (VALID_DEPT_IDS.has(s)) return s as DepartmentId;
  const resolved = resolveCanonicalDepartment(s);
  return resolved ? resolved.id : '';
}

function validateSalarySlipDocForRules(slip: SalarySlip): string | null {
  if (!VALID_ID_RE.test(slip.slipId)) {
    return `Invalid Slip ID "${slip.slipId}" (only letters, numbers, _ and - allowed).`;
  }
  if (!VALID_MONTH_KEY_RE.test(slip.monthKey)) {
    return `Invalid Pay Month "${slip.monthKey}" for ${slip.employeeName}. Use YYYY-MM.`;
  }
  if (!VALID_ID_RE.test(slip.employeeId)) {
    return `Employee "${slip.employeeName}" has invalid Employee ID "${slip.employeeId}" in Employee Master (contains spaces or special characters).`;
  }
  if (!VALID_ID_RE.test(slip.branchId)) {
    return `Employee "${slip.employeeName}" (${slip.employeeId}) has invalid Branch ID "${slip.branchId}" in Employee Master. Re-save or Sync 12 Branches first.`;
  }
  if (!slip.employeeName.trim()) {
    return `Employee ID "${slip.employeeId}" has a blank Full Name in Employee Master.`;
  }
  if (!slip.branchName.trim()) {
    return `Employee "${slip.employeeName}" (${slip.employeeId}) has a blank Branch Name in Employee Master.`;
  }
  if (slip.departmentId && !VALID_DEPT_IDS.has(slip.departmentId)) {
    return `Employee "${slip.employeeName}" (${slip.employeeId}) has invalid Department ID "${slip.departmentId}".`;
  }
  if (slip.netPayablePaise < 0) {
    return `Employee "${slip.employeeName}" (${slip.employeeId}) has negative Net Payable.`;
  }
  return null;
}

function toBoundedString(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

/**
 * Constructs a strictly whitelisted, Firestore-rules-compliant SalarySlip payload
 * (eliminating legacy extra keys, null fields, oversized strings, unnormalized paymentMode/departmentId,
 * or non-integer paise that would otherwise trigger `Missing or insufficient permissions` on update).
 */
export function buildSanitizedSalarySlipForRules(
  base: Partial<SalarySlip>,
  overrides: Partial<SalarySlip> & {
    slipId: string;
    monthKey: string;
    employeeId: string;
    uploadedByEmail: string;
    uploadedAt: string;
    updatedAt: string;
  },
): SalarySlip {
  const merged = { ...base, ...overrides };

  const basicPaise = toSafeNonNegInt(merged.basicPaise);
  const dearnessAllowancePaise = toSafeNonNegInt(merged.dearnessAllowancePaise);
  const hraPaise = toSafeNonNegInt(merged.hraPaise);
  const attendanceAllowancePaise = toSafeNonNegInt(merged.attendanceAllowancePaise);
  const washingAllowancePaise = toSafeNonNegInt(merged.washingAllowancePaise);
  const conveyancePaise = toSafeNonNegInt(merged.conveyancePaise);
  const medicalAllowancePaise = toSafeNonNegInt(merged.medicalAllowancePaise);
  const leaveTravelAllowancePaise = toSafeNonNegInt(merged.leaveTravelAllowancePaise);
  const communicationExpensesPaise = toSafeNonNegInt(merged.communicationExpensesPaise);
  const healthClubAllowancePaise = toSafeNonNegInt(merged.healthClubAllowancePaise);
  const adhocAllowancePaise = toSafeNonNegInt(merged.adhocAllowancePaise);
  const travelingAllowancePaise = toSafeNonNegInt(merged.travelingAllowancePaise);
  const salesCommissionPaise = toSafeNonNegInt(merged.salesCommissionPaise);
  const specialAllowancePaise = toSafeNonNegInt(merged.specialAllowancePaise);
  const overtimePaise = toSafeNonNegInt(merged.overtimePaise);
  const incentivePaise = toSafeNonNegInt(merged.incentivePaise);
  const arrearsPaise = toSafeNonNegInt(merged.arrearsPaise);
  const otherEarningsPaise = toSafeNonNegInt(merged.otherEarningsPaise);

  const grossEarningsPaise =
    basicPaise +
    dearnessAllowancePaise +
    hraPaise +
    attendanceAllowancePaise +
    washingAllowancePaise +
    conveyancePaise +
    medicalAllowancePaise +
    leaveTravelAllowancePaise +
    communicationExpensesPaise +
    healthClubAllowancePaise +
    adhocAllowancePaise +
    travelingAllowancePaise +
    salesCommissionPaise +
    specialAllowancePaise +
    overtimePaise +
    incentivePaise +
    arrearsPaise +
    otherEarningsPaise;

  const pfPaise = toSafeNonNegInt(merged.pfPaise);
  const esicPaise = toSafeNonNegInt(merged.esicPaise);
  const ptPaise = toSafeNonNegInt(merged.ptPaise);
  const lwfPaise = toSafeNonNegInt(merged.lwfPaise);
  const advanceRecoveryPaise = toSafeNonNegInt(merged.advanceRecoveryPaise);
  const tdsPaise = toSafeNonNegInt(merged.tdsPaise);
  const penaltyPaise = toSafeNonNegInt(merged.penaltyPaise);
  const insurancePaise = toSafeNonNegInt(merged.insurancePaise);
  const otherDeductionPaise = toSafeNonNegInt(merged.otherDeductionPaise);

  const totalDeductionsPaise =
    pfPaise +
    esicPaise +
    ptPaise +
    lwfPaise +
    advanceRecoveryPaise +
    tdsPaise +
    penaltyPaise +
    insurancePaise +
    otherDeductionPaise;

  const netPayablePaise = grossEarningsPaise - totalDeductionsPaise;

  const cleanSaleId = toBoundedString(merged.saleId, 40).toUpperCase();
  const cleanGender = toBoundedString(merged.gender, 20);
  const cleanCategory = toBoundedString(merged.category, 40);
  const presentDays = toSafeAttendanceNumber(merged.presentDays, 31);
  const overtimeDays = toSafeAttendanceNumber(merged.overtimeDays, 366);
  const monthlySalaryRatePaise = toSafeNonNegInt(merged.monthlySalaryRatePaise);
  const monthlyGrossRatePaise = toSafeNonNegInt(merged.monthlyGrossRatePaise);

  const cleanEmployeeId = toBoundedString(merged.employeeId, 128);
  const cleanBranchId = toBoundedString(merged.branchId, 128);
  const cleanDepartmentName = toBoundedString(merged.departmentName, 80);
  const cleanDateOfJoining = toBoundedString(merged.dateOfJoining, 20);
  const cleanPanNumber = toBoundedString(merged.panNumber, 20);
  const cleanUanNumber = toBoundedString(merged.uanNumber, 24);
  const cleanPfNumber = toBoundedString(merged.pfNumber, 32);
  const cleanEsicNumber = toBoundedString(merged.esicNumber, 32);
  const cleanBankName = toBoundedString(merged.bankName, 80);
  const cleanBankAccountMasked = toBoundedString(merged.bankAccountMasked, 32);
  const cleanBankIfsc = toBoundedString(merged.bankIfsc, 20);
  const cleanPaymentReference = toBoundedString(merged.paymentReference, 120);
  const cleanPaymentDate = toBoundedString(merged.paymentDate, 30);
  const cleanRemarks = toBoundedString(merged.remarks, 240);

  return {
    slipId: toBoundedString(merged.slipId, 128),
    monthKey: toBoundedString(merged.monthKey, 7),
    employeeId: cleanEmployeeId,
    ...(cleanSaleId ? { saleId: cleanSaleId } : {}),
    authUid: toBoundedString(merged.authUid, 128),
    employeeName: toBoundedString(merged.employeeName, 120) || cleanEmployeeId || 'Employee',
    branchId: cleanBranchId,
    branchName: toBoundedString(merged.branchName, 120) || cleanBranchId || 'Branch',
    departmentId: sanitizeDepartmentId(merged.departmentId),
    ...(cleanDepartmentName ? { departmentName: cleanDepartmentName } : {}),
    designation: toBoundedString(merged.designation, 80) || 'Employee',
    ...(cleanGender ? { gender: cleanGender } : {}),
    ...(cleanCategory ? { category: cleanCategory } : {}),
    ...(cleanDateOfJoining ? { dateOfJoining: cleanDateOfJoining } : {}),
    ...(cleanPanNumber ? { panNumber: cleanPanNumber } : {}),
    ...(cleanUanNumber ? { uanNumber: cleanUanNumber } : {}),
    ...(cleanPfNumber ? { pfNumber: cleanPfNumber } : {}),
    ...(cleanEsicNumber ? { esicNumber: cleanEsicNumber } : {}),
    ...(cleanBankName ? { bankName: cleanBankName } : {}),
    ...(cleanBankAccountMasked ? { bankAccountMasked: cleanBankAccountMasked } : {}),
    ...(cleanBankIfsc ? { bankIfsc: cleanBankIfsc } : {}),
    totalDays: toSafeAttendanceNumber(merged.totalDays, 31),
    ...(presentDays > 0 || merged.presentDays === 0 ? { presentDays } : {}),
    paidDays: toSafeAttendanceNumber(merged.paidDays, 31),
    lopDays: toSafeAttendanceNumber(merged.lopDays, 31),
    weeklyOffDays: toSafeAttendanceNumber(merged.weeklyOffDays, 31),
    paidLeaveDays: toSafeAttendanceNumber(merged.paidLeaveDays, 31),
    ...(overtimeDays > 0 || merged.overtimeDays === 0 ? { overtimeDays } : {}),
    overtimeHours: toSafeAttendanceNumber(merged.overtimeHours, 500),
    ...(monthlySalaryRatePaise > 0 ? { monthlySalaryRatePaise } : {}),
    ...(monthlyGrossRatePaise > 0 ? { monthlyGrossRatePaise } : {}),
    basicPaise,
    dearnessAllowancePaise,
    hraPaise,
    attendanceAllowancePaise,
    washingAllowancePaise,
    conveyancePaise,
    medicalAllowancePaise,
    leaveTravelAllowancePaise,
    communicationExpensesPaise,
    healthClubAllowancePaise,
    adhocAllowancePaise,
    travelingAllowancePaise,
    salesCommissionPaise,
    specialAllowancePaise,
    overtimePaise,
    incentivePaise,
    arrearsPaise,
    otherEarningsPaise,
    grossEarningsPaise,
    pfPaise,
    esicPaise,
    ptPaise,
    lwfPaise,
    advanceRecoveryPaise,
    tdsPaise,
    penaltyPaise,
    insurancePaise,
    otherDeductionPaise,
    totalDeductionsPaise,
    netPayablePaise,
    paymentMode: normalizeSalaryPaymentMode(String(merged.paymentMode || '')),
    ...(cleanPaymentReference ? { paymentReference: cleanPaymentReference } : {}),
    ...(cleanPaymentDate ? { paymentDate: cleanPaymentDate } : {}),
    ...(cleanRemarks ? { remarks: cleanRemarks } : {}),
    employeeVisible: merged.employeeVisible !== false,
    uploadedByEmail: toBoundedString(merged.uploadedByEmail, 180) || 'admin@houseofmuktai.co.in',
    uploadedAt: toBoundedString(merged.uploadedAt, 40) || new Date().toISOString().slice(0, 40),
    updatedAt: toBoundedString(merged.updatedAt, 40) || new Date().toISOString().slice(0, 40),
  };
}

function requireActor(): { uid: string; email: string } {
  const user = auth.currentUser;
  if (!user) throw new Error('Authentication required. Please sign in again.');
  return {
    uid: user.uid,
    email: (user.email || 'admin@houseofmuktai.co.in').slice(0, 180),
  };
}

async function writeSalaryAuditLog(params: {
  action: string;
  targetType: string;
  targetId: string;
  summary: string;
}): Promise<void> {
  const actor = requireActor();
  const now = new Date().toISOString();
  const logId = `LOG_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`.replace(
    /[^a-zA-Z0-9_-]/g,
    '_',
  );
  const logDoc: AuditLog = {
    logId,
    action: params.action.slice(0, 80),
    actorUid: actor.uid,
    actorEmail: actor.email,
    actorRole: 'SUPER_ADMIN',
    targetType: params.targetType.slice(0, 64),
    targetId: params.targetId.slice(0, 128),
    summary: params.summary.slice(0, 400),
    createdAt: now,
  };
  await setDoc(doc(db, 'audit_logs', logId), logDoc);
}

/**
 * Super Admin ONLY: Lists all published monthly salary slips sorted by newest month -> name.
 */
export async function listAllSalarySlips(
  optionsOrMaxDocs?: number | { monthKey?: string; maxDocs?: number; forceServer?: boolean },
): Promise<SalarySlip[]> {
  const maxDocs =
    typeof optionsOrMaxDocs === 'number' ? optionsOrMaxDocs : (optionsOrMaxDocs?.maxDocs ?? 3000);
  const monthKey =
    typeof optionsOrMaxDocs === 'object' ? optionsOrMaxDocs?.monthKey?.trim() || undefined : undefined;
  const forceServer =
    typeof optionsOrMaxDocs === 'object' ? optionsOrMaxDocs?.forceServer === true : false;
  try {
    const snap = monthKey
      ? await getDocsSmartCached(
          `salary_slips:${monthKey}`,
          query(collection(db, 'salary_slips'), where('monthKey', '==', monthKey), limit(maxDocs)),
          { ttlMs: FIRESTORE_CACHE_TTL_MS.SALARY_SLIPS, forceServer },
        )
      : await getDocsSmartCached(
          'salary_slips:ALL',
          query(collection(db, 'salary_slips'), limit(maxDocs)),
          { ttlMs: FIRESTORE_CACHE_TTL_MS.SALARY_SLIPS, forceServer },
        );
    return snap.docs
      .map((d) => d.data() as SalarySlip)
      .sort(
        (a, b) =>
          b.monthKey.localeCompare(a.monthKey) ||
          a.branchName.localeCompare(b.branchName) ||
          a.employeeName.localeCompare(b.employeeName),
      );
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'salary_slips');
  }
}

/**
 * Active Employee ONLY: Real-time dual subscription (by authUid + employeeId fallback)
 * for own monthly salary slips, strictly gated by Admin Month Visibility (`employeeVisible`).
 */
export function subscribeOwnSalarySlips(
  authUid: string,
  onData: (slips: SalarySlip[]) => void,
  employeeId?: string,
  onlyEmployeeVisible = false,
): Unsubscribe {
  const byUid = new Map<string, SalarySlip>();
  const byEmpId = new Map<string, SalarySlip>();

  const emitMerged = () => {
    const merged = new Map<string, SalarySlip>();
    for (const [k, v] of byUid.entries()) merged.set(k, v);
    for (const [k, v] of byEmpId.entries()) merged.set(k, v);
    const list = Array.from(merged.values()).sort((a, b) =>
      b.monthKey.localeCompare(a.monthKey),
    );
    onData(list);
  };

  const uidConstraints: QueryConstraint[] = [where('authUid', '==', authUid)];
  if (onlyEmployeeVisible) {
    uidConstraints.push(where('employeeVisible', '==', true));
  }
  const qUid = query(collection(db, 'salary_slips'), ...uidConstraints);
  const unsubUid = onSnapshot(
    qUid,
    (snap) => {
      byUid.clear();
      snap.docs.forEach((d) => {
        const rec = d.data() as SalarySlip;
        byUid.set(rec.slipId || d.id, rec);
      });
      emitMerged();
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, 'salary_slips');
      } catch {
        // Logged via handleFirestoreError
      }
    },
  );

  let unsubEmp: Unsubscribe | null = null;
  const cleanEmpId = (employeeId || '').trim();
  if (cleanEmpId) {
    const empConstraints: QueryConstraint[] = [where('employeeId', '==', cleanEmpId)];
    if (onlyEmployeeVisible) {
      empConstraints.push(where('employeeVisible', '==', true));
    }
    const qEmp = query(collection(db, 'salary_slips'), ...empConstraints);
    unsubEmp = onSnapshot(
      qEmp,
      (snap) => {
        byEmpId.clear();
        snap.docs.forEach((d) => {
          const rec = d.data() as SalarySlip;
          byEmpId.set(rec.slipId || d.id, rec);
        });
        emitMerged();
      },
      (error) => {
        try {
          handleFirestoreError(error, OperationType.LIST, 'salary_slips');
        } catch {
          // Logged via handleFirestoreError
        }
      },
    );
  }

  return () => {
    unsubUid();
    if (unsubEmp) unsubEmp();
  };
}

/**
 * Active Employee ONLY: Direct single-document real-time listener for the selected month's
 * exact deterministic salary slip (`salary_slips/{monthKey}__{employeeId}`).
 * Uses `allow get` directly — requires ZERO composite indexes and works even if `authUid` on the slip
 * was blank/stale when uploaded or if a collection list query transiently errors.
 */
export function subscribeOwnSalarySlipForMonth(
  monthKey: string,
  employeeId: string | undefined,
  onData: (slip: SalarySlip | null) => void,
): Unsubscribe {
  const cleanMonth = (monthKey || '').trim();
  const cleanEmpId = (employeeId || '').trim();
  if (!VALID_MONTH_KEY_RE.test(cleanMonth) || !cleanEmpId) {
    onData(null);
    return () => {};
  }
  const slipId = buildSalarySlipId(cleanMonth, cleanEmpId);
  const ref = doc(db, 'salary_slips', slipId);
  return onSnapshot(
    ref,
    (snap) => {
      onData(snap.exists() ? (snap.data() as SalarySlip) : null);
    },
    () => {
      // Gracefully return null if the month is hidden by Admin visibility or not published yet
      onData(null);
    },
  );
}

export interface PublishSalarySlipsResult {
  slipsPublished: number;
  departmentsSynced: number;
  masterProfilesSynced: number;
  leaderboardsRefreshedMonths: number;
  syncWarnings: string[];
}

/**
 * Super Admin ONLY:
 * 1. Fetches live existing slips for affected months so re-uploads preserve immutable `uploadedAt`.
 * 2. Publishes or updates monthly `salary_slips/{monthKey}__{employeeId}` documents
 *    with strict rule-synced integer arithmetic & sanitization.
 * 3. When `syncMasterData` is true, safely syncs Department (5 official depts),
 *    Designation, DOJ, PAN, UAN, PF, ESIC, Bank details onto `employees/{employeeId}`
 *    with atomic Pillar 7 `active_auth_uids` sync (isolated per-step so legacy employee issues
 *    never fail or mask salary slip publishing).
 * 4. Automatically refreshes the 12-branch Department Top-3 Leaderboards if departments changed.
 */
export async function publishSalarySlipsBatch(params: {
  validRows: ParsedSalaryRow[];
  allEmployees: Employee[];
  existingSlips: SalarySlip[];
  incentives: PublishedIncentive[];
  visibilitySettings?: PortalVisibilitySettings | null;
  syncMasterData: boolean;
}): Promise<PublishSalarySlipsResult> {
  const actor = requireActor();
  const now = new Date().toISOString();

  if (!params.validRows.length) {
    throw new Error('No valid salary rows to publish.');
  }

  const empById = new Map<string, Employee>();
  const saleIdOwnerMap = new Map<string, string>();
  for (const e of params.allEmployees) {
    empById.set(e.employeeId.trim().toUpperCase(), e);
    if (e.saleId && e.saleId.trim()) {
      saleIdOwnerMap.set(e.saleId.trim().toUpperCase(), e.employeeId.trim().toUpperCase());
    }
  }

  // Merge in-memory existingSlips with fresh Firestore docs for all affected months
  // so re-uploading a month NEVER fails Firestore's `incoming().uploadedAt == existing().uploadedAt` rule.
  const existingSlipById = new Map<string, SalarySlip>();
  for (const s of params.existingSlips) {
    existingSlipById.set(s.slipId, s);
  }

  const affectedMonths = new Set<string>();
  for (const row of params.validRows) {
    if (VALID_MONTH_KEY_RE.test(row.monthKey)) {
      affectedMonths.add(row.monthKey);
    }
  }

  // Pre-check Payroll Locks for all affected months so Admins get a clear actionable message instead of raw PERMISSION_DENIED
  let lockDiagSummary = 'locks=unchecked';
  try {
    const lockSnap = await getDoc(doc(db, 'portal_settings', 'payroll_locks'));
    if (lockSnap.exists()) {
      const lockData = lockSnap.data() as { lockedMonths?: unknown };
      const lockedArr = Array.isArray(lockData.lockedMonths)
        ? lockData.lockedMonths.map((m) => String(m || '').trim())
        : [];
      lockDiagSummary = `locks=exists(${JSON.stringify(lockedArr)})`;
      const lockedSet = new Set(lockedArr);
      const blockedMonths = Array.from(affectedMonths).filter((mk) => lockedSet.has(mk));
      if (blockedMonths.length > 0) {
        throw new Error(
          `Payroll-Locked: Month ${blockedMonths.join(', ')} is locked by the Main Owner. Unlock it in Pro Insights & Loans -> Payroll Governance before publishing.`,
        );
      }
    } else {
      lockDiagSummary = 'locks=none';
    }
  } catch (lockErr) {
    if (lockErr instanceof Error && lockErr.message.startsWith('Payroll-Locked:')) {
      throw lockErr;
    }
    lockDiagSummary = `locks=err(${lockErr instanceof Error ? lockErr.message : String(lockErr)})`;
  }

  try {
    const monthList = Array.from(affectedMonths);
    const monthSnaps = await Promise.all(
      monthList.map((mk) =>
        getDocs(query(collection(db, 'salary_slips'), where('monthKey', '==', mk))),
      ),
    );
    for (const snap of monthSnaps) {
      for (const d of snap.docs) {
        const rec = d.data() as SalarySlip;
        existingSlipById.set(d.id, rec);
        if (rec.slipId) {
          existingSlipById.set(rec.slipId, rec);
        }
      }
    }
  } catch {
    // Fall back to in-memory existingSlips if month-scoped query fails
  }

  const slipOps: Array<{ ref: ReturnType<typeof doc>; data: SalarySlip }> = [];
  const empSyncOps: Array<{
    emp: Employee;
    empPatch: Record<string, unknown>;
    nextDeptId?: DepartmentId | '';
  }> = [];

  let departmentsSynced = 0;
  let masterProfilesSynced = 0;
  const syncWarnings: string[] = [];

  for (const row of params.validRows) {
    const emp = empById.get(row.employeeId.trim().toUpperCase());
    if (!emp) continue;

    const cleanEmployeeId = emp.employeeId.trim();
    const cleanBranchId = emp.branchId.trim();
    const slipId = buildSalarySlipId(row.monthKey, cleanEmployeeId);
    const existingSlip = existingSlipById.get(slipId);
    const effectiveDeptId = row.resolvedDepartment
      ? sanitizeDepartmentId(row.resolvedDepartment.id)
      : row.customDepartmentName
        ? ''
        : sanitizeDepartmentId(getEffectiveDepartmentId(row.resolvedDepartment, emp));
    const effectiveDeptName = (
      row.resolvedDepartment?.name ||
      row.customDepartmentName ||
      emp.departmentName ||
      ''
    ).trim();
    const employeeVisible = isSalarySlipMonthVisibleToEmployees(row.monthKey, params.visibilitySettings);

    const slipDoc: SalarySlip = buildSanitizedSalarySlipForRules(
      {},
      {
        slipId,
        monthKey: row.monthKey.trim(),
        employeeId: cleanEmployeeId,
        saleId: row.saleId || emp.saleId || '',
        authUid: String(emp.authUid || '').trim(),
        employeeName: (emp.fullName || row.employeeName || cleanEmployeeId).trim(),
        branchId: cleanBranchId,
        branchName: (emp.branchName || row.branchName || cleanBranchId).trim(),
        departmentId: effectiveDeptId,
        departmentName: effectiveDeptName,
        designation: (row.designation || emp.designation || 'Employee').trim(),
        gender: row.gender || emp.gender || '',
        category: row.category || emp.category || '',
        dateOfJoining: row.dateOfJoining || emp.dateOfJoining || '',
        panNumber: row.panNumber || emp.panNumber || '',
        uanNumber: row.uanNumber || emp.uanNumber || '',
        pfNumber: row.pfNumber || emp.pfNumber || '',
        esicNumber: row.esicNumber || emp.esicNumber || '',
        bankName: row.bankName || emp.bankName || '',
        bankAccountMasked: row.bankAccountMasked || emp.bankAccountMasked || '',
        bankIfsc: row.bankIfsc || emp.bankIfsc || '',
        totalDays: row.totalDays,
        presentDays: row.presentDays,
        paidDays: row.paidDays,
        lopDays: row.lopDays,
        weeklyOffDays: row.weeklyOffDays,
        paidLeaveDays: row.paidLeaveDays,
        overtimeDays: row.overtimeDays,
        overtimeHours: row.overtimeHours,
        monthlySalaryRatePaise: row.monthlySalaryRatePaise,
        monthlyGrossRatePaise: row.monthlyGrossRatePaise,
        basicPaise: row.basicPaise,
        dearnessAllowancePaise: row.dearnessAllowancePaise,
        hraPaise: row.hraPaise,
        attendanceAllowancePaise: row.attendanceAllowancePaise,
        washingAllowancePaise: row.washingAllowancePaise,
        conveyancePaise: row.conveyancePaise,
        medicalAllowancePaise: row.medicalAllowancePaise,
        leaveTravelAllowancePaise: row.leaveTravelAllowancePaise,
        communicationExpensesPaise: row.communicationExpensesPaise,
        healthClubAllowancePaise: row.healthClubAllowancePaise,
        adhocAllowancePaise: row.adhocAllowancePaise,
        travelingAllowancePaise: row.travelingAllowancePaise,
        salesCommissionPaise: row.salesCommissionPaise,
        specialAllowancePaise: row.specialAllowancePaise,
        overtimePaise: row.overtimePaise,
        incentivePaise: row.incentivePaise,
        arrearsPaise: row.arrearsPaise,
        otherEarningsPaise: row.otherEarningsPaise,
        pfPaise: row.pfPaise,
        esicPaise: row.esicPaise,
        ptPaise: row.ptPaise,
        lwfPaise: row.lwfPaise,
        advanceRecoveryPaise: row.advanceRecoveryPaise,
        tdsPaise: row.tdsPaise,
        penaltyPaise: row.penaltyPaise,
        insurancePaise: row.insurancePaise,
        otherDeductionPaise: row.otherDeductionPaise,
        paymentMode: normalizeSalaryPaymentMode(row.paymentMode),
        paymentReference: String(row.paymentReference || '').trim(),
        paymentDate: String(row.paymentDate || '').trim(),
        remarks: String(row.remarks || '').trim(),
        employeeVisible,
        uploadedByEmail: actor.email,
        uploadedAt: (existingSlip?.uploadedAt || now).slice(0, 40),
        updatedAt: now,
      },
    );

    const preflightErr = validateSalarySlipDocForRules(slipDoc);
    if (preflightErr) {
      throw new Error(`Salary slip pre-check failed (Row ${row.rowNumber}): ${preflightErr}`);
    }

    slipOps.push({ ref: doc(db, 'salary_slips', slipId), data: slipDoc });

    // Prepare optional Employee Master & active_auth_uids sync
    if (params.syncMasterData && row.willSyncMasterFields) {
      const empPatch: Record<string, unknown> = { updatedAt: now };
      let nextDeptId: DepartmentId | '' | undefined;

      // Normalize any legacy role so `isValidEmployee` never rejects the update
      if ((emp.role as string) !== 'EMPLOYEE') {
        empPatch.role = 'EMPLOYEE';
      }

      if (row.resolvedDepartment && emp.departmentId !== row.resolvedDepartment.id) {
        empPatch.departmentId = row.resolvedDepartment.id;
        empPatch.departmentName = row.resolvedDepartment.name;
        nextDeptId = row.resolvedDepartment.id;
      } else if (
        !row.resolvedDepartment &&
        row.customDepartmentName &&
        (Boolean(emp.departmentId) ||
          (emp.departmentName || '').trim().toLowerCase() !==
            row.customDepartmentName.toLowerCase())
      ) {
        empPatch.departmentId = '';
        empPatch.departmentName = row.customDepartmentName.slice(0, 80);
        nextDeptId = '';
      }
      if (row.designation && row.designation.trim() && row.designation.trim() !== emp.designation) {
        empPatch.designation = row.designation.trim().slice(0, 80);
      }
      if (row.gender && row.gender.trim() && row.gender.trim() !== (emp.gender || '')) {
        empPatch.gender = row.gender.trim().slice(0, 20);
      }
      if (row.category && row.category.trim() && row.category.trim() !== (emp.category || '')) {
        empPatch.category = row.category.trim().slice(0, 40);
      }
      // Safely auto-link Sale ID onto Employee Master only if employee has none and no other employee owns it
      if (row.saleId && !emp.saleId) {
        const candidateSaleId = row.saleId.trim().toUpperCase().slice(0, 40);
        const ownerEmpId = saleIdOwnerMap.get(candidateSaleId);
        if (!ownerEmpId || ownerEmpId === cleanEmployeeId.toUpperCase()) {
          empPatch.saleId = candidateSaleId;
          saleIdOwnerMap.set(candidateSaleId, cleanEmployeeId.toUpperCase());
        }
      }
      if (row.dateOfJoining && row.dateOfJoining !== (emp.dateOfJoining || '')) {
        empPatch.dateOfJoining = row.dateOfJoining.slice(0, 20);
      }
      if (row.panNumber && row.panNumber !== (emp.panNumber || '')) {
        empPatch.panNumber = row.panNumber.slice(0, 20);
      }
      if (row.uanNumber && row.uanNumber !== (emp.uanNumber || '')) {
        empPatch.uanNumber = row.uanNumber.slice(0, 24);
      }
      if (row.pfNumber && row.pfNumber !== (emp.pfNumber || '')) {
        empPatch.pfNumber = row.pfNumber.slice(0, 32);
      }
      if (row.esicNumber && row.esicNumber !== (emp.esicNumber || '')) {
        empPatch.esicNumber = row.esicNumber.slice(0, 32);
      }
      if (row.phone && row.phone !== (emp.phone || '')) {
        empPatch.phone = row.phone.slice(0, 24);
      }
      if (row.bankName && row.bankName !== (emp.bankName || '')) {
        empPatch.bankName = row.bankName.slice(0, 80);
      }
      if (row.bankAccountMasked && row.bankAccountMasked !== (emp.bankAccountMasked || '')) {
        empPatch.bankAccountMasked = row.bankAccountMasked.slice(0, 32);
      }
      if (row.bankIfsc && row.bankIfsc !== (emp.bankIfsc || '')) {
        empPatch.bankIfsc = row.bankIfsc.slice(0, 20);
      }

      if (Object.keys(empPatch).length > 1) {
        empSyncOps.push({ emp, empPatch, nextDeptId });
      }
    }
  }

  // 1. Commit Salary Slips in safe 8-doc mini-batches (under Firestore's 20-lookup security-rule cap
  // when non-Owner Admins trigger isSuperAdmin() + isMonthPayrollLocked() lookups), with automatic
  // token refresh and per-slip self-healing fallback.
  const SLIP_MINI_BATCH_SIZE = 8;
  const SLIP_CONCURRENT_BATCHES = 4;
  const slipChunks: Array<typeof slipOps> = [];
  for (let i = 0; i < slipOps.length; i += SLIP_MINI_BATCH_SIZE) {
    slipChunks.push(slipOps.slice(i, i + SLIP_MINI_BATCH_SIZE));
  }

  for (let c = 0; c < slipChunks.length; c += SLIP_CONCURRENT_BATCHES) {
    const wave = slipChunks.slice(c, c + SLIP_CONCURRENT_BATCHES);
    await Promise.all(
      wave.map(async (chunk) => {
        try {
          const wb = writeBatch(db);
          for (const op of chunk) {
            wb.set(op.ref, op.data);
          }
          await wb.commit();
        } catch (batchErr) {
          const batchErrMsg = (batchErr instanceof Error ? batchErr.message : String(batchErr)).toLowerCase();
          if (batchErrMsg.includes('permission') && auth.currentUser) {
            await auth.currentUser.getIdToken(true).catch(() => undefined);
          }
          // Self-heal per slip: re-read exact live immutable fields if the doc already exists in Firestore,
          // and isolate any single offending slip with crystal-clear diagnostics.
          for (const op of chunk) {
            let payload = op.data;
            let liveExists = false;
            let liveMetaSummary = '';
            try {
              const liveSnap = await getDoc(op.ref);
              liveExists = liveSnap.exists();
              if (liveExists) {
                const liveData = liveSnap.data() as Partial<SalarySlip>;
                if (
                  typeof liveData.uploadedAt === 'string' &&
                  liveData.uploadedAt.length > 0 &&
                  liveData.uploadedAt.length <= 40
                ) {
                  payload = { ...payload, uploadedAt: liveData.uploadedAt };
                }
                liveMetaSummary = `, LiveDoc: exists(slipId=${String(liveData.slipId || '')}, empId=${String(liveData.employeeId || '')}, month=${String(liveData.monthKey || '')}, uploadedAtMatch=${liveData.uploadedAt === payload.uploadedAt})`;
              } else {
                liveMetaSummary = ', LiveDoc: new';
              }
              await setDoc(op.ref, payload);
            } catch (slipErr) {
              const badNumbers = Object.entries(payload)
                .filter(([k, v]) => k.endsWith('Paise') && (!Number.isInteger(v) || (k !== 'netPayablePaise' && Number(v) < 0)))
                .map(([k, v]) => `${k}=${String(v)}`);
              const payloadMeta = `keys=${Object.keys(payload).length}, deptId="${payload.departmentId || ''}", deptName="${payload.departmentName || ''}", desig="${payload.designation}", days=[${payload.totalDays},${payload.presentDays ?? '-'},${payload.paidDays},${payload.lopDays},${payload.weeklyOffDays},${payload.paidLeaveDays},${payload.overtimeDays ?? '-'},${payload.overtimeHours}], vis=${String(payload.employeeVisible)}, authUidLen=${payload.authUid.length}, by="${payload.uploadedByEmail}", at="${payload.uploadedAt}", upd="${payload.updatedAt}", badNums=[${badNumbers.join(',')}], ${lockDiagSummary}`;
              const detail = `Salary slip write failed for ${payload.employeeName} (Emp ID: ${payload.employeeId}, Branch ID: ${payload.branchId}, Month: ${payload.monthKey}, Slip ID: ${payload.slipId}, Gross: ${payload.grossEarningsPaise}, Ded: ${payload.totalDeductionsPaise}, Net: ${payload.netPayablePaise}, Mode: "${payload.paymentMode || ''}"${liveMetaSummary}, ${payloadMeta}).`;
              console.error(detail, slipErr, payload);
              handleFirestoreError(
                new Error(`${slipErr instanceof Error ? slipErr.message : String(slipErr)} — ${detail}`),
                OperationType.WRITE,
                `salary_slips/${payload.slipId}`,
              );
            }
          }
        }
      }),
    );
  }

  // 2. Commit Employee Master + atomic Pillar 7 active_auth_uids sync
  // Isolated per-step with per-employee fallback so one legacy employee doc never blocks or mislabels salary slip uploads.
  const updatedEmpMap = new Map<string, Employee>();
  const applySingleEmployeeSync = async (item: (typeof empSyncOps)[number]) => {
    const wb = writeBatch(db);
    wb.update(doc(db, 'employees', item.emp.employeeId), item.empPatch);
    const cleanUid = String(item.emp.authUid || '').trim();
    if (cleanUid && VALID_ID_RE.test(cleanUid)) {
      if (item.emp.status === 'ACTIVE') {
        const safeDept = sanitizeDepartmentId(item.nextDeptId ?? item.emp.departmentId ?? '');
        const activeDoc = buildActiveAuthUidRecord({
          authUid: cleanUid,
          employeeId: item.emp.employeeId,
          departmentId: safeDept,
          branchId: item.emp.branchId,
          branchName: item.emp.branchName,
          isBranchManager: item.emp.isBranchManager,
          updatedAt: now,
        });
        wb.set(doc(db, 'active_auth_uids', cleanUid), activeDoc);
      } else {
        wb.delete(doc(db, 'active_auth_uids', cleanUid));
      }
    }
    await wb.commit();

    const mergedEmp: Employee = {
      ...item.emp,
      ...(item.empPatch as Partial<Employee>),
    };
    updatedEmpMap.set(item.emp.employeeId.toUpperCase(), mergedEmp);
    masterProfilesSynced += 1;
    if (item.nextDeptId) departmentsSynced += 1;
  };

  for (let i = 0; i < empSyncOps.length; i += 6) {
    const chunk = empSyncOps.slice(i, i + 6);
    try {
      const wb = writeBatch(db);
      for (const item of chunk) {
        wb.update(doc(db, 'employees', item.emp.employeeId), item.empPatch);
        const cleanUid = String(item.emp.authUid || '').trim();
        if (cleanUid && VALID_ID_RE.test(cleanUid)) {
          if (item.emp.status === 'ACTIVE') {
            const safeDept = sanitizeDepartmentId(item.nextDeptId ?? item.emp.departmentId ?? '');
            const activeDoc = buildActiveAuthUidRecord({
              authUid: cleanUid,
              employeeId: item.emp.employeeId,
              departmentId: safeDept,
              branchId: item.emp.branchId,
              branchName: item.emp.branchName,
              isBranchManager: item.emp.isBranchManager,
              updatedAt: now,
            });
            wb.set(doc(db, 'active_auth_uids', cleanUid), activeDoc);
          } else {
            wb.delete(doc(db, 'active_auth_uids', cleanUid));
          }
        }
      }
      await wb.commit();
      for (const item of chunk) {
        const mergedEmp: Employee = {
          ...item.emp,
          ...(item.empPatch as Partial<Employee>),
        };
        updatedEmpMap.set(item.emp.employeeId.toUpperCase(), mergedEmp);
        masterProfilesSynced += 1;
        if (item.nextDeptId) departmentsSynced += 1;
      }
    } catch {
      // Fallback: sync each employee individually so 1 legacy profile never breaks the whole chunk
      for (const item of chunk) {
        try {
          await applySingleEmployeeSync(item);
        } catch {
          syncWarnings.push(
            `Skipped Employee Master auto-sync for ${item.emp.fullName} (${item.emp.employeeId}) — run "Sync Auth" in Employee Master if needed.`,
          );
        }
      }
    }
  }

  // 3. Auto-refresh 5-Department Top-3 Leaderboards if departments were updated (non-blocking)
  let leaderboardsRefreshedMonths = 0;
  if (departmentsSynced > 0 && params.incentives.length > 0) {
    try {
      const refreshedEmployees = params.allEmployees.map(
        (e) => updatedEmpMap.get(e.employeeId.toUpperCase()) || e,
      );
      const rankRes = await recomputeAndSaveDepartmentRankings({
        employees: refreshedEmployees,
        incentives: params.incentives,
        visibilitySettings: params.visibilitySettings,
      });
      leaderboardsRefreshedMonths = rankRes.monthsProcessed;
    } catch {
      syncWarnings.push(
        'Department Top-3 Leaderboards could not auto-refresh; click Refresh in Department Leaderboards tab.',
      );
    }
  }

  // 4. Write Audit Log (isolated error path: `audit_logs`)
  try {
    await writeSalaryAuditLog({
      action: 'PUBLISH_SALARY_SLIPS',
      targetType: 'salary_slips',
      targetId: Array.from(affectedMonths).sort().join('_') || `SLIPS_${Date.now()}`,
      summary: `Published ${slipOps.length} salary slip(s) for [${Array.from(affectedMonths).join(', ')}]; auto-synced ${departmentsSynced} department(s) & ${masterProfilesSynced} HR profile(s).`,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, 'audit_logs');
  }

  return {
    slipsPublished: slipOps.length,
    departmentsSynced,
    masterProfilesSynced,
    leaderboardsRefreshedMonths,
    syncWarnings,
  };
}

export async function deleteSalarySlip(slip: SalarySlip): Promise<void> {
  try {
    await deleteDoc(doc(db, 'salary_slips', slip.slipId));
    await writeSalaryAuditLog({
      action: 'DELETE_SALARY_SLIP',
      targetType: 'salary_slips',
      targetId: slip.slipId,
      summary: `Deleted salary slip for ${slip.employeeName} (${slip.employeeId}) — ${slip.monthKey}.`,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `salary_slips/${slip.slipId}`);
  }
}

/**
 * Super Admin ONLY: Bulk deletes an array of SalarySlip documents in safe 200-doc batches
 * and writes an immutable audit log entry.
 */
export async function deleteSalarySlipsBatch(params: {
  slips: SalarySlip[];
  scopeLabel?: string;
}): Promise<number> {
  const { slips, scopeLabel } = params;
  if (slips.length === 0) return 0;

  requireActor();
  for (let i = 0; i < slips.length; i += 200) {
    const chunk = slips.slice(i, i + 200);
    const wb = writeBatch(db);
    for (const s of chunk) {
      wb.delete(doc(db, 'salary_slips', s.slipId));
    }
    try {
      await wb.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, 'salary_slips');
      throw error;
    }
  }

  const months = Array.from(new Set(slips.map((s) => s.monthKey))).sort();
  try {
    await writeSalaryAuditLog({
      action: 'BULK_DELETE_SALARY_SLIPS',
      targetType: 'salary_slips',
      targetId: months.join('_') || `BULK_DEL_${Date.now()}`,
      summary: `Bulk deleted ${slips.length} salary slip(s) (${scopeLabel || months.join(', ')}).`,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, 'audit_logs');
  }

  return slips.length;
}

/**
 * Super Admin ONLY: Moves/Reassigns an array of SalarySlips from their current monthKey
 * to `targetMonthKey` (e.g. Nov 2026 -> Oct 2026), creating/updating the target
 * `{targetMonthKey}__{employeeId}` documents with exact rule-valid fields and deleting
 * the old wrong-month documents atomically in batches.
 */
export async function moveSalarySlipsToMonthBatch(params: {
  slips: SalarySlip[];
  targetMonthKey: string;
  existingSlips: SalarySlip[];
  visibilitySettings?: PortalVisibilitySettings | null;
}): Promise<{ movedCount: number; deletedOldCount: number }> {
  const { slips, targetMonthKey, existingSlips, visibilitySettings } = params;
  const cleanTargetMonth = targetMonthKey.trim();
  if (!VALID_MONTH_KEY_RE.test(cleanTargetMonth)) {
    throw new Error('Select a valid target month (YYYY-MM).');
  }

  const movable = slips.filter((s) => s.monthKey !== cleanTargetMonth);
  if (movable.length === 0) {
    throw new Error(`All selected slips are already in ${cleanTargetMonth}.`);
  }

  const actor = requireActor();
  const now = new Date().toISOString();
  const targetVisible = isSalarySlipMonthVisibleToEmployees(cleanTargetMonth, visibilitySettings);

  // Build map of existing target-month slips so we preserve immutable uploadedAt if target doc already exists
  const existingById = new Map<string, SalarySlip>();
  for (const s of existingSlips) {
    existingById.set(s.slipId, s);
  }
  try {
    const snap = await getDocs(
      query(collection(db, 'salary_slips'), where('monthKey', '==', cleanTargetMonth)),
    );
    for (const d of snap.docs) {
      const rec = d.data() as SalarySlip;
      existingById.set(d.id, rec);
      if (rec.slipId) existingById.set(rec.slipId, rec);
    }
  } catch {
    // Fallback to in-memory existingSlips
  }

  let movedCount = 0;
  let deletedOldCount = 0;

  for (let i = 0; i < movable.length; i += 80) {
    const chunk = movable.slice(i, i + 80);
    const preparedOps: Array<{
      oldSlip: SalarySlip;
      newSlipId: string;
      newSlipDoc: SalarySlip;
    }> = [];

    const wb = writeBatch(db);
    for (const oldSlip of chunk) {
      const cleanEmpId = oldSlip.employeeId.trim();
      const newSlipId = buildSalarySlipId(cleanTargetMonth, cleanEmpId);
      const existingTarget = existingById.get(newSlipId);

      const newSlipDoc: SalarySlip = buildSanitizedSalarySlipForRules(oldSlip, {
        slipId: newSlipId,
        monthKey: cleanTargetMonth,
        employeeId: cleanEmpId,
        employeeVisible: targetVisible,
        uploadedByEmail: actor.email,
        uploadedAt: (existingTarget?.uploadedAt || oldSlip.uploadedAt || now).slice(0, 40),
        updatedAt: now,
      });

      const preflightErr = validateSalarySlipDocForRules(newSlipDoc);
      if (preflightErr) {
        throw new Error(preflightErr);
      }

      preparedOps.push({ oldSlip, newSlipId, newSlipDoc });
      wb.set(doc(db, 'salary_slips', newSlipId), newSlipDoc);
      if (oldSlip.slipId !== newSlipId) {
        wb.delete(doc(db, 'salary_slips', oldSlip.slipId));
      }
    }

    try {
      await wb.commit();
      for (const op of preparedOps) {
        movedCount += 1;
        if (op.oldSlip.slipId !== op.newSlipId) {
          deletedOldCount += 1;
        }
      }
    } catch {
      // Self-heal per slip: re-read exact live immutable uploadedAt if target doc already exists
      for (const op of preparedOps) {
        let payload = op.newSlipDoc;
        try {
          const targetRef = doc(db, 'salary_slips', op.newSlipId);
          const liveSnap = await getDoc(targetRef);
          if (liveSnap.exists()) {
            const liveData = liveSnap.data() as Partial<SalarySlip>;
            if (
              typeof liveData.uploadedAt === 'string' &&
              liveData.uploadedAt.length > 0 &&
              liveData.uploadedAt.length <= 40
            ) {
              payload = { ...payload, uploadedAt: liveData.uploadedAt };
            }
          }
          const singleWb = writeBatch(db);
          singleWb.set(targetRef, payload);
          if (op.oldSlip.slipId !== op.newSlipId) {
            singleWb.delete(doc(db, 'salary_slips', op.oldSlip.slipId));
          }
          await singleWb.commit();
          movedCount += 1;
          if (op.oldSlip.slipId !== op.newSlipId) {
            deletedOldCount += 1;
          }
        } catch (error) {
          handleFirestoreError(error, OperationType.WRITE, `salary_slips/${op.newSlipId}`);
          throw error;
        }
      }
    }
  }

  const sourceMonths = Array.from(new Set(movable.map((s) => s.monthKey))).sort();
  try {
    await writeSalaryAuditLog({
      action: 'MOVE_SALARY_SLIPS_MONTH',
      targetType: 'salary_slips',
      targetId: `${sourceMonths.join('_')}__TO__${cleanTargetMonth}`,
      summary: `Moved ${movedCount} salary slip(s) from [${sourceMonths.join(', ')}] to ${cleanTargetMonth} and removed ${deletedOldCount} old slip(s).`,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, 'audit_logs');
  }

  return { movedCount, deletedOldCount };
}

export interface OwnerSalarySlipEditInput {
  totalDays: number;
  presentDays: number;
  paidDays: number;
  lopDays: number;
  weeklyOffDays: number;
  paidLeaveDays: number;
  overtimeDays: number;
  overtimeHours: number;
  basicPaise: number;
  dearnessAllowancePaise: number;
  hraPaise: number;
  attendanceAllowancePaise: number;
  washingAllowancePaise: number;
  conveyancePaise: number;
  medicalAllowancePaise: number;
  leaveTravelAllowancePaise: number;
  communicationExpensesPaise: number;
  healthClubAllowancePaise: number;
  adhocAllowancePaise: number;
  travelingAllowancePaise: number;
  salesCommissionPaise: number;
  specialAllowancePaise: number;
  overtimePaise: number;
  incentivePaise: number;
  arrearsPaise: number;
  otherEarningsPaise: number;
  pfPaise: number;
  esicPaise: number;
  ptPaise: number;
  lwfPaise: number;
  advanceRecoveryPaise: number;
  tdsPaise: number;
  penaltyPaise: number;
  insurancePaise: number;
  otherDeductionPaise: number;
  paymentMode: SalarySlip['paymentMode'];
  paymentReference: string;
  paymentDate: string;
  remarks: string;
}

/**
 * Main Owner ONLY: Directly edits and updates a published SalarySlip with exact integer paise
 * recalculation (matching Firestore rules arithmetic) and records an immutable audit log.
 */
export async function updatePublishedSalarySlipByOwner(
  slip: SalarySlip,
  patch: OwnerSalarySlipEditInput,
): Promise<SalarySlip> {
  const actor = requireActor();
  const now = new Date().toISOString();

  // Pre-check Payroll Lock so Main Owner gets a clear message instead of a raw Firestore permission error
  try {
    const lockSnap = await getDoc(doc(db, 'portal_settings', 'payroll_locks'));
    if (lockSnap.exists()) {
      const lockData = lockSnap.data() as { lockedMonths?: unknown };
      if (
        Array.isArray(lockData.lockedMonths) &&
        lockData.lockedMonths.includes(slip.monthKey)
      ) {
        throw new Error(
          `Month ${slip.monthKey} is Payroll-Locked. Unlock ${slip.monthKey} in Payroll Governance before editing salary slips.`,
        );
      }
    }
  } catch (lockErr) {
    if (lockErr instanceof Error && lockErr.message.includes('Payroll-Locked')) {
      throw lockErr;
    }
    // Non-blocking if settings read transiently fails
  }

  // Re-read live Firestore document so immutable fields (slipId, monthKey, employeeId, uploadedAt) match 100%
  const slipRef = doc(db, 'salary_slips', slip.slipId);
  let liveBase: Partial<SalarySlip> = slip;
  try {
    const liveSnap = await getDoc(slipRef);
    if (liveSnap.exists()) {
      liveBase = liveSnap.data() as Partial<SalarySlip>;
    }
  } catch {
    // Fallback to in-memory slip
  }

  const immutableSlipId = toBoundedString(liveBase.slipId, 128) || slip.slipId;
  const immutableMonthKey = toBoundedString(liveBase.monthKey, 7) || slip.monthKey;
  const immutableEmployeeId = toBoundedString(liveBase.employeeId, 128) || slip.employeeId;
  const immutableUploadedAt =
    toBoundedString(liveBase.uploadedAt, 40) ||
    toBoundedString(slip.uploadedAt, 40) ||
    now;

  const updated: SalarySlip = buildSanitizedSalarySlipForRules(liveBase, {
    slipId: immutableSlipId,
    monthKey: immutableMonthKey,
    employeeId: immutableEmployeeId,
    totalDays: toSafeAttendanceNumber(patch.totalDays, 31),
    presentDays: toSafeAttendanceNumber(patch.presentDays, 31),
    paidDays: toSafeAttendanceNumber(patch.paidDays, 31),
    lopDays: toSafeAttendanceNumber(patch.lopDays, 31),
    weeklyOffDays: toSafeAttendanceNumber(patch.weeklyOffDays, 31),
    paidLeaveDays: toSafeAttendanceNumber(patch.paidLeaveDays, 31),
    overtimeDays: toSafeAttendanceNumber(patch.overtimeDays, 366),
    overtimeHours: toSafeAttendanceNumber(patch.overtimeHours, 500),
    basicPaise: toSafeNonNegInt(patch.basicPaise),
    dearnessAllowancePaise: toSafeNonNegInt(patch.dearnessAllowancePaise),
    hraPaise: toSafeNonNegInt(patch.hraPaise),
    attendanceAllowancePaise: toSafeNonNegInt(patch.attendanceAllowancePaise),
    washingAllowancePaise: toSafeNonNegInt(patch.washingAllowancePaise),
    conveyancePaise: toSafeNonNegInt(patch.conveyancePaise),
    medicalAllowancePaise: toSafeNonNegInt(patch.medicalAllowancePaise),
    leaveTravelAllowancePaise: toSafeNonNegInt(patch.leaveTravelAllowancePaise),
    communicationExpensesPaise: toSafeNonNegInt(patch.communicationExpensesPaise),
    healthClubAllowancePaise: toSafeNonNegInt(patch.healthClubAllowancePaise),
    adhocAllowancePaise: toSafeNonNegInt(patch.adhocAllowancePaise),
    travelingAllowancePaise: toSafeNonNegInt(patch.travelingAllowancePaise),
    salesCommissionPaise: toSafeNonNegInt(patch.salesCommissionPaise),
    specialAllowancePaise: toSafeNonNegInt(patch.specialAllowancePaise),
    overtimePaise: toSafeNonNegInt(patch.overtimePaise),
    incentivePaise: toSafeNonNegInt(patch.incentivePaise),
    arrearsPaise: toSafeNonNegInt(patch.arrearsPaise),
    otherEarningsPaise: toSafeNonNegInt(patch.otherEarningsPaise),
    pfPaise: toSafeNonNegInt(patch.pfPaise),
    esicPaise: toSafeNonNegInt(patch.esicPaise),
    ptPaise: toSafeNonNegInt(patch.ptPaise),
    lwfPaise: toSafeNonNegInt(patch.lwfPaise),
    advanceRecoveryPaise: toSafeNonNegInt(patch.advanceRecoveryPaise),
    tdsPaise: toSafeNonNegInt(patch.tdsPaise),
    penaltyPaise: toSafeNonNegInt(patch.penaltyPaise),
    insurancePaise: toSafeNonNegInt(patch.insurancePaise),
    otherDeductionPaise: toSafeNonNegInt(patch.otherDeductionPaise),
    paymentMode: normalizeSalaryPaymentMode(String(patch.paymentMode || '')),
    paymentReference: toBoundedString(patch.paymentReference, 120),
    paymentDate: toBoundedString(patch.paymentDate, 30),
    remarks: toBoundedString(patch.remarks, 240),
    uploadedByEmail: actor.email,
    uploadedAt: immutableUploadedAt,
    updatedAt: now,
  });

  const preflightErr = validateSalarySlipDocForRules(updated);
  if (preflightErr) {
    throw new Error(preflightErr);
  }

  try {
    await setDoc(slipRef, updated);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `salary_slips/${updated.slipId}`);
    throw error;
  }

  try {
    await writeSalaryAuditLog({
      action: 'SALARY_SLIP_OWNER_EDITED',
      targetType: 'salary_slips',
      targetId: updated.slipId,
      summary: `${actor.email} directly updated salary slip for ${updated.employeeName} (${updated.employeeId}, ${updated.monthKey}): Net ₹${(updated.netPayablePaise / 100).toFixed(2)}.`,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, 'audit_logs');
  }

  return updated;
}

export interface RemoveCommissionSkippedSlip {
  slipId: string;
  employeeId: string;
  employeeName: string;
  monthKey: string;
  commissionPaise: number;
  reason: string;
}

export interface RemoveCommissionBatchResult {
  updatedCount: number;
  totalCommissionRemovedPaise: number;
  incentivesPublishedCount: number;
  supersededPreviousIncentivesCount: number;
  skipped: RemoveCommissionSkippedSlip[];
}

export interface CommissionToIncentiveItem {
  employeeId: string;
  authUid: string;
  employeeName: string;
  branchId: string;
  branchName: string;
  monthKey: string;
  commissionPaise: number;
}

export interface PublishCommissionIncentivesResult {
  publishedCount: number;
  supersededCount: number;
  totalIncentivePaise: number;
}

function getMonthDateBounds(monthKey: string): { periodStart: string; periodEnd: string } {
  const m = monthKey.match(/^(\d{4})-(\d{2})$/);
  if (!m) {
    return { periodStart: '2026-01-01', periodEnd: '2026-01-31' };
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const lastDay = new Date(year, month, 0).getDate();
  return {
    periodStart: `${m[1]}-${m[2]}-01`,
    periodEnd: `${m[1]}-${m[2]}-${String(lastDay).padStart(2, '0')}`,
  };
}

/**
 * Pure helper: constructs rule-valid `PublishedIncentive` (`importType: 'MONTHLY'`) and
 * `MonthlySummary` (`sourceType: 'MONTHLY_RECORD'`) documents from an employee's Commission amount.
 */
export function buildCommissionIncentiveDocs(params: {
  item: CommissionToIncentiveItem;
  batchId: string;
  actorEmail: string;
  nowIso: string;
  employeeVisible: boolean;
  existingRecord?: PublishedIncentive | null;
}): { incentiveDoc: PublishedIncentive; summaryDoc: MonthlySummary } {
  const { item, batchId, actorEmail, nowIso, employeeVisible, existingRecord } = params;
  const cleanEmpId = toBoundedString(item.employeeId, 128).replace(/[^a-zA-Z0-9_-]/g, '_');
  const cleanBranchId = toBoundedString(item.branchId, 128).replace(/[^a-zA-Z0-9_-]/g, '_') || 'HO';
  const amountPaise = toSafeNonNegInt(item.commissionPaise);
  const { periodStart, periodEnd } = getMonthDateBounds(item.monthKey);
  const baseRecordId = `MONTHLY_${item.monthKey}__${cleanEmpId}__COMM`.slice(0, 128);

  // If the base recordId was previously SUPERSEDED, allocate a fresh recordId so create rule runs cleanly
  const isReusablePublished =
    existingRecord &&
    existingRecord.recordId === baseRecordId &&
    existingRecord.status === 'PUBLISHED' &&
    existingRecord.businessDate === periodEnd &&
    existingRecord.employeeId === cleanEmpId;

  const recordId =
    existingRecord && existingRecord.recordId === baseRecordId && !isReusablePublished
      ? `${baseRecordId}_${Date.now().toString(36).slice(-4)}`.slice(0, 128)
      : baseRecordId;
  const nextVersion = isReusablePublished ? (existingRecord.version || 1) + 1 : 1;

  const incentiveDoc: PublishedIncentive = {
    recordId,
    importType: 'MONTHLY',
    periodStart,
    periodEnd,
    businessDate: periodEnd,
    monthKey: item.monthKey,
    employeeId: cleanEmpId,
    authUid: toBoundedString(item.authUid, 128),
    employeeName: toBoundedString(item.employeeName, 120) || cleanEmpId,
    branchId: cleanBranchId,
    branchName: toBoundedString(item.branchName, 120) || cleanBranchId,
    component1Label: 'Sales Commission',
    component2Label: 'Bonus / Other',
    component3Label: 'Adjustments',
    component1Paise: amountPaise,
    component2Paise: 0,
    component3Paise: 0,
    totalPaise: amountPaise,
    status: 'PUBLISHED',
    version: nextVersion,
    batchId: toBoundedString(batchId, 64),
    employeeVisible: Boolean(employeeVisible),
    publishedAt: toBoundedString(nowIso, 40),
    publishedByEmail: toBoundedString(actorEmail, 180),
  };

  const summaryDoc: MonthlySummary = {
    summaryId: `${cleanEmpId}_${item.monthKey}`.slice(0, 128),
    employeeId: cleanEmpId,
    authUid: toBoundedString(item.authUid, 128),
    employeeName: toBoundedString(item.employeeName, 120) || cleanEmpId,
    branchId: cleanBranchId,
    branchName: toBoundedString(item.branchName, 120) || cleanBranchId,
    monthKey: item.monthKey,
    sourceType: 'MONTHLY_RECORD',
    component1TotalPaise: amountPaise,
    component2TotalPaise: 0,
    component3TotalPaise: 0,
    grandTotalPaise: amountPaise,
    publishedDaysCount: 1,
    employeeVisible: Boolean(employeeVisible),
    updatedAt: toBoundedString(nowIso, 40),
  };

  return { incentiveDoc, summaryDoc };
}

/**
 * Super Admin ONLY: Publishes Salary Sheet Commission amounts as Monthly Incentive records
 * (`published_incentives` + `monthly_summaries`) so employees see Commission separately as Incentive
 * rather than inside Salary. Automatically supersedes any prior PUBLISHED records for those same
 * employees in the same month to guarantee zero double-counting.
 */
export async function publishCommissionAsMonthlyIncentivesBatch(params: {
  items: CommissionToIncentiveItem[];
  visibilitySettings?: PortalVisibilitySettings | null;
  scopeLabel?: string;
}): Promise<PublishCommissionIncentivesResult> {
  // Deduplicate by (cleanEmpId, monthKey) so no employee/month is ever written or superseded twice
  const dedupedMap = new Map<string, CommissionToIncentiveItem>();
  for (const rawItem of params.items) {
    const commissionPaise = toSafeNonNegInt(rawItem.commissionPaise);
    if (commissionPaise <= 0) continue;
    const cleanEmpId = toBoundedString(rawItem.employeeId, 128).replace(/[^a-zA-Z0-9_-]/g, '_');
    const monthKey = toBoundedString(rawItem.monthKey, 7);
    if (!cleanEmpId || !VALID_MONTH_KEY_RE.test(monthKey)) continue;
    const key = `${cleanEmpId.toUpperCase()}__${monthKey}`;
    const existing = dedupedMap.get(key);
    if (existing) {
      dedupedMap.set(key, {
        ...existing,
        commissionPaise: existing.commissionPaise + commissionPaise,
      });
    } else {
      dedupedMap.set(key, {
        ...rawItem,
        employeeId: cleanEmpId,
        monthKey,
        commissionPaise,
      });
    }
  }

  const eligible = Array.from(dedupedMap.values());
  if (eligible.length === 0) {
    return { publishedCount: 0, supersededCount: 0, totalIncentivePaise: 0 };
  }

  const actor = requireActor();
  const now = new Date().toISOString();
  const months = Array.from(new Set(eligible.map((it) => it.monthKey))).sort();
  const batchId = `COMM_INC_${months[0] || 'MONTH'}_${Date.now()}`
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 64);

  // Pre-check Payroll Lock for affected months
  try {
    const lockSnap = await getDoc(doc(db, 'portal_settings', 'payroll_locks'));
    if (lockSnap.exists()) {
      const lockData = lockSnap.data() as { lockedMonths?: unknown };
      if (Array.isArray(lockData.lockedMonths)) {
        const lockedHit = months.find((m) => (lockData.lockedMonths as unknown[]).includes(m));
        if (lockedHit) {
          throw new Error(
            `Month ${lockedHit} is Payroll-Locked. Unlock ${lockedHit} in Pro Insights & Loans before publishing incentives.`,
          );
        }
      }
    }
  } catch (lockErr) {
    if (lockErr instanceof Error && lockErr.message.includes('Payroll-Locked')) {
      throw lockErr;
    }
  }

  // Load fresh server-side published_incentives for affected months to supersede prior entries accurately
  const existingByEmpMonth = new Map<string, Array<{ docId: string; rec: PublishedIncentive }>>();
  const existingByRecordId = new Map<string, PublishedIncentive>();
  for (const monthKey of months) {
    try {
      const q = query(collection(db, 'published_incentives'), where('monthKey', '==', monthKey));
      let snap;
      try {
        snap = await getDocsFromServer(q);
      } catch {
        snap = await getDocs(q);
      }
      for (const d of snap.docs) {
        const rec = d.data() as PublishedIncentive;
        const docId = d.id;
        existingByRecordId.set(docId, rec);
        if (rec.recordId && rec.recordId !== docId) {
          existingByRecordId.set(rec.recordId, rec);
        }
        if (rec.status === 'PUBLISHED' && typeof rec.employeeId === 'string') {
          const k = `${rec.employeeId.trim().toUpperCase()}__${rec.monthKey}`;
          const list = existingByEmpMonth.get(k) || [];
          list.push({ docId, rec });
          existingByEmpMonth.set(k, list);
        }
      }
    } catch {
      // Non-fatal: per-op self-healing below still re-reads live docs if any conflict occurs
    }
  }

  type SupersedeOp = {
    kind: 'supersede';
    docId: string;
    supersededByRecordId: string;
  };
  type SetIncentiveOp = {
    kind: 'set_incentive';
    docData: PublishedIncentive;
  };
  type SetSummaryOp = {
    kind: 'set_summary';
    docData: MonthlySummary;
  };
  type WriteOp = SupersedeOp | SetIncentiveOp | SetSummaryOp;

  const ops: WriteOp[] = [];
  const seenSupersedeDocIds = new Set<string>();
  let publishedCount = 0;
  let supersededCount = 0;
  let totalIncentivePaise = 0;

  for (const item of eligible) {
    const cleanEmpId = toBoundedString(item.employeeId, 128).replace(/[^a-zA-Z0-9_-]/g, '_');
    const baseRecordId = `MONTHLY_${item.monthKey}__${cleanEmpId}__COMM`.slice(0, 128);
    const existingSameId = existingByRecordId.get(baseRecordId) || null;
    const empVisible = isMonthVisibleToEmployees(item.monthKey, params.visibilitySettings);

    const { incentiveDoc, summaryDoc } = buildCommissionIncentiveDocs({
      item,
      batchId,
      actorEmail: actor.email,
      nowIso: now,
      employeeVisible: empVisible,
      existingRecord: existingSameId,
    });

    // Supersede any OTHER active PUBLISHED records for this employee in this month
    const priorKey = `${cleanEmpId.toUpperCase()}__${item.monthKey}`;
    const priorList = existingByEmpMonth.get(priorKey) || [];
    for (const prior of priorList) {
      if (prior.docId !== incentiveDoc.recordId && !seenSupersedeDocIds.has(prior.docId)) {
        seenSupersedeDocIds.add(prior.docId);
        ops.push({
          kind: 'supersede',
          docId: prior.docId,
          supersededByRecordId: incentiveDoc.recordId,
        });
        supersededCount += 1;
      }
    }

    ops.push({ kind: 'set_incentive', docData: incentiveDoc });
    ops.push({ kind: 'set_summary', docData: summaryDoc });
    publishedCount += 1;
    totalIncentivePaise += incentiveDoc.totalPaise;
  }

  // Self-healing fallback for a single op when a mini-batch fails (e.g., 20-lookup rule cap, stale doc state, or immutable mismatch)
  const commitSingleOpWithSelfHeal = async (op: WriteOp): Promise<void> => {
    if (op.kind === 'supersede') {
      const ref = doc(db, 'published_incentives', op.docId);
      try {
        let liveSnap;
        try {
          liveSnap = await getDocFromServer(ref);
        } catch {
          liveSnap = await getDoc(ref);
        }
        if (!liveSnap.exists()) return;
        const liveData = liveSnap.data() as Partial<PublishedIncentive>;
        if (liveData.status !== 'PUBLISHED') {
          // Already SUPERSEDED on server — skip cleanly without triggering rules denial
          return;
        }
        await updateDoc(ref, {
          status: 'SUPERSEDED',
          supersededByBatchId: batchId,
          supersededByRecordId: op.supersededByRecordId,
          supersededAt: now,
          supersededReason: 'Replaced by Salary Sheet Commission shown as Incentive',
        });
      } catch (err) {
        const detail = `Failed to supersede prior incentive record ${op.docId}: ${err instanceof Error ? err.message : String(err)}`;
        console.error(detail, err);
        handleFirestoreError(new Error(detail), OperationType.UPDATE, `published_incentives/${op.docId}`);
      }
      return;
    }

    if (op.kind === 'set_incentive') {
      let payload = op.docData;
      const ref = doc(db, 'published_incentives', payload.recordId);
      try {
        let liveSnap;
        try {
          liveSnap = await getDocFromServer(ref);
        } catch {
          liveSnap = await getDoc(ref);
        }
        if (liveSnap.exists()) {
          const live = liveSnap.data() as Partial<PublishedIncentive>;
          const canUpdateInPlace =
            live.status === 'PUBLISHED' &&
            live.recordId === payload.recordId &&
            live.businessDate === payload.businessDate &&
            live.employeeId === payload.employeeId &&
            (!live.importType || live.importType === payload.importType) &&
            (!live.periodStart || live.periodStart === payload.periodStart) &&
            (!live.periodEnd || live.periodEnd === payload.periodEnd);

          if (canUpdateInPlace) {
            payload = {
              ...payload,
              version: Math.max(Number(live.version || 1) + 1, payload.version),
            };
            await setDoc(ref, payload);
            return;
          }

          // Existing doc is SUPERSEDED or has different immutable metadata — mint a fresh unique recordId
          const suffix = `${Date.now().toString(36).slice(-5)}${Math.floor(Math.random() * 90 + 10)}`;
          const freshRecordId = `${payload.recordId.slice(0, 118)}_${suffix}`.slice(0, 128);
          payload = {
            ...payload,
            recordId: freshRecordId,
            version: 1,
          };
          await setDoc(doc(db, 'published_incentives', freshRecordId), payload);
          return;
        }
        await setDoc(ref, payload);
      } catch (err) {
        const detail = `Failed to publish commission incentive for ${payload.employeeName} (Emp ID: ${payload.employeeId}, Branch: ${payload.branchId}, Month: ${payload.monthKey}, Record: ${payload.recordId}, TotalPaise: ${payload.totalPaise}): ${err instanceof Error ? err.message : String(err)}`;
        console.error(detail, err, payload);
        handleFirestoreError(new Error(detail), OperationType.WRITE, `published_incentives/${payload.recordId}`);
      }
      return;
    }

    // set_summary
    let summaryPayload = op.docData;
    const ref = doc(db, 'monthly_summaries', summaryPayload.summaryId);
    try {
      let liveSnap;
      try {
        liveSnap = await getDocFromServer(ref);
      } catch {
        liveSnap = await getDoc(ref);
      }
      if (liveSnap.exists()) {
        const live = liveSnap.data() as Partial<MonthlySummary>;
        summaryPayload = {
          ...summaryPayload,
          summaryId: (typeof live.summaryId === 'string' && live.summaryId) || summaryPayload.summaryId,
          employeeId: (typeof live.employeeId === 'string' && live.employeeId) || summaryPayload.employeeId,
          monthKey: (typeof live.monthKey === 'string' && live.monthKey) || summaryPayload.monthKey,
        };
      }
      await setDoc(ref, summaryPayload);
    } catch (err) {
      const detail = `Failed to update monthly incentive summary for ${summaryPayload.employeeName} (Summary ID: ${summaryPayload.summaryId}, Emp ID: ${summaryPayload.employeeId}, Branch: ${summaryPayload.branchId}, Month: ${summaryPayload.monthKey}): ${err instanceof Error ? err.message : String(err)}`;
      console.error(detail, err, summaryPayload);
      handleFirestoreError(new Error(detail), OperationType.WRITE, `monthly_summaries/${summaryPayload.summaryId}`);
    }
  };

  // Commit in safe 8-op mini-batches (strictly under Firestore's 20-lookup writeBatch security-rule cap
  // when isMonthPayrollLocked runs exists() + get() per doc), running up to 4 mini-batches concurrently
  // with automatic per-doc self-healing fallback if any mini-batch rejects.
  const MINI_BATCH_SIZE = 8;
  const CONCURRENT_BATCHES = 4;
  const chunks: WriteOp[][] = [];
  for (let i = 0; i < ops.length; i += MINI_BATCH_SIZE) {
    chunks.push(ops.slice(i, i + MINI_BATCH_SIZE));
  }

  for (let c = 0; c < chunks.length; c += CONCURRENT_BATCHES) {
    const wave = chunks.slice(c, c + CONCURRENT_BATCHES);
    await Promise.all(
      wave.map(async (chunk) => {
        const wb = writeBatch(db);
        for (const op of chunk) {
          if (op.kind === 'supersede') {
            wb.update(doc(db, 'published_incentives', op.docId), {
              status: 'SUPERSEDED',
              supersededByBatchId: batchId,
              supersededByRecordId: op.supersededByRecordId,
              supersededAt: now,
              supersededReason: 'Replaced by Salary Sheet Commission shown as Incentive',
            });
          } else if (op.kind === 'set_incentive') {
            wb.set(doc(db, 'published_incentives', op.docData.recordId), op.docData);
          } else {
            wb.set(doc(db, 'monthly_summaries', op.docData.summaryId), op.docData);
          }
        }
        try {
          await wb.commit();
        } catch {
          for (const op of chunk) {
            await commitSingleOpWithSelfHeal(op);
          }
        }
      }),
    );
  }

  invalidateFirestoreCacheKeys('published_incentives', 'monthly_summaries');

  try {
    await writeSalaryAuditLog({
      action: 'COMMISSION_PUBLISHED_AS_INCENTIVE',
      targetType: 'published_incentives',
      targetId: batchId,
      summary: `${actor.email} published Salary Sheet Commission (₹${(totalIncentivePaise / 100).toFixed(2)}) as Monthly Incentive for ${publishedCount} employee(s) (${params.scopeLabel || months.join(', ')})${supersededCount > 0 ? `; superseded ${supersededCount} prior record(s)` : ''}.`,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, 'audit_logs');
  }

  return {
    publishedCount,
    supersededCount,
    totalIncentivePaise,
  };
}

/**
 * Pure helper: prepares a rule-valid SalarySlip with `salesCommissionPaise = 0`
 * so both `grossEarningsPaise` and `netPayablePaise` decrease by the exact commission amount.
 * Returns `{ slip, error }` so callers can safely skip any edge-case slip whose net pay would become negative.
 */
export function prepareCommissionRemovedSlip(
  slip: SalarySlip,
  actorEmail: string,
  nowIso: string,
): { slip: SalarySlip | null; commissionRemovedPaise: number; error: string | null } {
  const commissionPaise = toSafeNonNegInt(slip.salesCommissionPaise);
  if (commissionPaise <= 0) {
    return { slip: null, commissionRemovedPaise: 0, error: null };
  }

  const immutableSlipId = toBoundedString(slip.slipId, 128) || slip.slipId;
  const immutableMonthKey = toBoundedString(slip.monthKey, 7) || slip.monthKey;
  const immutableEmployeeId = toBoundedString(slip.employeeId, 128) || slip.employeeId;
  const immutableUploadedAt = toBoundedString(slip.uploadedAt, 40) || nowIso;

  const updated = buildSanitizedSalarySlipForRules(slip, {
    slipId: immutableSlipId,
    monthKey: immutableMonthKey,
    employeeId: immutableEmployeeId,
    salesCommissionPaise: 0,
    uploadedByEmail: actorEmail,
    uploadedAt: immutableUploadedAt,
    updatedAt: nowIso,
  });

  if (updated.grossEarningsPaise <= 0) {
    return {
      slip: null,
      commissionRemovedPaise: 0,
      error: 'Gross earnings would become ₹0 after removing commission.',
    };
  }
  if (updated.netPayablePaise < 0) {
    return {
      slip: null,
      commissionRemovedPaise: 0,
      error: 'Deductions exceed remaining Gross Salary after removing commission.',
    };
  }

  const preflightErr = validateSalarySlipDocForRules(updated);
  if (preflightErr) {
    return { slip: null, commissionRemovedPaise: 0, error: preflightErr };
  }

  return { slip: updated, commissionRemovedPaise: commissionPaise, error: null };
}

/**
 * Super Admin ONLY: Bulk-removes `salesCommissionPaise` (sets to ₹0) from all eligible
 * filtered salary slips so Gross Earnings & Net Payable Salary drop by the exact commission amount.
 * When `moveToIncentives` is true, also publishes those exact Commission amounts as Monthly Incentive
 * records (`published_incentives` + `monthly_summaries`) with zero double-counting.
 */
export async function removeCommissionFromSalarySlipsBatch(params: {
  slips: SalarySlip[];
  scopeLabel?: string;
  moveToIncentives?: boolean;
  visibilitySettings?: PortalVisibilitySettings | null;
}): Promise<RemoveCommissionBatchResult> {
  const { slips, scopeLabel, moveToIncentives = false, visibilitySettings } = params;
  const eligible = slips.filter((s) => toSafeNonNegInt(s.salesCommissionPaise) > 0);
  if (eligible.length === 0) {
    return {
      updatedCount: 0,
      totalCommissionRemovedPaise: 0,
      incentivesPublishedCount: 0,
      supersededPreviousIncentivesCount: 0,
      skipped: [],
    };
  }

  const actor = requireActor();
  const now = new Date().toISOString();

  // Pre-check Payroll Lock for all affected months
  const months = Array.from(new Set(eligible.map((s) => s.monthKey))).sort();
  try {
    const lockSnap = await getDoc(doc(db, 'portal_settings', 'payroll_locks'));
    if (lockSnap.exists()) {
      const lockData = lockSnap.data() as { lockedMonths?: unknown };
      if (Array.isArray(lockData.lockedMonths)) {
        const lockedHit = months.find(
          (m) => lockData.lockedMonths && (lockData.lockedMonths as unknown[]).includes(m),
        );
        if (lockedHit) {
          throw new Error(
            `Month ${lockedHit} is Payroll-Locked. Unlock ${lockedHit} in Pro Insights & Loans before modifying salary slips.`,
          );
        }
      }
    }
  } catch (lockErr) {
    if (lockErr instanceof Error && lockErr.message.includes('Payroll-Locked')) {
      throw lockErr;
    }
    // Non-blocking if lock doc transiently unavailable
  }

  const toCommit: Array<{ docData: SalarySlip; removedPaise: number }> = [];
  const skipped: RemoveCommissionSkippedSlip[] = [];

  for (const slip of eligible) {
    const prepared = prepareCommissionRemovedSlip(slip, actor.email, now);
    if (prepared.error || !prepared.slip) {
      skipped.push({
        slipId: slip.slipId,
        employeeId: slip.employeeId,
        employeeName: slip.employeeName,
        monthKey: slip.monthKey,
        commissionPaise: toSafeNonNegInt(slip.salesCommissionPaise),
        reason: prepared.error || 'Skipped due to validation constraint.',
      });
      continue;
    }
    toCommit.push({
      docData: prepared.slip,
      removedPaise: prepared.commissionRemovedPaise,
    });
  }

  let incentivesPublishedCount = 0;
  let supersededPreviousIncentivesCount = 0;

  // Publish Commission as Monthly Incentive FIRST (before zeroing salary_slips) so a transient failure
  // never strips commission amounts from salary slips without saving them as incentives.
  if (moveToIncentives && toCommit.length > 0) {
    const incRes = await publishCommissionAsMonthlyIncentivesBatch({
      items: toCommit.map((item) => ({
        employeeId: item.docData.employeeId,
        authUid: item.docData.authUid || '',
        employeeName: item.docData.employeeName,
        branchId: item.docData.branchId,
        branchName: item.docData.branchName,
        monthKey: item.docData.monthKey,
        commissionPaise: item.removedPaise,
      })),
      visibilitySettings,
      scopeLabel,
    });
    incentivesPublishedCount = incRes.publishedCount;
    supersededPreviousIncentivesCount = incRes.supersededCount;
  }

  let updatedCount = 0;
  let totalCommissionRemovedPaise = 0;

  // Commit salary_slips in safe 8-doc mini-batches (under 20-lookup rule cap) with per-slip self-healing fallback
  const SLIP_MINI_BATCH = 8;
  for (let i = 0; i < toCommit.length; i += SLIP_MINI_BATCH) {
    const chunk = toCommit.slice(i, i + SLIP_MINI_BATCH);
    const wb = writeBatch(db);
    for (const item of chunk) {
      wb.set(doc(db, 'salary_slips', item.docData.slipId), item.docData);
    }
    try {
      await wb.commit();
      for (const item of chunk) {
        updatedCount += 1;
        totalCommissionRemovedPaise += item.removedPaise;
      }
    } catch {
      for (const item of chunk) {
        let payload = item.docData;
        const ref = doc(db, 'salary_slips', payload.slipId);
        try {
          let liveSnap;
          try {
            liveSnap = await getDocFromServer(ref);
          } catch {
            liveSnap = await getDoc(ref);
          }
          if (liveSnap.exists()) {
            const liveData = liveSnap.data() as Partial<SalarySlip>;
            if (typeof liveData.uploadedAt === 'string' && liveData.uploadedAt.length > 0 && liveData.uploadedAt.length <= 40) {
              payload = { ...payload, uploadedAt: liveData.uploadedAt };
            }
          }
          await setDoc(ref, payload);
          updatedCount += 1;
          totalCommissionRemovedPaise += item.removedPaise;
        } catch (slipErr) {
          handleFirestoreError(slipErr, OperationType.UPDATE, `salary_slips/${payload.slipId}`);
        }
      }
    }
  }

  if (updatedCount > 0) {
    invalidateFirestoreCacheKeys('salary_slips');
    try {
      await writeSalaryAuditLog({
        action: 'SALARY_SLIPS_COMMISSION_REMOVED',
        targetType: 'salary_slips',
        targetId: months.join('_') || `COMM_REM_${Date.now()}`,
        summary: `${actor.email} deducted Sales Commission (₹${(totalCommissionRemovedPaise / 100).toFixed(2)} total) from ${updatedCount} salary slip(s) (${scopeLabel || months.join(', ')})${skipped.length > 0 ? `; skipped ${skipped.length}` : ''}.`,
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, 'audit_logs');
    }
  }

  return {
    updatedCount,
    totalCommissionRemovedPaise,
    incentivesPublishedCount,
    supersededPreviousIncentivesCount,
    skipped,
  };
}

export interface BulkAddMissingEmployeesResult {
  addedCount: number;
  createdEmployees: Employee[];
  liveExistingMatches: Employee[];
  alreadyInMasterRows: Array<{ rowNumber: number; employeeId: string; fullName: string }>;
  rawRowIdOverrides: Array<{ rowNumber: number; targetEmployeeId: string }>;
  invalidRows: MissingSalaryEmployeeInvalidRow[];
  saleIdConflicts: MissingSalaryEmployeeSaleIdConflict[];
  failedRows: Array<{ employeeId: string; fullName: string; error: string }>;
}

/**
 * Bulk-adds missing employees detected during Salary Register upload cleanly using
 * atomic Firestore WriteBatches (no Firebase Auth rate-limiting or Sale ID abort crashes).
 * Reconciles live Firestore `employees` first so already-created records are never overwritten.
 */
export async function bulkAddMissingEmployeesFromSalaryRows(params: {
  missingRows: ParsedSalaryRow[];
  existingEmployees: Employee[];
  branches: Branch[];
}): Promise<BulkAddMissingEmployeesResult> {
  const { missingRows, existingEmployees, branches } = params;
  const now = new Date().toISOString();

  // Merge client list with live Firestore `employees` so stale UI state never causes createdAt/authUid mismatch
  const mergedByKey = new Map<string, Employee>();
  for (const emp of existingEmployees) {
    const k = (emp.employeeId || '').trim().toUpperCase();
    if (k) mergedByKey.set(k, emp);
  }
  const liveExistingMatches: Employee[] = [];
  try {
    const liveSnap = await getDocs(collection(db, 'employees'));
    for (const d of liveSnap.docs) {
      const liveEmp = d.data() as Employee;
      const k = (liveEmp.employeeId || d.id || '').trim().toUpperCase();
      if (k) {
        mergedByKey.set(k, liveEmp);
      }
    }
  } catch {
    // Graceful fallback to caller-supplied employee list if full collection read is unavailable
  }

  const authoritativeEmployees = Array.from(mergedByKey.values());
  const plan = buildMissingEmployeeRecordsFromSalaryRows({
    missingRows,
    existingEmployees: authoritativeEmployees,
    branches,
    nowIso: now,
  });

  for (const already of plan.alreadyInMasterRows) {
    const found = mergedByKey.get(already.employeeId.trim().toUpperCase());
    if (found) liveExistingMatches.push(found);
  }

  const createdEmployees: Employee[] = [];
  const failedRows: Array<{ employeeId: string; fullName: string; error: string }> = [];

  for (let i = 0; i < plan.newEmployees.length; i += 100) {
    const chunk = plan.newEmployees.slice(i, i + 100);
    try {
      const wb = writeBatch(db);
      for (const emp of chunk) {
        wb.set(doc(db, 'employees', emp.employeeId), emp);
      }
      await wb.commit();
      createdEmployees.push(...chunk);
    } catch {
      // Per-employee self-healing fallback so 1 bad record never blocks the rest and exact error is captured
      for (const emp of chunk) {
        const ref = doc(db, 'employees', emp.employeeId);
        try {
          const snap = await getDoc(ref);
          if (snap.exists()) {
            const liveEmp = snap.data() as Employee;
            liveExistingMatches.push(liveEmp);
          } else {
            await setDoc(ref, emp);
            createdEmployees.push(emp);
          }
        } catch (err) {
          failedRows.push({
            employeeId: emp.employeeId,
            fullName: emp.fullName,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  }

  if (createdEmployees.length > 0) {
    try {
      await writeSalaryAuditLog({
        action: 'BULK_EMPLOYEES_ADDED_FROM_SALARY',
        targetType: 'employees',
        targetId: `BULK_${createdEmployees.length}`,
        summary: `Bulk-added ${createdEmployees.length} missing employee(s) to Employee Master directly from uploaded payroll register${
          plan.saleIdConflicts.length > 0
            ? ` (${plan.saleIdConflicts.length} duplicate Sale ID(s) safely omitted)`
            : ''
        }.`,
      });
    } catch {
      // Non-blocking audit log
    }
  }

  return {
    addedCount: createdEmployees.length,
    createdEmployees,
    liveExistingMatches,
    alreadyInMasterRows: plan.alreadyInMasterRows,
    rawRowIdOverrides: plan.rawRowIdOverrides,
    invalidRows: plan.invalidRows,
    saleIdConflicts: plan.saleIdConflicts,
    failedRows,
  };
}

export interface BulkSyncMatchedEmployeesResult {
  updatedCount: number;
  departmentsSynced: number;
  updatedEmployees: Employee[];
  failedRows: Array<{ employeeId: string; fullName: string; error: string }>;
  leaderboardsRefreshedMonths: number;
}

/**
 * Syncs parsed salary-sheet Master fields (Department, Designation, Gender, Category, DOJ,
 * PAN, UAN, PF, ESIC, Phone, Bank/Account/IFSC, and safe unowned Sale ID) onto existing
 * Employee Master records immediately with Pillar 7 `active_auth_uids` atomicity.
 */
export async function bulkSyncMatchedEmployeesFromSalaryRows(params: {
  validRows: ParsedSalaryRow[];
  allEmployees: Employee[];
  incentives?: PublishedIncentive[];
  visibilitySettings?: PortalVisibilitySettings;
}): Promise<BulkSyncMatchedEmployeesResult> {
  const { validRows, allEmployees, incentives = [], visibilitySettings } = params;
  const now = new Date().toISOString();

  const empById = new Map<string, Employee>();
  const saleIdOwnerMap = new Map<string, string>();
  for (const emp of allEmployees) {
    const k = (emp.employeeId || '').trim().toUpperCase();
    if (!k) continue;
    empById.set(k, emp);
    const sid = (emp.saleId || '').trim().toUpperCase();
    if (sid && !saleIdOwnerMap.has(sid)) {
      saleIdOwnerMap.set(sid, k);
    }
  }

  const syncOps: Array<{
    emp: Employee;
    empPatch: Record<string, unknown>;
    nextDeptId?: DepartmentId | '';
  }> = [];

  for (const row of validRows) {
    if (!row.willSyncMasterFields) continue;
    const emp = empById.get((row.employeeId || '').trim().toUpperCase());
    if (!emp) continue;

    const cleanEmployeeId = emp.employeeId.trim();
    const empPatch: Record<string, unknown> = { updatedAt: now };
    let nextDeptId: DepartmentId | '' | undefined;

    if ((emp.role as string) !== 'EMPLOYEE') {
      empPatch.role = 'EMPLOYEE';
    }
    if (typeof emp.mustChangePassword !== 'boolean') {
      empPatch.mustChangePassword = true;
    }
    if (typeof emp.credentialsProvisioned !== 'boolean') {
      empPatch.credentialsProvisioned = Boolean(emp.authUid);
    }

    if (row.resolvedDepartment && emp.departmentId !== row.resolvedDepartment.id) {
      empPatch.departmentId = row.resolvedDepartment.id;
      empPatch.departmentName = row.resolvedDepartment.name;
      nextDeptId = row.resolvedDepartment.id;
    } else if (
      !row.resolvedDepartment &&
      row.customDepartmentName &&
      (Boolean(emp.departmentId) ||
        (emp.departmentName || '').trim().toLowerCase() !==
          row.customDepartmentName.toLowerCase())
    ) {
      empPatch.departmentId = '';
      empPatch.departmentName = row.customDepartmentName.slice(0, 80);
      nextDeptId = '';
    }

    if (
      row.designation &&
      row.designation.trim() &&
      row.designation !== 'Employee' &&
      row.designation.trim() !== emp.designation
    ) {
      empPatch.designation = row.designation.trim().slice(0, 80);
    } else if (!emp.designation || !emp.designation.trim()) {
      empPatch.designation = 'Sales Executive';
    }

    if (row.gender && row.gender.trim() && row.gender.trim() !== (emp.gender || '')) {
      empPatch.gender = row.gender.trim().slice(0, 20);
    }
    if (row.category && row.category.trim() && row.category.trim() !== (emp.category || '')) {
      empPatch.category = row.category.trim().slice(0, 40);
    }
    if (row.saleId && !emp.saleId) {
      const candidateSaleId = row.saleId.trim().toUpperCase().slice(0, 40);
      const ownerEmpId = saleIdOwnerMap.get(candidateSaleId);
      if (!ownerEmpId || ownerEmpId === cleanEmployeeId.toUpperCase()) {
        empPatch.saleId = candidateSaleId;
        saleIdOwnerMap.set(candidateSaleId, cleanEmployeeId.toUpperCase());
      }
    }
    if (row.dateOfJoining && row.dateOfJoining !== (emp.dateOfJoining || '')) {
      empPatch.dateOfJoining = row.dateOfJoining.slice(0, 20);
    }
    if (row.panNumber && row.panNumber !== (emp.panNumber || '')) {
      empPatch.panNumber = row.panNumber.slice(0, 20);
    }
    if (row.uanNumber && row.uanNumber !== (emp.uanNumber || '')) {
      empPatch.uanNumber = row.uanNumber.slice(0, 24);
    }
    if (row.pfNumber && row.pfNumber !== (emp.pfNumber || '')) {
      empPatch.pfNumber = row.pfNumber.slice(0, 32);
    }
    if (row.esicNumber && row.esicNumber !== (emp.esicNumber || '')) {
      empPatch.esicNumber = row.esicNumber.slice(0, 32);
    }
    if (row.phone && row.phone !== (emp.phone || '')) {
      empPatch.phone = row.phone.slice(0, 24);
    }
    if (row.bankName && row.bankName !== (emp.bankName || '')) {
      empPatch.bankName = row.bankName.slice(0, 80);
    }
    if (row.bankAccountMasked && row.bankAccountMasked !== (emp.bankAccountMasked || '')) {
      empPatch.bankAccountMasked = row.bankAccountMasked.slice(0, 32);
    }
    if (row.bankIfsc && row.bankIfsc !== (emp.bankIfsc || '')) {
      empPatch.bankIfsc = row.bankIfsc.slice(0, 20);
    }

    if (Object.keys(empPatch).length > 1) {
      syncOps.push({ emp, empPatch, nextDeptId });
    }
  }

  const updatedEmpMap = new Map<string, Employee>();
  const failedRows: Array<{ employeeId: string; fullName: string; error: string }> = [];
  let updatedCount = 0;
  let departmentsSynced = 0;

  const appendActiveAuthSync = (
    wb: ReturnType<typeof writeBatch>,
    emp: Employee,
    nextDeptId?: DepartmentId | '',
  ) => {
    const cleanUid = String(emp.authUid || '').trim();
    if (cleanUid && VALID_ID_RE.test(cleanUid)) {
      if (emp.status === 'ACTIVE') {
        const safeDept = sanitizeDepartmentId(nextDeptId ?? emp.departmentId ?? '');
        const activeDoc = buildActiveAuthUidRecord({
          authUid: cleanUid,
          employeeId: emp.employeeId,
          departmentId: safeDept,
          branchId: emp.branchId,
          branchName: emp.branchName,
          isBranchManager: emp.isBranchManager,
          updatedAt: now,
        });
        wb.set(doc(db, 'active_auth_uids', cleanUid), activeDoc);
      } else {
        wb.delete(doc(db, 'active_auth_uids', cleanUid));
      }
    }
  };

  for (let i = 0; i < syncOps.length; i += 120) {
    const chunk = syncOps.slice(i, i + 120);
    try {
      const wb = writeBatch(db);
      for (const item of chunk) {
        wb.update(doc(db, 'employees', item.emp.employeeId), item.empPatch);
        appendActiveAuthSync(wb, item.emp, item.nextDeptId);
      }
      await wb.commit();
      for (const item of chunk) {
        const mergedEmp: Employee = {
          ...item.emp,
          ...(item.empPatch as Partial<Employee>),
        };
        updatedEmpMap.set(item.emp.employeeId.toUpperCase(), mergedEmp);
        updatedCount += 1;
        if (item.nextDeptId !== undefined && item.nextDeptId !== item.emp.departmentId) {
          departmentsSynced += 1;
        }
      }
    } catch {
      for (const item of chunk) {
        try {
          const wb = writeBatch(db);
          wb.update(doc(db, 'employees', item.emp.employeeId), item.empPatch);
          appendActiveAuthSync(wb, item.emp, item.nextDeptId);
          await wb.commit();
          const mergedEmp: Employee = {
            ...item.emp,
            ...(item.empPatch as Partial<Employee>),
          };
          updatedEmpMap.set(item.emp.employeeId.toUpperCase(), mergedEmp);
          updatedCount += 1;
          if (item.nextDeptId !== undefined && item.nextDeptId !== item.emp.departmentId) {
            departmentsSynced += 1;
          }
        } catch (err) {
          failedRows.push({
            employeeId: item.emp.employeeId,
            fullName: item.emp.fullName,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  }

  let leaderboardsRefreshedMonths = 0;
  if (departmentsSynced > 0 && incentives.length > 0) {
    try {
      const refreshedEmployees = allEmployees.map(
        (e) => updatedEmpMap.get(e.employeeId.toUpperCase()) || e,
      );
      const rankRes = await recomputeAndSaveDepartmentRankings({
        employees: refreshedEmployees,
        incentives,
        visibilitySettings,
      });
      leaderboardsRefreshedMonths = rankRes.monthsProcessed;
    } catch {
      // Non-blocking leaderboard refresh
    }
  }

  if (updatedCount > 0) {
    try {
      await writeSalaryAuditLog({
        action: 'BULK_EMPLOYEE_MASTER_SYNCED_FROM_SALARY',
        targetType: 'employees',
        targetId: `SYNC_${updatedCount}`,
        summary: `Auto-updated ${updatedCount} Employee Master profile(s) (${departmentsSynced} department(s) synced) directly from uploaded salary register.`,
      });
    } catch {
      // Non-blocking audit log
    }
  }

  return {
    updatedCount,
    departmentsSynced,
    updatedEmployees: Array.from(updatedEmpMap.values()),
    failedRows,
    leaderboardsRefreshedMonths,
  };
}
