import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  setDoc,
  type Unsubscribe,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  updatePassword,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';
import {
  auth,
  db,
  employeeLoginIdToRotatedAuthEmail,
  extractAuthEmailRotationIndex,
  FIRESTORE_CACHE_TTL_MS,
  getDocsSmartCached,
  getDocsWithCacheFallback,
  getSecondaryProvisioningAuth,
  handleFirestoreError,
  invalidateFirestoreCacheKeys,
  loginIdToAuthEmail,
  MAIN_OWNER_EMAIL,
  MAX_AUTH_ROTATION_SLOTS,
  OperationType,
} from '../lib/firebase';
import { COMPANY_BRAND, DEFAULT_EMPLOYEE_PASSWORD } from '../lib/companyBrand';
import { formatINRFromPaise, formatShortDate, generateRecordId, sanitizeId } from '../lib/format';
import {
  applyPublishedCorrection,
  buildMonthlySummaryDocument,
  detectPeriodOverlapsForEmployee,
  formatImportTypeLabel,
  getDeterministicNotificationId,
  getDeterministicVersionId,
  getIncentiveRecordKey,
  planBranchTransferConsolidation,
  resolveCanonicalBranchName,
} from '../lib/incentiveEngine';
import {
  getDepartmentById,
  isMonthVisibleToEmployees,
  isValidEmployeePhotoDataUrl,
} from '../lib/departmentLeaderboardEngine';
import { buildBirthdayProfileFromEmployee, parseDobToIso } from '../lib/birthdayEngine';
import {
  buildActiveAuthUidRecord,
  buildCleanProvisionedEmployeeDoc,
  sanitizeEmployeeCustomFields,
} from '../lib/employeeRecordHelpers';
import { maskAadhaarNumber } from '../lib/employeeMasterExport';
import { generateNextAvailableLoginId } from '../lib/loginProvisionHelper';
import { maskBankAccountNumber } from '../lib/salarySlipEngine';
import {
  fetchPortalVisibilitySettings,
  recomputeAndSaveDepartmentRankings,
} from './departmentVisibilityService';
import type {
  ActiveAuthUidRecord,
  AuditLog,
  Branch,
  ComponentLabels,
  DepartmentId,
  Employee,
  EmployeeNotification,
  ImportBatch,
  ImportBatchRow,
  ImportType,
  IncentiveVersion,
  MonthlySummary,
  OverlapResolutionMode,
  PublishedIncentive,
} from '../types/incentive';

export const DEFAULT_12_BRANCHES: Array<{ code: string; name: string; city: string; manager: string }> = [
  { code: 'BEED', name: 'BEED', city: 'Beed', manager: '' },
  { code: 'BHOSARI', name: 'BHOSARI', city: 'Pune', manager: '' },
  { code: 'DHARASHIV', name: 'DHARASHIV', city: 'Dharashiv', manager: '' },
  { code: 'INDAPUR', name: 'INDAPUR', city: 'Indapur', manager: '' },
  { code: 'PARANDA', name: 'PARANDA', city: 'Paranda', manager: '' },
  { code: 'PANDHARPUR', name: 'PANDHARPUR', city: 'Pandharpur', manager: '' },
  { code: 'LONAND', name: 'LONAND', city: 'Lonand', manager: '' },
  { code: 'BARAMATI_MIDC', name: 'BARAMATI MIDC', city: 'Baramati', manager: '' },
  { code: 'BARAMATI_MOTIBAGH', name: 'BARAMATI MOTIBAGH', city: 'Baramati', manager: '' },
  { code: 'RASHIN', name: 'RASHIN', city: 'Rashin', manager: '' },
  { code: 'SHRIGONDA', name: 'SHRIGONDA', city: 'Shrigonda', manager: '' },
  { code: 'SUPA', name: 'SUPA', city: 'Supa', manager: '' },
];

export const OFFICIAL_BRANCH_ID_SET = new Set(DEFAULT_12_BRANCHES.map((b) => sanitizeId(b.code)));

const LEGACY_PLACEHOLDER_CODE_RE = /^HOM[-_]?(0[1-9]|1[0-2])$/i;

export function isLegacyOrDuplicateBranch(branch: Branch): boolean {
  const id = sanitizeId(branch.branchId || branch.branchCode);
  if (OFFICIAL_BRANCH_ID_SET.has(id)) return false;
  if (LEGACY_PLACEHOLDER_CODE_RE.test(branch.branchCode) || LEGACY_PLACEHOLDER_CODE_RE.test(branch.branchId)) {
    return true;
  }
  if (branch.branchName.trim().toLowerCase().startsWith('house of muktai')) {
    return true;
  }
  const canonicalId = sanitizeId(resolveCanonicalBranchName(branch.branchName));
  if (OFFICIAL_BRANCH_ID_SET.has(canonicalId) && id !== canonicalId) {
    return true;
  }
  return false;
}

export async function recordAuditLog(params: {
  action: string;
  targetType: string;
  targetId: string;
  summary: string;
  actorRole?: string;
}) {
  const user = auth.currentUser;
  if (!user) return;
  const logId = generateRecordId('LOG');
  const logEntry: AuditLog = {
    logId,
    action: params.action.slice(0, 80),
    actorUid: user.uid,
    actorEmail: (user.email || 'unknown').slice(0, 180),
    actorRole: (params.actorRole || 'SUPER_ADMIN').slice(0, 40),
    targetType: params.targetType.slice(0, 64),
    targetId: params.targetId.slice(0, 128),
    summary: params.summary.slice(0, 400),
    createdAt: new Date().toISOString(),
  };

  try {
    await setDoc(doc(db, 'audit_logs', logId), logEntry);
    const targetLower = params.targetType.toLowerCase();
    const toInvalidate = ['audit_logs'];
    if (targetLower.includes('branch')) toInvalidate.push('branches');
    if (targetLower.includes('employee')) toInvalidate.push('employees', 'birthday_profiles');
    if (
      targetLower.includes('batch') ||
      targetLower.includes('incentive') ||
      targetLower.includes('correction')
    ) {
      toInvalidate.push(
        'import_batches',
        'published_incentives',
        'monthly_summaries',
        'incentive_versions',
      );
    }
    if (targetLower.includes('salary')) toInvalidate.push('salary_slips');
    if (targetLower.includes('payout')) toInvalidate.push('payout_records');
    if (targetLower.includes('adjust')) toInvalidate.push('incentive_adjustments');
    if (targetLower.includes('target')) toInvalidate.push('sales_targets');
    if (targetLower.includes('loan')) toInvalidate.push('employee_loans');
    if (targetLower.includes('query')) toInvalidate.push('employee_queries');
    invalidateFirestoreCacheKeys(...toInvalidate);
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `audit_logs/${logId}`);
  }
}

// --- BRANCH MASTER ---
export async function listBranches(forceServer: boolean = false): Promise<Branch[]> {
  try {
    const snap = await getDocsSmartCached(
      'branches',
      query(collection(db, 'branches'), orderBy('branchCode', 'asc'), limit(100)),
      { ttlMs: FIRESTORE_CACHE_TTL_MS.BRANCHES, forceServer },
    );
    return snap.docs.map((d) => d.data() as Branch);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'branches');
  }
}

export async function saveBranch(input: {
  branchId?: string;
  branchCode: string;
  branchName: string;
  city: string;
  managerName?: string;
  active: boolean;
  existingCreatedAt?: string;
}): Promise<Branch> {
  const now = new Date().toISOString();
  const cleanCode = sanitizeId(input.branchCode).slice(0, 24);
  const branchId = input.branchId || cleanCode;
  const payload: Branch = {
    branchId,
    branchCode: cleanCode,
    branchName: input.branchName.trim().slice(0, 120),
    city: input.city.trim().slice(0, 80),
    active: input.active,
    createdAt: input.existingCreatedAt || now,
    updatedAt: now,
    ...(input.managerName?.trim() ? { managerName: input.managerName.trim().slice(0, 120) } : {}),
  };

  try {
    await setDoc(doc(db, 'branches', branchId), payload);
    await recordAuditLog({
      action: input.existingCreatedAt ? 'BRANCH_UPDATED' : 'BRANCH_CREATED',
      targetType: 'branch',
      targetId: branchId,
      summary: `${input.existingCreatedAt ? 'Updated' : 'Created'} branch ${payload.branchCode} (${payload.branchName})`,
    });
    return payload;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `branches/${branchId}`);
  }
}

