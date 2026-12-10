import { createUserWithEmailAndPassword, signOut } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  limit,
  query,
  setDoc,
  updateDoc,
  where,
  type QueryConstraint,
} from 'firebase/firestore';
import {
  auth,
  db,
  employeeLoginIdToRotatedAuthEmail,
  extractAuthEmailRotationIndex,
  getSecondaryProvisioningAuth,
  handleFirestoreError,
  MAX_AUTH_ROTATION_SLOTS,
  OperationType,
} from '../lib/firebase';
import {
  generateNextTicketNumber,
  getCurrentMonthKeyIST,
  MAX_APPROVAL_PHOTOS,
  MAX_DEMAND_IMAGE_DATA_URL_LENGTH,
  normalizeDemandLoginId,
  normalizeTenDigitMobile,
  validateWorkflowTransition,
} from '../lib/customerDemandsEngine';
import type {
  CustomerDemandRole,
  CustomerDemandRoleAssignment,
  CustomerRequirement,
  DemandActivityEntry,
  DemandMainStatus,
  DemandSection,
  DemandSubStage,
  EffectiveDemandRoleContext,
} from '../types/customerDemands';
import type { Employee } from '../types/incentive';

const DEMANDS_COLLECTION = 'customer_requirements';
const DEMAND_ROLES_COLLECTION = 'customer_demand_roles';
const MAX_TICKETS_PER_QUERY = 250;

function sanitizeDocId(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 128);
}

/**
 * Fetches the signed-in user's isolated Customer Demands role assignment (at most 1 doc read).
 * Does NOT touch existing Authentication, Incentive, or Payroll collections.
 */
export async function fetchOwnCustomerDemandRole(
  authUid: string,
  employeeProfile?: Employee | null,
): Promise<EffectiveDemandRoleContext | null> {
  if (!authUid) return null;
  try {
    const data = await fetchOwnDemandRoleAssignment(authUid);
    if (data && data.active) {
      return {
        role: data.role,
        assignedSection:
          data.role === 'Purchase_Manager' && data.assignedSection
            ? data.assignedSection
            : undefined,
        assignedBranchId: data.role === 'Branch_Manager' ? data.assignedBranchId : undefined,
        assignedBranchName: data.role === 'Branch_Manager' ? data.assignedBranchName : undefined,
        actorName:
          data.displayName || employeeProfile?.fullName || auth.currentUser?.email || 'Team Member',
        actorUid: authUid,
        canSwitchPreview: false,
      };
    }
  } catch {
    // Non-fatal: fall back cleanly to Branch Manager check if applicable
  }

  // Automatically honor existing Branch Manager employees for their own branch
  if (employeeProfile?.isBranchManager && employeeProfile.branchId) {
    return {
      role: 'Branch_Manager',
      assignedBranchId: employeeProfile.branchId,
      assignedBranchName: employeeProfile.branchName,
      actorName: employeeProfile.fullName,
      actorUid: authUid,
      canSwitchPreview: false,
    };
  }

  return null;
}

/**
 * Reads the signed-in user's raw `/customer_demand_roles/{uid}` document (1 doc read).
 * Uses `getDocFromServer` with a single fresh-token retry so newly signed-in dedicated accounts
 * are never misrouted by IndexedDB cache misses or brief Auth->Firestore token propagation delays.
 */
export async function fetchOwnDemandRoleAssignment(
  authUid: string,
): Promise<CustomerDemandRoleAssignment | null> {
  if (!authUid) return null;
  const roleRef = doc(db, DEMAND_ROLES_COLLECTION, authUid);

  try {
    const serverSnap = await getDocFromServer(roleRef);
    return serverSnap.exists() ? (serverSnap.data() as CustomerDemandRoleAssignment) : null;
  } catch (firstErr: unknown) {
    const code = String((firstErr as { code?: string })?.code || '').toLowerCase();
    // Retry once after refreshing the ID token if Firestore hit a brief post-login token race
    if (
      code === 'permission-denied' ||
      code === 'unauthenticated' ||
      code === 'unavailable'
    ) {
      try {
        if (auth.currentUser && auth.currentUser.uid === authUid) {
          await auth.currentUser.getIdToken(true);
        }
        await new Promise((resolve) => setTimeout(resolve, 280));
        const retrySnap = await getDocFromServer(roleRef);
        return retrySnap.exists() ? (retrySnap.data() as CustomerDemandRoleAssignment) : null;
      } catch {
        // Fall through to cache fallback below
      }
    }

    // Fallback to standard getDoc (IndexedDB cache) when offline or quota-limited
    try {
      const cachedSnap = await getDoc(roleRef);
      return cachedSnap.exists() ? (cachedSnap.data() as CustomerDemandRoleAssignment) : null;
    } catch (fallbackErr: unknown) {
      console.warn('Unable to read customer_demand_roles doc:', fallbackErr);
      return null;
    }
  }
}

