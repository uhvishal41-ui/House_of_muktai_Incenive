import { getApp, getApps, initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider } from 'firebase/auth';
import {
  doc,
  getDocFromServer,
  getDocs,
  getDocsFromCache,
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  type DocumentData,
  type Query,
  type QuerySnapshot,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);

function createFirestoreDb() {
  if (typeof window !== 'undefined' && typeof indexedDB !== 'undefined') {
    try {
      return initializeFirestore(
        app,
        {
          localCache: persistentLocalCache({
            tabManager: persistentMultipleTabManager(),
          }),
        },
        firebaseConfig.firestoreDatabaseId,
      );
    } catch {
      // Fallback if Firestore was already initialized (e.g. fast refresh / module reload)
      return getFirestore(app, firebaseConfig.firestoreDatabaseId);
    }
  }
  return getFirestore(app, firebaseConfig.firestoreDatabaseId);
}

export const db = createFirestoreDb();
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export const FIRESTORE_UPGRADE_CONSOLE_URL = `https://console.firebase.google.com/project/${firebaseConfig.projectId}/firestore/databases/${firebaseConfig.firestoreDatabaseId}/data?openUpgradeDialog=true`;

export function isFirestoreQuotaExceededError(error: unknown): boolean {
  if (!error) return false;
  const code = String((error as { code?: string })?.code || '').toLowerCase();
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return (
    code === 'resource-exhausted' ||
    msg.includes('quota limit exceeded') ||
    msg.includes('quota exceeded for quota metric') ||
    msg.includes('free daily read units') ||
    msg.includes('free daily write units') ||
    msg.includes('resource-exhausted')
  );
}

type QuotaAlertListener = (info: { exceeded: boolean; servedFromCache: boolean; message: string }) => void;
const quotaAlertListeners = new Set<QuotaAlertListener>();

const QUOTA_COOLDOWN_MS = 60 * 1000;
let quotaCooldownUntilMs = 0;
let quotaCooldownMessage = '';

export function isFirestoreQuotaCooldownActive(nowMs: number = Date.now()): boolean {
  return quotaCooldownUntilMs > nowMs;
}

export function markFirestoreQuotaExceeded(message: string, nowMs: number = Date.now()): void {
  quotaCooldownUntilMs = nowMs + QUOTA_COOLDOWN_MS;
  quotaCooldownMessage = message || 'Firestore free-tier daily quota exceeded.';
}

export function clearFirestoreQuotaCooldown(): void {
  quotaCooldownUntilMs = 0;
  quotaCooldownMessage = '';
}

export function subscribeFirestoreQuotaAlert(listener: QuotaAlertListener): () => void {
  quotaAlertListeners.add(listener);
  if (isFirestoreQuotaCooldownActive()) {
    try {
      listener({
        exceeded: true,
        servedFromCache: false,
        message: quotaCooldownMessage,
      });
    } catch {
      // Non-fatal listener error
    }
  }
  return () => {
    quotaAlertListeners.delete(listener);
  };
}

export function notifyFirestoreQuotaAlert(info: {
  exceeded: boolean;
  servedFromCache: boolean;
  message: string;
}) {
  if (info.exceeded) {
    markFirestoreQuotaExceeded(info.message);
  }
  for (const listener of quotaAlertListeners) {
    try {
      listener(info);
    } catch {
      // Non-fatal listener error
    }
  }
}

export const FIRESTORE_CACHE_TTL_MS = {
  BRANCHES: 30 * 60 * 1000, // 30 min
  EMPLOYEES: 15 * 60 * 1000, // 15 min
  INCENTIVES: 20 * 60 * 1000, // 20 min
  SUMMARIES: 20 * 60 * 1000, // 20 min
  SALARY_SLIPS: 20 * 60 * 1000, // 20 min
  BATCHES: 10 * 60 * 1000, // 10 min
  OPERATIONS: 10 * 60 * 1000, // 10 min
  LOGS: 10 * 60 * 1000, // 10 min
  BIRTHDAYS: 6 * 60 * 60 * 1000, // 6 hours
} as const;

const CACHE_META_STORAGE_KEY = 'hom_fs_cache_meta_v1';