export async function deleteBranch(branch: Branch): Promise<void> {
  try {
    const empSnap = await getDocs(
      query(collection(db, 'employees'), where('branchId', '==', branch.branchId)),
    );
    if (!empSnap.empty) {
      throw new Error(
        `Cannot delete branch "${branch.branchName}": ${empSnap.size} employee(s) are still linked to it. Reassign those employees first.`,
      );
    }
    await deleteDoc(doc(db, 'branches', branch.branchId));
    await recordAuditLog({
      action: 'BRANCH_DELETED',
      targetType: 'branch',
      targetId: branch.branchId,
      summary: `Removed unused branch ${branch.branchCode} (${branch.branchName})`,
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Cannot delete branch')) {
      throw error;
    }
    handleFirestoreError(error, OperationType.DELETE, `branches/${branch.branchId}`);
  }
}

/**
 * Main Owner ONLY: Permanently deletes an Employee Master record and atomically cleans up
 * their active_auth_uids gate and birthday_profiles entry, recording an immutable audit log.
 */
export async function deleteEmployeeByOwner(emp: Employee, reason?: string): Promise<void> {
  try {
    const wb = writeBatch(db);
    wb.delete(doc(db, 'employees', emp.employeeId));
    if (emp.authUid && emp.authUid.trim()) {
      wb.delete(doc(db, 'active_auth_uids', emp.authUid.trim()));
    }
    wb.delete(doc(db, 'birthday_profiles', emp.employeeId));
    await wb.commit();
    const cleanReason = (reason || '').trim().slice(0, 200);
    await recordAuditLog({
      action: 'EMPLOYEE_DELETED_BY_OWNER',
      targetType: 'employee',
      targetId: emp.employeeId,
      summary: `Main Owner permanently deleted employee ${emp.fullName} (${emp.employeeId} / ${emp.loginId})${
        cleanReason ? ` · Reason: ${cleanReason}` : ''
      }`,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `employees/${emp.employeeId}`);
  }
}

/**
 * Links the exact 12 official House of Muktai branches by default, safely remaps any alias duplicate
 * references (e.g. BARAMATI_MOTIBAG -> BARAMATI_MOTIBAGH) across employees/incentives/summaries,
 * and removes obsolete placeholder/duplicate branches (preserving any custom user-added branches
 * unless `pruneAllNonOfficialUnreferenced` is true).
 */
export async function syncOfficial12Branches(options?: {
  pruneAllNonOfficialUnreferenced?: boolean;
}): Promise<{
  officialCount: number;
  createdOrUpdated: number;
  removedCount: number;
  remappedEmployees: number;
  remappedRecords: number;
}> {
  const now = new Date().toISOString();
  const pruneExtra = options?.pruneAllNonOfficialUnreferenced === true;

  try {
    const [branchSnap, empSnap, incSnap, sumSnap] = await Promise.all([
      getDocs(collection(db, 'branches')),
      getDocs(collection(db, 'employees')),
      getDocs(collection(db, 'published_incentives')),
      getDocs(collection(db, 'monthly_summaries')),
    ]);

    const existingBranches = new Map<string, Branch>();
    for (const d of branchSnap.docs) {
      existingBranches.set(d.id, d.data() as Branch);
    }

    const officialById = new Map<string, { code: string; name: string; city: string }>();
    for (const b of DEFAULT_12_BRANCHES) {
      officialById.set(sanitizeId(b.code), b);
    }

    type BatchOp =
      | { kind: 'set'; ref: ReturnType<typeof doc>; data: Record<string, unknown> }
      | { kind: 'update'; ref: ReturnType<typeof doc>; data: Record<string, unknown> }
      | { kind: 'delete'; ref: ReturnType<typeof doc> };

    const opUnits: BatchOp[][] = [];
    let createdOrUpdated = 0;

    // 1. Ensure all 12 official branches exist cleanly
    for (const b of DEFAULT_12_BRANCHES) {
      const branchId = sanitizeId(b.code);
      const prev = existingBranches.get(branchId);
      if (!prev) {
        const record: Branch = {
          branchId,
          branchCode: branchId,
          branchName: b.name,
          city: b.city,
          active: true,
          createdAt: now,
          updatedAt: now,
        };
        opUnits.push([
          {
            kind: 'set',
            ref: doc(db, 'branches', branchId),
            data: record as unknown as Record<string, unknown>,
          },
        ]);
        createdOrUpdated += 1;
      } else if (
        prev.branchName !== b.name ||
        prev.branchCode !== branchId ||
        prev.city !== b.city ||
        !prev.active
      ) {
        opUnits.push([
          {
            kind: 'update',
            ref: doc(db, 'branches', branchId),
            data: {
              branchCode: branchId,
              branchName: b.name,
              city: b.city,
              active: true,
              updatedAt: now,
            },
          },
        ]);
        createdOrUpdated += 1;
      }
    }

    // 2. Build alias remap table (e.g. BARAMATI_MOTIBAG -> BARAMATI_MOTIBAGH)
    const remapToOfficial = new Map<string, { branchId: string; branchName: string }>();
    for (const [id, br] of existingBranches.entries()) {
      if (OFFICIAL_BRANCH_ID_SET.has(id)) continue;
      const canonicalName = resolveCanonicalBranchName(br.branchName);
      const canonicalId = sanitizeId(canonicalName);
      const target = officialById.get(canonicalId);
      if (target) {
        remapToOfficial.set(id, { branchId: canonicalId, branchName: target.name });
      }
    }

    // 3. Remap employees pointing to alias duplicates (keep Pillar 7 active_auth_uids synced atomically in one unit)
    const referencedBranchIdsAfterRemap = new Set<string>();
    let remappedEmployees = 0;
    for (const d of empSnap.docs) {
      const emp = d.data() as Employee & { role: string };
      const target = remapToOfficial.get(emp.branchId);
      if (target) {
        const unit: BatchOp[] = [];
        const empUpdate: Record<string, unknown> = {
          branchId: target.branchId,
          branchName: target.branchName,
          updatedAt: now,
        };
        if (emp.role !== 'EMPLOYEE') {
          empUpdate.role = 'EMPLOYEE';
        }
        unit.push({ kind: 'update', ref: d.ref, data: empUpdate });
        if (emp.authUid) {
          if (emp.status === 'ACTIVE') {
            unit.push({
              kind: 'set',
              ref: doc(db, 'active_auth_uids', emp.authUid),
              data: buildActiveAuthUidRecord({
                authUid: emp.authUid,
                employeeId: emp.employeeId,
                departmentId: emp.departmentId,
                branchId: target.branchId,
                branchName: target.branchName,
                isBranchManager: emp.isBranchManager,
                updatedAt: now,
              }) as unknown as Record<string, unknown>,
            });
          } else {
            unit.push({ kind: 'delete', ref: doc(db, 'active_auth_uids', emp.authUid) });
          }
        }
        opUnits.push(unit);
        remappedEmployees += 1;
        referencedBranchIdsAfterRemap.add(target.branchId);
      } else {
        referencedBranchIdsAfterRemap.add(emp.branchId);
      }
    }

    // 4. Remap published incentives (active PUBLISHED only) and monthly summaries for alias duplicates
    let remappedRecords = 0;
    for (const d of incSnap.docs) {
      const rec = d.data() as PublishedIncentive;
      if (rec.status !== 'PUBLISHED') continue;
      const target = remapToOfficial.get(rec.branchId);
      if (target) {
        opUnits.push([
          {
            kind: 'update',
            ref: d.ref,
            data: { branchId: target.branchId, branchName: target.branchName },
          },
        ]);
        remappedRecords += 1;
      }
    }

    for (const d of sumSnap.docs) {
      const sum = d.data() as MonthlySummary;
      const target = remapToOfficial.get(sum.branchId);
      if (target) {
        opUnits.push([
          {
            kind: 'update',
            ref: d.ref,
            data: { branchId: target.branchId, branchName: target.branchName, updatedAt: now },
          },
        ]);
        remappedRecords += 1;
      }
    }

    // 5. Remove obsolete placeholder / duplicate branches (and optionally any unreferenced non-official branches)
    let removedCount = 0;
    for (const [id, br] of existingBranches.entries()) {
      if (OFFICIAL_BRANCH_ID_SET.has(id)) continue;
      const isLegacyDup = isLegacyOrDuplicateBranch(br);
      const isUnreferenced = !referencedBranchIdsAfterRemap.has(id);
      if ((isLegacyDup && isUnreferenced) || (pruneExtra && isUnreferenced)) {
        opUnits.push([{ kind: 'delete', ref: doc(db, 'branches', id) }]);
        removedCount += 1;
      }
    }

    let currentChunk: BatchOp[] = [];
    const flushChunk = async () => {
      if (currentChunk.length === 0) return;
      const wb = writeBatch(db);
      for (const op of currentChunk) {
        if (op.kind === 'set') wb.set(op.ref, op.data);
        else if (op.kind === 'update') wb.update(op.ref, op.data);
        else wb.delete(op.ref);
      }
      await wb.commit();
      currentChunk = [];
    };

    for (const unit of opUnits) {
      if (currentChunk.length + unit.length > 350) {
        await flushChunk();
      }
      currentChunk.push(...unit);
    }
    await flushChunk();

    if (opUnits.length > 0) {
      await recordAuditLog({
        action: 'BRANCHES_OFFICIAL_12_SYNCED',
        targetType: 'branch',
        targetId: 'OFFICIAL_12',
        summary: `Synced 12 official branches (${createdOrUpdated} created/updated, ${removedCount} obsolete/duplicate removed, ${remappedEmployees} employees & ${remappedRecords} records remapped)`,
      });
    }

    return {
      officialCount: DEFAULT_12_BRANCHES.length,
      createdOrUpdated,
      removedCount,
      remappedEmployees,
      remappedRecords,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'branches');
  }
}

export async function initializeDefault12Branches(): Promise<number> {
  const res = await syncOfficial12Branches({ pruneAllNonOfficialUnreferenced: false });
  return res.officialCount;
}

// --- EMPLOYEE MASTER ---
export async function listEmployees(
  optionsOrMaxDocs?: number | { maxDocs?: number; forceServer?: boolean },
): Promise<Employee[]> {
  const maxDocs = typeof optionsOrMaxDocs === 'number' ? optionsOrMaxDocs : (optionsOrMaxDocs?.maxDocs ?? 2500);
  const forceServer = typeof optionsOrMaxDocs === 'object' ? optionsOrMaxDocs?.forceServer === true : false;
  try {
    const snap = await getDocsSmartCached(
      'employees',
      query(collection(db, 'employees'), orderBy('employeeId', 'asc'), limit(maxDocs)),
      { ttlMs: FIRESTORE_CACHE_TTL_MS.EMPLOYEES, forceServer },
    );
    return snap.docs.map((d) => d.data() as Employee);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'employees');
  }
}

export async function provisionEmployeeCredentials(
  loginId: string,
  initialPassword: string = DEFAULT_EMPLOYEE_PASSWORD,
): Promise<{
  uid: string;
  status: 'CREATED' | 'RECOVERED_EXISTING' | 'AUTH_PROVIDER_DISABLED' | 'ALREADY_EXISTS';
  message: string;
}> {
  const authEmail = loginIdToAuthEmail(loginId);
  const secondaryAuth = getSecondaryProvisioningAuth();
  try {
    const cred = await createUserWithEmailAndPassword(secondaryAuth, authEmail, initialPassword);
    const uid = cred.user.uid;
    await signOut(secondaryAuth);
    return {
      uid,
      status: 'CREATED',
      message: `Login credentials provisioned for ${loginId} (default password set; first-login password change required).`,
    };
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code || '';
    if (code === 'auth/operation-not-allowed') {
      return {
        uid: '',
        status: 'AUTH_PROVIDER_DISABLED',
        message:
          'Enable "Email/Password" in Firebase Console -> Authentication -> Sign-in method to activate Employee Login ID + Password sign-in.',
      };
    }
    if (code === 'auth/email-already-in-use') {
      // If an Auth user already exists with the default password, link its UID cleanly
      try {
        const existingCred = await signInWithEmailAndPassword(
          secondaryAuth,
          authEmail,
          initialPassword,
        );
        const uid = existingCred.user.uid;
        await signOut(secondaryAuth);
        return {
          uid,
          status: 'RECOVERED_EXISTING',
          message: `Linked existing Firebase Auth login for ${loginId}.`,
        };
      } catch {
        return {
          uid: '',
          status: 'ALREADY_EXISTS',
          message: `Auth account for ${loginId} already exists in Firebase Authentication (password already customized).`,
        };
      }
    }
    throw err;
  }
}

export interface ProvisionFailureItem {
  employeeId: string;
  loginId: string;
  fullName: string;
  branchName: string;
  errorCode: string;
  reason: string;
}

export interface BulkProvisionResult {
  totalPending: number;
  provisionedCount: number;
  alreadyExistedCount: number;
  failedCount: number;
  rateLimitedCount: number;
  providerDisabled: boolean;
  rateLimited: boolean;
  failedItems: ProvisionFailureItem[];
  message: string;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describeProvisionError(err: unknown): { code: string; reason: string } {
  const code = (err as { code?: string })?.code || '';
  const rawMsg = err instanceof Error ? err.message : String(err);
  if (code === 'auth/too-many-requests' || rawMsg.includes('TOO_MANY_ATTEMPTS') || rawMsg.includes('too-many-requests')) {
    return {
      code: 'auth/too-many-requests',
      reason: 'Firebase Auth signup rate limit reached. Wait 5–10 minutes and click Activate Pending again.',
    };
  }
  if (code === 'auth/invalid-email') {
    return {
      code,
      reason: 'Invalid Login ID format (must contain letters/numbers, min 3 chars).',
    };
  }
  if (code === 'auth/network-request-failed') {
    return {
      code,
      reason: 'Temporary network/connection error. Retry in a moment.',
    };
  }
  if (rawMsg.includes('PERMISSION_DENIED') || rawMsg.includes('Missing or insufficient permissions')) {
    return {
      code: 'firestore/permission-denied',
      reason: 'Firestore validation/permission error on employee record.',
    };
  }
  return {
    code: code || 'unknown-error',
    reason: rawMsg.slice(0, 180) || 'Unknown error while activating login.',
  };
}

async function recoverExistingAuthUidFromFirestore(employeeId: string): Promise<string> {
  const targetId = employeeId.trim();
  if (!targetId) return '';
  const sources = ['active_auth_uids', 'salary_slips', 'published_incentives', 'monthly_summaries'];
  for (const colName of sources) {
    try {
      const snap = await getDocs(
        query(collection(db, colName), where('employeeId', '==', targetId)),
      );
      for (const d of snap.docs) {
        const data = d.data() as { authUid?: string };
        const uid = typeof data.authUid === 'string' ? data.authUid.trim() : '';
        if (uid) return uid;
      }
    } catch {
      // Ignore transient query errors on secondary fallback collections
    }
  }
  return '';
}

async function resolveAndProvisionSingleLogin(params: {
  emp: Employee;
  usedLoginIds: Set<string>;
  now: string;
}): Promise<{
  ok: boolean;
  status: string;
  uid?: string;
  finalLoginId: string;
  reissuedFromLoginId?: string;
  message: string;
}> {
  const { emp, usedLoginIds, now } = params;
  const originalLoginId = sanitizeId(emp.loginId || `HOM${emp.employeeId}`).slice(0, 40);

  let prov: Awaited<ReturnType<typeof provisionEmployeeCredentials>>;
  try {
    prov = await provisionEmployeeCredentials(originalLoginId, DEFAULT_EMPLOYEE_PASSWORD);
  } catch (firstErr: unknown) {
    const desc = describeProvisionError(firstErr);
    if (desc.code === 'auth/too-many-requests') {
      await sleepMs(4000);
      prov = await provisionEmployeeCredentials(originalLoginId, DEFAULT_EMPLOYEE_PASSWORD);
    } else {
      throw firstErr;
    }
  }

  if (prov.status === 'AUTH_PROVIDER_DISABLED') {
    return {
      ok: false,
      status: prov.status,
      finalLoginId: originalLoginId,
      message: prov.message,
    };
  }

  let resolvedUid = prov.uid;
  let finalLoginId = originalLoginId;
  let finalStatus: string = prov.status;
  let reissuedFromLoginId: string | undefined;

  if (prov.status === 'ALREADY_EXISTS') {
    // 1. First check if this employee already has a valid authUid recorded in Firestore
    const recoveredUid = await recoverExistingAuthUidFromFirestore(emp.employeeId);
    if (recoveredUid) {
      resolvedUid = recoveredUid;
      finalStatus = 'RECOVERED_EXISTING';
    } else {
      // 2. Auto-reissue a clean collision-free Login ID (e.g. HOM0065A) so activation never gets stuck
      const triedSet = new Set<string>(usedLoginIds);
      triedSet.add(originalLoginId.toUpperCase());

      for (let attempt = 0; attempt < 5; attempt += 1) {
        const candidateLoginId = generateNextAvailableLoginId(originalLoginId, triedSet);
        triedSet.add(candidateLoginId.toUpperCase());
        const altProv = await provisionEmployeeCredentials(
          candidateLoginId,
          DEFAULT_EMPLOYEE_PASSWORD,
        );
        if (altProv.status === 'AUTH_PROVIDER_DISABLED') {
          return {
            ok: false,
            status: altProv.status,
            finalLoginId: originalLoginId,
            message: altProv.message,
          };
        }
        if ((altProv.status === 'CREATED' || altProv.status === 'RECOVERED_EXISTING') && altProv.uid) {
          resolvedUid = altProv.uid;
          finalLoginId = candidateLoginId;
          finalStatus = 'REISSUED_LOGIN_ID';
          reissuedFromLoginId = originalLoginId;
          usedLoginIds.add(candidateLoginId.toUpperCase());
          break;
        }
        if (altProv.status !== 'ALREADY_EXISTS') {
          return {
            ok: false,
            status: altProv.status,
            finalLoginId: originalLoginId,
            message: altProv.message,
          };
        }
      }
    }
  }

  if (!resolvedUid) {
    return {
      ok: false,
      status: 'ALREADY_EXISTS',
      finalLoginId: originalLoginId,
      message: prov.message,
    };
  }

  const empWithFinalLogin: Employee =
    finalLoginId !== emp.loginId
      ? {
          ...emp,
          loginId: finalLoginId,
          authEmail: loginIdToAuthEmail(finalLoginId),
        }
      : emp;

  const wb = writeBatch(db);
  const updatedEmp = buildCleanProvisionedEmployeeDoc(
    empWithFinalLogin,
    resolvedUid,
    now,
    loginIdToAuthEmail,
  );
  wb.set(doc(db, 'employees', updatedEmp.employeeId), updatedEmp);
  if (updatedEmp.status === 'ACTIVE') {
    const activeEntry = buildActiveAuthUidRecord({
      authUid: resolvedUid,
      employeeId: updatedEmp.employeeId,
      departmentId: updatedEmp.departmentId,
      branchId: updatedEmp.branchId,
      branchName: updatedEmp.branchName,
      isBranchManager: updatedEmp.isBranchManager,
      updatedAt: now,
    });
    wb.set(doc(db, 'active_auth_uids', resolvedUid), activeEntry);
  } else {
    wb.delete(doc(db, 'active_auth_uids', resolvedUid));
  }
  const priorUid = String(emp.authUid || '').trim();
  if (priorUid && priorUid !== resolvedUid && /^[a-zA-Z0-9_-]{1,128}$/.test(priorUid)) {
    wb.delete(doc(db, 'active_auth_uids', priorUid));
  }
  await wb.commit();
  await syncEmployeeAuthUidToExistingRecords(updatedEmp.employeeId, resolvedUid);

  if (reissuedFromLoginId) {
    await recordAuditLog({
      action: 'EMPLOYEE_LOGIN_REISSUED',
      targetType: 'employee_auth',
      targetId: updatedEmp.employeeId,
      summary: `Resolved auth/email-already-in-use for ${updatedEmp.fullName}: updated Login ID from ${reissuedFromLoginId} to ${finalLoginId} with default password ${DEFAULT_EMPLOYEE_PASSWORD}.`,
    });
  }

  return {
    ok: true,
    status: finalStatus,
    uid: resolvedUid,
    finalLoginId,
    reissuedFromLoginId,
    message: reissuedFromLoginId
      ? `Activated ${updatedEmp.fullName} with updated Login ID ${finalLoginId} (previous ${reissuedFromLoginId} was already in use; default password ${DEFAULT_EMPLOYEE_PASSWORD}).`
      : `Activated ${updatedEmp.fullName} (${updatedEmp.loginId}) with default password ${DEFAULT_EMPLOYEE_PASSWORD}.`,
  };
}

export async function provisionSingleEmployeeDefaultLogin(
  emp: Employee,
  allEmployees: Employee[] = [],
): Promise<{ ok: boolean; status: string; message: string; updatedLoginId?: string }> {
  const now = new Date().toISOString();
  const usedLoginIds = new Set<string>(
    allEmployees.map((e) => (e.loginId || '').trim().toUpperCase()).filter(Boolean),
  );
  if (emp.loginId) usedLoginIds.add(emp.loginId.trim().toUpperCase());

  const res = await resolveAndProvisionSingleLogin({
    emp,
    usedLoginIds,
    now,
  });
  return {
    ok: res.ok,
    status: res.status,
    message: res.message,
    updatedLoginId: res.reissuedFromLoginId ? res.finalLoginId : undefined,
  };
}

/**
 * Main Owner ONLY: Set or reset ANY Employee's portal password directly from Employee Master
 * — whether their login is pending, on default password, or already customized/forgotten.
 *
 * Keeps the employee's visible Login ID (e.g. HOM001) completely unchanged:
 *  - Path 1: If already provisioned and still on DEFAULT_EMPLOYEE_PASSWORD, updates password in place.
 *  - Path 2/3: Otherwise creates/activates a clean internal auth credential slot (`__p2..__p8`)
 *    via isolated secondary Firebase Auth (never disturbing Main Owner's session), atomically
 *    swaps `employees/{employeeId}` + `active_auth_uids` in one Firestore batch (instantly
 *    revoking the old password), and migrates all historical employee records to the new authUid.
 *
 * Security: Strictly enforced for verified MAIN_OWNER_EMAIL only; NEVER stores or logs plaintext passwords.
 */
export async function ownerSetEmployeePassword(params: {
  employee: Employee;
  newPassword: string;
  mustChangePassword?: boolean;
}): Promise<{ employee: Employee; rotated: boolean }> {
  const actor = auth.currentUser;
  if (!actor) {
    throw new Error('Super Admin authentication is required to set or reset employee passwords.');
  }
  const actorIsMainOwner = Boolean(
    actor.emailVerified &&
      (actor.email || '').trim().toLowerCase() === MAIN_OWNER_EMAIL.toLowerCase(),
  );

  const cleanPassword = String(params.newPassword || '').trim();
  if (cleanPassword.length < 8) {
    throw new Error('Password must be at least 8 characters long.');
  }
  if (cleanPassword.length > 128) {
    throw new Error('Password must not exceed 128 characters.');
  }

  const emp = params.employee;
  const rawLogin = sanitizeId(emp.loginId || `HOM${emp.employeeId}`).slice(0, 40);
  const safeLoginId =
    rawLogin.length >= 3 ? rawLogin : `HOM${sanitizeId(emp.employeeId)}`.slice(0, 40);
  if (safeLoginId.length < 3) {
    throw new Error(
      'Employee must have a valid Login ID (minimum 3 characters) before setting a password.',
    );
  }

  const secondaryAuth = getSecondaryProvisioningAuth();
  const now = new Date().toISOString();
  const mustChange = Boolean(params.mustChangePassword);
  const currentAuthEmail = (emp.authEmail || loginIdToAuthEmail(safeLoginId))
    .trim()
    .toLowerCase();
  const currentUid = String(emp.authUid || '').trim();
  const hasExistingCredential = Boolean(emp.credentialsProvisioned && currentUid);

  // Path 1: Fast in-place update when employee is already provisioned and still on default password
  if (hasExistingCredential && currentAuthEmail) {
    try {
      const cred = await signInWithEmailAndPassword(
        secondaryAuth,
        currentAuthEmail,
        DEFAULT_EMPLOYEE_PASSWORD,
      );
      try {
        if (cred.user.uid === currentUid) {
          if (cleanPassword !== DEFAULT_EMPLOYEE_PASSWORD) {
            await updatePassword(cred.user, cleanPassword);
          }
          const updatedEmp: Employee = {
            ...buildCleanProvisionedEmployeeDoc(emp, currentUid, now, () => currentAuthEmail),
            mustChangePassword: mustChange,
          };
          const wb = writeBatch(db);
          wb.set(doc(db, 'employees', updatedEmp.employeeId), updatedEmp);
          if (updatedEmp.status === 'ACTIVE') {
            wb.set(
              doc(db, 'active_auth_uids', currentUid),
              buildActiveAuthUidRecord({
                authUid: currentUid,
                employeeId: updatedEmp.employeeId,
                departmentId: updatedEmp.departmentId,
                branchId: updatedEmp.branchId,
                branchName: updatedEmp.branchName,
                isBranchManager: updatedEmp.isBranchManager,
                updatedAt: now,
              }),
            );
          } else {
            wb.delete(doc(db, 'active_auth_uids', currentUid));
          }
          await wb.commit();
          await recordAuditLog({
            action: 'OWNER_SET_EMPLOYEE_PASSWORD',
            targetType: 'employee_auth',
            targetId: updatedEmp.employeeId,
            summary: `Main Owner set a new portal password for ${updatedEmp.fullName} (${updatedEmp.loginId}) in place${mustChange ? ' (change required on next login)' : ''}.`,
          });
          return { employee: updatedEmp, rotated: false };
        }
      } finally {
        await signOut(secondaryAuth).catch(() => undefined);
      }
    } catch {
      // Employee already changed password or auth record differs — proceed to clean slot rotation
      await signOut(secondaryAuth).catch(() => undefined);
    }
  }

  // Path 2/3: Provision first-time credential or atomically rotate internal auth email slot
  const currentSlot = hasExistingCredential
    ? extractAuthEmailRotationIndex(currentAuthEmail, '__p')
    : 0;
  const candidateSlots: number[] = [];
  if (!hasExistingCredential) {
    for (let s = 1; s <= MAX_AUTH_ROTATION_SLOTS; s += 1) {
      candidateSlots.push(s);
    }
  } else {
    for (let s = currentSlot + 1; s <= MAX_AUTH_ROTATION_SLOTS; s += 1) {
      candidateSlots.push(s);
    }
    for (let s = 1; s < currentSlot; s += 1) {
      candidateSlots.push(s);
    }
  }

  let resolvedUid = '';
  let resolvedAuthEmail = '';

  for (const slot of candidateSlots) {
    const candidateEmail = employeeLoginIdToRotatedAuthEmail(safeLoginId, slot);
    if (hasExistingCredential && candidateEmail === currentAuthEmail) continue;

    try {
      const cred = await createUserWithEmailAndPassword(
        secondaryAuth,
        candidateEmail,
        cleanPassword,
      );
      resolvedUid = cred.user.uid;
      resolvedAuthEmail = candidateEmail;
      await signOut(secondaryAuth).catch(() => undefined);
      break;
    } catch (err) {
      const code = (err as { code?: string })?.code || '';
      if (code === 'auth/email-already-in-use') {
        // Attempt reuse only if this slot matches the target password (or default password on first-time activation)
        try {
          const existingCred = await signInWithEmailAndPassword(
            secondaryAuth,
            candidateEmail,
            cleanPassword,
          );
          const existingUid = existingCred.user.uid;
          await signOut(secondaryAuth).catch(() => undefined);
          if (!hasExistingCredential || existingUid !== currentUid) {
            resolvedUid = existingUid;
            resolvedAuthEmail = candidateEmail;
            break;
          }
        } catch {
          await signOut(secondaryAuth).catch(() => undefined);
          if (!hasExistingCredential) {
            try {
              const defCred = await signInWithEmailAndPassword(
                secondaryAuth,
                candidateEmail,
                DEFAULT_EMPLOYEE_PASSWORD,
              );
              try {
                if (cleanPassword !== DEFAULT_EMPLOYEE_PASSWORD) {
                  await updatePassword(defCred.user, cleanPassword);
                }
                resolvedUid = defCred.user.uid;
                resolvedAuthEmail = candidateEmail;
              } finally {
                await signOut(secondaryAuth).catch(() => undefined);
              }
              if (resolvedUid) break;
            } catch {
              await signOut(secondaryAuth).catch(() => undefined);
            }
          }
        }
        continue;
      }
      if (code === 'auth/operation-not-allowed') {
        throw new Error(
          'Email/Password Sign-In is disabled in Firebase Console. Enable Authentication -> Sign-in method -> Email/Password first.',
        );
      }
      if (code === 'auth/weak-password') {
        throw new Error('Password is too weak. Please choose at least 8 characters.');
      }
      if (code === 'auth/too-many-requests') {
        throw new Error(
          'Firebase Auth rate limit reached. Please wait a few minutes and try again.',
        );
      }
      throw err;
    }
  }

  if (!resolvedUid || !resolvedAuthEmail) {
    throw new Error(
      `All ${MAX_AUTH_ROTATION_SLOTS} password reset slots for Login ID "${safeLoginId}" are used. Please update the employee's Login ID or contact support.`,
    );
  }

  const updatedEmp: Employee = {
    ...buildCleanProvisionedEmployeeDoc(emp, resolvedUid, now, () => resolvedAuthEmail),
    mustChangePassword: mustChange,
  };

  const wb = writeBatch(db);
  wb.set(doc(db, 'employees', updatedEmp.employeeId), updatedEmp);
  if (updatedEmp.status === 'ACTIVE') {
    wb.set(
      doc(db, 'active_auth_uids', resolvedUid),
      buildActiveAuthUidRecord({
        authUid: resolvedUid,
        employeeId: updatedEmp.employeeId,
        departmentId: updatedEmp.departmentId,
        branchId: updatedEmp.branchId,
        branchName: updatedEmp.branchName,
        isBranchManager: updatedEmp.isBranchManager,
        updatedAt: now,
      }),
    );
  } else {
    wb.delete(doc(db, 'active_auth_uids', resolvedUid));
  }
  if (
    currentUid &&
    currentUid !== resolvedUid &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(currentUid)
  ) {
    wb.delete(doc(db, 'active_auth_uids', currentUid));
  }
  await wb.commit();

  // Migrate historical employee records so incentives, salary slips, payouts & notifications stay visible
  await syncEmployeeAuthUidToExistingRecords(updatedEmp.employeeId, resolvedUid);

  await recordAuditLog({
    action: actorIsMainOwner ? 'OWNER_SET_EMPLOYEE_PASSWORD' : 'ADMIN_SET_EMPLOYEE_PASSWORD',
    targetType: 'employee_auth',
    targetId: updatedEmp.employeeId,
    summary: `${actorIsMainOwner ? 'Main Owner' : `Admin (${actor.email || actor.uid})`} ${hasExistingCredential ? 'reset' : 'activated and set'} portal password for ${updatedEmp.fullName} (${updatedEmp.loginId}); previous credential revoked${mustChange ? ' (change required on next login)' : ''}.`,
  });

  return { employee: updatedEmp, rotated: hasExistingCredential };
}

export async function provisionAllPendingEmployeeLogins(
  employees: Employee[],
  options?: {
    onProgress?: (progress: {
      processed: number;
      total: number;
      provisioned: number;
      failed: number;
      currentName: string;
    }) => void;
  },
): Promise<BulkProvisionResult> {
  const pending = employees.filter((e) => !e.credentialsProvisioned || !e.authUid);
  if (pending.length === 0) {
    return {
      totalPending: 0,
      provisionedCount: 0,
      alreadyExistedCount: 0,
      failedCount: 0,
      rateLimitedCount: 0,
      providerDisabled: false,
      rateLimited: false,
      failedItems: [],
      message: 'All employees already have active Login ID credentials provisioned.',
    };
  }

  let provisionedCount = 0;
  let reissuedCount = 0;
  let alreadyExistedCount = 0;
  let failedCount = 0;
  let rateLimitedCount = 0;
  let providerDisabled = false;
  let rateLimited = false;
  const failedItems: ProvisionFailureItem[] = [];
  const reissuedSummary: string[] = [];
  const now = new Date().toISOString();
  const usedLoginIds = new Set<string>(
    employees.map((e) => (e.loginId || '').trim().toUpperCase()).filter(Boolean),
  );

  for (let idx = 0; idx < pending.length; idx += 1) {
    const emp = pending[idx];
    options?.onProgress?.({
      processed: idx,
      total: pending.length,
      provisioned: provisionedCount,
      failed: failedCount,
      currentName: `${emp.fullName} (${emp.loginId})`,
    });

    // Gentle pacing between Firebase Auth signup calls prevents triggering Firebase's burst throttle
    if (idx > 0) {
      await sleepMs(350);
    }

    try {
      const res = await resolveAndProvisionSingleLogin({
        emp,
        usedLoginIds,
        now,
      });

      if (res.status === 'AUTH_PROVIDER_DISABLED') {
        providerDisabled = true;
        break;
      }

      if (res.ok) {
        provisionedCount += 1;
        if (res.reissuedFromLoginId) {
          reissuedCount += 1;
          reissuedSummary.push(`${emp.fullName}: ${res.reissuedFromLoginId} -> ${res.finalLoginId}`);
        }
      } else if (res.status === 'ALREADY_EXISTS') {
        alreadyExistedCount += 1;
        failedItems.push({
          employeeId: emp.employeeId,
          loginId: emp.loginId,
          fullName: emp.fullName,
          branchName: emp.branchName,
          errorCode: 'auth/email-already-in-use',
          reason: res.message,
        });
      } else {
        failedCount += 1;
        failedItems.push({
          employeeId: emp.employeeId,
          loginId: emp.loginId,
          fullName: emp.fullName,
          branchName: emp.branchName,
          errorCode: res.status,
          reason: res.message,
        });
      }
    } catch (err: unknown) {
      const desc = describeProvisionError(err);
      if (desc.code === 'auth/too-many-requests') {
        rateLimited = true;
        // Stop immediately instead of hammering Firebase and extending the IP cooldown; record all remaining
        for (let r = idx; r < pending.length; r += 1) {
          const rem = pending[r];
          rateLimitedCount += 1;
          failedCount += 1;
          failedItems.push({
            employeeId: rem.employeeId,
            loginId: rem.loginId,
            fullName: rem.fullName,
            branchName: rem.branchName,
            errorCode: 'auth/too-many-requests',
            reason:
              'Paused due to Firebase Auth temporary signup limit (~100–150 accounts/window). Wait 5–10 minutes and click Activate All Pending again.',
          });
        }
        break;
      }
      failedCount += 1;
      failedItems.push({
        employeeId: emp.employeeId,
        loginId: emp.loginId,
        fullName: emp.fullName,
        branchName: emp.branchName,
        errorCode: desc.code,
        reason: desc.reason,
      });
    }
  }

  options?.onProgress?.({
    processed: pending.length,
    total: pending.length,
    provisioned: provisionedCount,
    failed: failedCount,
    currentName: '',
  });

  if (provisionedCount > 0) {
    await recordAuditLog({
      action: 'BULK_EMPLOYEE_LOGINS_PROVISIONED',
      targetType: 'employee_auth',
      targetId: `BULK_${Date.now()}`,
      summary: `Provisioned default first-login credentials (mandatory password change enabled) for ${provisionedCount} employee(s) out of ${pending.length} pending.${
        reissuedCount > 0 ? ` Auto-reissued ${reissuedCount} conflicting Login ID(s).` : ''
      }${
        rateLimited ? ` Paused at Firebase rate limit (${rateLimitedCount} remaining to retry after cooldown).` : ''
      }`,
    });
  }

  if (providerDisabled) {
    return {
      totalPending: pending.length,
      provisionedCount,
      alreadyExistedCount,
      failedCount,
      rateLimitedCount,
      providerDisabled: true,
      rateLimited: false,
      failedItems,
      message:
        'Firebase Email/Password sign-in is currently OFF. Open Firebase Console -> Authentication -> Sign-in method -> Enable "Email/Password", then click this button again to activate all employee logins with Muktai@123.',
    };
  }

  if (rateLimited) {
    return {
      totalPending: pending.length,
      provisionedCount,
      alreadyExistedCount,
      failedCount,
      rateLimitedCount,
      providerDisabled: false,
      rateLimited: true,
      failedItems,
      message: `Activated ${provisionedCount} login(s). Firebase Auth temporarily rate-limited remaining ${rateLimitedCount} signup(s) (auth/too-many-requests). Wait 5–10 minutes and click "Activate All Pending" again to finish the remaining accounts.`,
    };
  }

  const reissueNote =
    reissuedCount > 0
      ? ` Auto-resolved ${reissuedCount} duplicate Login ID(s): ${reissuedSummary.slice(0, 4).join(', ')}${reissuedSummary.length > 4 ? '…' : ''}.`
      : '';

  return {
    totalPending: pending.length,
    provisionedCount,
    alreadyExistedCount,
    failedCount,
    rateLimitedCount,
    providerDisabled: false,
    rateLimited: false,
    failedItems,
    message: `Activated ${provisionedCount} employee login(s) with default password ${DEFAULT_EMPLOYEE_PASSWORD} (mandatory password change on first login).${reissueNote}${
      alreadyExistedCount > 0 ? ` ${alreadyExistedCount} could not be auto-resolved.` : ''
    }${failedCount > 0 ? ` ${failedCount} failed (see detailed list below).` : ''}`,
  };
}

/**
 * Helper: Synchronizes a newly linked/provisioned authUid onto all legacy records for that employee
 * (published_incentives, monthly_summaries, notifications, payout_records, incentive_adjustments,
 * employee sales_targets, salary_slips, employee_department_ranks, employee_queries, and employee_loans)
 * so historical statements, paid status, targets, support tickets, and loans appear immediately.
 */
async function syncEmployeeAuthUidToExistingRecords(
  employeeId: string,
  authUid: string,
): Promise<number> {
  if (!authUid) return 0;
  const cleanEmpId = sanitizeId(employeeId);
  const [incSnap, sumSnap, ntfSnap, payoutSnap, adjSnap, tgtSnap, slipSnap, rankSnap, querySnap, loanSnap] =
    await Promise.all([
      getDocs(query(collection(db, 'published_incentives'), where('employeeId', '==', cleanEmpId))),
      getDocs(query(collection(db, 'monthly_summaries'), where('employeeId', '==', cleanEmpId))),
      getDocs(query(collection(db, 'notifications'), where('employeeId', '==', cleanEmpId))),
      getDocs(query(collection(db, 'payout_records'), where('employeeId', '==', cleanEmpId))),
      getDocs(query(collection(db, 'incentive_adjustments'), where('employeeId', '==', cleanEmpId))),
      getDocs(query(collection(db, 'sales_targets'), where('employeeId', '==', cleanEmpId))),
      getDocs(query(collection(db, 'salary_slips'), where('employeeId', '==', cleanEmpId))),
      getDocs(query(collection(db, 'employee_department_ranks'), where('employeeId', '==', cleanEmpId))),
      getDocs(query(collection(db, 'employee_queries'), where('employeeId', '==', cleanEmpId))),
      getDocs(query(collection(db, 'employee_loans'), where('employeeId', '==', cleanEmpId))),
    ]);

  const refsToUpdate: Array<ReturnType<typeof doc>> = [];
  for (const d of incSnap.docs) {
    if ((d.data() as PublishedIncentive).authUid !== authUid) refsToUpdate.push(d.ref);
  }
  for (const d of sumSnap.docs) {
    if ((d.data() as MonthlySummary).authUid !== authUid) refsToUpdate.push(d.ref);
  }
  for (const d of ntfSnap.docs) {
    if ((d.data() as EmployeeNotification).authUid !== authUid) refsToUpdate.push(d.ref);
  }
  for (const d of payoutSnap.docs) {
    if ((d.data() as { authUid?: string }).authUid !== authUid) refsToUpdate.push(d.ref);
  }
  for (const d of adjSnap.docs) {
    if ((d.data() as { authUid?: string }).authUid !== authUid) refsToUpdate.push(d.ref);
  }
  for (const d of tgtSnap.docs) {
    const rec = d.data() as { scope?: string; authUid?: string };
    if (rec.scope === 'EMPLOYEE' && rec.authUid !== authUid) refsToUpdate.push(d.ref);
  }
  for (const d of slipSnap.docs) {
    if ((d.data() as { authUid?: string }).authUid !== authUid) refsToUpdate.push(d.ref);
  }
  for (const d of rankSnap.docs) {
    if ((d.data() as { authUid?: string }).authUid !== authUid) refsToUpdate.push(d.ref);
  }
  for (const d of querySnap.docs) {
    if ((d.data() as { authUid?: string }).authUid !== authUid) refsToUpdate.push(d.ref);
  }
  for (const d of loanSnap.docs) {
    if ((d.data() as { authUid?: string }).authUid !== authUid) refsToUpdate.push(d.ref);
  }

  let updatedCount = 0;
  for (let i = 0; i < refsToUpdate.length; i += 400) {
    const chunk = refsToUpdate.slice(i, i + 400);
    try {
      const wb = writeBatch(db);
      for (const ref of chunk) {
        wb.update(ref, { authUid });
      }
      await wb.commit();
      updatedCount += chunk.length;
    } catch {
      // Fallback per-document so a single malformed/locked legacy doc never blocks remaining syncs
      const settled = await Promise.allSettled(
        chunk.map((ref) => updateDoc(ref, { authUid })),
      );
      updatedCount += settled.filter((r) => r.status === 'fulfilled').length;
    }
  }
  return updatedCount;
}

export async function saveEmployee(input: {
  employeeId: string;
  saleId?: string;
  loginId: string;
  fullName: string;
  branchId: string;
  branchName: string;
  departmentId?: DepartmentId | '';
  departmentName?: string;
  photoDataUrl?: string;
  designation: string;
  gender?: string;
  category?: string;
  fatherOrSpouseName?: string;
  maritalStatus?: string;
  bloodGroup?: string;
  qualification?: string;
  dateOfBirth?: string;
  dateOfJoining?: string;
  dateOfExit?: string;
  exitReason?: string;
  employmentType?: string;
  reportingManager?: string;
  shiftTiming?: string;
  weeklyOffDay?: string;
  uniformSize?: string;
  aadhaarMasked?: string;
  panNumber?: string;
  uanNumber?: string;
  pfNumber?: string;
  esicNumber?: string;
  bankName?: string;
  bankBranchName?: string;
  bankAccountMasked?: string;
  bankIfsc?: string;
  upiId?: string;
  paymentMode?: string;
  monthlyGrossSalaryPaise?: number;
  phone?: string;
  alternatePhone?: string;
  personalEmail?: string;
  address?: string;
  permanentAddress?: string;
  emergencyContactName?: string;
  emergencyContact?: string;
  nomineeName?: string;
  nomineeRelation?: string;
  hrRemarks?: string;
  customFields?: Record<string, string>;
  linkedGoogleEmail?: string;
  role?: 'EMPLOYEE';
  isBranchManager?: boolean;
  status: 'ACTIVE' | 'INACTIVE';
  mustChangePassword: boolean;
  requireContactInfoOnLogin?: boolean;
  contactInfoVerifiedAt?: string;
  initialPassword?: string;
  skipCredentialProvisioning?: boolean;
  ignoreSaleIdConflict?: boolean;
  existing?: Employee | null;
}): Promise<{ employee: Employee; provisioningNote: string }> {
  const now = new Date().toISOString();
  const rawInputEmpId = String(input.employeeId || '').trim();
  const existingEmpId = String(input.existing?.employeeId || '').trim();
  const employeeId =
    input.existing &&
    existingEmpId &&
    rawInputEmpId.toUpperCase() === existingEmpId.toUpperCase() &&
    /^[a-zA-Z0-9_-]{1,64}$/.test(existingEmpId)
      ? existingEmpId
      : sanitizeId(rawInputEmpId).slice(0, 64);
  if (!employeeId || !/^[a-zA-Z0-9_-]{1,64}$/.test(employeeId)) {
    throw new Error('Employee ID must contain only letters, numbers, hyphens (-), or underscores (_).');
  }

  const loginId = sanitizeId(input.loginId).slice(0, 40);
  if (!loginId || loginId.length < 3 || !/^[A-Z0-9_-]{3,40}$/.test(loginId)) {
    throw new Error('Login ID must be 3–40 characters using letters, numbers, hyphens (-), or underscores (_).');
  }

  const cleanFullName = input.fullName.trim().slice(0, 120);
  if (!cleanFullName) {
    throw new Error('Employee Full Name is required.');
  }

  const cleanBranchId = input.branchId.trim();
  const cleanBranchName = input.branchName.trim().slice(0, 120);
  if (!cleanBranchId || !/^[a-zA-Z0-9_-]{1,128}$/.test(cleanBranchId) || !cleanBranchName) {
    throw new Error('Please select a valid Branch from Branch Master.');
  }

  // Always read live authoritative employee document so createdAt, authUid, and rotated authEmail never drift from Firestore
  let liveExisting: Employee | null = input.existing || null;
  try {
    const liveSnap = await getDoc(doc(db, 'employees', employeeId));
    if (liveSnap.exists()) {
      liveExisting = liveSnap.data() as Employee;
    }
  } catch {
    // Fallback to caller-provided existing record if read is transiently unavailable
  }

  const normalizedExistingLogin = liveExisting?.loginId
    ? sanitizeId(liveExisting.loginId).slice(0, 40)
    : '';
  const existingAuthEmail = String(liveExisting?.authEmail ?? '').trim();
  const authEmail =
    existingAuthEmail && normalizedExistingLogin === loginId
      ? existingAuthEmail.slice(0, 180)
      : loginIdToAuthEmail(loginId);

  const rawSaleId = String(
    input.saleId !== undefined ? input.saleId : (liveExisting?.saleId ?? ''),
  );
  let resolvedSaleId = rawSaleId.trim()
    ? sanitizeId(rawSaleId.trim()).toUpperCase().slice(0, 40)
    : '';
  const resolvedGender = String(
    input.gender !== undefined ? input.gender : (liveExisting?.gender ?? ''),
  )
    .trim()
    .slice(0, 20);
  const resolvedCategory = String(
    input.category !== undefined ? input.category : (liveExisting?.category ?? ''),
  )
    .trim()
    .slice(0, 40);

  let saleIdWarning = '';
  if (resolvedSaleId) {
    const dupSnap = await getDocs(
      query(collection(db, 'employees'), where('saleId', '==', resolvedSaleId)),
    );
    const conflict = dupSnap.docs.find((d) => d.id.toUpperCase() !== employeeId.toUpperCase());
    if (conflict) {
      const other = conflict.data() as Employee;
      if (input.ignoreSaleIdConflict) {
        saleIdWarning = `Sale ID "${resolvedSaleId}" skipped (already assigned to ${other.fullName} / ${other.employeeId}).`;
        resolvedSaleId = liveExisting?.saleId || '';
      } else {
        throw new Error(
          `Sale ID "${resolvedSaleId}" is already assigned to ${other.fullName} (${other.employeeId}) in branch ${other.branchName}. Every Sales employee must have a unique Sale ID.`,
        );
      }
    }
  }

  const rawPreviousAuthUid = String(liveExisting?.authUid || '').trim();
  const previousAuthUid = /^[a-zA-Z0-9_-]{1,128}$/.test(rawPreviousAuthUid) ? rawPreviousAuthUid : '';
  let authUid = previousAuthUid;
  let credentialsProvisioned = Boolean(liveExisting?.credentialsProvisioned || previousAuthUid);
  let provisioningNote = saleIdWarning;

  const effectiveInitialPassword = input.skipCredentialProvisioning
    ? ''
    : (
        input.initialPassword?.trim() ||
        (!liveExisting ? DEFAULT_EMPLOYEE_PASSWORD : '')
      ).trim();

  if (effectiveInitialPassword.length >= 8 && !credentialsProvisioned) {
    const prov = await provisionEmployeeCredentials(loginId, effectiveInitialPassword);
    if ((prov.status === 'CREATED' || prov.status === 'RECOVERED_EXISTING') && prov.uid) {
      authUid = prov.uid;
      credentialsProvisioned = true;
    }
    provisioningNote = [saleIdWarning, prov.message].filter(Boolean).join(' ');
  }

  const resolvedDeptId =
    input.departmentId !== undefined ? input.departmentId : (liveExisting?.departmentId || '');
  const resolvedDept = getDepartmentById(resolvedDeptId);
  const resolvedCustomDeptName = !resolvedDept
    ? String(
        input.departmentName !== undefined
          ? input.departmentName
          : input.departmentId === ''
            ? ''
            : liveExisting?.departmentName || '',
      )
        .trim()
        .slice(0, 80)
    : '';
  const resolvedPhoto = String(
    input.photoDataUrl !== undefined ? input.photoDataUrl : liveExisting?.photoDataUrl || '',
  )
    .trim()
    .slice(0, 45000);

  const rawDob = String(
    input.dateOfBirth !== undefined ? input.dateOfBirth : liveExisting?.dateOfBirth || '',
  );
  const resolvedDob = rawDob.trim() ? parseDobToIso(rawDob) || rawDob.trim().slice(0, 20) : '';
  const pickOptStr = (
    incoming: unknown,
    existingVal: unknown,
    maxLen: number,
  ) => String(incoming !== undefined ? incoming : existingVal ?? '').trim().slice(0, maxLen);

  const resolvedDoj = pickOptStr(input.dateOfJoining, liveExisting?.dateOfJoining, 20);
  const resolvedPan = pickOptStr(input.panNumber, liveExisting?.panNumber, 20).toUpperCase();
  const resolvedUan = pickOptStr(input.uanNumber, liveExisting?.uanNumber, 24);
  const resolvedPf = pickOptStr(input.pfNumber, liveExisting?.pfNumber, 32);
  const resolvedEsic = pickOptStr(input.esicNumber, liveExisting?.esicNumber, 32);
  const resolvedBankName = pickOptStr(input.bankName, liveExisting?.bankName, 80);
  const resolvedBankAcc = maskBankAccountNumber(
    String(
      input.bankAccountMasked !== undefined
        ? input.bankAccountMasked
        : liveExisting?.bankAccountMasked ?? '',
    ),
  );
  const resolvedBankIfsc = pickOptStr(input.bankIfsc, liveExisting?.bankIfsc, 20).toUpperCase();
  const resolvedPhone = pickOptStr(input.phone, liveExisting?.phone, 24);
  const resolvedAddress = pickOptStr(input.address, liveExisting?.address, 240);
  const resolvedEmergencyContact = pickOptStr(
    input.emergencyContact,
    liveExisting?.emergencyContact,
    120,
  );

  const resolvedFatherOrSpouseName = pickOptStr(
    input.fatherOrSpouseName,
    liveExisting?.fatherOrSpouseName,
    120,
  );
  const resolvedMaritalStatus = pickOptStr(
    input.maritalStatus,
    liveExisting?.maritalStatus,
    24,
  );
  const resolvedBloodGroup = pickOptStr(
    input.bloodGroup,
    liveExisting?.bloodGroup,
    12,
  ).toUpperCase();
  const resolvedQualification = pickOptStr(
    input.qualification,
    liveExisting?.qualification,
    80,
  );
  const resolvedDateOfExit = pickOptStr(input.dateOfExit, liveExisting?.dateOfExit, 20);
  const resolvedExitReason = pickOptStr(input.exitReason, liveExisting?.exitReason, 200);
  const resolvedEmploymentType = pickOptStr(
    input.employmentType,
    liveExisting?.employmentType,
    32,
  );
  const resolvedReportingManager = pickOptStr(
    input.reportingManager,
    liveExisting?.reportingManager,
    120,
  );
  const resolvedShiftTiming = pickOptStr(input.shiftTiming, liveExisting?.shiftTiming, 60);
  const resolvedWeeklyOffDay = pickOptStr(input.weeklyOffDay, liveExisting?.weeklyOffDay, 24);
  const resolvedUniformSize = pickOptStr(input.uniformSize, liveExisting?.uniformSize, 16);
  const resolvedAadhaarMasked = maskAadhaarNumber(
    input.aadhaarMasked !== undefined
      ? input.aadhaarMasked
      : liveExisting?.aadhaarMasked || '',
  );
  const resolvedBankBranchName = pickOptStr(
    input.bankBranchName,
    liveExisting?.bankBranchName,
    100,
  );
  const resolvedUpiId = pickOptStr(input.upiId, liveExisting?.upiId, 80);
  const resolvedPaymentMode = pickOptStr(input.paymentMode, liveExisting?.paymentMode, 24);
  const resolvedAlternatePhone = pickOptStr(
    input.alternatePhone,
    liveExisting?.alternatePhone,
    24,
  );
  const resolvedPersonalEmail = pickOptStr(
    input.personalEmail,
    liveExisting?.personalEmail,
    180,
  ).toLowerCase();
  const resolvedPermanentAddress = pickOptStr(
    input.permanentAddress,
    liveExisting?.permanentAddress,
    240,
  );
  const resolvedEmergencyContactName = pickOptStr(
    input.emergencyContactName,
    liveExisting?.emergencyContactName,
    120,
  );
  const resolvedNomineeName = pickOptStr(input.nomineeName, liveExisting?.nomineeName, 120);
  const resolvedNomineeRelation = pickOptStr(
    input.nomineeRelation,
    liveExisting?.nomineeRelation,
    60,
  );
  const resolvedHrRemarks = pickOptStr(input.hrRemarks, liveExisting?.hrRemarks, 300);

  const rawMonthlySalary =
    input.monthlyGrossSalaryPaise !== undefined
      ? input.monthlyGrossSalaryPaise
      : liveExisting?.monthlyGrossSalaryPaise;
  const resolvedMonthlyGrossSalaryPaise =
    typeof rawMonthlySalary === 'number' &&
    Number.isFinite(rawMonthlySalary) &&
    rawMonthlySalary > 0
      ? Math.round(rawMonthlySalary)
      : undefined;

  const rawCustomFields =
    input.customFields !== undefined
      ? input.customFields
      : liveExisting?.customFields || {};
  const resolvedCustomFields = sanitizeEmployeeCustomFields(rawCustomFields);

  const resolvedDesignation =
    String(input.designation || liveExisting?.designation || 'Employee').trim().slice(0, 80) ||
    'Employee';
  const resolvedCreatedAt =
    typeof liveExisting?.createdAt === 'string' &&
    liveExisting.createdAt.length >= 1 &&
    liveExisting.createdAt.length <= 40
      ? liveExisting.createdAt
      : now;

  const resolvedStatus: 'ACTIVE' | 'INACTIVE' =
    String(input.status || liveExisting?.status || 'ACTIVE').trim().toUpperCase() === 'INACTIVE'
      ? 'INACTIVE'
      : 'ACTIVE';
  const resolvedMustChangePassword = Boolean(
    input.mustChangePassword !== undefined
      ? input.mustChangePassword
      : liveExisting?.mustChangePassword ?? false,
  );
  const resolvedLinkedGoogleEmail = String(
    input.linkedGoogleEmail !== undefined
      ? input.linkedGoogleEmail
      : liveExisting?.linkedGoogleEmail || '',
  )
    .trim()
    .toLowerCase()
    .slice(0, 180);

  // Phase 2 enforces EMPLOYEE role only (BRANCH_MANAGER disabled)
  const record: Employee = {
    employeeId,
    ...(resolvedSaleId ? { saleId: resolvedSaleId } : {}),
    loginId,
    authEmail,
    fullName: cleanFullName,
    branchId: cleanBranchId,
    branchName: cleanBranchName,
    ...(resolvedDept
      ? { departmentId: resolvedDept.id, departmentName: resolvedDept.name }
      : resolvedCustomDeptName
        ? { departmentId: '' as const, departmentName: resolvedCustomDeptName }
        : {}),
    ...(resolvedPhoto ? { photoDataUrl: resolvedPhoto } : {}),
    designation: resolvedDesignation,
    ...(resolvedGender ? { gender: resolvedGender } : {}),
    ...(resolvedCategory ? { category: resolvedCategory } : {}),
    ...(resolvedFatherOrSpouseName ? { fatherOrSpouseName: resolvedFatherOrSpouseName } : {}),
    ...(resolvedMaritalStatus ? { maritalStatus: resolvedMaritalStatus } : {}),
    ...(resolvedBloodGroup ? { bloodGroup: resolvedBloodGroup } : {}),
    ...(resolvedQualification ? { qualification: resolvedQualification } : {}),
    ...(resolvedDob ? { dateOfBirth: resolvedDob } : {}),
    ...(resolvedDoj ? { dateOfJoining: resolvedDoj } : {}),
    ...(resolvedDateOfExit ? { dateOfExit: resolvedDateOfExit } : {}),
    ...(resolvedExitReason ? { exitReason: resolvedExitReason } : {}),
    ...(resolvedEmploymentType ? { employmentType: resolvedEmploymentType } : {}),
    ...(resolvedReportingManager ? { reportingManager: resolvedReportingManager } : {}),
    ...(resolvedShiftTiming ? { shiftTiming: resolvedShiftTiming } : {}),
    ...(resolvedWeeklyOffDay ? { weeklyOffDay: resolvedWeeklyOffDay } : {}),
    ...(resolvedUniformSize ? { uniformSize: resolvedUniformSize } : {}),
    ...(resolvedAadhaarMasked ? { aadhaarMasked: resolvedAadhaarMasked } : {}),
    ...(resolvedPan ? { panNumber: resolvedPan } : {}),
    ...(resolvedUan ? { uanNumber: resolvedUan } : {}),
    ...(resolvedPf ? { pfNumber: resolvedPf } : {}),
    ...(resolvedEsic ? { esicNumber: resolvedEsic } : {}),
    ...(resolvedBankName ? { bankName: resolvedBankName } : {}),
    ...(resolvedBankBranchName ? { bankBranchName: resolvedBankBranchName } : {}),
    ...(resolvedBankAcc ? { bankAccountMasked: resolvedBankAcc } : {}),
    ...(resolvedBankIfsc ? { bankIfsc: resolvedBankIfsc } : {}),
    ...(resolvedUpiId ? { upiId: resolvedUpiId } : {}),
    ...(resolvedPaymentMode ? { paymentMode: resolvedPaymentMode } : {}),
    ...(resolvedMonthlyGrossSalaryPaise !== undefined
      ? { monthlyGrossSalaryPaise: resolvedMonthlyGrossSalaryPaise }
      : {}),
    role: 'EMPLOYEE',
    ...(input.isBranchManager !== undefined
      ? { isBranchManager: Boolean(input.isBranchManager) }
      : liveExisting?.isBranchManager
        ? { isBranchManager: true }
        : {}),
    status: resolvedStatus,
    mustChangePassword: resolvedMustChangePassword,
    credentialsProvisioned,
    ...(input.requireContactInfoOnLogin !== undefined
      ? { requireContactInfoOnLogin: Boolean(input.requireContactInfoOnLogin) }
      : liveExisting?.requireContactInfoOnLogin !== undefined
        ? { requireContactInfoOnLogin: Boolean(liveExisting.requireContactInfoOnLogin) }
        : {}),
    ...(input.requireContactInfoOnLogin === true
      ? {}
      : input.contactInfoVerifiedAt !== undefined
        ? input.contactInfoVerifiedAt
          ? { contactInfoVerifiedAt: String(input.contactInfoVerifiedAt).trim().slice(0, 40) }
          : {}
        : liveExisting?.contactInfoVerifiedAt
          ? { contactInfoVerifiedAt: String(liveExisting.contactInfoVerifiedAt).trim().slice(0, 40) }
          : {}),
    createdAt: resolvedCreatedAt,
    updatedAt: now,
    ...(authUid ? { authUid } : {}),
    ...(resolvedLinkedGoogleEmail ? { linkedGoogleEmail: resolvedLinkedGoogleEmail } : {}),
    ...(resolvedPhone ? { phone: resolvedPhone } : {}),
    ...(resolvedAlternatePhone ? { alternatePhone: resolvedAlternatePhone } : {}),
    ...(resolvedPersonalEmail ? { personalEmail: resolvedPersonalEmail } : {}),
    ...(resolvedAddress ? { address: resolvedAddress } : {}),
    ...(resolvedPermanentAddress ? { permanentAddress: resolvedPermanentAddress } : {}),
    ...(resolvedEmergencyContactName
      ? { emergencyContactName: resolvedEmergencyContactName }
      : {}),
    ...(resolvedEmergencyContact ? { emergencyContact: resolvedEmergencyContact } : {}),
    ...(resolvedNomineeName ? { nomineeName: resolvedNomineeName } : {}),
    ...(resolvedNomineeRelation ? { nomineeRelation: resolvedNomineeRelation } : {}),
    ...(resolvedHrRemarks ? { hrRemarks: resolvedHrRemarks } : {}),
    ...(Object.keys(resolvedCustomFields).length > 0
      ? { customFields: resolvedCustomFields }
      : {}),
  };

  const birthdayProfile = buildBirthdayProfileFromEmployee(record, now);
  const shouldDeleteBirthdayProfile =
    !birthdayProfile && Boolean(liveExisting?.dateOfBirth || liveExisting?.status === 'ACTIVE');

  const appendEmployeeAndAuthOps = (wb: ReturnType<typeof writeBatch>) => {
    wb.set(doc(db, 'employees', employeeId), record);

    if (
      previousAuthUid &&
      previousAuthUid !== authUid &&
      /^[a-zA-Z0-9_-]{1,128}$/.test(previousAuthUid)
    ) {
      wb.delete(doc(db, 'active_auth_uids', previousAuthUid));
    }

    if (authUid && /^[a-zA-Z0-9_-]{1,128}$/.test(authUid)) {
      if (record.status === 'ACTIVE') {
        const activeEntry = buildActiveAuthUidRecord({
          authUid,
          employeeId,
          departmentId: resolvedDept ? resolvedDept.id : '',
          branchId: record.branchId,
          branchName: record.branchName,
          isBranchManager: record.isBranchManager,
          updatedAt: now,
        });
        wb.set(doc(db, 'active_auth_uids', authUid), activeEntry);
      } else {
        wb.delete(doc(db, 'active_auth_uids', authUid));
      }
    }
  };

  try {
    // Pillar 7 atomic writeBatch: employees/{employeeId} + active_auth_uids/{authUid} + birthday_profiles/{employeeId}
    const wb = writeBatch(db);
    appendEmployeeAndAuthOps(wb);
    if (birthdayProfile) {
      wb.set(doc(db, 'birthday_profiles', employeeId), birthdayProfile);
    } else if (shouldDeleteBirthdayProfile) {
      wb.delete(doc(db, 'birthday_profiles', employeeId));
    }
    await wb.commit();
  } catch (batchErr) {
    // Fallback isolation: commit Pillar 7 atomic employees + active_auth_uids first so a legacy birthday_profiles doc never blocks saving the employee
    try {
      const coreWb = writeBatch(db);
      appendEmployeeAndAuthOps(coreWb);
      await coreWb.commit();
    } catch (coreErr) {
      const diag = `Employee save blocked for ${employeeId} (loginId=${loginId}, branchId=${cleanBranchId}, status=${resolvedStatus}, hasAuthUid=${Boolean(authUid)}).`;
      console.error(diag, coreErr, batchErr);
      handleFirestoreError(coreErr, OperationType.WRITE, `employees/${employeeId}`);
    }

    // Best-effort independent sync for privacy-isolated birthday_profiles after employee save succeeds
    try {
      if (birthdayProfile) {
        await setDoc(doc(db, 'birthday_profiles', employeeId), birthdayProfile);
      } else if (shouldDeleteBirthdayProfile) {
        await deleteDoc(doc(db, 'birthday_profiles', employeeId));
      }
    } catch (bpErr) {
      console.warn(`Non-blocking birthday_profiles sync warning for ${employeeId}:`, bpErr);
    }
  }

  // Non-blocking post-commit backfill if a new authUid was provisioned
  if (authUid && authUid !== previousAuthUid) {
    try {
      await syncEmployeeAuthUidToExistingRecords(employeeId, authUid);
    } catch {
      // Non-blocking: employee master write already succeeded atomically
    }
  }

  // Non-blocking audit trail write (errors never mask a committed employee save)
  try {
    await recordAuditLog({
      action: liveExisting ? 'EMPLOYEE_UPDATED' : 'EMPLOYEE_CREATED',
      targetType: 'employee',
      targetId: employeeId,
      summary: `${liveExisting ? 'Updated' : 'Created'} employee ${employeeId} (${record.fullName}, Login ID: ${loginId}, Branch: ${record.branchName}${resolvedDept ? `, Dept: ${resolvedDept.name}` : ''}, Status: ${record.status})`,
    });
  } catch {
    // Non-blocking audit write
  }

  return { employee: record, provisioningNote };
}

/**
 * Super Admin ONLY: Activates, deactivates, or reactivates an employee.
 * Verified on Backend API (Bearer + requireSuperAdmin) AND Firestore Rules (isSuperAdmin + Pillar 7 active_auth_uids sync).
 * Deactivating atomically removes `/active_auth_uids/{authUid}` to immediately block all Firestore data access.
 * NEVER deletes employee record, historical incentives, or audit logs.
 */
export async function updateEmployeeStatus(params: {
  employee: Employee;
  targetStatus: 'ACTIVE' | 'INACTIVE';
  reason?: string;
}): Promise<{ auditAction: string }> {
  const user = auth.currentUser;
  if (!user) throw new Error('Super Admin authentication is required.');

  const token = await user.getIdToken();
  const resp = await fetch('/api/v1/admin/employees/authorize-status-change', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      employeeId: params.employee.employeeId,
      currentStatus: params.employee.status,
      targetStatus: params.targetStatus,
      reason: params.reason?.trim() || undefined,
    }),
  });

  const authDecision = await resp.json().catch(() => ({ error: 'Authorization failed.' }));
  if (!resp.ok) {
    throw new Error(authDecision.error || 'Only Super Admin can change employee Active/Inactive status.');
  }

  const now = new Date().toISOString();
  const auditAction: string =
    authDecision.auditAction ||
    (params.targetStatus === 'INACTIVE'
      ? 'EMPLOYEE_DEACTIVATED'
      : params.employee.status === 'INACTIVE'
        ? 'EMPLOYEE_REACTIVATED'
        : 'EMPLOYEE_ACTIVATED');

  try {
    const wb = writeBatch(db);
    // Normalize legacy role to EMPLOYEE if needed during status update
    const empUpdate: Record<string, unknown> = {
      status: params.targetStatus,
      updatedAt: now,
    };
    if ((params.employee.role as string) !== 'EMPLOYEE') {
      empUpdate.role = 'EMPLOYEE';
    }
    wb.update(doc(db, 'employees', params.employee.employeeId), empUpdate);

    if (params.employee.authUid) {
      if (params.targetStatus === 'ACTIVE') {
        const activeEntry = buildActiveAuthUidRecord({
          authUid: params.employee.authUid,
          employeeId: params.employee.employeeId,
          departmentId: params.employee.departmentId,
          branchId: params.employee.branchId,
          branchName: params.employee.branchName,
          isBranchManager: params.employee.isBranchManager,
          updatedAt: now,
        });
        wb.set(doc(db, 'active_auth_uids', params.employee.authUid), activeEntry);
      } else {
        wb.delete(doc(db, 'active_auth_uids', params.employee.authUid));
      }
    }

    // Keep privacy-isolated birthday_profiles synced with Active/Inactive status
    const updatedForBirthday: Employee = {
      ...params.employee,
      status: params.targetStatus,
      updatedAt: now,
    };
    const nextBirthdayProfile = buildBirthdayProfileFromEmployee(updatedForBirthday, now);
    if (nextBirthdayProfile) {
      wb.set(doc(db, 'birthday_profiles', params.employee.employeeId), nextBirthdayProfile);
    } else {
      wb.delete(doc(db, 'birthday_profiles', params.employee.employeeId));
    }

    await wb.commit();

    const reasonText = params.reason?.trim() ? ` Reason: ${params.reason.trim()}` : '';
    await recordAuditLog({
      action: auditAction,
      targetType: 'employee',
      targetId: params.employee.employeeId,
      summary: `Super Admin changed ${params.employee.employeeId} (${params.employee.fullName}) from ${params.employee.status} to ${params.targetStatus} (active_auth_uids synced atomically). Historical incentives & audit logs preserved.${reasonText}`,
    });

    return { auditAction };
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `employees/${params.employee.employeeId}`);
  }
}