/**
 * Lists all Admin-managed Customer Demands team role assignments (Admin only).
 */
export async function listCustomerDemandRoles(): Promise<CustomerDemandRoleAssignment[]> {
  try {
    const snap = await getDocs(
      query(collection(db, DEMAND_ROLES_COLLECTION), limit(200)),
    );
    return snap.docs
      .map((d) => d.data() as CustomerDemandRoleAssignment)
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, DEMAND_ROLES_COLLECTION);
    return [];
  }
}

/**
 * Assigns or updates an existing staff member's isolated Customer Demands role.
 */
export async function saveCustomerDemandRole(params: {
  authUid: string;
  displayName: string;
  emailOrLoginId: string;
  authEmail?: string;
  accountType?: 'DEDICATED_DEMANDS' | 'LINKED_STAFF';
  role: 'CRM' | 'Purchase_Manager' | 'Branch_Manager';
  assignedSection?: DemandSection | '';
  assignedBranchId?: string;
  assignedBranchName?: string;
  active: boolean;
}): Promise<CustomerDemandRoleAssignment> {
  const uid = sanitizeDocId(params.authUid);
  if (!uid) throw new Error('Valid User Auth UID is required.');
  if (params.role === 'Purchase_Manager' && !params.assignedSection) {
    throw new Error('Select a Section for Purchase Manager.');
  }
  if (params.role === 'Branch_Manager' && !params.assignedBranchId) {
    throw new Error('Select a Branch for Branch Manager.');
  }

  const payload: CustomerDemandRoleAssignment = {
    authUid: uid,
    displayName: params.displayName.trim().slice(0, 120) || 'Team Member',
    emailOrLoginId: params.emailOrLoginId.trim().slice(0, 180) || uid,
    ...(params.authEmail ? { authEmail: params.authEmail.trim().slice(0, 180) } : {}),
    accountType: params.accountType || 'LINKED_STAFF',
    role: params.role,
    assignedSection: params.role === 'Purchase_Manager' ? params.assignedSection || '' : '',
    assignedBranchId: params.role === 'Branch_Manager' ? sanitizeDocId(params.assignedBranchId || '') : '',
    assignedBranchName: params.role === 'Branch_Manager' ? (params.assignedBranchName || '').trim().slice(0, 120) : '',
    active: Boolean(params.active),
    updatedByEmail: (auth.currentUser?.email || 'admin@houseofmuktai.internal').slice(0, 180),
    updatedAt: new Date().toISOString().slice(0, 40),
  };

  try {
    await setDoc(doc(db, DEMAND_ROLES_COLLECTION, uid), payload);
    return payload;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `${DEMAND_ROLES_COLLECTION}/${uid}`);
    throw err;
  }
}

/**
 * Creates a dedicated Customer Demands-only Login ID & Password via secondary Firebase Auth
 * (never logs out Admin, never creates an Employee Master / Incentive / Payroll record).
 */