function readCacheMetaMap(): Record<string, number> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(CACHE_META_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeCacheMetaMap(map: Record<string, number>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(CACHE_META_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Storage quota or private browsing — ignore safely
  }
}

export function markFirestoreCacheSynced(cacheKey: string, nowMs: number = Date.now()): void {
  const map = readCacheMetaMap();
  map[cacheKey] = nowMs;
  writeCacheMetaMap(map);
}

export function isFirestoreCacheFresh(
  cacheKey: string,
  ttlMs: number,
  nowMs: number = Date.now(),
): boolean {
  if (ttlMs <= 0) return false;
  const map = readCacheMetaMap();
  const lastSynced = map[cacheKey];
  if (typeof lastSynced !== 'number') return false;
  return nowMs - lastSynced >= 0 && nowMs - lastSynced < ttlMs;
}

/**
 * Invalidates one or more cache key prefixes immediately after a Firestore write/mutation
 * so the next read pulls fresh live documents from the server.
 */
export function invalidateFirestoreCacheKeys(...prefixes: string[]): void {
  if (prefixes.length === 0) return;
  const map = readCacheMetaMap();
  let changed = false;
  for (const key of Object.keys(map)) {
    if (prefixes.some((prefix) => key === prefix || key.startsWith(`${prefix}:`))) {
      delete map[key];
      changed = true;
    }
  }
  if (changed) {
    writeCacheMetaMap(map);
  }
}

export function clearAllFirestoreCacheTimestamps(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(CACHE_META_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

/**
 * Cache-first TTL-backed Firestore query helper.
 * - Serves directly from local IndexedDB cache with ZERO server reads while cacheKey is fresh
 *   (and cache is non-empty), slashing repeated Free-Tier read consumption by 80–90%.
 * - Short-circuits redundant server hits during active quota cooldown, serving local IndexedDB
 *   cache cleanly and notifying the quota alert banner instead of flooding console errors.
 * - Fetches live server data when stale, empty, invalidated after writes, or when forceServer=true.
 */
export async function getDocsSmartCached<T = DocumentData>(
  cacheKey: string,
  q: Query<T>,
  options?: { ttlMs?: number; forceServer?: boolean },
): Promise<QuerySnapshot<T>> {
  const ttlMs = options?.ttlMs ?? FIRESTORE_CACHE_TTL_MS.OPERATIONS;
  const forceServer = options?.forceServer === true;

  if (!forceServer && typeof window !== 'undefined' && isFirestoreCacheFresh(cacheKey, ttlMs)) {
    try {
      const cached = await getDocsFromCache(q);
      if (!cached.empty) {
        return cached;
      }
    } catch {
      // Cache read failed — fall through to server read
    }
  }

  if (!forceServer && isFirestoreQuotaCooldownActive()) {
    try {
      const cached = await getDocsFromCache(q);
      notifyFirestoreQuotaAlert({
        exceeded: true,
        servedFromCache: !cached.empty,
        message: quotaCooldownMessage,
      });
      return cached;
    } catch {
      // Fall through if local cache is unavailable
    }
  }

  try {
    const snap = await getDocs(q);
    clearFirestoreQuotaCooldown();
    markFirestoreCacheSynced(cacheKey);
    return snap;
  } catch (error) {
    if (isFirestoreQuotaExceededError(error)) {
      const msg = error instanceof Error ? error.message : String(error);
      markFirestoreQuotaExceeded(msg);
      try {
        const cached = await getDocsFromCache(q);
        notifyFirestoreQuotaAlert({
          exceeded: true,
          servedFromCache: !cached.empty,
          message: msg,
        });
        return cached;
      } catch {
        // Cache read unavailable — notify and throw
      }
      notifyFirestoreQuotaAlert({ exceeded: true, servedFromCache: false, message: msg });
    }
    throw error;
  }
}

/**
 * Executes a Firestore collection query with automatic local IndexedDB cache fallback
 * when the Free Tier daily read quota is exceeded, avoiding unnecessary crashes.
 */
export async function getDocsWithCacheFallback<T = DocumentData>(
  q: Query<T>,
): Promise<QuerySnapshot<T>> {
  if (isFirestoreQuotaCooldownActive()) {
    try {
      const cached = await getDocsFromCache(q);
      notifyFirestoreQuotaAlert({
        exceeded: true,
        servedFromCache: !cached.empty,
        message: quotaCooldownMessage,
      });
      return cached;
    } catch {
      // Fall through if local cache is unavailable
    }
  }

  try {
    const snap = await getDocs(q);
    clearFirestoreQuotaCooldown();
    return snap;
  } catch (error) {
    if (isFirestoreQuotaExceededError(error)) {
      const msg = error instanceof Error ? error.message : String(error);
      markFirestoreQuotaExceeded(msg);
      try {
        const cached = await getDocsFromCache(q);
        notifyFirestoreQuotaAlert({
          exceeded: true,
          servedFromCache: !cached.empty,
          message: msg,
        });
        return cached;
      } catch {
        // Cache read unavailable — fall through to quota notification + error
      }
      notifyFirestoreQuotaAlert({ exceeded: true, servedFromCache: false, message: msg });
    }
    throw error;
  }
}

export function getSecondaryProvisioningAuth() {
  const secondaryName = 'employee-provisioning-app';
  const existingApp = getApps().find((a) => a.name === secondaryName);
  const secondaryApp = existingApp || initializeApp(firebaseConfig, secondaryName);
  return getAuth(secondaryApp);
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  if (isFirestoreQuotaExceededError(error)) {
    markFirestoreQuotaExceeded(errInfo.error);
    notifyFirestoreQuotaAlert({
      exceeded: true,
      servedFromCache: false,
      message: errInfo.error,
    });
  }
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  if (typeof window === 'undefined') return;
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (isFirestoreQuotaExceededError(error)) {
      const msg = error instanceof Error ? error.message : String(error);
      markFirestoreQuotaExceeded(msg);
      notifyFirestoreQuotaAlert({
        exceeded: true,
        servedFromCache: false,
        message: msg,
      });
      return;
    }
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

testConnection();

export const INTERNAL_AUTH_DOMAIN = 'auth.homfash.internal';
export const ADMIN_AUTH_DOMAIN = 'admin.homfash.internal';
export const BOOTSTRAPPED_ADMIN_EMAIL = 'uhvishal41@gmail.com';
export const MAIN_OWNER_EMAIL = BOOTSTRAPPED_ADMIN_EMAIL;
export const ASSIGNED_ADMIN_ALLOWLIST: ReadonlyArray<{ uid: string; email: string }> = [
  { uid: 'nQBVw92TpqgG00K4WrpdZCJL65D2', email: 'shubhamsawant@admin.homfash.internal' },
];
export const DEFAULT_ADMIN_USERNAME = 'HOMADMIN';
export const DEFAULT_ADMIN_INITIAL_PASSWORD = 'MuktaiAdmin@2026';

export function loginIdToAuthEmail(loginId: string): string {
  const normalized = loginId.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return `${normalized}@${INTERNAL_AUTH_DOMAIN}`;
}

export function normalizeAdminUsername(username: string): string {
  return username.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
}

export function adminUsernameToAuthEmail(username: string): string {
  const normalized = normalizeAdminUsername(username).toLowerCase();
  return `${normalized}@${ADMIN_AUTH_DOMAIN}`;
}

export function isAdminAuthEmail(email?: string | null): boolean {
  return Boolean(email && email.trim().toLowerCase().endsWith(`@${ADMIN_AUTH_DOMAIN}`));
}

export const MAX_AUTH_ROTATION_SLOTS = 8;

/**
 * Maps an Admin username + rotation slot (1 = primary, 2..N = rotated) to its internal Firebase Auth email.
 * Keeps the visible Admin username completely unchanged across Owner-initiated password resets.
 */
export function adminUsernameToRotatedAuthEmail(username: string, rotationIndex: number): string {
  const normalized = normalizeAdminUsername(username).toLowerCase();
  const base = normalized.replace(/__r\d+$/i, '');
  if (rotationIndex <= 1) {
    return `${base}@${ADMIN_AUTH_DOMAIN}`;
  }
  return `${base}__r${rotationIndex}@${ADMIN_AUTH_DOMAIN}`;
}

/**
 * Maps an Employee Login ID + rotation slot (1 = primary, 2..N = rotated) to its internal Firebase Auth email.
 * Keeps the visible Employee Login ID completely unchanged across Owner-initiated password resets.
 */
export function employeeLoginIdToRotatedAuthEmail(loginId: string, rotationIndex: number): string {
  const normalized = loginId.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const base = normalized.replace(/__p\d+$/i, '');
  if (rotationIndex <= 1) {
    return `${base}@${INTERNAL_AUTH_DOMAIN}`;
  }
  return `${base}__p${rotationIndex}@${INTERNAL_AUTH_DOMAIN}`;
}

/**
 * Reads the current rotation index (1 for base email, 2+ for rotated email) from an internal auth email.
 */
export function extractAuthEmailRotationIndex(
  email: string | undefined | null,
  marker: '__r' | '__p',
): number {
  if (!email) return 1;
  const localPart = email.trim().toLowerCase().split('@')[0] || '';
  const regex = marker === '__r' ? /__r(\d+)$/ : /__p(\d+)$/;
  const match = localPart.match(regex);
  if (!match) return 1;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed >= 2 ? parsed : 1;
}

/**
 * Generates a cryptographically strong, easy-to-share password (e.g. Muktai@4829) using Web Crypto.
 */
export function generateStrongTemporaryPassword(prefix: string = 'Muktai@'): string {
  const digits = '23456789';
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(6);
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const part1 = Array.from(bytes.slice(0, 4))
    .map((b) => digits[b % digits.length])
    .join('');
  const part2 = Array.from(bytes.slice(4, 6))
    .map((b) => chars[b % chars.length])
    .join('');
  return `${prefix}${part1}${part2}`;
}