export interface LegacyAuthBackfillResult {
  activeRegistryAdded: number;
  activeRegistryRemoved: number;
  incentivesUpdated: number;
  summariesUpdated: number;
  notificationsUpdated: number;
  payoutsUpdated: number;
  adjustmentsUpdated: number;
  targetsUpdated: number;
  salarySlipsUpdated: number;
  departmentRanksUpdated: number;
  legacyRolesNormalized: number;
  unlinkedEmployeesCount: number;
}

/**
 * Super Admin ONLY, Idempotent One-Click Backfill (Issues 1, 3, & 6):
 * 1. Syncs `/active_auth_uids/{authUid}` for all ACTIVE/INACTIVE employees with provisioned authUid.
 * 2. Normalizes any legacy BRANCH_MANAGER employee records to EMPLOYEE for Phase 2 compliance.
 * 3. Backfills missing/mismatched `authUid` on `published_incentives`, `monthly_summaries`,
 *    `notifications`, `payout_records`, `incentive_adjustments`, employee `sales_targets`,
 *    `salary_slips`, and `employee_department_ranks`.
 * Zero duplicate records, zero incentive amount modifications, zero notifications sent.
 */
export async function backfillAuthUidAndActiveRegistry(): Promise<LegacyAuthBackfillResult> {
  const user = auth.currentUser;
  if (!user) throw new Error('Super Admin authentication is required.');

  const now = new Date().toISOString();

  try {
    const [
      empSnap,
      activeSnap,
      incSnap,
      sumSnap,
      ntfSnap,
      payoutSnap,
      adjSnap,
      tgtSnap,
      slipSnap,
      rankSnap,
    ] = await Promise.all([
      getDocs(collection(db, 'employees')),
      getDocs(collection(db, 'active_auth_uids')),
      getDocs(collection(db, 'published_incentives')),
      getDocs(collection(db, 'monthly_summaries')),
      getDocs(collection(db, 'notifications')),
      getDocs(collection(db, 'payout_records')),
      getDocs(collection(db, 'incentive_adjustments')),
      getDocs(collection(db, 'sales_targets')),
      getDocs(collection(db, 'salary_slips')),
      getDocs(collection(db, 'employee_department_ranks')),
    ]);

    const employees = empSnap.docs.map((d) => d.data() as Employee);
    const activeRegistryMap = new Map<string, ActiveAuthUidRecord>();
    for (const d of activeSnap.docs) {
      activeRegistryMap.set(d.id, d.data() as ActiveAuthUidRecord);
    }
    const empById = new Map<string, Employee>();
    const expectedActiveUids = new Map<
      string,
      {
        employeeId: string;
        departmentId: DepartmentId | '';
        branchId: string;
        branchName: string;
        isBranchManager: boolean;
      }
    >();
    let unlinkedEmployeesCount = 0;

    for (const emp of employees) {
      empById.set(sanitizeId(emp.employeeId), emp);
      if (emp.authUid) {
        if (emp.status === 'ACTIVE') {
          expectedActiveUids.set(emp.authUid, {
            employeeId: emp.employeeId,
            departmentId: emp.departmentId || '',
            branchId: emp.branchId,
            branchName: emp.branchName,
            isBranchManager: Boolean(emp.isBranchManager),
          });
        }
      } else {
        unlinkedEmployeesCount += 1;
      }
    }

    type BatchOp =
      | { kind: 'set'; ref: ReturnType<typeof doc>; data: Record<string, unknown> }
      | { kind: 'update'; ref: ReturnType<typeof doc>; data: Record<string, unknown> }
      | { kind: 'delete'; ref: ReturnType<typeof doc> };

    const ops: BatchOp[] = [];
    let activeRegistryAdded = 0;
    let activeRegistryRemoved = 0;
    let legacyRolesNormalized = 0;
    let incentivesUpdated = 0;
    let summariesUpdated = 0;
    let notificationsUpdated = 0;
    let payoutsUpdated = 0;
    let adjustmentsUpdated = 0;
    let targetsUpdated = 0;
    let salarySlipsUpdated = 0;
    let departmentRanksUpdated = 0;

    // 1. Add missing or out-of-sync active_auth_uids entries (including departmentId, branchId & isBranchManager) for ACTIVE employees
    for (const [authUid, info] of expectedActiveUids.entries()) {
      const existingReg = activeRegistryMap.get(authUid);
      if (
        !existingReg ||
        existingReg.employeeId !== info.employeeId ||
        (existingReg.departmentId || '') !== info.departmentId ||
        (existingReg.branchId || '') !== info.branchId ||
        Boolean(existingReg.isBranchManager) !== info.isBranchManager
      ) {
        ops.push({
          kind: 'set',
          ref: doc(db, 'active_auth_uids', authUid),
          data: buildActiveAuthUidRecord({
            authUid,
            employeeId: info.employeeId,
            departmentId: info.departmentId,
            branchId: info.branchId,
            branchName: info.branchName,
            isBranchManager: info.isBranchManager,
            updatedAt: now,
          }) as unknown as Record<string, unknown>,
        });
        activeRegistryAdded += 1;
      }
    }

    // 2. Remove stale active_auth_uids entries for INACTIVE/orphaned UIDs
    for (const existingUid of activeRegistryMap.keys()) {
      if (!expectedActiveUids.has(existingUid)) {
        ops.push({
          kind: 'delete',
          ref: doc(db, 'active_auth_uids', existingUid),
        });
        activeRegistryRemoved += 1;
      }
    }

    // 3. Normalize any legacy BRANCH_MANAGER roles in employees
    for (const d of empSnap.docs) {
      const emp = d.data() as Employee & { role: string };
      if (emp.role !== 'EMPLOYEE') {
        ops.push({
          kind: 'update',
          ref: d.ref,
          data: { role: 'EMPLOYEE', updatedAt: now },
        });
        legacyRolesNormalized += 1;
      }
    }

    // 4. Backfill missing/mismatched authUid on published_incentives
    for (const d of incSnap.docs) {
      const rec = d.data() as PublishedIncentive;
      const emp = empById.get(sanitizeId(rec.employeeId));
      if (emp?.authUid && rec.authUid !== emp.authUid) {
        ops.push({ kind: 'update', ref: d.ref, data: { authUid: emp.authUid } });
        incentivesUpdated += 1;
      }
    }

    // 5. Backfill missing/mismatched authUid on monthly_summaries
    for (const d of sumSnap.docs) {
      const rec = d.data() as MonthlySummary;
      const emp = empById.get(sanitizeId(rec.employeeId));
      if (emp?.authUid && rec.authUid !== emp.authUid) {
        ops.push({ kind: 'update', ref: d.ref, data: { authUid: emp.authUid } });
        summariesUpdated += 1;
      }
    }

    // 6. Backfill missing/mismatched authUid on notifications
    for (const d of ntfSnap.docs) {
      const rec = d.data() as EmployeeNotification;
      const emp = empById.get(sanitizeId(rec.employeeId));
      if (emp?.authUid && rec.authUid !== emp.authUid) {
        ops.push({ kind: 'update', ref: d.ref, data: { authUid: emp.authUid } });
        notificationsUpdated += 1;
      }
    }

    // 7. Backfill missing/mismatched authUid on payout_records
    for (const d of payoutSnap.docs) {
      const rec = d.data() as { employeeId?: string; authUid?: string };
      if (!rec.employeeId) continue;
      const emp = empById.get(sanitizeId(rec.employeeId));
      if (emp?.authUid && rec.authUid !== emp.authUid) {
        ops.push({ kind: 'update', ref: d.ref, data: { authUid: emp.authUid } });
        payoutsUpdated += 1;
      }
    }

    // 8. Backfill missing/mismatched authUid on incentive_adjustments
    for (const d of adjSnap.docs) {
      const rec = d.data() as { employeeId?: string; authUid?: string };
      if (!rec.employeeId) continue;
      const emp = empById.get(sanitizeId(rec.employeeId));
      if (emp?.authUid && rec.authUid !== emp.authUid) {
        ops.push({ kind: 'update', ref: d.ref, data: { authUid: emp.authUid } });
        adjustmentsUpdated += 1;
      }
    }

    // 9. Backfill missing/mismatched authUid on personal sales_targets
    for (const d of tgtSnap.docs) {
      const rec = d.data() as { scope?: string; employeeId?: string; authUid?: string };
      if (rec.scope !== 'EMPLOYEE' || !rec.employeeId) continue;
      const emp = empById.get(sanitizeId(rec.employeeId));
      if (emp?.authUid && rec.authUid !== emp.authUid) {
        ops.push({ kind: 'update', ref: d.ref, data: { authUid: emp.authUid } });
        targetsUpdated += 1;
      }
    }

    // 10. Backfill missing/mismatched authUid on salary_slips
    for (const d of slipSnap.docs) {
      const rec = d.data() as { employeeId?: string; authUid?: string };
      if (!rec.employeeId) continue;
      const emp = empById.get(sanitizeId(rec.employeeId));
      if (emp?.authUid && rec.authUid !== emp.authUid) {
        ops.push({ kind: 'update', ref: d.ref, data: { authUid: emp.authUid } });
        salarySlipsUpdated += 1;
      }
    }

    // 11. Backfill missing/mismatched authUid on employee_department_ranks
    for (const d of rankSnap.docs) {
      const rec = d.data() as { employeeId?: string; authUid?: string };
      if (!rec.employeeId) continue;
      const emp = empById.get(sanitizeId(rec.employeeId));
      if (emp?.authUid && rec.authUid !== emp.authUid) {
        ops.push({ kind: 'update', ref: d.ref, data: { authUid: emp.authUid } });
        departmentRanksUpdated += 1;
      }
    }

    for (let i = 0; i < ops.length; i += 400) {
      const wb = writeBatch(db);
      for (const op of ops.slice(i, i + 400)) {
        if (op.kind === 'set') wb.set(op.ref, op.data);
        else if (op.kind === 'update') wb.update(op.ref, op.data);
        else wb.delete(op.ref);
      }
      await wb.commit();
    }

    await recordAuditLog({
      action: 'LEGACY_AUTH_UID_BACKFILL',
      targetType: 'system',
      targetId: `BACKFILL_${Date.now()}`,
      summary: `Synced active_auth_uids (+${activeRegistryAdded}/-${activeRegistryRemoved}), normalized ${legacyRolesNormalized} legacy role(s), backfilled authUid on ${incentivesUpdated} incentives, ${summariesUpdated} summaries, ${notificationsUpdated} notifications, ${payoutsUpdated} payouts, ${adjustmentsUpdated} adjustments, ${targetsUpdated} targets, ${salarySlipsUpdated} salary slips, ${departmentRanksUpdated} dept ranks.`,
    });

    return {
      activeRegistryAdded,
      activeRegistryRemoved,
      incentivesUpdated,
      summariesUpdated,
      notificationsUpdated,
      payoutsUpdated,
      adjustmentsUpdated,
      targetsUpdated,
      salarySlipsUpdated,
      departmentRanksUpdated,
      legacyRolesNormalized,
      unlinkedEmployeesCount,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'active_auth_uids');
  }
}