export async function createDedicatedCustomerDemandAccount(params: {
  displayName: string;
  loginId: string;
  initialPassword: string;
  role: 'CRM' | 'Purchase_Manager' | 'Branch_Manager';
  assignedSection?: DemandSection | '';
  assignedBranchId?: string;
  assignedBranchName?: string;
  existingRoles?: ReadonlyArray<CustomerDemandRoleAssignment>;
}): Promise<CustomerDemandRoleAssignment> {
  const cleanName = params.displayName.trim().slice(0, 120);
  const cleanLoginId = normalizeDemandLoginId(params.loginId);
  const password = String(params.initialPassword || '');

  if (cleanName.length < 2) {
    throw new Error('Enter a valid Display Name (minimum 2 characters).');
  }
  if (!cleanLoginId) {
    throw new Error('Enter a valid Login ID (3–32 letters/numbers, e.g. CRM01, PM_LADIES, BM_BEED).');
  }
  if (password.length < 8 || password.length > 128) {
    throw new Error('Password must be at least 8 characters long.');
  }
  if (params.role === 'Purchase_Manager' && !params.assignedSection) {
    throw new Error('Select a Section for Purchase Manager.');
  }
  if (params.role === 'Branch_Manager' && !params.assignedBranchId) {
    throw new Error('Select a Branch for Branch Manager.');
  }

  const duplicate = (params.existingRoles || []).find(
    (r) => r.emailOrLoginId.trim().toUpperCase() === cleanLoginId,
  );
  if (duplicate) {
    throw new Error(
      `Login ID "${cleanLoginId}" is already assigned to ${duplicate.displayName}. Choose another Login ID or use Reset Password.`,
    );
  }

  const secondaryAuth = getSecondaryProvisioningAuth();
  let createdUid = '';
  let createdEmail = '';

  try {
    for (let slot = 1; slot <= MAX_AUTH_ROTATION_SLOTS; slot += 1) {
      const candidateEmail = employeeLoginIdToRotatedAuthEmail(cleanLoginId, slot);
      try {
        const cred = await createUserWithEmailAndPassword(secondaryAuth, candidateEmail, password);
        createdUid = cred.user.uid;
        createdEmail = candidateEmail;
        break;
      } catch (err: unknown) {
        const code = (err as { code?: string })?.code || '';
        if (code === 'auth/email-already-in-use') {
          continue;
        }
        throw err;
      }
    }
  } finally {
    await signOut(secondaryAuth).catch(() => undefined);
  }

  if (!createdUid || !createdEmail) {
    throw new Error(
      `Login ID "${cleanLoginId}" has exhausted available slots. Please choose a fresh Login ID (e.g. ${cleanLoginId}2).`,
    );
  }

  return saveCustomerDemandRole({
    authUid: createdUid,
    displayName: cleanName,
    emailOrLoginId: cleanLoginId,
    authEmail: createdEmail,
    accountType: 'DEDICATED_DEMANDS',
    role: params.role,
    assignedSection: params.role === 'Purchase_Manager' ? params.assignedSection || '' : '',
    assignedBranchId: params.role === 'Branch_Manager' ? params.assignedBranchId || '' : '',
    assignedBranchName: params.role === 'Branch_Manager' ? params.assignedBranchName || '' : '',
    active: true,
  });
}

/**
 * Resets a dedicated Customer Demands team member's password while keeping the EXACT same Login ID.
 * Provisions a new rotated auth slot via secondary Firebase Auth, writes the new role doc,
 * and deletes the old role doc so the old password is revoked immediately.
 */
export async function resetCustomerDemandAccountPassword(params: {
  existingRole: CustomerDemandRoleAssignment;
  newPassword: string;
}): Promise<CustomerDemandRoleAssignment> {
  const { existingRole, newPassword } = params;
  const cleanLoginId = normalizeDemandLoginId(existingRole.emailOrLoginId);
  if (!cleanLoginId) {
    throw new Error('This account does not have a valid Login ID for password reset.');
  }
  if (!newPassword || newPassword.length < 8 || newPassword.length > 128) {
    throw new Error('New password must be at least 8 characters long.');
  }

  const currentSlot = extractAuthEmailRotationIndex(existingRole.authEmail, '__p');
  const candidateSlots: number[] = [];
  for (let s = currentSlot + 1; s <= MAX_AUTH_ROTATION_SLOTS; s += 1) candidateSlots.push(s);
  for (let s = 1; s < currentSlot; s += 1) candidateSlots.push(s);

  const secondaryAuth = getSecondaryProvisioningAuth();
  let newUid = '';
  let newEmail = '';

  try {
    for (const slot of candidateSlots) {
      const candidateEmail = employeeLoginIdToRotatedAuthEmail(cleanLoginId, slot);
      try {
        const cred = await createUserWithEmailAndPassword(secondaryAuth, candidateEmail, newPassword);
        newUid = cred.user.uid;
        newEmail = candidateEmail;
        break;
      } catch (err: unknown) {
        const code = (err as { code?: string })?.code || '';
        if (code === 'auth/email-already-in-use') {
          continue;
        }
        throw err;
      }
    }
  } finally {
    await signOut(secondaryAuth).catch(() => undefined);
  }

  if (!newUid || !newEmail) {
    throw new Error(
      `Password reset limit reached for "${cleanLoginId}". Delete and recreate with a fresh Login ID (e.g. ${cleanLoginId}_NEW).`,
    );
  }

  const updated = await saveCustomerDemandRole({
    authUid: newUid,
    displayName: existingRole.displayName,
    emailOrLoginId: cleanLoginId,
    authEmail: newEmail,
    accountType: 'DEDICATED_DEMANDS',
    role: existingRole.role,
    assignedSection: existingRole.assignedSection || '',
    assignedBranchId: existingRole.assignedBranchId || '',
    assignedBranchName: existingRole.assignedBranchName || '',
    active: true,
  });

  // Immediately revoke the old UID's role document so the old password stops working
  if (existingRole.authUid && existingRole.authUid !== newUid) {
    await removeCustomerDemandRole(existingRole.authUid);
  }

  return updated;
}