export interface BranchTransferConsolidationResult {
  migratedRecordsCount: number;
  migratedIncentivePaise: number;
  affectedMonthKeys: string[];
}

/**
 * Super Admin ONLY: Explicitly approves a branch transfer detected during Excel import.
 * Excel import NEVER silently overwrites an employee's branch.
 * When `consolidatePreviousBranchIncentives` is enabled (default true), any active PUBLISHED
 * incentives recorded under the employee's previous branch (in the affected month(s)) are
 * carried forward into the new current branch, rebuilding monthly summaries & payout branch
 * attribution so Current Branch Total = Previous Branch Incentive + New Branch Incentive.
 */
export async function approveEmployeeBranchTransfer(params: {
  employee: Employee;
  newBranchId: string;
  newBranchName: string;
  reason?: string;
  targetMonthKeys?: string[];
  consolidatePreviousBranchIncentives?: boolean;
  allEmployees?: Employee[];
}): Promise<BranchTransferConsolidationResult> {
  const actor = auth.currentUser;
  const actorEmail = (actor?.email || 'admin').slice(0, 180);
  const now = new Date().toISOString();
  const cleanBranchName = params.newBranchName.trim().slice(0, 120);
  const shouldConsolidate = params.consolidatePreviousBranchIncentives !== false;

  try {
    const [empIncSnap, empPayoutSnap, visibilitySettings] = await Promise.all([
      getDocs(
        query(
          collection(db, 'published_incentives'),
          where('employeeId', '==', params.employee.employeeId),
        ),
      ),
      getDocs(
        query(
          collection(db, 'payout_records'),
          where('employeeId', '==', params.employee.employeeId),
        ),
      ),
      fetchPortalVisibilitySettings(),
    ]);

    const employeeIncentives = empIncSnap.docs.map((d) => d.data() as PublishedIncentive);

    const plan = shouldConsolidate
      ? planBranchTransferConsolidation({
          employee: params.employee,
          newBranchId: params.newBranchId,
          newBranchName: cleanBranchName,
          publishedIncentives: employeeIncentives,
          targetMonthKeys: params.targetMonthKeys,
          now,
        })
      : {
          recordsToMigrate: [],
          affectedMonthKeys: [],
          migratedIncentivePaise: 0,
          migratedSaleAmtPaise: 0,
          migratedSaleQty: 0,
          updatedMonthlySummaries: [],
        };

    // Build atomic write list: employee doc + active_auth_uids + birthday profile must land together first
    type BatchOp =
      | { kind: 'update'; ref: ReturnType<typeof doc>; data: Record<string, unknown> }
      | { kind: 'set'; ref: ReturnType<typeof doc>; data: Record<string, unknown> };

    const coreOps: BatchOp[] = [
      {
        kind: 'update',
        ref: doc(db, 'employees', params.employee.employeeId),
        data: {
          branchId: params.newBranchId,
          branchName: cleanBranchName,
          updatedAt: now,
        },
      },
    ];

    if (params.employee.authUid && params.employee.authUid.trim() !== '' && params.employee.status === 'ACTIVE') {
      const activeEntry = buildActiveAuthUidRecord({
        authUid: params.employee.authUid,
        employeeId: params.employee.employeeId,
        departmentId: params.employee.departmentId,
        branchId: params.newBranchId,
        branchName: cleanBranchName,
        isBranchManager: params.employee.isBranchManager,
        updatedAt: now,
      });
      coreOps.push({
        kind: 'set',
        ref: doc(db, 'active_auth_uids', params.employee.authUid),
        data: activeEntry as unknown as Record<string, unknown>,
      });
    }

    const updatedBirthday = buildBirthdayProfileFromEmployee(
      { ...params.employee, branchId: params.newBranchId, branchName: cleanBranchName },
      now,
    );
    if (updatedBirthday) {
      coreOps.push({
        kind: 'set',
        ref: doc(db, 'birthday_profiles', params.employee.employeeId),
        data: updatedBirthday as unknown as Record<string, unknown>,
      });
    }

    const secondaryOps: BatchOp[] = [];

    // Re-attribute previous-branch active published incentives to the new current branch
    for (const rec of plan.recordsToMigrate) {
      secondaryOps.push({
        kind: 'update',
        ref: doc(db, 'published_incentives', rec.recordId),
        data: {
          branchId: params.newBranchId,
          branchName: cleanBranchName,
        },
      });
    }

    // Upsert recalculated monthly summaries under the new current branch
    for (const summary of plan.updatedMonthlySummaries) {
      const summaryDoc: MonthlySummary = {
        ...summary,
        employeeVisible: isMonthVisibleToEmployees(summary.monthKey, visibilitySettings),
      };
      secondaryOps.push({
        kind: 'set',
        ref: doc(db, 'monthly_summaries', summaryDoc.summaryId),
        data: summaryDoc as unknown as Record<string, unknown>,
      });
    }

    // Re-attribute existing payout_records for affected month(s) to the new current branch
    const affectedMonthSet = new Set(plan.affectedMonthKeys);
    for (const pDoc of empPayoutSnap.docs) {
      const payoutData = pDoc.data() as { monthKey?: string; branchId?: string };
      if (
        payoutData.monthKey &&
        affectedMonthSet.has(payoutData.monthKey) &&
        payoutData.branchId !== params.newBranchId
      ) {
        secondaryOps.push({
          kind: 'update',
          ref: pDoc.ref,
          data: {
            branchId: params.newBranchId,
            branchName: cleanBranchName,
            updatedByEmail: actorEmail,
            updatedAt: now,
          },
        });
      }
    }

    // Commit core employee + active registry + birthday profile together first
    const coreBatch = writeBatch(db);
    for (const op of coreOps) {
      if (op.kind === 'update') {
        coreBatch.update(op.ref, op.data);
      } else {
        coreBatch.set(op.ref, op.data);
      }
    }
    await coreBatch.commit();

    // Commit migrated incentive / summary / payout docs in chunks of 380
    for (let i = 0; i < secondaryOps.length; i += 380) {
      const wb = writeBatch(db);
      for (const op of secondaryOps.slice(i, i + 380)) {
        if (op.kind === 'update') {
          wb.update(op.ref, op.data);
        } else {
          wb.set(op.ref, op.data);
        }
      }
      await wb.commit();
    }

    // Non-blocking refresh of cross-branch department leaderboards for affected months
    if (plan.affectedMonthKeys.length > 0 && params.allEmployees && params.allEmployees.length > 0) {
      try {
        const updatedEmpList = params.allEmployees.map((e) =>
          e.employeeId === params.employee.employeeId
            ? { ...e, branchId: params.newBranchId, branchName: cleanBranchName }
            : e,
        );
        const allPublishedSnap = await getDocs(collection(db, 'published_incentives'));
        const allPublished = allPublishedSnap.docs.map((d) => d.data() as PublishedIncentive);
        await recomputeAndSaveDepartmentRankings({
          monthKeys: plan.affectedMonthKeys,
          employees: updatedEmpList,
          incentives: allPublished,
          visibilitySettings,
        });
      } catch (rankErr) {
        console.warn('Department leaderboard refresh skipped after branch transfer:', rankErr);
      }
    }

    const carryNote =
      plan.recordsToMigrate.length > 0
        ? ` Carried forward ${plan.recordsToMigrate.length} previous-branch incentive record(s) totaling ${formatINRFromPaise(plan.migratedIncentivePaise)} across ${plan.affectedMonthKeys.join(', ')} into ${cleanBranchName}.`
        : '';

    await recordAuditLog({
      action: 'EMPLOYEE_BRANCH_TRANSFERRED',
      targetType: 'employee',
      targetId: params.employee.employeeId,
      summary: `Approved branch transfer for ${params.employee.employeeId} (${params.employee.fullName}): ${params.employee.branchName} -> ${cleanBranchName}.${carryNote}${params.reason ? ` Note: ${params.reason}` : ''}`,
    });

    return {
      migratedRecordsCount: plan.recordsToMigrate.length,
      migratedIncentivePaise: plan.migratedIncentivePaise,
      affectedMonthKeys: plan.affectedMonthKeys,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `employees/${params.employee.employeeId}`);
  }
}

export async function updateOwnEmployeeProfile(
  employeeId: string,
  updates: {
    phone?: string;
    address?: string;
    emergencyContact?: string;
    mustChangePassword?: boolean;
    photoDataUrl?: string;
    requireContactInfoOnLogin?: false;
    contactInfoVerifiedAt?: string;
  },
  options?: {
    newPasswordForReauth?: string;
  },
): Promise<void> {
  const payload: Record<string, string | boolean> = {
    updatedAt: new Date().toISOString().slice(0, 40),
  };
  if (typeof updates.phone === 'string') {
    payload.phone = updates.phone.trim().slice(0, 24);
  }
  if (typeof updates.address === 'string') {
    payload.address = updates.address.trim().slice(0, 240);
  }
  if (typeof updates.emergencyContact === 'string') {
    payload.emergencyContact = updates.emergencyContact.trim().slice(0, 120);
  }
  if (typeof updates.mustChangePassword === 'boolean') {
    payload.mustChangePassword = updates.mustChangePassword;
  }
  if (updates.requireContactInfoOnLogin === false) {
    payload.requireContactInfoOnLogin = false;
  }
  if (typeof updates.contactInfoVerifiedAt === 'string' && updates.contactInfoVerifiedAt.trim()) {
    payload.contactInfoVerifiedAt = updates.contactInfoVerifiedAt.trim().slice(0, 40);
  }
  if (typeof updates.photoDataUrl === 'string') {
    const trimmedPhoto = updates.photoDataUrl.trim();
    if (!isValidEmployeePhotoDataUrl(trimmedPhoto)) {
      throw new Error(
        'Invalid selfie photo format or size. Please capture a fresh selfie photo and try again.',
      );
    }
    payload.photoDataUrl = trimmedPhoto;
  }

  const targetRef = doc(db, 'employees', employeeId);
  const retryDelaysMs = [400, 900, 1500];
  let lastError: unknown = null;

  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    try {
      await updateDoc(targetRef, payload);
      return;
    } catch (err: unknown) {
      lastError = err;
      const code = (err as { code?: string })?.code || '';
      const isPermissionDenied = code === 'permission-denied';
      if (!isPermissionDenied || !auth.currentUser || attempt === retryDelaysMs.length) {
        break;
      }

      // Right after Firebase Auth updatePassword(), Firestore's active channel can briefly retain
      // the pre-change token. Refresh token + backoff, and on final retry re-sign-in cleanly if possible.
      try {
        if (
          attempt === retryDelaysMs.length - 1 &&
          options?.newPasswordForReauth &&
          auth.currentUser.email
        ) {
          await signInWithEmailAndPassword(
            auth,
            auth.currentUser.email,
            options.newPasswordForReauth,
          );
        }
        await auth.currentUser?.getIdToken(true);
      } catch {
        // Proceed with backoff retry
      }
      await sleepMs(retryDelaysMs[attempt]);
    }
  }

  handleFirestoreError(lastError, OperationType.UPDATE, `employees/${employeeId}`);
}

function toCleanTitleCase(raw: string): string {
  return raw
    .trim()
    .replace(/\s+/g, ' ')
    .split(' ')
    .map((word) => (word.length > 0 ? word[0].toUpperCase() + word.slice(1).toLowerCase() : ''))
    .join(' ');
}

/**
 * Super Admin–controlled ERP master registration:
 * - Registers ONLY missing branches and explicitly reviewed new employee candidates.
 * - NEVER auto-sets SMPL or any employee to INACTIVE without explicit Super Admin selection (`initialStatus`).
 * - NEVER overwrites existing employees' status or branch.
 */
export async function syncMastersFromErpRows(params: {
  missingBranches: string[];
  missingEmployees: Array<{
    salesmanNo: string;
    salesPersonName: string;
    erpBranchName: string;
    isSmplCandidate: boolean;
    initialStatus: 'ACTIVE' | 'INACTIVE';
  }>;
  existingBranches: Branch[];
  existingEmployees?: Employee[];
}): Promise<{ branchesCreated: number; employeesCreated: number }> {
  const now = new Date().toISOString();
  const branchLookup: Record<string, Branch> = {};
  for (const b of params.existingBranches) {
    branchLookup[b.branchName.trim().toUpperCase()] = b;
    branchLookup[b.branchCode.trim().toUpperCase()] = b;
    branchLookup[resolveCanonicalBranchName(b.branchName)] = b;
  }

  const existingEmpSet = new Set<string>(
    (params.existingEmployees || []).map((e) => sanitizeId(e.employeeId).toUpperCase()),
  );
  const existingSaleSet = new Set<string>(
    (params.existingEmployees || [])
      .map((e) => (e.saleId ? sanitizeId(e.saleId).toUpperCase() : ''))
      .filter(Boolean),
  );
  const existingLoginSet = new Set<string>(
    (params.existingEmployees || []).map((e) => sanitizeId(e.loginId).toUpperCase()),
  );

  const opGroups: Array<
    Array<{ ref: ReturnType<typeof doc>; data: Branch | Employee | ActiveAuthUidRecord }>
  > = [];
  let branchesCreated = 0;

  for (const rawBranch of params.missingBranches) {
    const cleanName = resolveCanonicalBranchName(rawBranch);
    if (!cleanName || branchLookup[cleanName]) continue;
    const branchCode = sanitizeId(cleanName).slice(0, 24);
    const branchDoc: Branch = {
      branchId: branchCode,
      branchCode,
      branchName: cleanName,
      city: toCleanTitleCase(cleanName.split(' ')[0] || cleanName).slice(0, 80),
      active: true,
      createdAt: now,
      updatedAt: now,
    };
    branchLookup[cleanName] = branchDoc;
    branchLookup[branchCode] = branchDoc;
    opGroups.push([{ ref: doc(db, 'branches', branchCode), data: branchDoc }]);
    branchesCreated += 1;
  }

  let employeesCreated = 0;
  let loginsProvisioned = 0;
  let authProviderDisabled = false;
  const seenSaleIds = new Set<string>();

  for (const emp of params.missingEmployees) {
    const cleanSaleId = sanitizeId(emp.salesmanNo).slice(0, 40);
    const saleKeyUpper = cleanSaleId.toUpperCase();
    // Strict safeguard: NEVER touch existing employee records or duplicate an existing Sale ID
    if (!cleanSaleId || seenSaleIds.has(saleKeyUpper) || existingSaleSet.has(saleKeyUpper)) continue;
    seenSaleIds.add(saleKeyUpper);

    // If another employee already uses cleanSaleId as their EMP ID, allocate a collision-safe
    // employeeId (SALES_<saleId>) while binding saleId = cleanSaleId so future uploads match 100%.
    let employeeId = cleanSaleId.slice(0, 64);
    if (existingEmpSet.has(employeeId.toUpperCase())) {
      let suffix = 1;
      let candidateEmpId = `SALES_${cleanSaleId}`.slice(0, 64);
      while (existingEmpSet.has(candidateEmpId.toUpperCase())) {
        suffix += 1;
        candidateEmpId = `SALES_${cleanSaleId}_${suffix}`.slice(0, 64);
      }
      employeeId = candidateEmpId;
    }
    existingEmpSet.add(employeeId.toUpperCase());
    existingSaleSet.add(saleKeyUpper);

    const branchKey = resolveCanonicalBranchName(emp.erpBranchName);
    const branch = branchLookup[branchKey] || branchLookup[sanitizeId(branchKey).slice(0, 24)];
    if (!branch) continue;

    let loginId = `HOM${employeeId}`.replace(/[^A-Z0-9_-]/gi, '').toUpperCase().slice(0, 40);
    if (loginId.length < 3) loginId = `HOM${loginId}00`.slice(0, 40);
    if (existingLoginSet.has(loginId)) {
      let lSuffix = 2;
      let altLogin = `${loginId.slice(0, 35)}_${lSuffix}`;
      while (existingLoginSet.has(altLogin)) {
        lSuffix += 1;
        altLogin = `${loginId.slice(0, 35)}_${lSuffix}`;
      }
      loginId = altLogin;
    }
    existingLoginSet.add(loginId);

    let authUid = '';
    let credentialsProvisioned = false;

    if (!authProviderDisabled) {
      try {
        const prov = await provisionEmployeeCredentials(loginId, DEFAULT_EMPLOYEE_PASSWORD);
        if (prov.status === 'AUTH_PROVIDER_DISABLED') {
          authProviderDisabled = true;
        } else if ((prov.status === 'CREATED' || prov.status === 'RECOVERED_EXISTING') && prov.uid) {
          authUid = prov.uid;
          credentialsProvisioned = true;
          loginsProvisioned += 1;
        }
      } catch (provErr) {
        const code = (provErr as { code?: string })?.code || '';
        if (code === 'auth/too-many-requests') {
          authProviderDisabled = true;
        }
        // Keep Firestore registration resilient even if individual auth provisioning fails
      }
    }

    const empDoc: Employee = {
      employeeId,
      saleId: cleanSaleId,
      loginId,
      authEmail: loginIdToAuthEmail(loginId),
      fullName: toCleanTitleCase(emp.salesPersonName || `Salesman ${cleanSaleId}`).slice(0, 120),
      branchId: branch.branchId,
      branchName: branch.branchName,
      designation: emp.isSmplCandidate ? 'Sales Executive (SMPL)' : 'Sales Executive',
      role: 'EMPLOYEE',
      // Explicitly controlled by Super Admin selection — NEVER auto-assigned based on SMPL naming
      status: emp.initialStatus,
      mustChangePassword: true,
      credentialsProvisioned,
      createdAt: now,
      updatedAt: now,
      ...(authUid ? { authUid } : {}),
    };
    const empPair: Array<{
      ref: ReturnType<typeof doc>;
      data: Branch | Employee | ActiveAuthUidRecord;
    }> = [{ ref: doc(db, 'employees', employeeId), data: empDoc }];
    if (authUid && emp.initialStatus === 'ACTIVE') {
      const activeEntry = buildActiveAuthUidRecord({
        authUid,
        employeeId,
        departmentId: '',
        branchId: branch.branchId,
        branchName: branch.branchName,
        isBranchManager: false,
        updatedAt: now,
      });
      empPair.push({ ref: doc(db, 'active_auth_uids', authUid), data: activeEntry });
    }
    opGroups.push(empPair);
    employeesCreated += 1;
  }

  try {
    // Chunk atomic groups at <= 400 operations so employee + active_auth_uids pairs NEVER split across batches
    let batchOps: Array<{
      ref: ReturnType<typeof doc>;
      data: Branch | Employee | ActiveAuthUidRecord;
    }> = [];
    const flushBatch = async () => {
      if (batchOps.length === 0) return;
      const wb = writeBatch(db);
      for (const op of batchOps) {
        wb.set(op.ref, op.data);
      }
      await wb.commit();
      batchOps = [];
    };

    for (const group of opGroups) {
      if (batchOps.length + group.length > 400) {
        await flushBatch();
      }
      batchOps.push(...group);
    }
    await flushBatch();

    await recordAuditLog({
      action: 'ERP_MASTERS_REGISTERED_BY_ADMIN',
      targetType: 'master_sync',
      targetId: `SYNC_${Date.now()}`,
      summary: `Super Admin registered ${branchesCreated} new branches and ${employeesCreated} new employee candidates (${loginsProvisioned} auto-provisioned with default first-login password).`,
    });

    return { branchesCreated, employeesCreated };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'employees');
  }
}

// --- PUBLISHED INCENTIVES & MONTHLY SUMMARIES ---
export async function listAllPublishedIncentives(
  optionsOrMaxDocs?: number | { monthKey?: string; maxDocs?: number; forceServer?: boolean },
): Promise<PublishedIncentive[]> {
  const maxDocs =
    typeof optionsOrMaxDocs === 'number' ? optionsOrMaxDocs : (optionsOrMaxDocs?.maxDocs ?? 6500);
  const monthKey =
    typeof optionsOrMaxDocs === 'object' ? optionsOrMaxDocs?.monthKey?.trim() || undefined : undefined;
  const forceServer =
    typeof optionsOrMaxDocs === 'object' ? optionsOrMaxDocs?.forceServer === true : false;

  try {
    if (monthKey) {
      const snap = await getDocsSmartCached(
        `published_incentives:${monthKey}`,
        query(
          collection(db, 'published_incentives'),
          where('monthKey', '==', monthKey),
          limit(maxDocs),
        ),
        { ttlMs: FIRESTORE_CACHE_TTL_MS.INCENTIVES, forceServer },
      );
      return snap.docs
        .map((d) => d.data() as PublishedIncentive)
        .sort((a, b) => (b.businessDate || '').localeCompare(a.businessDate || ''));
    }

    const snap = await getDocsSmartCached(
      'published_incentives:ALL',
      query(collection(db, 'published_incentives'), orderBy('businessDate', 'desc'), limit(maxDocs)),
      { ttlMs: FIRESTORE_CACHE_TTL_MS.INCENTIVES, forceServer },
    );
    return snap.docs.map((d) => d.data() as PublishedIncentive);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'published_incentives');
  }
}

export async function listAllMonthlySummaries(
  optionsOrMaxDocs?: number | { maxDocs?: number; forceServer?: boolean },
): Promise<MonthlySummary[]> {
  const maxDocs =
    typeof optionsOrMaxDocs === 'number' ? optionsOrMaxDocs : (optionsOrMaxDocs?.maxDocs ?? 3000);
  const forceServer =
    typeof optionsOrMaxDocs === 'object' ? optionsOrMaxDocs?.forceServer === true : false;
  try {
    const snap = await getDocsSmartCached(
      'monthly_summaries',
      query(collection(db, 'monthly_summaries'), orderBy('monthKey', 'desc'), limit(maxDocs)),
      { ttlMs: FIRESTORE_CACHE_TTL_MS.SUMMARIES, forceServer },
    );
    return snap.docs.map((d) => d.data() as MonthlySummary);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'monthly_summaries');
  }
}

export async function listImportBatches(
  optionsOrMaxDocs?: number | { maxDocs?: number; forceServer?: boolean },
): Promise<ImportBatch[]> {
  const maxDocs =
    typeof optionsOrMaxDocs === 'number' ? optionsOrMaxDocs : (optionsOrMaxDocs?.maxDocs ?? 100);
  const forceServer =
    typeof optionsOrMaxDocs === 'object' ? optionsOrMaxDocs?.forceServer === true : false;
  try {
    const snap = await getDocsSmartCached(
      'import_batches',
      query(collection(db, 'import_batches'), orderBy('createdAt', 'desc'), limit(maxDocs)),
      { ttlMs: FIRESTORE_CACHE_TTL_MS.BATCHES, forceServer },
    );
    return snap.docs.map((d) => d.data() as ImportBatch);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'import_batches');
  }
}

export async function listBatchRows(batchId: string): Promise<ImportBatchRow[]> {
  try {
    const snap = await getDocsWithCacheFallback(
      query(collection(db, 'import_batch_rows'), where('batchId', '==', batchId), limit(6500)),
    );
    return snap.docs
      .map((d) => d.data() as ImportBatchRow)
      .sort((a, b) => a.rowNumber - b.rowNumber);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'import_batch_rows');
  }
}

export async function listIncentiveVersions(
  optionsOrMaxDocs?: number | { maxDocs?: number; forceServer?: boolean },
): Promise<IncentiveVersion[]> {
  const maxDocs =
    typeof optionsOrMaxDocs === 'number' ? optionsOrMaxDocs : (optionsOrMaxDocs?.maxDocs ?? 250);
  const forceServer =
    typeof optionsOrMaxDocs === 'object' ? optionsOrMaxDocs?.forceServer === true : false;
  try {
    const snap = await getDocsSmartCached(
      'incentive_versions',
      query(collection(db, 'incentive_versions'), orderBy('archivedAt', 'desc'), limit(maxDocs)),
      { ttlMs: FIRESTORE_CACHE_TTL_MS.LOGS, forceServer },
    );
    return snap.docs.map((d) => d.data() as IncentiveVersion);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'incentive_versions');
  }
}

export async function listAuditLogs(
  optionsOrMaxDocs?: number | { maxDocs?: number; forceServer?: boolean },
): Promise<AuditLog[]> {
  const maxDocs =
    typeof optionsOrMaxDocs === 'number' ? optionsOrMaxDocs : (optionsOrMaxDocs?.maxDocs ?? 250);
  const forceServer =
    typeof optionsOrMaxDocs === 'object' ? optionsOrMaxDocs?.forceServer === true : false;
  try {
    const snap = await getDocsSmartCached(
      'audit_logs',
      query(collection(db, 'audit_logs'), orderBy('createdAt', 'desc'), limit(maxDocs)),
      { ttlMs: FIRESTORE_CACHE_TTL_MS.LOGS, forceServer },
    );
    return snap.docs.map((d) => d.data() as AuditLog);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'audit_logs');
  }
}

export async function linkVerifiedSaleIdsToEmployees(params: {
  links: Array<{ employeeId: string; saleId: string }>;
  employees: Employee[];
}): Promise<{ linkedCount: number; skippedCount: number; updatedEmployees: Employee[] }> {
  const user = auth.currentUser;
  if (!user) throw new Error('Super Admin authentication is required.');

  const empById = new Map<string, Employee>();
  const existingSaleOwner = new Map<string, string>();
  for (const emp of params.employees) {
    const idKey = emp.employeeId.trim().toUpperCase();
    empById.set(idKey, emp);
    if (emp.saleId && emp.saleId.trim()) {
      existingSaleOwner.set(sanitizeId(emp.saleId).toUpperCase(), idKey);
    }
  }

  const now = new Date().toISOString();
  const appliedMap = new Map<string, string>();
  let skippedCount = 0;

  type BatchOp =
    | { type: 'update'; ref: ReturnType<typeof doc>; data: Record<string, unknown> }
    | { type: 'set'; ref: ReturnType<typeof doc>; data: ActiveAuthUidRecord }
    | { type: 'delete'; ref: ReturnType<typeof doc> };

  const units: BatchOp[][] = [];

  for (const item of params.links) {
    const empKey = item.employeeId.trim().toUpperCase();
    const emp = empById.get(empKey);
    const cleanSaleId = sanitizeId(item.saleId).toUpperCase().slice(0, 40);

    if (!emp || !cleanSaleId || !/^[A-Z0-9_-]{1,40}$/.test(cleanSaleId)) {
      skippedCount += 1;
      continue;
    }

    const currentSaleId = emp.saleId ? sanitizeId(emp.saleId).toUpperCase() : '';
    if (currentSaleId === cleanSaleId) {
      skippedCount += 1;
      continue;
    }

    const owner = existingSaleOwner.get(cleanSaleId);
    if (owner && owner !== empKey) {
      skippedCount += 1;
      continue;
    }

    if (appliedMap.has(empKey)) {
      skippedCount += 1;
      continue;
    }

    existingSaleOwner.set(cleanSaleId, empKey);
    appliedMap.set(empKey, cleanSaleId);

    const unit: BatchOp[] = [
      {
        type: 'update',
        ref: doc(db, 'employees', emp.employeeId),
        data: {
          saleId: cleanSaleId,
          updatedAt: now,
        },
      },
    ];

    if (emp.authUid && emp.authUid.trim()) {
      const uidRef = doc(db, 'active_auth_uids', emp.authUid);
      if (emp.status === 'ACTIVE') {
        unit.push({
          type: 'set',
          ref: uidRef,
          data: buildActiveAuthUidRecord({
            authUid: emp.authUid,
            employeeId: emp.employeeId,
            departmentId: emp.departmentId,
            branchId: emp.branchId,
            branchName: emp.branchName,
            isBranchManager: emp.isBranchManager,
            updatedAt: now,
          }),
        });
      } else {
        unit.push({
          type: 'delete',
          ref: uidRef,
        });
      }
    }

    units.push(unit);
  }

  if (units.length > 0) {
    const MAX_OPS_PER_BATCH = 300;
    try {
      let currentBatch = writeBatch(db);
      let currentOps = 0;

      for (const unit of units) {
        if (currentOps + unit.length > MAX_OPS_PER_BATCH && currentOps > 0) {
          await currentBatch.commit();
          currentBatch = writeBatch(db);
          currentOps = 0;
        }
        for (const op of unit) {
          if (op.type === 'update') {
            currentBatch.update(op.ref, op.data);
          } else if (op.type === 'set') {
            currentBatch.set(op.ref, op.data);
          } else {
            currentBatch.delete(op.ref);
          }
          currentOps += 1;
        }
      }

      if (currentOps > 0) {
        await currentBatch.commit();
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'employees/link-sale-ids');
    }

    const sampleSummary = Array.from(appliedMap.entries())
      .slice(0, 6)
      .map(([empId, sId]) => `${empId}→${sId}`)
      .join(', ');
    await recordAuditLog({
      action: 'LINK_VERIFIED_SALE_IDS',
      targetType: 'employee',
      targetId: `LINK_${appliedMap.size}`,
      summary: `Linked verified Sales ID to ${appliedMap.size} Employee Master record(s): ${sampleSummary}${appliedMap.size > 6 ? ` (+${appliedMap.size - 6} more)` : ''}.`,
    });
  }

  const updatedEmployees = params.employees.map((emp) => {
    const linkedSaleId = appliedMap.get(emp.employeeId.trim().toUpperCase());
    return linkedSaleId ? { ...emp, saleId: linkedSaleId, updatedAt: now } : emp;
  });

  return {
    linkedCount: appliedMap.size,
    skippedCount,
    updatedEmployees,
  };
}

// --- STAGING, APPROVAL, REJECTION & TRANSACTION-LOCKED IDEMPOTENT PUBLISHING WORKFLOW ---
const PUBLISH_LOCK_STALE_MS = 5 * 60 * 1000;
const ADMIN_SAFE_MINI_BATCH_SIZE = 8;
const ADMIN_SAFE_CONCURRENT_BATCHES = 4;

function isCurrentUserMainOwner(): boolean {
  const u = auth.currentUser;
  return Boolean(
    u &&
      u.emailVerified === true &&
      (u.email || '').trim().toLowerCase() === MAIN_OWNER_EMAIL.toLowerCase(),
  );
}

function isPermissionDeniedError(err: unknown): boolean {
  const code = String((err as { code?: string })?.code || '').toLowerCase();
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    code === 'permission-denied' ||
    msg.includes('permission-denied') ||
    msg.includes('missing or insufficient permissions')
  );
}

async function updateDocWithAuthRetry(
  ref: ReturnType<typeof doc>,
  data: Record<string, unknown>,
): Promise<void> {
  try {
    await updateDoc(ref, data);
  } catch (err) {
    if (isPermissionDeniedError(err) && auth.currentUser) {
      await auth.currentUser.getIdToken(true).catch(() => undefined);
      await sleepMs(250);
      await updateDoc(ref, data);
      return;
    }
    throw err;
  }
}

async function diagnoseImportBatchPermissionError(
  batchId: string,
  stage: 'tx_lock' | 'get_batch' | 'update_lock',
  lockPatch?: Record<string, unknown>,
): Promise<string> {
  const user = auth.currentUser;
  if (!user) return `[stage=${stage}, signedIn=false]`;
  const parts: string[] = [`stage=${stage}`];

  try {
    const tokenResult = await user.getIdTokenResult(false);
    const claimEmail =
      typeof tokenResult.claims.email === 'string'
        ? tokenResult.claims.email.trim().toLowerCase()
        : '';
    const userEmail = (user.email || '').trim().toLowerCase();
    parts.push(
      `claimEmailOk=${Boolean(claimEmail)}`,
      `claimEmailMatch=${Boolean(claimEmail && userEmail && claimEmail === userEmail)}`,
      `claimUidMatch=${tokenResult.claims.user_id === user.uid || tokenResult.claims.sub === user.uid}`,
      `provider=${String(tokenResult.signInProvider || 'unknown')}`,
    );
  } catch {
    parts.push('claimRead=failed');
  }

  try {
    const adminSnap = await getDocFromServer(doc(db, 'admins', user.uid));
    if (!adminSnap.exists()) {
      parts.push('adminExists=false');
    } else {
      const a = adminSnap.data() as Record<string, unknown>;
      const adminEmail = typeof a.email === 'string' ? a.email.trim().toLowerCase() : '';
      const tokenEmail = (user.email || '').trim().toLowerCase();
      parts.push(
        `adminExists=true`,
        `active=${a.active === true}`,
        `roleOk=${a.role === 'SUPER_ADMIN'}`,
        `authType=${typeof a.authType === 'string' ? a.authType : 'missing'}`,
        `emailMatch=${Boolean(adminEmail && tokenEmail && adminEmail === tokenEmail)}`,
      );
    }
  } catch {
    parts.push('adminRead=denied');
  }

  try {
    const batchSnap = await getDocFromServer(doc(db, 'import_batches', batchId));
    if (!batchSnap.exists()) {
      parts.push('batchExists=false');
    } else {
      const existing = batchSnap.data() as Record<string, unknown>;
      const merged: Record<string, unknown> = lockPatch ? { ...existing, ...lockPatch } : existing;

      const required = [
        'batchId', 'fileName', 'fileSha256', 'businessDate', 'status',
        'totalRows', 'validRows', 'errorRows', 'duplicateRows', 'correctionRows',
        'totalIncentivePaise', 'uploadedByUid', 'uploadedByEmail', 'createdAt', 'updatedAt',
      ];
      const allowed = new Set([
        'batchId', 'fileName', 'fileSha256', 'importType', 'periodStart', 'periodEnd',
        'businessDate', 'status', 'overlapResolutionMode', 'totalRows', 'validRows', 'errorRows',
        'duplicateRows', 'correctionRows', 'overlapRows', 'supersededRows', 'branchTransferRows',
        'skippedBlankRows', 'skippedSummaryRows', 'totalIncentivePaise', 'totalSaleAmtPaise',
        'totalSaleQty', 'componentLabels', 'uploadedByUid', 'uploadedByEmail',
        'approvedByEmail', 'publishedByEmail', 'publishLockId', 'publishStartedAt',
        'publishAttemptCount', 'lastPublishError', 'rejectionReason', 'correctionNote',
        'createdAt', 'updatedAt',
      ]);
      const actionAAllowed = new Set([
        'fileName', 'importType', 'periodStart', 'periodEnd', 'businessDate',
        'status', 'overlapResolutionMode', 'totalRows', 'validRows', 'errorRows', 'duplicateRows',
        'correctionRows', 'overlapRows', 'supersededRows', 'branchTransferRows',
        'totalIncentivePaise', 'totalSaleAmtPaise', 'totalSaleQty',
        'approvedByEmail', 'publishedByEmail',
        'publishLockId', 'publishStartedAt', 'publishAttemptCount', 'lastPublishError',
        'rejectionReason', 'correctionNote', 'updatedAt',
      ]);

      const missing = required.filter((k) => !(k in merged));
      const extraKeys = Object.keys(merged).filter((k) => !allowed.has(k));
      const badPatchKeys = lockPatch
        ? Object.keys(lockPatch).filter((k) => !actionAAllowed.has(k))
        : [];

      const isNonEmptyStr = (v: unknown, max: number) =>
        typeof v === 'string' && v.length >= 1 && v.length <= max;
      const isOptStr = (obj: Record<string, unknown>, k: string, max: number) =>
        !(k in obj) || (typeof obj[k] === 'string' && (obj[k] as string).length <= max);
      const isOptNonNegInt = (obj: Record<string, unknown>, k: string) =>
        !(k in obj) ||
        (typeof obj[k] === 'number' && Number.isInteger(obj[k]) && (obj[k] as number) >= 0);
      const isOptInt = (obj: Record<string, unknown>, k: string) =>
        !(k in obj) || (typeof obj[k] === 'number' && Number.isInteger(obj[k]));
      const isOptNum = (obj: Record<string, unknown>, k: string) =>
        !(k in obj) || (typeof obj[k] === 'number' && Number.isFinite(obj[k]));
      const isIso = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
      const isValidIdStr = (v: unknown) =>
        typeof v === 'string' && v.length <= 128 && /^[a-zA-Z0-9_\-]+$/.test(v);

      const ruleFails: string[] = [];
      if (missing.length > 0) ruleFails.push(`missing:${missing.join('|')}`);
      if (extraKeys.length > 0) ruleFails.push(`extra:${extraKeys.join('|')}`);
      if (badPatchKeys.length > 0) ruleFails.push(`badPatch:${badPatchKeys.join('|')}`);
      if (!isValidIdStr(batchId)) ruleFails.push('pathBatchId');
      if (!isValidIdStr(merged.batchId)) ruleFails.push('batchId');
      if (merged.batchId !== batchId) ruleFails.push('batchIdMismatch');
      if (!isNonEmptyStr(merged.fileName, 180)) ruleFails.push(`fileName:${typeof merged.fileName}`);
      if (!isNonEmptyStr(merged.fileSha256, 128))
        ruleFails.push(`fileSha256:${typeof merged.fileSha256}:${String(merged.fileSha256 ?? '').length}`);
      if ('importType' in merged && !['DAILY', 'MONTHLY', 'CUSTOM_PERIOD'].includes(String(merged.importType)))
        ruleFails.push(`importType:${String(merged.importType)}`);
      if ('periodStart' in merged && !isIso(merged.periodStart))
        ruleFails.push(`periodStart:${String(merged.periodStart)}`);
      if ('periodEnd' in merged && !isIso(merged.periodEnd))
        ruleFails.push(`periodEnd:${String(merged.periodEnd)}`);
      if (!isNonEmptyStr(merged.businessDate, 20))
        ruleFails.push(`businessDate:${String(merged.businessDate)}`);
      if (!['UPLOADED', 'VALIDATED', 'APPROVED', 'PROCESSING', 'PUBLISHED', 'FAILED', 'REJECTED'].includes(String(merged.status)))
        ruleFails.push(`status:${String(merged.status)}`);
      if (
        'overlapResolutionMode' in merged &&
        !['BLOCK', 'SKIP_OVERLAP', 'RECONCILE_SUPERSEDE'].includes(String(merged.overlapResolutionMode))
      ) {
        ruleFails.push(`overlapResolutionMode:${String(merged.overlapResolutionMode)}`);
      }
      for (const k of ['totalRows', 'validRows', 'errorRows', 'duplicateRows', 'correctionRows']) {
        const v = merged[k];
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
          ruleFails.push(`${k}:${typeof v}:${String(v)}`);
        }
      }
      for (const k of [
        'overlapRows', 'supersededRows', 'branchTransferRows',
        'skippedBlankRows', 'skippedSummaryRows', 'publishAttemptCount',
      ]) {
        if (!isOptNonNegInt(merged, k)) ruleFails.push(`${k}:${typeof merged[k]}:${String(merged[k])}`);
      }
      if (typeof merged.totalIncentivePaise !== 'number' || !Number.isInteger(merged.totalIncentivePaise)) {
        ruleFails.push(`totalIncentivePaise:${typeof merged.totalIncentivePaise}:${String(merged.totalIncentivePaise)}`);
      }
      if (!isOptInt(merged, 'totalSaleAmtPaise')) {
        ruleFails.push(`totalSaleAmtPaise:${typeof merged.totalSaleAmtPaise}:${String(merged.totalSaleAmtPaise)}`);
      }
      if (!isOptNum(merged, 'totalSaleQty')) {
        ruleFails.push(`totalSaleQty:${typeof merged.totalSaleQty}:${String(merged.totalSaleQty)}`);
      }
      if ('componentLabels' in merged) {
        const cl = merged.componentLabels;
        if (!cl || typeof cl !== 'object' || Array.isArray(cl)) {
          ruleFails.push(`componentLabels:${typeof cl}`);
        } else {
          const clObj = cl as Record<string, unknown>;
          const clKeys = Object.keys(clObj);
          const expected = ['component1', 'component2', 'component3'];
          if (clKeys.length !== 3 || !expected.every((k) => k in clObj)) {
            ruleFails.push(`componentLabelsKeys:${clKeys.join('|')}`);
          } else {
            for (const k of expected) {
              if (!isNonEmptyStr(clObj[k], 80)) {
                ruleFails.push(`componentLabels.${k}:${String(clObj[k] ?? '').length}`);
              }
            }
          }
        }
      }
      if (!isNonEmptyStr(merged.uploadedByUid, 128)) ruleFails.push('uploadedByUid');
      if (!isNonEmptyStr(merged.uploadedByEmail, 180)) ruleFails.push('uploadedByEmail');
      if (!isOptStr(merged, 'approvedByEmail', 180)) ruleFails.push('approvedByEmail');
      if (!isOptStr(merged, 'publishedByEmail', 180)) ruleFails.push('publishedByEmail');
      if (!isOptStr(merged, 'publishLockId', 128)) ruleFails.push('publishLockId');
      if (!isOptStr(merged, 'publishStartedAt', 40)) ruleFails.push('publishStartedAt');
      if (!isOptStr(merged, 'lastPublishError', 300)) ruleFails.push('lastPublishError');
      if (!isOptStr(merged, 'rejectionReason', 300)) ruleFails.push('rejectionReason');
      if (!isOptStr(merged, 'correctionNote', 300)) ruleFails.push('correctionNote');
      if (!isNonEmptyStr(merged.createdAt, 40)) ruleFails.push(`createdAt:${String(merged.createdAt)}`);
      if (!isNonEmptyStr(merged.updatedAt, 40)) ruleFails.push(`updatedAt:${String(merged.updatedAt)}`);

      parts.push(`batchStatus=${typeof existing.status === 'string' ? existing.status : 'unknown'}`);
      parts.push(`keys=${Object.keys(existing).length}`);
      parts.push(`ruleFails=${ruleFails.length > 0 ? ruleFails.join(';') : 'NONE'}`);
      if (existing.totalIncentivePaise !== undefined) {
        parts.push(`totInc=${String(existing.totalIncentivePaise)}`);
      }
      if (existing.totalSaleAmtPaise !== undefined) {
        parts.push(`totSale=${String(existing.totalSaleAmtPaise)}`);
      }
      if (existing.totalSaleQty !== undefined) {
        parts.push(`totQty=${String(existing.totalSaleQty)}`);
      }
      if (existing.importType !== undefined) {
        parts.push(`impType=${String(existing.importType)}`);
      }
    }
  } catch {
    parts.push('batchRead=denied');
  }

  return `[${parts.join(', ')}]`;
}