/**
 * Suspends or reactivates a Customer Demands team account without deleting it.
 */
export async function toggleCustomerDemandRoleActive(
  authUid: string,
  active: boolean,
): Promise<void> {
  const uid = sanitizeDocId(authUid);
  if (!uid) return;
  try {
    await updateDoc(doc(db, DEMAND_ROLES_COLLECTION, uid), {
      active: Boolean(active),
      updatedByEmail: (auth.currentUser?.email || 'admin@houseofmuktai.internal').slice(0, 180),
      updatedAt: new Date().toISOString().slice(0, 40),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `${DEMAND_ROLES_COLLECTION}/${uid}`);
    throw err;
  }
}

export async function removeCustomerDemandRole(authUid: string): Promise<void> {
  const uid = sanitizeDocId(authUid);
  if (!uid) return;
  try {
    await deleteDoc(doc(db, DEMAND_ROLES_COLLECTION, uid));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `${DEMAND_ROLES_COLLECTION}/${uid}`);
  }
}

/**
 * Low-read, scope-enforced fetcher for `customer_requirements`.
 * - Purchase_Manager: strictly queries `where('section', '==', assignedSection)` (matching Pillar 8 rule)
 * - Branch_Manager: strictly queries `where('branchId', '==', assignedBranchId)` (matching Pillar 8 rule)
 * - Admin / CRM: scopes by `monthKey` (e.g. '2026-12') OR active open statuses to minimize Blaze reads!
 */
export async function listCustomerRequirements(params: {
  roleContext: EffectiveDemandRoleContext;
  scopeMode: 'ACTIVE_OPEN' | 'MONTH';
  monthKey: string;
}): Promise<CustomerRequirement[]> {
  const { roleContext, scopeMode, monthKey } = params;
  const constraints: QueryConstraint[] = [];

  if (roleContext.role === 'Purchase_Manager' && roleContext.assignedSection) {
    // Single-field where clause satisfies Firestore security rule without needing composite indexes
    constraints.push(where('section', '==', roleContext.assignedSection));
  } else if (roleContext.role === 'Branch_Manager' && roleContext.assignedBranchId) {
    constraints.push(where('branchId', '==', roleContext.assignedBranchId));
  } else if (scopeMode === 'MONTH' && /^\d{4}-\d{2}$/.test(monthKey)) {
    constraints.push(where('monthKey', '==', monthKey));
  } else {
    // Active open queue (excludes historical Closed / Cancelled docs to save reads)
    constraints.push(where('status', 'in', ['Pending Review', 'Under Process', 'Ready at Branch']));
  }

  constraints.push(limit(MAX_TICKETS_PER_QUERY));

  try {
    const snap = await getDocs(query(collection(db, DEMANDS_COLLECTION), ...constraints));
    let list = snap.docs.map((d) => d.data() as CustomerRequirement);

    // Client-side refine for Purchase_Manager / Branch_Manager when filtering by selected month vs active open
    if (roleContext.role === 'Purchase_Manager' || roleContext.role === 'Branch_Manager') {
      if (scopeMode === 'MONTH' && /^\d{4}-\d{2}$/.test(monthKey)) {
        list = list.filter((t) => t.monthKey === monthKey);
      } else {
        list = list.filter(
          (t) => t.status === 'Pending Review' || t.status === 'Under Process' || t.status === 'Ready at Branch',
        );
      }
    }

    return list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, DEMANDS_COLLECTION);
    return [];
  }
}