async function commitWriteOpsInSafeMiniBatches(
  ops: Array<{ type: 'set'; ref: ReturnType<typeof doc>; data: unknown } | { type: 'delete'; ref: ReturnType<typeof doc> }>,
): Promise<void> {
  if (ops.length === 0) return;

  const chunks: Array<typeof ops> = [];
  for (let i = 0; i < ops.length; i += ADMIN_SAFE_MINI_BATCH_SIZE) {
    chunks.push(ops.slice(i, i + ADMIN_SAFE_MINI_BATCH_SIZE));
  }

  const commitSingleOp = async (
    op: (typeof ops)[number],
  ): Promise<void> => {
    try {
      if (op.type === 'set') {
        await setDoc(op.ref, op.data);
      } else {
        await deleteDoc(op.ref);
      }
    } catch (err) {
      if (isPermissionDeniedError(err) && auth.currentUser) {
        await auth.currentUser.getIdToken(true).catch(() => undefined);
        await sleepMs(250);
        if (op.type === 'set') {
          await setDoc(op.ref, op.data);
        } else {
          await deleteDoc(op.ref);
        }
        return;
      }
      throw err;
    }
  };

  for (let c = 0; c < chunks.length; c += ADMIN_SAFE_CONCURRENT_BATCHES) {
    const wave = chunks.slice(c, c + ADMIN_SAFE_CONCURRENT_BATCHES);
    await Promise.all(
      wave.map(async (chunk) => {
        const wb = writeBatch(db);
        for (const op of chunk) {
          if (op.type === 'set') {
            wb.set(op.ref, op.data);
          } else {
            wb.delete(op.ref);
          }
        }
        try {
          await wb.commit();
        } catch (batchErr) {
          if (isPermissionDeniedError(batchErr) && auth.currentUser) {
            await auth.currentUser.getIdToken(true).catch(() => undefined);
          }
          // Fall back per-op so Firestore's 20-lookup batch cap for non-Owner Admins never blocks uploads
          for (const op of chunk) {
            await commitSingleOp(op);
          }
        }
      }),
    );
  }
}

export async function stageValidatedBatch(params: {
  fileName: string;
  fileSha256: string;
  importType: ImportType;
  periodStart: string;
  periodEnd: string;
  businessDate: string;
  overlapResolutionMode?: OverlapResolutionMode;
  skippedBlankRows: number;
  skippedSummaryRows: number;
  componentLabels: ComponentLabels;
  rows: Omit<ImportBatchRow, 'rowId' | 'batchId' | 'createdAt'>[];
}): Promise<{ batch: ImportBatch; rows: ImportBatchRow[] }> {
  const user = auth.currentUser;
  if (!user) throw new Error('Super Admin authentication is required.');

  const overlapResolutionMode: OverlapResolutionMode = params.overlapResolutionMode || 'BLOCK';
  const overlapRowsCount = params.rows.filter((r) => r.validationStatus === 'PERIOD_OVERLAP').length;
  if (overlapRowsCount > 0 && overlapResolutionMode === 'BLOCK') {
    throw new Error(
      `Cannot stage batch: ${overlapRowsCount} row(s) have unresolved period overlap conflicts with existing published records.`,
    );
  }
  const missingReconcileReason = params.rows.some(
    (r) => r.resolution === 'SUPERSEDE_CONFLICTS' && (r.correctionReason || '').trim().length < 4,
  );
  if (missingReconcileReason) {
    throw new Error(
      'Cannot stage batch: Reconcile & Supersede rows require a mandatory audit reason (min 4 characters).',
    );
  }

  const now = new Date().toISOString();
  const batchId = generateRecordId('BATCH');

  const stagedRows: ImportBatchRow[] = params.rows.map((r) => ({
    ...r,
    rowId: `${batchId}_R${r.rowNumber}`,
    batchId,
    createdAt: now,
  }));

  const validRows = stagedRows.filter((r) => r.validationStatus === 'VALID').length;
  const errorRows = stagedRows.filter((r) => r.validationStatus === 'ERROR').length;
  const duplicateRows = stagedRows.filter(
    (r) => r.validationStatus === 'DUPLICATE_IN_FILE' || r.validationStatus === 'EXISTS_PUBLISHED',
  ).length;
  const correctionRows = stagedRows.filter((r) => r.resolution === 'CORRECTION').length;
  const supersededRows = stagedRows.filter((r) => r.resolution === 'SUPERSEDE_CONFLICTS').length;
  const branchTransferRows = stagedRows.filter(
    (r) => r.validationStatus === 'BRANCH_TRANSFER',
  ).length;
  const actionableStagedRows = stagedRows.filter(
    (r) =>
      r.resolution === 'PUBLISH_NEW' ||
      r.resolution === 'CORRECTION' ||
      r.resolution === 'SUPERSEDE_CONFLICTS',
  );
  const totalIncentivePaise = Math.round(
    actionableStagedRows.reduce((acc, r) => acc + r.totalPaise, 0),
  );
  const totalSaleAmtPaise = Math.round(
    actionableStagedRows.reduce((acc, r) => acc + (r.totalSaleAmtPaise || 0), 0),
  );
  const totalSaleQty =
    Math.round(actionableStagedRows.reduce((acc, r) => acc + (r.totalSaleQty || 0), 0) * 100) / 100;

  const batchDoc: ImportBatch = {
    batchId,
    fileName: params.fileName.slice(0, 180),
    fileSha256: params.fileSha256.slice(0, 128),
    importType: params.importType,
    periodStart: params.periodStart,
    periodEnd: params.periodEnd,
    businessDate: params.businessDate.slice(0, 20),
    status: 'VALIDATED',
    overlapResolutionMode,
    totalRows: stagedRows.length,
    validRows,
    errorRows,
    duplicateRows,
    correctionRows,
    overlapRows: overlapRowsCount,
    supersededRows,
    branchTransferRows,
    skippedBlankRows: params.skippedBlankRows,
    skippedSummaryRows: params.skippedSummaryRows,
    totalIncentivePaise,
    totalSaleAmtPaise,
    totalSaleQty,
    componentLabels: params.componentLabels,
    uploadedByUid: user.uid,
    uploadedByEmail: (user.email || 'admin').slice(0, 180),
    createdAt: now,
    updatedAt: now,
  };

  try {
    const stageWriteOps: Array<{ type: 'set'; ref: ReturnType<typeof doc>; data: ImportBatch | ImportBatchRow }> = [
      { type: 'set', ref: doc(db, 'import_batches', batchId), data: batchDoc },
      ...stagedRows.map((row) => ({
        type: 'set' as const,
        ref: doc(db, 'import_batch_rows', row.rowId),
        data: row,
      })),
    ];

    await commitWriteOpsInSafeMiniBatches(stageWriteOps);

    await recordAuditLog({
      action: 'IMPORT_BATCH_STAGED',
      targetType: 'import_batch',
      targetId: batchId,
      summary: `Staged ${params.importType} batch ${params.fileName} (${params.periodStart} to ${params.periodEnd}; mode=${overlapResolutionMode}; ${validRows} valid, ${correctionRows} corrections, ${supersededRows} reconcile-supersede, ${errorRows} errors)`,
    });

    return { batch: batchDoc, rows: stagedRows };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `import_batches/${batchId}`);
  }
}