export interface CreateCustomerRequirementInput {
  ticketNumber?: string;
  existingTickets?: ReadonlyArray<{ ticketNumber?: string }>;
  customerName: string;
  customerMobile: string;
  branchId: string;
  branchName: string;
  section: DemandSection;
  productTitle: string;
  productDescription: string;
  expectedDeliveryDate: string;
  referenceImageDataUrl?: string;
  actorName: string;
  actorRole: 'Admin' | 'CRM';
}

export async function createCustomerRequirement(
  input: CreateCustomerRequirementInput,
): Promise<CustomerRequirement> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new Error('You must be signed in to create a customer requirement ticket.');
  }

  const normalizedMobile = normalizeTenDigitMobile(input.customerMobile);
  if (!normalizedMobile) {
    throw new Error('Enter a valid 10-digit Customer Mobile Number.');
  }

  const customerName = input.customerName.trim().slice(0, 120);
  const productTitle = input.productTitle.trim().slice(0, 140);
  const productDescription = input.productDescription.trim().slice(0, 800);
  const branchId = sanitizeDocId(input.branchId);
  const branchName = input.branchName.trim().slice(0, 120);
  const expectedDeliveryDate = input.expectedDeliveryDate.trim();

  if (!customerName) throw new Error('Customer Name is required.');
  if (!branchId || !branchName) throw new Error('Target Branch is required.');
  if (!productTitle) throw new Error('Product Title is required.');
  if (!productDescription) throw new Error('Detailed Product Description is required.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expectedDeliveryDate)) {
    throw new Error('Valid Expected Delivery Date is required.');
  }

  const refImg = (input.referenceImageDataUrl || '').trim();
  if (refImg && refImg.length > MAX_DEMAND_IMAGE_DATA_URL_LENGTH) {
    throw new Error('Reference image exceeds maximum size. Please choose a smaller photo.');
  }

  const nowIso = new Date().toISOString().slice(0, 40);
  const monthKey = getCurrentMonthKeyIST();
  const ticketNumber =
    input.ticketNumber && /^REQ-\d{4,8}$/.test(input.ticketNumber)
      ? input.ticketNumber
      : generateNextTicketNumber(input.existingTickets || []);

  const docId = sanitizeDocId(`${ticketNumber}_${Date.now().toString(36)}`);
  const actorName = input.actorName.trim().slice(0, 120) || currentUser.email || 'CRM Team';

  const initialEntry: DemandActivityEntry = {
    updatedBy: actorName,
    updatedByUid: currentUser.uid,
    role: input.actorRole,
    stage: 'Pending Review',
    remark: `Ticket created and routed to ${input.section} Purchase Manager for ${branchName}.`,
    timestamp: nowIso,
  };

  const record: CustomerRequirement = {
    docId,
    ticketNumber,
    monthKey,
    customerName,
    customerMobile: normalizedMobile,
    branchId,
    branchName,
    section: input.section,
    productTitle,
    productDescription,
    expectedDeliveryDate,
    ...(refImg ? { referenceImageDataUrl: refImg } : {}),
    status: 'Pending Review',
    subStage: '',
    branchAlertUnread: false,
    approvalPhotos: [],
    activityLog: [initialEntry],
    createdByUid: currentUser.uid,
    createdByName: actorName,
    createdByRole: input.actorRole,
    createdAt: nowIso,
    lastActivityAt: nowIso,
    updatedAt: nowIso,
  };

  try {
    await setDoc(doc(db, DEMANDS_COLLECTION, docId), record);
    return record;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `${DEMANDS_COLLECTION}/${docId}`);
    throw err;
  }
}

export interface UpdateDemandWorkflowInput {
  ticket: CustomerRequirement;
  nextStatus: DemandMainStatus;
  nextSubStage: DemandSubStage;
  remark: string;
  vendorExpectedArrivalDate?: string;
  dispatchCourierNote?: string;
  approvalPhotos?: string[];
  actorName: string;
  actorRole: CustomerDemandRole;
}