export async function approveImportBatch(batchId: string): Promise<void> {
  const user = auth.currentUser;
  if (!user) throw new Error('Authentication required.');
  const now = new Date().toISOString();
  try {
    await updateDocWithAuthRetry(doc(db, 'import_batches', batchId), {
      status: 'APPROVED',
      approvedByEmail: (user.email || 'admin').slice(0, 180),
      updatedAt: now,
    });
    await recordAuditLog({
      action: 'IMPORT_BATCH_APPROVED',
      targetType: 'import_batch',
      targetId: batchId,
      summary: `Approved import batch ${batchId} for publishing`,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `import_batches/${batchId}`);
  }
}

export async function rejectImportBatch(batchId: string, reason: string): Promise<void> {
  const now = new Date().toISOString();
  try {
    await updateDocWithAuthRetry(doc(db, 'import_batches', batchId), {
      status: 'REJECTED',
      rejectionReason: reason.trim().slice(0, 300) || 'Rejected by Super Admin during review.',
      updatedAt: now,
    });
    await recordAuditLog({
      action: 'IMPORT_BATCH_REJECTED',
      targetType: 'import_batch',
      targetId: batchId,
      summary: `Rejected import batch ${batchId}: ${reason.trim().slice(0, 200)}`,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `import_batches/${batchId}`);
  }
}

/**
 * Safe Transaction-Locked, Idempotent & Retryable Publishing (Issues 4 & 5):
 * 1. Acquires atomic `APPROVED/FAILED -> PROCESSING` lock via Firestore `runTransaction`.
 * 2. Supports Option A (`SKIP_OVERLAP`) & Option B (`RECONCILE_SUPERSEDE` soft-marking prior records `SUPERSEDED`).
 * 3. Uses deterministic IDs for `published_incentives`, `incentive_versions`, `monthly_summaries`, and `notifications`
 *    so retries after partial failure NEVER duplicate incentives, versions, or notifications.
 * 4. Transitions batch to `FAILED` with `lastPublishError` on any error so Super Admin can safely retry.
 */
export async function publishApprovedBatch(params: {
  batch: ImportBatch;
  rows: ImportBatchRow[];
  employeesById: Record<string, Employee>;
}): Promise<{ publishedCount: number; correctedCount: number; supersededCount: number }> {
  const user = auth.currentUser;
  if (!user) throw new Error('Authentication required.');

  const actionableRows = params.rows.filter(
    (r) =>
      (r.resolution === 'PUBLISH_NEW' && r.validationStatus === 'VALID') ||
      (r.resolution === 'CORRECTION' && r.validationStatus === 'EXISTS_PUBLISHED') ||
      (r.resolution === 'SUPERSEDE_CONFLICTS' && r.validationStatus === 'PERIOD_OVERLAP'),
  );

  if (actionableRows.length === 0) {
    throw new Error('No publishable, correction, or reconciled rows exist in this batch.');
  }

  const batchRef = doc(db, 'import_batches', params.batch.batchId);
  const lockId = generateRecordId('LOCK');
  const now = new Date().toISOString();

  const buildLockUpdate = (current: ImportBatch) => {
    if (current.status === 'PUBLISHED') {
      throw new Error(`Batch ${params.batch.batchId} is already PUBLISHED.`);
    }
    if (current.status === 'REJECTED') {
      throw new Error(`Batch ${params.batch.batchId} was REJECTED and cannot be published.`);
    }
    if (current.status === 'PROCESSING') {
      const startedMs = current.publishStartedAt ? Date.parse(current.publishStartedAt) : 0;
      const isStale = startedMs > 0 && Date.now() - startedMs > PUBLISH_LOCK_STALE_MS;
      if (!isStale) {
        throw new Error(
          `Batch ${params.batch.batchId} is currently PROCESSING in another session. Please wait before retrying.`,
        );
      }
    } else if (current.status !== 'APPROVED' && current.status !== 'FAILED') {
      throw new Error(
        `Batch ${params.batch.batchId} must be APPROVED (or FAILED for retry) before publishing. Current status: ${current.status}.`,
      );
    }

    const nextAttempts =
      typeof current.publishAttemptCount === 'number' &&
      Number.isInteger(current.publishAttemptCount) &&
      current.publishAttemptCount >= 0
        ? current.publishAttemptCount + 1
        : 1;

    const lockPatch = {
      status: 'PROCESSING' as const,
      publishLockId: lockId,
      publishStartedAt: now,
      publishAttemptCount: nextAttempts,
      lastPublishError: '',
      updatedAt: now,
    };

    return {
      lockPatch,
      nextBatch: {
        ...current,
        ...lockPatch,
      },
    };
  };

  const acquireLockViaTransaction = async (): Promise<ImportBatch> => {
    return runTransaction(db, async (tx) => {
      const snap = await tx.get(batchRef);
      if (!snap.exists()) {
        throw new Error(`Import batch ${params.batch.batchId} not found.`);
      }
      const { lockPatch, nextBatch } = buildLockUpdate(snap.data() as ImportBatch);
      tx.update(batchRef, lockPatch);
      return nextBatch;
    });
  };

  // STEP 1: Acquire atomic publish lock via runTransaction (prevents concurrent double-publish),
  // with ID-token refresh retry and non-transactional server-read + updateDoc fallback for
  // assigned Password Admins when Firestore's transaction channel rejects with permission-denied.
  let lockedBatch: ImportBatch;
  try {
    try {
      lockedBatch = await acquireLockViaTransaction();
    } catch (txErr) {
      if (!isPermissionDeniedError(txErr)) {
        throw txErr;
      }
      await user.getIdToken(true).catch(() => undefined);
      await sleepMs(250);
      try {
        lockedBatch = await acquireLockViaTransaction();
      } catch (txRetryErr) {
        if (!isPermissionDeniedError(txRetryErr)) {
          throw txRetryErr;
        }
        let serverSnap;
        try {
          serverSnap = await getDocFromServer(batchRef);
        } catch (getErr) {
          if (isPermissionDeniedError(getErr)) {
            const diag = await diagnoseImportBatchPermissionError(params.batch.batchId, 'get_batch');
            throw new Error(
              `${getErr instanceof Error ? getErr.message : String(getErr)} ${diag}`,
            );
          }
          throw getErr;
        }
        if (!serverSnap.exists()) {
          throw new Error(`Import batch ${params.batch.batchId} not found.`);
        }
        const { lockPatch, nextBatch } = buildLockUpdate(serverSnap.data() as ImportBatch);
        try {
          await updateDocWithAuthRetry(batchRef, lockPatch);
        } catch (updErr) {
          if (isPermissionDeniedError(updErr)) {
            const diag = await diagnoseImportBatchPermissionError(
              params.batch.batchId,
              'update_lock',
              lockPatch,
            );
            throw new Error(
              `${updErr instanceof Error ? updErr.message : String(updErr)} ${diag}`,
            );
          }
          throw updErr;
        }
        lockedBatch = nextBatch;
      }
    }
  } catch (error) {
    if (error instanceof Error && !isPermissionDeniedError(error)) {
      throw error;
    }
    handleFirestoreError(error, OperationType.UPDATE, `import_batches/${params.batch.batchId}`);
  }

  const labels: ComponentLabels = lockedBatch.componentLabels || {
    component1: 'New Items Sale',
    component2: 'Old Items Sale',
    component3: 'Other Items Sale',
  };

  try {
    // Scope published_incentives fetch strictly to the month(s) touched by this batch to save Firestore reads
    const batchMonthKeys = new Set<string>();
    for (const row of actionableRows) {
      const mk = (row.periodStart || row.businessDate || '').slice(0, 7);
      if (/^\d{4}-\d{2}$/.test(mk)) batchMonthKeys.add(mk);
    }
    const fallbackBatchMk = (lockedBatch.periodStart || lockedBatch.businessDate || '').slice(0, 7);
    if (batchMonthKeys.size === 0 && /^\d{4}-\d{2}$/.test(fallbackBatchMk)) {
      batchMonthKeys.add(fallbackBatchMk);
    }

    // Pre-check Payroll Locks so Admins get an actionable message instead of raw PERMISSION_DENIED
    if (batchMonthKeys.size > 0) {
      try {
        const lockSnap = await getDoc(doc(db, 'portal_settings', 'payroll_locks'));
        if (lockSnap.exists()) {
          const lockData = lockSnap.data() as { lockedMonths?: unknown };
          if (Array.isArray(lockData.lockedMonths)) {
            const lockedSet = new Set(lockData.lockedMonths.map((m) => String(m || '').trim()));
            const blockedMonths = Array.from(batchMonthKeys).filter((mk) => lockedSet.has(mk));
            if (blockedMonths.length > 0) {
              throw new Error(
                `Payroll-Locked: Month ${blockedMonths.join(', ')} is locked by the Main Owner. Unlock it in Pro Insights & Loans before publishing incentives.`,
              );
            }
          }
        }
      } catch (lockErr) {
        if (lockErr instanceof Error && lockErr.message.startsWith('Payroll-Locked:')) {
          throw lockErr;
        }
      }
    }

    const fetchScopedPublished = async (): Promise<PublishedIncentive[]> => {
      if (batchMonthKeys.size === 0) return listAllPublishedIncentives();
      const lists = await Promise.all(
        Array.from(batchMonthKeys).map((mk) =>
          listAllPublishedIncentives({ monthKey: mk, forceServer: true }),
        ),
      );
      return lists.flat();
    };

    // Fetch current published records (scoped to target month(s)), visibility settings, and any existing versions/notifications for this batch in parallel
    const [existingPublishedList, visibilitySettings, existingBatchVersionsSnap, existingBatchNotifsSnap] =
      await Promise.all([
        fetchScopedPublished(),
        fetchPortalVisibilitySettings(),
        getDocs(query(collection(db, 'incentive_versions'), where('batchId', '==', lockedBatch.batchId))),
        getDocs(query(collection(db, 'notifications'), where('batchId', '==', lockedBatch.batchId))),
      ]);
    const publishedMap = new Map<string, PublishedIncentive>();
    for (const rec of existingPublishedList) {
      publishedMap.set(rec.recordId, rec);
    }
    const existingVersionIds = new Set<string>(existingBatchVersionsSnap.docs.map((d) => d.id));
    const existingNotifIds = new Set<string>(existingBatchNotifsSnap.docs.map((d) => d.id));
    const queuedNotifIds = new Set<string>();

    const batchImportType: ImportType = lockedBatch.importType || 'DAILY';
    const batchPeriodStart = lockedBatch.periodStart || lockedBatch.businessDate;
    const batchPeriodEnd = lockedBatch.periodEnd || lockedBatch.businessDate;

    // Hard overlap safety check & conflict collection
    const conflictsByRowNumber = new Map<number, PublishedIncentive[]>();
    for (const row of actionableRows) {
      const rowImportType: ImportType = row.importType || batchImportType;
      const rowStart = row.periodStart || batchPeriodStart;
      const rowEnd = row.periodEnd || batchPeriodEnd;
      const recordId = getIncentiveRecordKey(rowImportType, rowStart, rowEnd, row.employeeId);
      const conflicts = detectPeriodOverlapsForEmployee({
        employeeId: row.employeeId,
        incomingImportType: rowImportType,
        incomingStart: rowStart,
        incomingEnd: rowEnd,
        incomingRecordKey: recordId,
        publishedIncentives: existingPublishedList,
      });

      if (conflicts.length > 0) {
        if (row.resolution === 'SUPERSEDE_CONFLICTS') {
          const reason = (row.correctionReason || '').trim();
          if (reason.length < 4) {
            throw new Error(
              `Publish blocked: Salesman No ${row.employeeId} reconciliation requires a mandatory audit reason (min 4 characters).`,
            );
          }
          const matchingDocs = conflicts
            .map((c) => publishedMap.get(c.conflictingRecordId))
            .filter((d): d is PublishedIncentive => Boolean(d && d.status === 'PUBLISHED'));
          conflictsByRowNumber.set(row.rowNumber, matchingDocs);
        } else {
          throw new Error(
            `Publish blocked: Salesman No ${row.employeeId} (${rowImportType} ${rowStart} to ${rowEnd}) overlaps existing published ${conflicts[0].conflictingImportType} record (${conflicts[0].conflictingPeriodStart} to ${conflicts[0].conflictingPeriodEnd}).`,
          );
        }
      }
    }

    let publishedCount = 0;
    let correctedCount = 0;
    let supersededCount = 0;
    const affectedSummaryKeys = new Map<string, { employee: Employee; monthKey: string }>();
    const pendingSets: Array<{ ref: ReturnType<typeof doc>; data: unknown }> = [];

    for (const row of actionableRows) {
      const emp = params.employeesById[sanitizeId(row.employeeId)];
      if (!emp) continue;

      const rowImportType: ImportType = row.importType || batchImportType;
      const rowStart = row.periodStart || batchPeriodStart;
      const rowEnd = row.periodEnd || batchPeriodEnd;
      const recordId = getIncentiveRecordKey(rowImportType, rowStart, rowEnd, row.employeeId);
      const businessDate = rowImportType === 'DAILY' ? rowStart : rowEnd;
      const monthKey = rowStart.slice(0, 7);

      // O(1) in-memory lookup from full pre-fetched publishedMap (avoids thousands of sequential getDoc calls on 5,000+ row batches)
      const existingRec = publishedMap.get(recordId) || null;

      // Retry idempotency: if this exact batch already wrote this record in a previous partial attempt, skip rewriting record/version
      const alreadyAppliedByThisBatch = existingRec?.batchId === lockedBatch.batchId;

      if (!alreadyAppliedByThisBatch) {
        // Option B Reconciliation: Soft-supersede conflicting prior published records (NEVER delete!)
        if (row.resolution === 'SUPERSEDE_CONFLICTS') {
          const conflictingDocs = conflictsByRowNumber.get(row.rowNumber) || [];
          const supersedeReason = (row.correctionReason || 'Reconciled by Super Admin').trim().slice(0, 240);
          for (const prior of conflictingDocs) {
            const supersededDoc: PublishedIncentive = {
              ...prior,
              status: 'SUPERSEDED',
              supersededByBatchId: lockedBatch.batchId,
              supersededByRecordId: recordId,
              supersededAt: now,
              supersededReason: supersedeReason,
            };
            pendingSets.push({
              ref: doc(db, 'published_incentives', prior.recordId),
              data: supersededDoc,
            });
            publishedMap.set(prior.recordId, supersededDoc);
            affectedSummaryKeys.set(`${emp.employeeId}_${prior.monthKey}`, {
              employee: emp,
              monthKey: prior.monthKey,
            });
            supersededCount += 1;
          }
        }

        if (existingRec && existingRec.status === 'PUBLISHED' && row.resolution !== 'CORRECTION') {
          // Strict safeguard: never silently overwrite previously published records
          continue;
        }

        if (existingRec && existingRec.status === 'PUBLISHED' && row.resolution === 'CORRECTION') {
          const { updatedRecord, versionSnapshot } = applyPublishedCorrection({
            existingRecord: existingRec,
            newComponent1Paise: row.component1Paise,
            newComponent2Paise: row.component2Paise,
            newComponent3Paise: row.component3Paise,
            newSaleAmt1Paise: row.saleAmt1Paise ?? 0,
            newSaleQty1: row.saleQty1 ?? 0,
            newSaleAmt2Paise: row.saleAmt2Paise ?? 0,
            newSaleQty2: row.saleQty2 ?? 0,
            newSaleAmt3Paise: row.saleAmt3Paise ?? 0,
            newSaleQty3: row.saleQty3 ?? 0,
            newTotalSaleAmtPaise: row.totalSaleAmtPaise ?? 0,
            newTotalSaleQty: row.totalSaleQty ?? 0,
            correctionReason: row.correctionReason || 'Approved batch correction',
            batchId: lockedBatch.batchId,
            actorEmail: user.email || 'admin',
            now,
            employeeName: emp.fullName,
            branchId: emp.branchId,
            branchName: emp.branchName,
            authUid: emp.authUid || '',
          });

          const deterministicVerId = getDeterministicVersionId(recordId, lockedBatch.batchId);
          if (!existingVersionIds.has(deterministicVerId)) {
            existingVersionIds.add(deterministicVerId);
            pendingSets.push({
              ref: doc(db, 'incentive_versions', deterministicVerId),
              data: { ...versionSnapshot, versionId: deterministicVerId },
            });
          }

          const updatedWithVisibility: PublishedIncentive = {
            ...updatedRecord,
            employeeVisible: isMonthVisibleToEmployees(monthKey, visibilitySettings),
          };
          pendingSets.push({
            ref: doc(db, 'published_incentives', recordId),
            data: updatedWithVisibility,
          });
          publishedMap.set(recordId, updatedWithVisibility);
          correctedCount += 1;
        } else {
          const saleAmt1Paise = row.saleAmt1Paise ?? 0;
          const saleQty1 = row.saleQty1 ?? 0;
          const saleAmt2Paise = row.saleAmt2Paise ?? 0;
          const saleQty2 = row.saleQty2 ?? 0;
          const saleAmt3Paise = row.saleAmt3Paise ?? 0;
          const saleQty3 = row.saleQty3 ?? 0;
          const totalSaleAmtPaise =
            row.totalSaleAmtPaise ?? saleAmt1Paise + saleAmt2Paise + saleAmt3Paise;
          const totalSaleQty =
            row.totalSaleQty ?? Math.round((saleQty1 + saleQty2 + saleQty3) * 100) / 100;

          const newRecord: PublishedIncentive = {
            recordId,
            importType: rowImportType,
            periodStart: rowStart,
            periodEnd: rowEnd,
            businessDate,
            monthKey,
            employeeId: emp.employeeId,
            authUid: emp.authUid || '',
            employeeName: emp.fullName,
            branchId: emp.branchId,
            branchName: emp.branchName,
            component1Label: labels.component1,
            component2Label: labels.component2,
            component3Label: labels.component3,
            component1Paise: row.component1Paise,
            component2Paise: row.component2Paise,
            component3Paise: row.component3Paise,
            totalPaise: row.totalPaise,
            saleAmt1Paise,
            saleQty1,
            saleAmt2Paise,
            saleQty2,
            saleAmt3Paise,
            saleQty3,
            totalSaleAmtPaise,
            totalSaleQty,
            status: 'PUBLISHED',
            version: 1,
            batchId: lockedBatch.batchId,
            employeeVisible: isMonthVisibleToEmployees(monthKey, visibilitySettings),
            publishedAt: now,
            publishedByEmail: (user.email || 'admin').slice(0, 180),
          };
          pendingSets.push({ ref: doc(db, 'published_incentives', recordId), data: newRecord });
          publishedMap.set(recordId, newRecord);
          publishedCount += 1;
        }
      }

      // Only DAILY and MONTHLY records affect monthly_summaries (CUSTOM_PERIOD stays logically separate!)
      if (rowImportType === 'DAILY' || rowImportType === 'MONTHLY') {
        affectedSummaryKeys.set(`${emp.employeeId}_${monthKey}`, { employee: emp, monthKey });
      }

      // Deterministic notification ID: 1 notification per unique employee per batch (prevents duplicates & eliminates 5,000+ reads)
      const notifId = getDeterministicNotificationId(lockedBatch.batchId, emp.employeeId);
      if (!existingNotifIds.has(notifId) && !queuedNotifIds.has(notifId)) {
        queuedNotifIds.add(notifId);
        const periodText =
          batchPeriodStart === batchPeriodEnd
            ? formatShortDate(batchPeriodStart)
            : `${formatShortDate(batchPeriodStart)} to ${formatShortDate(batchPeriodEnd)}`;
        const typeLabel = formatImportTypeLabel(rowImportType);

        const notif: EmployeeNotification = {
          notificationId: notifId,
          employeeId: emp.employeeId,
          authUid: emp.authUid || '',
          title:
            existingRec && row.resolution === 'CORRECTION'
              ? `${typeLabel} Revised`
              : `${typeLabel} Published`,
          message:
            existingRec && row.resolution === 'CORRECTION'
              ? `Your ${typeLabel.toLowerCase()} for ${periodText} has been revised and published.`
              : `Your ${typeLabel.toLowerCase()} for ${periodText} is now available in your statement.`,
          importType: rowImportType,
          periodStart: batchPeriodStart,
          periodEnd: batchPeriodEnd,
          businessDate,
          batchId: lockedBatch.batchId,
          read: false,
          createdAt: now,
        };
        pendingSets.push({ ref: doc(db, 'notifications', notifId), data: notif });
      }
    }

    // Recompute affected monthly_summaries cleanly from post-publish PUBLISHED records only (ZERO double counting)
    const allPostPublishRecords = Array.from(publishedMap.values());
    const pendingDeletes: Array<ReturnType<typeof doc>> = [];
    const affectedMonthKeySet = new Set<string>();
    for (const [summaryId, info] of affectedSummaryKeys.entries()) {
      affectedMonthKeySet.add(info.monthKey);
      const summaryDoc = buildMonthlySummaryDocument({
        records: allPostPublishRecords,
        employee: info.employee,
        monthKey: info.monthKey,
        now,
      });
      if (summaryDoc.sourceType === 'NO_DATA') {
        if (isCurrentUserMainOwner()) {
          pendingDeletes.push(doc(db, 'monthly_summaries', summaryId));
        } else {
          // Assigned Admins cannot hard-delete monthly_summaries under firestore.rules;
          // updating to sourceType='NO_DATA' preserves auditability and hides the empty row everywhere.
          pendingSets.push({
            ref: doc(db, 'monthly_summaries', summaryId),
            data: {
              ...summaryDoc,
              employeeVisible: false,
            },
          });
        }
      } else {
        pendingSets.push({
          ref: doc(db, 'monthly_summaries', summaryId),
          data: {
            ...summaryDoc,
            employeeVisible: isMonthVisibleToEmployees(info.monthKey, visibilitySettings),
          },
        });
      }
    }

    await commitWriteOpsInSafeMiniBatches([
      ...pendingSets.map((op) => ({ type: 'set' as const, ref: op.ref, data: op.data })),
      ...pendingDeletes.map((ref) => ({ type: 'delete' as const, ref })),
    ]);

    await updateDocWithAuthRetry(batchRef, {
      status: 'PUBLISHED',
      publishedByEmail: (user.email || 'admin').slice(0, 180),
      supersededRows: supersededCount,
      lastPublishError: '',
      updatedAt: now,
    });

    // Auto-recompute Cross-Branch 5-Department Top-3 Sales Leaderboards for affected months
    if (affectedMonthKeySet.size > 0) {
      try {
        await recomputeAndSaveDepartmentRankings({
          monthKeys: Array.from(affectedMonthKeySet),
          employees: Object.values(params.employeesById),
          incentives: allPostPublishRecords,
          visibilitySettings,
        });
      } catch {
        // Non-blocking: Admin can also manually refresh leaderboards from Analytics -> Dept. Leaders
      }
    }

    await recordAuditLog({
      action: 'IMPORT_BATCH_PUBLISHED',
      targetType: 'import_batch',
      targetId: lockedBatch.batchId,
      summary: `Published ${batchImportType} batch ${lockedBatch.batchId} (${batchPeriodStart} to ${batchPeriodEnd}): ${publishedCount} new, ${correctedCount} corrections, ${supersededCount} prior conflicting records soft-superseded.`,
    });

    if (supersededCount > 0) {
      await recordAuditLog({
        action: 'INCENTIVE_OVERLAP_RECONCILED',
        targetType: 'import_batch',
        targetId: lockedBatch.batchId,
        summary: `Reconciled ${supersededCount} overlapping prior published incentive record(s) to SUPERSEDED status during batch ${lockedBatch.batchId} (history preserved, zero double counting).`,
      });
    }

    return { publishedCount, correctedCount, supersededCount };
  } catch (error) {
    const errMsg = (error instanceof Error ? error.message : String(error)).slice(0, 300);
    // Safely unlock batch into FAILED state so Super Admin can inspect and retry idempotently
    try {
      await updateDocWithAuthRetry(batchRef, {
        status: 'FAILED',
        lastPublishError: errMsg,
        updatedAt: new Date().toISOString(),
      });
      await recordAuditLog({
        action: 'IMPORT_BATCH_PUBLISH_FAILED',
        targetType: 'import_batch',
        targetId: lockedBatch.batchId,
        summary: `Batch ${lockedBatch.batchId} publish failed and transitioned to FAILED for safe retry: ${errMsg.slice(0, 240)}`,
      });
    } catch {
      // Preserve original failure error
    }
    throw error;
  }
}

function collectMonthKeysInRange(startDate?: string, endDate?: string): string[] {
  const startMonth = (startDate || '').slice(0, 7);
  const endMonth = (endDate || startDate || '').slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(startMonth)) return [];
  if (!/^\d{4}-\d{2}$/.test(endMonth) || endMonth < startMonth) return [startMonth];
  const out: string[] = [];
  let [y, m] = startMonth.split('-').map(Number);
  const [ey, em] = endMonth.split('-').map(Number);
  let guard = 0;
  while ((y < ey || (y === ey && m <= em)) && guard < 24) {
    out.push(`${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
    guard += 1;
  }
  return out;
}

async function recomputeAffectedMonthlySummaries(params: {
  affectedPairs: Array<{ employeeId: string; monthKey: string; fallbackRec?: PublishedIncentive }>;
  affectedMonthKeys?: string[];
  employeesById: Record<string, Employee>;
  now: string;
}): Promise<void> {
  const uniqueMap = new Map<
    string,
    { employeeId: string; monthKey: string; fallbackRec?: PublishedIncentive }
  >();
  const monthKeySet = new Set<string>();

  for (const mk of params.affectedMonthKeys || []) {
    if (/^\d{4}-\d{2}$/.test(mk)) monthKeySet.add(mk);
  }
  for (const item of params.affectedPairs) {
    const cleanEmpId = sanitizeId(item.employeeId);
    if (!cleanEmpId || !item.monthKey || !/^\d{4}-\d{2}$/.test(item.monthKey)) continue;
    monthKeySet.add(item.monthKey);
    const summaryId = `${cleanEmpId}_${item.monthKey}`;
    if (!uniqueMap.has(summaryId)) {
      uniqueMap.set(summaryId, {
        employeeId: cleanEmpId,
        monthKey: item.monthKey,
        fallbackRec: item.fallbackRec,
      });
    }
  }
  if (uniqueMap.size === 0 && monthKeySet.size === 0) return;

  const targetSummaryMonths = Array.from(monthKeySet).filter((mk) => /^\d{4}-\d{2}$/.test(mk));
  const currentPublished: PublishedIncentive[] =
    targetSummaryMonths.length > 0
      ? (
          await Promise.all(
            targetSummaryMonths.map((mk) =>
              listAllPublishedIncentives({ monthKey: mk, forceServer: true }),
            ),
          )
        ).flat()
      : await listAllPublishedIncentives();
  const opsByPath = new Map<
    string,
    | { type: 'set'; ref: ReturnType<typeof doc>; data: MonthlySummary }
    | { type: 'delete'; ref: ReturnType<typeof doc> }
  >();

  for (const [summaryId, info] of uniqueMap.entries()) {
    const emp = params.employeesById[info.employeeId];
    const fallback = info.fallbackRec;
    const syntheticEmployee: Employee | null =
      emp ||
      (fallback
        ? {
            employeeId: fallback.employeeId,
            loginId: `EMP${fallback.employeeId}`,
            authEmail: '',
            authUid: fallback.authUid || '',
            fullName: fallback.employeeName,
            branchId: fallback.branchId,
            branchName: fallback.branchName,
            designation: 'Sales Executive',
            role: 'EMPLOYEE',
            status: 'ACTIVE',
            mustChangePassword: false,
            createdAt: params.now,
            updatedAt: params.now,
          }
        : null);

    const ref = doc(db, 'monthly_summaries', summaryId);
    if (!syntheticEmployee) {
      opsByPath.set(ref.path, { type: 'delete', ref });
      continue;
    }

    const summaryDoc = buildMonthlySummaryDocument({
      records: currentPublished,
      employee: syntheticEmployee,
      monthKey: info.monthKey,
      now: params.now,
    });

    if (summaryDoc.sourceType === 'NO_DATA') {
      if (isCurrentUserMainOwner()) {
        opsByPath.set(ref.path, { type: 'delete', ref });
      } else {
        opsByPath.set(ref.path, {
          type: 'set',
          ref,
          data: { ...summaryDoc, employeeVisible: false },
        });
      }
    } else {
      opsByPath.set(ref.path, { type: 'set', ref, data: summaryDoc });
    }
  }

  // Sweep all existing monthly_summaries docs in every affected monthKey so zero orphaned or NO_DATA docs remain
  const ownerCanDelete = isCurrentUserMainOwner();
  for (const mk of monthKeySet) {
    const monthSnap = await getDocs(
      query(collection(db, 'monthly_summaries'), where('monthKey', '==', mk)),
    );
    for (const snapDoc of monthSnap.docs) {
      if (opsByPath.has(snapDoc.ref.path)) continue;
      const existing = snapDoc.data() as MonthlySummary;
      const cleanEmpId = sanitizeId(existing.employeeId || '');
      const emp: Employee = params.employeesById[cleanEmpId] || {
        employeeId: cleanEmpId || existing.employeeId,
        loginId: `EMP${cleanEmpId || existing.employeeId}`,
        authEmail: '',
        authUid: existing.authUid || '',
        fullName: existing.employeeName || 'Employee',
        branchId: existing.branchId || '',
        branchName: existing.branchName || '',
        designation: 'Sales Executive',
        role: 'EMPLOYEE',
        status: 'ACTIVE',
        mustChangePassword: false,
        createdAt: params.now,
        updatedAt: params.now,
      };
      const recomputed = buildMonthlySummaryDocument({
        records: currentPublished,
        employee: emp,
        monthKey: mk,
        now: params.now,
      });
      if (recomputed.sourceType === 'NO_DATA') {
        if (ownerCanDelete) {
          opsByPath.set(snapDoc.ref.path, { type: 'delete', ref: snapDoc.ref });
        } else if (existing.sourceType !== 'NO_DATA' || existing.grandTotalPaise !== 0) {
          opsByPath.set(snapDoc.ref.path, {
            type: 'set',
            ref: snapDoc.ref,
            data: { ...recomputed, employeeVisible: false },
          });
        }
      }
    }
  }

  const ops = Array.from(opsByPath.values());
  await commitWriteOpsInSafeMiniBatches(ops);
}

export async function updateImportBatch(params: {
  batch: ImportBatch;
  fileName: string;
  correctionNote: string;
  importType?: ImportType;
  periodStart?: string;
  periodEnd?: string;
  updatedRows: ImportBatchRow[];
  deletedRowIds: string[];
  employeesById: Record<string, Employee>;
}): Promise<{
  updatedRowCount: number;
  deletedRowCount: number;
  publishedRecordsUpdated: number;
  publishedRecordsDeleted: number;
}> {
  const user = auth.currentUser;
  if (!user) throw new Error('Super Admin authentication required.');
  if (params.batch.status === 'PROCESSING') {
    throw new Error('Cannot edit a batch while it is currently PROCESSING.');
  }
  if (params.batch.status === 'REJECTED') {
    throw new Error('Rejected batches cannot be edited. Delete the batch or upload a new file.');
  }

  const cleanFileName = params.fileName.trim().slice(0, 180);
  if (!cleanFileName) {
    throw new Error('Batch file name cannot be empty.');
  }
  const cleanNote = params.correctionNote.trim().slice(0, 300);
  const isPublished = params.batch.status === 'PUBLISHED';
  if (isPublished && cleanNote.length < 4) {
    throw new Error(
      'An audit / update reason (minimum 4 characters) is required when editing a PUBLISHED batch.',
    );
  }

  const now = new Date().toISOString();
  const deletedIdSet = new Set(params.deletedRowIds);
  const nextImportType: ImportType = isPublished
    ? params.batch.importType || 'DAILY'
    : params.importType || params.batch.importType || 'DAILY';
  const nextPeriodStart = isPublished
    ? params.batch.periodStart || params.batch.businessDate
    : (params.periodStart || params.batch.periodStart || params.batch.businessDate).trim();
  const nextPeriodEnd = isPublished
    ? params.batch.periodEnd || params.batch.businessDate
    : nextImportType === 'DAILY'
      ? nextPeriodStart
      : (params.periodEnd || params.batch.periodEnd || params.batch.businessDate).trim();
  const nextBusinessDate = nextImportType === 'DAILY' ? nextPeriodStart : nextPeriodEnd;

  if (!/^\d{4}-\d{2}-\d{2}$/.test(nextPeriodStart) || !/^\d{4}-\d{2}-\d{2}$/.test(nextPeriodEnd)) {
    throw new Error('Period start and end dates must be valid YYYY-MM-DD dates.');
  }
  if (nextPeriodStart > nextPeriodEnd) {
    throw new Error('Period start date cannot be after period end date.');
  }

  const normalizedRemainingRows: ImportBatchRow[] = params.updatedRows
    .filter((r) => !deletedIdSet.has(r.rowId))
    .map((r) => {
      const c1 = Math.max(0, Math.round(r.component1Paise || 0));
      const c2 = Math.max(0, Math.round(r.component2Paise || 0));
      const c3 = Math.max(0, Math.round(r.component3Paise || 0));
      const sa1 = Math.max(0, Math.round(r.saleAmt1Paise || 0));
      const sa2 = Math.max(0, Math.round(r.saleAmt2Paise || 0));
      const sa3 = Math.max(0, Math.round(r.saleAmt3Paise || 0));
      const sq1 = Math.max(0, Math.round((r.saleQty1 || 0) * 100) / 100);
      const sq2 = Math.max(0, Math.round((r.saleQty2 || 0) * 100) / 100);
      const sq3 = Math.max(0, Math.round((r.saleQty3 || 0) * 100) / 100);
      return {
        ...r,
        importType: nextImportType,
        periodStart: nextPeriodStart,
        periodEnd: nextPeriodEnd,
        businessDate: nextBusinessDate,
        component1Paise: c1,
        component2Paise: c2,
        component3Paise: c3,
        totalPaise: c1 + c2 + c3,
        saleAmt1Paise: sa1,
        saleQty1: sq1,
        saleAmt2Paise: sa2,
        saleQty2: sq2,
        saleAmt3Paise: sa3,
        saleQty3: sq3,
        totalSaleAmtPaise: sa1 + sa2 + sa3,
        totalSaleQty: Math.round((sq1 + sq2 + sq3) * 100) / 100,
        ...(isPublished ? { correctionReason: cleanNote.slice(0, 240) } : {}),
      };
    });

  const actionableRows = normalizedRemainingRows.filter((r) => r.resolution !== 'SKIP');
  const totalIncentivePaise = actionableRows.reduce((s, r) => s + r.totalPaise, 0);
  const totalSaleAmtPaise = actionableRows.reduce((s, r) => s + (r.totalSaleAmtPaise || 0), 0);
  const totalSaleQty =
    Math.round(actionableRows.reduce((s, r) => s + (r.totalSaleQty || 0), 0) * 100) / 100;
  const validRows = normalizedRemainingRows.filter(
    (r) => r.validationStatus === 'VALID' || r.validationStatus === 'BRANCH_TRANSFER',
  ).length;

  type BatchOp =
    | { type: 'set'; ref: ReturnType<typeof doc>; data: unknown }
    | { type: 'delete'; ref: ReturnType<typeof doc> };
  const ops: BatchOp[] = [];
  const affectedSummaryPairs: Array<{
    employeeId: string;
    monthKey: string;
    fallbackRec?: PublishedIncentive;
  }> = [];

  let publishedRecordsUpdated = 0;
  let publishedRecordsDeleted = 0;

  try {
    // Load existing batch rows so we know which employeeIds belonged to deletedRowIds
    const existingBatchRows = await listBatchRows(params.batch.batchId);
    const existingRowsById = new Map(existingBatchRows.map((r) => [r.rowId, r]));

    // Map published_incentives belonging to this batch if PUBLISHED
    const batchPublishedByRecordId = new Map<string, PublishedIncentive>();
    const batchPublishedByEmpId = new Map<string, PublishedIncentive>();
    if (isPublished) {
      const pubSnap = await getDocs(
        query(collection(db, 'published_incentives'), where('batchId', '==', params.batch.batchId)),
      );
      for (const d of pubSnap.docs) {
        const rec = d.data() as PublishedIncentive;
        batchPublishedByRecordId.set(rec.recordId, rec);
        batchPublishedByEmpId.set(sanitizeId(rec.employeeId), rec);
      }
    }

    // 1. Update remaining rows (and sync published_incentives + version history if PUBLISHED)
    for (const row of normalizedRemainingRows) {
      ops.push({ type: 'set', ref: doc(db, 'import_batch_rows', row.rowId), data: row });

      if (isPublished && row.resolution !== 'SKIP') {
        const expectedRecId = getIncentiveRecordKey(
          nextImportType,
          nextPeriodStart,
          nextPeriodEnd,
          row.employeeId,
        );
        const existingRec =
          batchPublishedByRecordId.get(expectedRecId) ||
          batchPublishedByEmpId.get(sanitizeId(row.employeeId));

        if (existingRec && existingRec.status === 'PUBLISHED') {
          const changed =
            existingRec.component1Paise !== row.component1Paise ||
            existingRec.component2Paise !== row.component2Paise ||
            existingRec.component3Paise !== row.component3Paise ||
            (existingRec.saleAmt1Paise ?? 0) !== (row.saleAmt1Paise ?? 0) ||
            (existingRec.saleQty1 ?? 0) !== (row.saleQty1 ?? 0) ||
            (existingRec.saleAmt2Paise ?? 0) !== (row.saleAmt2Paise ?? 0) ||
            (existingRec.saleQty2 ?? 0) !== (row.saleQty2 ?? 0) ||
            (existingRec.saleAmt3Paise ?? 0) !== (row.saleAmt3Paise ?? 0) ||
            (existingRec.saleQty3 ?? 0) !== (row.saleQty3 ?? 0);

          if (changed) {
            const emp = params.employeesById[sanitizeId(row.employeeId)];
            const { updatedRecord, versionSnapshot } = applyPublishedCorrection({
              existingRecord: existingRec,
              newComponent1Paise: row.component1Paise,
              newComponent2Paise: row.component2Paise,
              newComponent3Paise: row.component3Paise,
              newSaleAmt1Paise: row.saleAmt1Paise ?? 0,
              newSaleQty1: row.saleQty1 ?? 0,
              newSaleAmt2Paise: row.saleAmt2Paise ?? 0,
              newSaleQty2: row.saleQty2 ?? 0,
              newSaleAmt3Paise: row.saleAmt3Paise ?? 0,
              newSaleQty3: row.saleQty3 ?? 0,
              newTotalSaleAmtPaise: row.totalSaleAmtPaise ?? 0,
              newTotalSaleQty: row.totalSaleQty ?? 0,
              correctionReason: cleanNote.slice(0, 240),
              batchId: params.batch.batchId,
              actorEmail: user.email || 'admin',
              now,
              employeeName: emp?.fullName || existingRec.employeeName,
              branchId: emp?.branchId || existingRec.branchId,
              branchName: emp?.branchName || existingRec.branchName,
              authUid: emp?.authUid || existingRec.authUid || '',
            });

            const versionId = generateRecordId('VER');
            ops.push({
              type: 'set',
              ref: doc(db, 'incentive_versions', versionId),
              data: { ...versionSnapshot, versionId },
            });
            ops.push({
              type: 'set',
              ref: doc(db, 'published_incentives', existingRec.recordId),
              data: updatedRecord,
            });
            affectedSummaryPairs.push({
              employeeId: existingRec.employeeId,
              monthKey: existingRec.monthKey,
              fallbackRec: updatedRecord,
            });
            publishedRecordsUpdated += 1;
          }
        }
      }
    }

    // 2. Delete removed rows (and remove their published_incentives docs if PUBLISHED)
    for (const delRowId of params.deletedRowIds) {
      ops.push({ type: 'delete', ref: doc(db, 'import_batch_rows', delRowId) });
      if (isPublished) {
        const oldRow = existingRowsById.get(delRowId);
        if (oldRow) {
          const expectedRecId = getIncentiveRecordKey(
            nextImportType,
            nextPeriodStart,
            nextPeriodEnd,
            oldRow.employeeId,
          );
          const existingRec =
            batchPublishedByRecordId.get(expectedRecId) ||
            batchPublishedByEmpId.get(sanitizeId(oldRow.employeeId));
          if (existingRec && existingRec.batchId === params.batch.batchId) {
            ops.push({
              type: 'delete',
              ref: doc(db, 'published_incentives', existingRec.recordId),
            });
            affectedSummaryPairs.push({
              employeeId: existingRec.employeeId,
              monthKey: existingRec.monthKey,
              fallbackRec: existingRec,
            });
            publishedRecordsDeleted += 1;
          }
        }
      }
    }

    // Commit row, version, and published_incentives updates in chunks of 400
    for (let i = 0; i < ops.length; i += 400) {
      const wb = writeBatch(db);
      for (const op of ops.slice(i, i + 400)) {
        if (op.type === 'delete') {
          wb.delete(op.ref);
        } else {
          wb.set(op.ref, op.data);
        }
      }
      await wb.commit();
    }

    // 3. Update parent import_batches metadata & totals
    const batchPatch: Record<string, unknown> = {
      fileName: cleanFileName,
      totalRows: normalizedRemainingRows.length,
      validRows,
      totalIncentivePaise,
      totalSaleAmtPaise,
      totalSaleQty,
      updatedAt: now,
    };
    if (cleanNote) {
      batchPatch.correctionNote = cleanNote;
    }
    if (isPublished) {
      batchPatch.correctionRows =
        (params.batch.correctionRows || 0) + publishedRecordsUpdated;
    } else {
      batchPatch.importType = nextImportType;
      batchPatch.periodStart = nextPeriodStart;
      batchPatch.periodEnd = nextPeriodEnd;
      batchPatch.businessDate = nextBusinessDate;
    }
    await updateDoc(doc(db, 'import_batches', params.batch.batchId), batchPatch);

    // 4. Recompute affected employees' monthly summaries if PUBLISHED records changed
    if (isPublished && affectedSummaryPairs.length > 0) {
      await recomputeAffectedMonthlySummaries({
        affectedPairs: affectedSummaryPairs,
        employeesById: params.employeesById,
        now,
      });
    }

    await recordAuditLog({
      action: 'IMPORT_BATCH_UPDATED',
      targetType: 'import_batch',
      targetId: params.batch.batchId,
      summary: `Updated ${params.batch.status} batch ${params.batch.batchId} (${cleanFileName}): ${normalizedRemainingRows.length} row(s) retained, ${params.deletedRowIds.length} row(s) removed${
        isPublished
          ? `, ${publishedRecordsUpdated} published record(s) revised (versioned), ${publishedRecordsDeleted} published record(s) removed`
          : ''
      }${cleanNote ? `. Note: ${cleanNote.slice(0, 140)}` : ''}`,
    });

    return {
      updatedRowCount: normalizedRemainingRows.length,
      deletedRowCount: params.deletedRowIds.length,
      publishedRecordsUpdated,
      publishedRecordsDeleted,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `import_batches/${params.batch.batchId}`);
  }
}

export async function deleteImportBatch(params: {
  batch: ImportBatch;
  reason?: string;
  employeesById: Record<string, Employee>;
}): Promise<{
  deletedRowsCount: number;
  deletedPublishedCount: number;
  deletedNotificationsCount: number;
}> {
  const user = auth.currentUser;
  if (!user) throw new Error('Super Admin authentication required.');
  if (params.batch.status === 'PROCESSING') {
    const startedMs = params.batch.publishStartedAt ? Date.parse(params.batch.publishStartedAt) : 0;
    const isStale = startedMs > 0 && Date.now() - startedMs > PUBLISH_LOCK_STALE_MS;
    if (!isStale) {
      throw new Error(
        `Batch ${params.batch.batchId} is currently PROCESSING. Wait for it to finish before deleting.`,
      );
    }
  }

  const now = new Date().toISOString();
  const cleanReason = (params.reason || '').trim().slice(0, 240);

  try {
    const rowsSnap = await getDocs(
      query(collection(db, 'import_batch_rows'), where('batchId', '==', params.batch.batchId)),
    );

    const shouldCleanPublished =
      params.batch.status === 'PUBLISHED' || params.batch.status === 'FAILED';

    let publishedEntries: Array<{ ref: ReturnType<typeof doc>; data: PublishedIncentive }> = [];
    let notificationRefs: Array<ReturnType<typeof doc>> = [];

    if (shouldCleanPublished) {
      const [pubSnap, notifSnap] = await Promise.all([
        getDocs(
          query(
            collection(db, 'published_incentives'),
            where('batchId', '==', params.batch.batchId),
          ),
        ),
        getDocs(
          query(collection(db, 'notifications'), where('batchId', '==', params.batch.batchId)),
        ),
      ]);
      publishedEntries = pubSnap.docs.map((d) => ({
        ref: d.ref,
        data: d.data() as PublishedIncentive,
      }));
      notificationRefs = notifSnap.docs.map((d) => d.ref);
    }

    const deleteRefs: Array<ReturnType<typeof doc>> = [];
    const affectedSummaryPairs: Array<{
      employeeId: string;
      monthKey: string;
      fallbackRec?: PublishedIncentive;
    }> = [];
    const affectedMonthKeys = new Set<string>(
      collectMonthKeysInRange(
        params.batch.periodStart || params.batch.businessDate,
        params.batch.periodEnd || params.batch.businessDate,
      ),
    );

    for (const entry of publishedEntries) {
      deleteRefs.push(entry.ref);
      if (entry.data.monthKey) affectedMonthKeys.add(entry.data.monthKey);
      affectedSummaryPairs.push({
        employeeId: entry.data.employeeId,
        monthKey: entry.data.monthKey,
        fallbackRec: entry.data,
      });
    }
    for (const nRef of notificationRefs) {
      deleteRefs.push(nRef);
    }
    for (const rDoc of rowsSnap.docs) {
      const rData = rDoc.data() as ImportBatchRow;
      for (const mk of collectMonthKeysInRange(
        rData.periodStart || rData.businessDate,
        rData.periodEnd || rData.businessDate,
      )) {
        affectedMonthKeys.add(mk);
      }
      deleteRefs.push(rDoc.ref);
    }
    deleteRefs.push(doc(db, 'import_batches', params.batch.batchId));

    for (let i = 0; i < deleteRefs.length; i += 400) {
      const wb = writeBatch(db);
      for (const ref of deleteRefs.slice(i, i + 400)) {
        wb.delete(ref);
      }
      await wb.commit();
    }

    if (affectedSummaryPairs.length > 0 || (shouldCleanPublished && affectedMonthKeys.size > 0)) {
      await recomputeAffectedMonthlySummaries({
        affectedPairs: affectedSummaryPairs,
        affectedMonthKeys: Array.from(affectedMonthKeys),
        employeesById: params.employeesById,
        now,
      });
    }

    await recordAuditLog({
      action: 'IMPORT_BATCH_DELETED',
      targetType: 'import_batch',
      targetId: params.batch.batchId,
      summary: `Deleted ${params.batch.status} batch ${params.batch.batchId} (${params.batch.fileName}, ${params.batch.periodStart || params.batch.businessDate} to ${params.batch.periodEnd || params.batch.businessDate}): ${rowsSnap.size} staged row(s), ${publishedEntries.length} published incentive(s), and ${notificationRefs.length} notification(s) removed.${
        cleanReason ? ` Reason: ${cleanReason}` : ''
      }`,
    });

    return {
      deletedRowsCount: rowsSnap.size,
      deletedPublishedCount: publishedEntries.length,
      deletedNotificationsCount: notificationRefs.length,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `import_batches/${params.batch.batchId}`);
  }
}

/**
 * Super Admin ONLY: Permanently deletes all incentive records, import batches, staged rows,
 * monthly summaries, notifications, and sales targets for a specific monthKey (YYYY-MM),
 * and voids any active adjustments for that month. Records an immutable audit log.
 */
export async function purgeMonthRecords(params: {
  monthKey: string;
  reason?: string;
}): Promise<{
  deletedBatches: number;
  deletedRows: number;
  deletedIncentives: number;
  deletedSummaries: number;
  deletedNotifications: number;
  deletedTargets: number;
  deletedLeaderboards: number;
  deletedRanks: number;
  voidedAdjustments: number;
}> {
  const user = auth.currentUser;
  if (!user) throw new Error('Super Admin authentication is required.');
  const targetMonth = params.monthKey.trim();
  if (!/^\d{4}-\d{2}$/.test(targetMonth)) {
    throw new Error('Invalid month key. Expected YYYY-MM.');
  }

  const now = new Date().toISOString();
  const cleanReason = (params.reason || '').trim().slice(0, 240);

  try {
    const [batchesSnap, incSnap, sumSnap, notifSnap, tgtSnap, adjSnap, lbSnap, rankSnap] =
      await Promise.all([
        getDocs(collection(db, 'import_batches')),
        getDocs(collection(db, 'published_incentives')),
        getDocs(query(collection(db, 'monthly_summaries'), where('monthKey', '==', targetMonth))),
        getDocs(collection(db, 'notifications')),
        getDocs(query(collection(db, 'sales_targets'), where('monthKey', '==', targetMonth))),
        getDocs(
          query(collection(db, 'incentive_adjustments'), where('monthKey', '==', targetMonth)),
        ),
        getDocs(
          query(collection(db, 'department_leaderboards'), where('monthKey', '==', targetMonth)),
        ),
        getDocs(
          query(collection(db, 'employee_department_ranks'), where('monthKey', '==', targetMonth)),
        ),
      ]);

    const matchingBatchDocs = batchesSnap.docs.filter((d) => {
      const b = d.data() as ImportBatch;
      const start = b.periodStart || b.businessDate || '';
      const end = b.periodEnd || b.businessDate || '';
      return (
        start.startsWith(targetMonth) ||
        end.startsWith(targetMonth) ||
        (b.businessDate || '').startsWith(targetMonth)
      );
    });
    const matchingBatchIds = new Set(matchingBatchDocs.map((d) => d.id));

    const matchingRowRefs: Array<ReturnType<typeof doc>> = [];
    for (const batchId of matchingBatchIds) {
      const rSnap = await getDocs(
        query(collection(db, 'import_batch_rows'), where('batchId', '==', batchId)),
      );
      for (const rDoc of rSnap.docs) {
        matchingRowRefs.push(rDoc.ref);
      }
    }

    const matchingIncDocs = incSnap.docs.filter((d) => {
      const r = d.data() as PublishedIncentive;
      const start = r.periodStart || r.businessDate || '';
      const end = r.periodEnd || r.businessDate || '';
      return (
        r.monthKey === targetMonth ||
        start.startsWith(targetMonth) ||
        end.startsWith(targetMonth) ||
        (r.batchId ? matchingBatchIds.has(r.batchId) : false)
      );
    });

    const matchingNotifDocs = notifSnap.docs.filter((d) => {
      const n = d.data() as EmployeeNotification;
      return (
        (n.businessDate || '').startsWith(targetMonth) ||
        (n.batchId ? matchingBatchIds.has(n.batchId) : false)
      );
    });

    const deleteRefs: Array<ReturnType<typeof doc>> = [
      ...matchingRowRefs,
      ...matchingBatchDocs.map((d) => d.ref),
      ...matchingIncDocs.map((d) => d.ref),
      ...sumSnap.docs.map((d) => d.ref),
      ...matchingNotifDocs.map((d) => d.ref),
      ...tgtSnap.docs.map((d) => d.ref),
      ...lbSnap.docs.map((d) => d.ref),
      ...rankSnap.docs.map((d) => d.ref),
    ];

    for (let i = 0; i < deleteRefs.length; i += 400) {
      const wb = writeBatch(db);
      for (const ref of deleteRefs.slice(i, i + 400)) {
        wb.delete(ref);
      }
      await wb.commit();
    }

    // Void active adjustments for the purged month (firestore.rules preserves immutable audit history via VOIDED status)
    const activeAdjDocs = adjSnap.docs.filter((d) => (d.data() as { status?: string }).status === 'ACTIVE');
    for (let i = 0; i < activeAdjDocs.length; i += 400) {
      const wb = writeBatch(db);
      for (const aDoc of activeAdjDocs.slice(i, i + 400)) {
        wb.update(aDoc.ref, {
          status: 'VOIDED',
          voidedByEmail: user.email || 'admin',
          voidedAt: now,
        });
      }
      await wb.commit();
    }

    await recordAuditLog({
      action: 'MONTH_DATA_PURGED',
      targetType: 'monthly_summary',
      targetId: targetMonth,
      summary: `Purged all records for ${targetMonth}: ${matchingBatchDocs.length} batch(es), ${matchingRowRefs.length} row(s), ${matchingIncDocs.length} published record(s), ${sumSnap.size} summary(s), ${matchingNotifDocs.length} notification(s), ${tgtSnap.size} target(s), ${lbSnap.size} leaderboard(s), ${rankSnap.size} rank(s) removed; ${activeAdjDocs.length} adjustment(s) voided.${
        cleanReason ? ` Reason: ${cleanReason}` : ''
      }`,
    });

    return {
      deletedBatches: matchingBatchDocs.length,
      deletedRows: matchingRowRefs.length,
      deletedIncentives: matchingIncDocs.length,
      deletedSummaries: sumSnap.size,
      deletedNotifications: matchingNotifDocs.length,
      deletedTargets: tgtSnap.size,
      deletedLeaderboards: lbSnap.size,
      deletedRanks: rankSnap.size,
      voidedAdjustments: activeAdjDocs.length,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `monthly_summaries/${targetMonth}`);
  }
}

// --- EMPLOYEE-SCOPED READS (ANTI-IDOR + ISSUE 6 VERIFIED SELF-CLAIM) ---
export async function fetchOwnEmployeeProfile(): Promise<Employee | null> {
  const user = auth.currentUser;
  if (!user) return null;
  try {
    const byUidSnap = await getDocs(
      query(collection(db, 'employees'), where('authUid', '==', user.uid)),
    );
    if (!byUidSnap.empty) {
      const emp = byUidSnap.docs[0].data() as Employee;
      // Ensure active_auth_uids/{uid} exists for ACTIVE employees (self-heals legacy or migrated accounts without admin intervention)
      if (emp.status === 'ACTIVE') {
        try {
          const activeRef = doc(db, 'active_auth_uids', user.uid);
          const activeSnap = await getDoc(activeRef);
          if (!activeSnap.exists()) {
            const now = new Date().toISOString();
            const activeEntry = buildActiveAuthUidRecord({
              authUid: user.uid,
              employeeId: emp.employeeId,
              departmentId: emp.departmentId,
              branchId: emp.branchId,
              branchName: emp.branchName,
              isBranchManager: emp.isBranchManager,
              updatedAt: now,
            });
            await setDoc(activeRef, activeEntry);
          }
        } catch {
          // Non-blocking: profile still loads even if self-heal is skipped
        }
      }
      return emp;
    }
    if (user.email && user.emailVerified) {
      const byGoogleSnap = await getDocs(
        query(collection(db, 'employees'), where('linkedGoogleEmail', '==', user.email.toLowerCase())),
      );
      if (!byGoogleSnap.empty) {
        const emp = byGoogleSnap.docs[0].data() as Employee;
        // Issue 6: One-time verified Google self-claim of empty authUid for ACTIVE employee
        if (emp.status === 'ACTIVE' && !emp.authUid) {
          try {
            const now = new Date().toISOString();
            const wb = writeBatch(db);
            wb.update(doc(db, 'employees', emp.employeeId), {
              authUid: user.uid,
              updatedAt: now,
            });
            const activeEntry = buildActiveAuthUidRecord({
              authUid: user.uid,
              employeeId: emp.employeeId,
              departmentId: emp.departmentId,
              branchId: emp.branchId,
              branchName: emp.branchName,
              isBranchManager: emp.isBranchManager,
              updatedAt: now,
            });
            wb.set(doc(db, 'active_auth_uids', user.uid), activeEntry);
            await wb.commit();
            return { ...emp, authUid: user.uid, updatedAt: now };
          } catch {
            // Return profile even if self-claim could not complete
          }
        }
        return emp;
      }
    }
    return null;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'employees');
  }
}

export async function fetchOwnPublishedIncentives(
  onlyEmployeeVisible = false,
): Promise<PublishedIncentive[]> {
  const user = auth.currentUser;
  if (!user) return [];
  try {
    const constraints = [
      where('authUid', '==', user.uid),
      where('status', '==', 'PUBLISHED'),
      ...(onlyEmployeeVisible ? [where('employeeVisible', '==', true)] : []),
    ];
    const snap = await getDocs(query(collection(db, 'published_incentives'), ...constraints));
    return snap.docs
      .map((d) => d.data() as PublishedIncentive)
      .sort((a, b) => (b.periodStart || b.businessDate).localeCompare(a.periodStart || a.businessDate));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'published_incentives');
  }
}

export async function fetchOwnMonthlySummaries(
  onlyEmployeeVisible = false,
): Promise<MonthlySummary[]> {
  const user = auth.currentUser;
  if (!user) return [];
  try {
    const constraints = [
      where('authUid', '==', user.uid),
      ...(onlyEmployeeVisible ? [where('employeeVisible', '==', true)] : []),
    ];
    const snap = await getDocs(query(collection(db, 'monthly_summaries'), ...constraints));
    return snap.docs
      .map((d) => d.data() as MonthlySummary)
      .sort((a, b) => b.monthKey.localeCompare(a.monthKey));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'monthly_summaries');
  }
}

export async function fetchOwnNotifications(): Promise<EmployeeNotification[]> {
  const user = auth.currentUser;
  if (!user) return [];
  try {
    const snap = await getDocs(
      query(collection(db, 'notifications'), where('authUid', '==', user.uid)),
    );
    return snap.docs
      .map((d) => d.data() as EmployeeNotification)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'notifications');
  }
}

export function subscribeOwnEmployeeProfile(
  employeeId: string,
  onData: (employee: Employee | null) => void,
): Unsubscribe {
  const ref = doc(db, 'employees', employeeId);
  return onSnapshot(
    ref,
    (snap) => {
      onData(snap.exists() ? (snap.data() as Employee) : null);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.GET, `employees/${employeeId}`);
      } catch {
        // Logged via handleFirestoreError
      }
    },
  );
}

export function subscribeOwnPublishedIncentives(
  uid: string,
  onData: (records: PublishedIncentive[]) => void,
  onlyEmployeeVisible = false,
): Unsubscribe {
  const constraints = [
    where('authUid', '==', uid),
    where('status', '==', 'PUBLISHED'),
    ...(onlyEmployeeVisible ? [where('employeeVisible', '==', true)] : []),
  ];
  const q = query(collection(db, 'published_incentives'), ...constraints);
  return onSnapshot(
    q,
    (snap) => {
      const records = snap.docs
        .map((d) => d.data() as PublishedIncentive)
        .sort((a, b) =>
          (b.periodStart || b.businessDate).localeCompare(a.periodStart || a.businessDate),
        );
      onData(records);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, 'published_incentives');
      } catch {
        // Logged via handleFirestoreError
      }
    },
  );
}

export function subscribeOwnMonthlySummaries(
  uid: string,
  onData: (summaries: MonthlySummary[]) => void,
  onlyEmployeeVisible = false,
): Unsubscribe {
  const constraints = [
    where('authUid', '==', uid),
    ...(onlyEmployeeVisible ? [where('employeeVisible', '==', true)] : []),
  ];
  const q = query(collection(db, 'monthly_summaries'), ...constraints);
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs
        .map((d) => d.data() as MonthlySummary)
        .sort((a, b) => b.monthKey.localeCompare(a.monthKey));
      onData(list);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, 'monthly_summaries');
      } catch {
        // Logged via handleFirestoreError
      }
    },
  );
}

export function subscribeOwnNotifications(
  uid: string,
  onData: (notifications: EmployeeNotification[]) => void,
): Unsubscribe {
  const q = query(collection(db, 'notifications'), where('authUid', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs
        .map((d) => d.data() as EmployeeNotification)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      onData(list);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, 'notifications');
      } catch {
        // Logged via handleFirestoreError
      }
    },
  );
}

export async function markNotificationRead(notificationId: string): Promise<void> {
  try {
    await updateDoc(doc(db, 'notifications', notificationId), {
      read: true,
      readAt: new Date().toISOString(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `notifications/${notificationId}`);
  }
}

// --- STRICTLY READ-ONLY FULL FIRESTORE BACKUP EXPORT (ALL 22 COLLECTIONS) ---
export const BACKUP_COLLECTION_NAMES = [
  'admins',
  'active_auth_uids',
  'branches',
  'employees',
  'import_batches',
  'import_batch_rows',
  'published_incentives',
  'incentive_versions',
  'monthly_summaries',
  'notifications',
  'audit_logs',
  'payout_records',
  'incentive_adjustments',
  'sales_targets',
  'employee_queries',
  'portal_settings',
  'department_leaderboards',
  'employee_department_ranks',
  'salary_slips',
  'birthday_profiles',
  'birthday_wishes',
  'employee_loans',
] as const;

export type BackupCollectionName = (typeof BACKUP_COLLECTION_NAMES)[number];

export interface BackupDocumentEntry {
  id: string;
  data: Record<string, unknown>;
}

export interface BackupCollectionManifestEntry {
  collection: BackupCollectionName;
  documentCount: number;
  sha256: string;
}

export interface FullFirestoreBackupSnapshot {
  manifest: {
    manifestVersion: string;
    organization: string;
    legalEntity: string;
    registeredAddress: string;
    project: string;
    firebaseProjectId: string;
    firestoreDatabaseId: string;
    exportedAtUtc: string;
    exportedByEmail: string;
    readOnlyExport: true;
    collectionCount: number;
    totalDocuments: number;
    payloadSha256: string;
    collections: BackupCollectionManifestEntry[];
  };
  collections: Partial<Record<BackupCollectionName, BackupDocumentEntry[]>>;
}

async function computeSha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Super Admin ONLY, STRICTLY READ-ONLY export of accessible Firestore collections.
 * Main Owner exports all 21 collections (including `admins`); delegated Password Admins export
 * the 20 operational collections without triggering a permission error on the owner-only `admins` collection.
 * Performs ZERO Firestore writes.
 */
export async function exportFullFirestoreBackup(): Promise<{
  snapshot: FullFirestoreBackupSnapshot;
  serializedJson: string;
  fileSha256: string;
  fileSizeBytes: number;
}> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Super Admin authentication is required to export Firestore backup.');
  }

  const isMainOwnerActor = Boolean(
    user.emailVerified && (user.email || '').trim().toLowerCase() === MAIN_OWNER_EMAIL.toLowerCase(),
  );
  const targetCollections: BackupCollectionName[] = isMainOwnerActor
    ? [...BACKUP_COLLECTION_NAMES]
    : BACKUP_COLLECTION_NAMES.filter((col) => col !== 'admins');

  const exportedAtUtc = new Date().toISOString();

  const fetchedEntries = await Promise.all(
    targetCollections.map(async (colName) => {
      try {
        const snap = await getDocs(collection(db, colName));
        const docs: BackupDocumentEntry[] = snap.docs
          .map((d) => ({
            id: d.id,
            data: d.data() as Record<string, unknown>,
          }))
          .sort((a, b) => a.id.localeCompare(b.id));
        const sha256 = await computeSha256Hex(JSON.stringify(docs));
        return { colName, docs, sha256 };
      } catch (error) {
        handleFirestoreError(error, OperationType.LIST, colName);
      }
    }),
  );

  const collections: Partial<Record<BackupCollectionName, BackupDocumentEntry[]>> = {};
  const collectionManifest: BackupCollectionManifestEntry[] = [];
  let totalDocuments = 0;

  for (const entry of fetchedEntries) {
    collections[entry.colName] = entry.docs;
    collectionManifest.push({
      collection: entry.colName,
      documentCount: entry.docs.length,
      sha256: entry.sha256,
    });
    totalDocuments += entry.docs.length;
  }

  const payloadSha256 = await computeSha256Hex(JSON.stringify(collections));

  const snapshot: FullFirestoreBackupSnapshot = {
    manifest: {
      manifestVersion: '2.2.0',
      organization: COMPANY_BRAND.brandName,
      legalEntity: COMPANY_BRAND.legalName,
      registeredAddress: COMPANY_BRAND.fullAddress,
      project: 'HOUSE OF MUKTAI – EMPLOYEE INCENTIVE MANAGEMENT SYSTEM',
      firebaseProjectId: firebaseConfig.projectId,
      firestoreDatabaseId: firebaseConfig.firestoreDatabaseId,
      exportedAtUtc,
      exportedByEmail: user.email || 'unknown',
      readOnlyExport: true,
      collectionCount: targetCollections.length,
      totalDocuments,
      payloadSha256,
      collections: collectionManifest,
    },
    collections,
  };

  const serializedJson = JSON.stringify(snapshot, null, 2);
  // In-memory JSON readability round-trip check before returning
  const parsedCheck = JSON.parse(serializedJson) as FullFirestoreBackupSnapshot;
  if (
    !parsedCheck?.manifest ||
    parsedCheck.manifest.collectionCount !== targetCollections.length ||
    parsedCheck.manifest.totalDocuments !== totalDocuments
  ) {
    throw new Error('Backup JSON verification failed during readability check.');
  }

  const fileSha256 = await computeSha256Hex(serializedJson);
  const fileSizeBytes = new TextEncoder().encode(serializedJson).byteLength;

  return {
    snapshot,
    serializedJson,
    fileSha256,
    fileSizeBytes,
  };
}

// --- MAIN OWNER ONLY: SAFE CLEAN RESET FOR FRESH START (e.g., OCT 2026 DUAL-ID MIGRATION) ---
const RESET_TRANSACTIONAL_COLLECTIONS = [
  'published_incentives',
  'monthly_summaries',
  'import_batches',
  'import_batch_rows',
  'incentive_versions',
  'salary_slips',
  'sales_targets',
  'payout_records',
  'incentive_adjustments',
  'department_leaderboards',
  'employee_department_ranks',
  'employee_loans',
  'notifications',
  'employee_queries',
  'birthday_profiles',
  'birthday_wishes',
] as const;

const RESET_EMPLOYEE_MASTER_COLLECTIONS = [
  'employees',
  'active_auth_uids',
] as const;

export interface CleanResetResult {
  deletedByCollection: Record<string, number>;
  totalDeleted: number;
  preservedCollections: string[];
  executedAt: string;
}

/**
 * Main Owner ONLY (`uhvishal41@gmail.com`):
 * Safely wipes uploaded transactional records (and optionally old `employees` + `active_auth_uids`
 * when preparing for a fresh Dual-ID Employee Master upload).
 * ALWAYS preserves `branches` (12 official branches), `admins`, `portal_settings`, and immutable `audit_logs`.
 * Note: UI automatically triggers a verified Full JSON Backup download BEFORE calling this function.
 */
export async function cleanResetUploadedRecords(params: {
  includeEmployees: boolean;
  reason: string;
}): Promise<CleanResetResult> {
  const user = auth.currentUser;
  if (
    !user ||
    !user.emailVerified ||
    (user.email || '').trim().toLowerCase() !== MAIN_OWNER_EMAIL.toLowerCase()
  ) {
    throw new Error(
      `Only the verified Main Owner (${MAIN_OWNER_EMAIL}) can execute a Clean Reset.`,
    );
  }

  const trimmedReason = params.reason.trim();
  if (trimmedReason.length < 4) {
    throw new Error('Please enter a short audit reason (minimum 4 characters) before resetting.');
  }

  const targetCollections: string[] = [
    ...RESET_TRANSACTIONAL_COLLECTIONS,
    ...(params.includeEmployees ? [...RESET_EMPLOYEE_MASTER_COLLECTIONS] : []),
  ];

  const deletedByCollection: Record<string, number> = {};
  let totalDeleted = 0;

  for (const colName of targetCollections) {
    try {
      const snap = await getDocs(collection(db, colName));
      const docs = snap.docs;
      deletedByCollection[colName] = docs.length;
      for (let i = 0; i < docs.length; i += 400) {
        const chunk = docs.slice(i, i + 400);
        const wb = writeBatch(db);
        for (const d of chunk) {
          wb.delete(d.ref);
        }
        await wb.commit();
      }
      totalDeleted += docs.length;
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, colName);
    }
  }

  const executedAt = new Date().toISOString();
  const preservedCollections = [
    'branches',
    'admins',
    'portal_settings',
    'audit_logs',
    ...(params.includeEmployees ? [] : ['employees', 'active_auth_uids']),
  ];

  await recordAuditLog({
    action: 'CLEAN_RESET_EXECUTED',
    targetType: 'system_reset',
    targetId: `RESET_${Date.now()}`,
    summary: `Main Owner Clean Reset deleted ${totalDeleted} document(s) across ${targetCollections.length} collections (Employee Master ${params.includeEmployees ? 'CLEARED' : 'KEPT'}). Preserved: ${preservedCollections.join(', ')}. Reason: ${trimmedReason}`.slice(
      0,
      400,
    ),
  });

  return {
    deletedByCollection,
    totalDeleted,
    preservedCollections,
    executedAt,
  };
}