/**
 * Applies a validated status/sub-stage transition and appends a mandatory timestamped activity log entry.
 */
export async function updateCustomerRequirementWorkflow(
  input: UpdateDemandWorkflowInput,
): Promise<CustomerRequirement> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new Error('You must be signed in to update this ticket.');
  }

  const validationError = validateWorkflowTransition({
    nextStatus: input.nextStatus,
    nextSubStage: input.nextSubStage,
    remark: input.remark,
    vendorExpectedArrivalDate: input.vendorExpectedArrivalDate,
    dispatchCourierNote: input.dispatchCourierNote,
    approvalPhotos: input.approvalPhotos,
  });
  if (validationError) {
    throw new Error(validationError);
  }

  const nowIso = new Date().toISOString().slice(0, 40);
  const stageLabel =
    input.nextStatus === 'Under Process' && input.nextSubStage
      ? `${input.nextStatus} · ${input.nextSubStage}`
      : input.nextStatus;

  const newLogEntry: DemandActivityEntry = {
    updatedBy: (input.actorName || currentUser.email || 'Team Member').trim().slice(0, 120),
    updatedByUid: currentUser.uid,
    role: input.actorRole,
    stage: stageLabel.slice(0, 120),
    remark: input.remark.trim().slice(0, 400),
    timestamp: nowIso,
  };

  const nextActivityLog = [...(input.ticket.activityLog || []), newLogEntry].slice(-60);
  const sanitizedPhotos = (input.approvalPhotos ?? input.ticket.approvalPhotos ?? [])
    .filter((p) => typeof p === 'string' && p.startsWith('data:image/') && p.length <= MAX_DEMAND_IMAGE_DATA_URL_LENGTH)
    .slice(0, MAX_APPROVAL_PHOTOS);

  const normalizedSubStage: DemandSubStage =
    input.nextStatus === 'Under Process' ? input.nextSubStage : '';

  const branchAlertUnread =
    input.nextStatus === 'Under Process' && normalizedSubStage === 'Dispatched to Branch'
      ? true
      : input.nextStatus === 'Ready at Branch' ||
          input.nextStatus === 'Closed / Purchased' ||
          input.nextStatus === 'Cancelled'
        ? false
        : Boolean(input.ticket.branchAlertUnread);

  const isClosing = input.nextStatus === 'Closed / Purchased' || input.nextStatus === 'Cancelled';

  const patch: Record<string, unknown> = {
    status: input.nextStatus,
    subStage: normalizedSubStage,
    branchAlertUnread,
    activityLog: nextActivityLog,
    lastActivityAt: nowIso,
    updatedAt: nowIso,
  };

  // Attach role-permitted optional fields cleanly so affectedKeys() stays minimal and matches firestore.rules
  if (input.actorRole === 'Admin' || input.actorRole === 'Purchase_Manager') {
    if (input.vendorExpectedArrivalDate !== undefined) {
      patch.vendorExpectedArrivalDate = input.vendorExpectedArrivalDate.trim().slice(0, 20);
    }
    if (input.dispatchCourierNote !== undefined) {
      patch.dispatchCourierNote = input.dispatchCourierNote.trim().slice(0, 240);
    }
    patch.approvalPhotos = sanitizedPhotos;
  } else if (input.actorRole === 'CRM') {
    patch.approvalPhotos = sanitizedPhotos;
    if (isClosing) {
      patch.closedAt = nowIso;
    }
  }

  if (input.actorRole === 'Admin' && isClosing) {
    patch.closedAt = nowIso;
  }

  try {
    await updateDoc(doc(db, DEMANDS_COLLECTION, input.ticket.docId), patch);
    return {
      ...input.ticket,
      ...(patch as Partial<CustomerRequirement>),
    };
  } catch (err) {
    handleFirestoreError(
      err,
      OperationType.UPDATE,
      `${DEMANDS_COLLECTION}/${input.ticket.docId}`,
    );
    throw err;
  }
}

export async function deleteCustomerRequirement(docId: string): Promise<void> {
  const cleanId = sanitizeDocId(docId);
  if (!cleanId) return;
  try {
    await deleteDoc(doc(db, DEMANDS_COLLECTION, cleanId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `${DEMANDS_COLLECTION}/${cleanId}`);
  }
}
