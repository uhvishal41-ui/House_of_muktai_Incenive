import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  Building2,
  Calendar,
  Check,
  ClipboardList,
  Crown,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  FolderCheck,
  FolderDown,
  FolderOpen,
  History,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Menu,
  ReceiptIndianRupee,
  RefreshCw,
  Search,
  Smartphone,
  Sparkles,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useAuth } from '../../context/AuthContext';
import {
  DEFAULT_12_BRANCHES,
  isLegacyOrDuplicateBranch,
  listAllMonthlySummaries,
  listAllPublishedIncentives,
  listAuditLogs,
  listBranches,
  listEmployees,
  listImportBatches,
  listIncentiveVersions,
  syncOfficial12Branches,
} from '../../services/incentiveService';
import {
  listAllAdjustments,
  listAllEmployeeQueries,
  listAllPayoutRecords,
  listAllSalesTargets,
} from '../../services/operationsService';
import {
  DEFAULT_PORTAL_VISIBILITY,
  fetchPortalVisibilitySettings,
} from '../../services/departmentVisibilityService';
import { listAllSalarySlips } from '../../services/salarySlipService';
import {
  DEFAULT_PAYROLL_LOCKS,
  fetchPayrollLockSettings,
  listAllEmployeeLoans,
} from '../../services/proFeaturesService';
import type {
  AuditLog,
  Branch,
  Employee,
  EmployeeLoan,
  EmployeeQuery,
  ImportBatch,
  IncentiveAdjustment,
  IncentiveVersion,
  MonthlySummary,
  PayrollLockSettings,
  PayoutRecord,
  PortalVisibilitySettings,
  PublishedIncentive,
  SalarySlip,
  SalesTarget,
} from '../../types/incentive';
import { COMPANY_BRAND, getShareableStaffAppUrl } from '../../lib/companyBrand';
import { formatMonthLabel } from '../../lib/format';
import { downloadCloudDatabaseQuotationPdf } from '../../lib/pdfGenerator';
import {
  clearAllFirestoreCacheTimestamps,
  clearFirestoreQuotaCooldown,
  FIRESTORE_UPGRADE_CONSOLE_URL,
  isFirestoreQuotaExceededError,
  subscribeFirestoreQuotaAlert,
} from '../../lib/firebase';
import { BrandLogo, CompanyFooter } from '../common/BrandLogo';
import { PageTransition, WorkspaceSkeleton } from '../common/MotionPrimitives';
import { OfflineIndicator } from '../common/OfflineIndicator';
import { PWAInstallButton } from '../common/PWAInstallButton';
import { ToastStack, useToastQueue } from '../common/ToastStack';
import { AdminChangePasswordModal } from './AdminChangePasswordModal';
import { AdminGlobalSearch, type AdminNavTab } from './AdminGlobalSearch';
import { AdminNotificationCenter } from './AdminNotificationCenter';
import { AdminOverview } from './AdminOverview';
import { MarathiVoiceAssistant } from './MarathiVoiceAssistant';
import {
  EMPTY_LINKED_FOLDER,
  buildLinkedFolderFromFileList,
  requestLocalFolderAccess,
  type LinkedLocalFolderState,
} from '../../lib/localFolderSync';
import type { VoiceFilterCommand, VoiceRefreshScope } from '../../services/voiceToolExecutor';

// Route/tab-level code splitting for faster initial Admin Panel load (H2)
const AdminAnalytics = lazy(() =>
  import('./AdminAnalytics').then((m) => ({ default: m.AdminAnalytics })),
);
const AdminPayoutsAndQueries = lazy(() =>
  import('./AdminPayoutsAndQueries').then((m) => ({ default: m.AdminPayoutsAndQueries })),
);
const BranchMaster = lazy(() =>
  import('./BranchMaster').then((m) => ({ default: m.BranchMaster })),
);
const BranchReportsHub = lazy(() =>
  import('./BranchReportsHub').then((m) => ({ default: m.BranchReportsHub })),
);
const EmployeeMaster = lazy(() =>
  import('./EmployeeMaster').then((m) => ({ default: m.EmployeeMaster })),
);
const ExcelImportWorkflow = lazy(() =>
  import('./ExcelImportWorkflow').then((m) => ({ default: m.ExcelImportWorkflow })),
);
const HistoryAndReports = lazy(() =>
  import('./HistoryAndReports').then((m) => ({ default: m.HistoryAndReports })),
);
const OwnerAdminAccessManager = lazy(() =>
  import('./OwnerAdminAccessManager').then((m) => ({ default: m.OwnerAdminAccessManager })),
);
const SalarySlipsManager = lazy(() =>
  import('./SalarySlipsManager').then((m) => ({ default: m.SalarySlipsManager })),
);
const ProExecutiveSuite = lazy(() =>
  import('./ProExecutiveSuite').then((m) => ({ default: m.ProExecutiveSuite })),
);
const CustomerDemandsWorkspace = lazy(() =>
  import('../demands/CustomerDemandsWorkspace').then((m) => ({
    default: m.CustomerDemandsWorkspace,
  })),
);

type NavGroupKey = 'Overview' | 'Operations' | 'Payroll & Finance' | 'Insights & Governance';

const NAV_ITEMS: Array<{
  id: AdminNavTab;
  label: string;
  group: NavGroupKey;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'overview', label: 'Dashboard', group: 'Overview', icon: LayoutDashboard },
  { id: 'customer-demands', label: 'Customer Demands', group: 'Operations', icon: ClipboardList },
  { id: 'import', label: 'Excel Upload', group: 'Operations', icon: FileSpreadsheet },
  { id: 'employees', label: 'Employee Master', group: 'Operations', icon: Users },
  { id: 'branches', label: 'Branches', group: 'Operations', icon: Building2 },
  { id: 'payouts', label: 'Payouts & Queries', group: 'Payroll & Finance', icon: Wallet },
  { id: 'salary', label: 'Salary Slips', group: 'Payroll & Finance', icon: ReceiptIndianRupee },
  { id: 'branch-reports', label: 'Branch Reports', group: 'Payroll & Finance', icon: FolderDown },
  { id: 'analytics', label: 'Analytics & Targets', group: 'Insights & Governance', icon: BarChart3 },
  { id: 'pro-suite', label: 'Pro Insights & Loans', group: 'Insights & Governance', icon: Sparkles },
  { id: 'history', label: 'Approvals & Reports', group: 'Insights & Governance', icon: History },
];

export function AdminShell() {
  const { user, isMainOwner, adminAccount, logout } = useAuth();
  const [activeTab, setActiveTab] = useState<AdminNavTab>('overview');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [changePasswordOpen, setChangePasswordOpen] = useState(false);

  const [branches, setBranches] = useState<Branch[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [batches, setBatches] = useState<ImportBatch[]>([]);
  const [incentives, setIncentives] = useState<PublishedIncentive[]>([]);
  const [monthlySummaries, setMonthlySummaries] = useState<MonthlySummary[]>([]);
  const [versions, setVersions] = useState<IncentiveVersion[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [payoutRecords, setPayoutRecords] = useState<PayoutRecord[]>([]);
  const [adjustments, setAdjustments] = useState<IncentiveAdjustment[]>([]);
  const [salesTargets, setSalesTargets] = useState<SalesTarget[]>([]);
  const [employeeQueries, setEmployeeQueries] = useState<EmployeeQuery[]>([]);
  const [salarySlips, setSalarySlips] = useState<SalarySlip[]>([]);
  const [employeeLoans, setEmployeeLoans] = useState<EmployeeLoan[]>([]);
  const [visibilitySettings, setVisibilitySettings] = useState<PortalVisibilitySettings>(
    DEFAULT_PORTAL_VISIBILITY,
  );
  const [payrollLockSettings, setPayrollLockSettings] = useState<PayrollLockSettings>(
    DEFAULT_PAYROLL_LOCKS,
  );
  const [loadingData, setLoadingData] = useState(true);
  const [syncWarning, setSyncWarning] = useState<string | null>(null);
  const [quotaAlert, setQuotaAlert] = useState<{
    exceeded: boolean;
    servedFromCache: boolean;
  } | null>(null);
  const [dataMonthScope, setDataMonthScope] = useState<string>('AUTO_LATEST');
  const [copiedStaffLink, setCopiedStaffLink] = useState(false);
  const [linkedFolder, setLinkedFolder] = useState<LinkedLocalFolderState>(EMPTY_LINKED_FOLDER);
  const [linkingFolderBusy, setLinkingFolderBusy] = useState(false);
  const [voiceFilter, setVoiceFilter] = useState<VoiceFilterCommand | null>(null);
  const folderFallbackInputRef = useRef<HTMLInputElement | null>(null);
  const autoSyncedBranchesRef = useRef(false);
  const loadedScopesRef = useRef<Set<string>>(new Set());
  const loadedIncentiveMonthRef = useRef<string | null>(null);
  const loadedSalaryMonthRef = useRef<string | null>(null);
  const { toasts, pushToast, dismissToast } = useToastQueue();

  useEffect(() => {
    return subscribeFirestoreQuotaAlert((info) => {
      if (info.exceeded) {
        setQuotaAlert((prev) => ({
          exceeded: true,
          servedFromCache: prev?.servedFromCache || info.servedFromCache,
        }));
      }
    });
  }, []);

  const handleLinkLocalFolder = useCallback(async () => {
    setLinkingFolderBusy(true);
    try {
      const res = await requestLocalFolderAccess();
      if (res.status === 'LINKED') {
        setLinkedFolder(res.state);
        pushToast('Local folder linked', {
          description: `${res.state.folderName} (${res.state.files.length} Excel/CSV files ready)`,
          tone: 'success',
        });
      } else if (res.status === 'NEEDS_FALLBACK_INPUT') {
        // Fallback for browsers/iframes without showDirectoryPicker
        folderFallbackInputRef.current?.click();
      }
    } finally {
      setLinkingFolderBusy(false);
    }
  }, [pushToast]);

  const handleFallbackFolderSelected = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files;
      if (files && files.length > 0) {
        const linked = buildLinkedFolderFromFileList(files);
        setLinkedFolder(linked);
        pushToast('Local folder linked', {
          description: `${linked.folderName} (${linked.files.length} Excel/CSV files ready)`,
          tone: 'success',
        });
      }
      e.target.value = '';
    },
    [pushToast],
  );

  const applyVoiceFilter = useCallback((cmd: Omit<VoiceFilterCommand, 'version'>) => {
    setVoiceFilter({
      ...cmd,
      version: Date.now(),
    });
  }, []);

  // Global keyboard shortcut Cmd+K / Ctrl+K for Global Search
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleCopyStaffAppLink = async () => {
    const staffUrl = getShareableStaffAppUrl();
    try {
      await navigator.clipboard.writeText(staffUrl);
      setCopiedStaffLink(true);
      pushToast('Staff App link copied', {
        description: COMPANY_BRAND.staffDomain,
        tone: 'success',
      });
      window.setTimeout(() => setCopiedStaffLink(false), 2600);
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = staffUrl;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        setCopiedStaffLink(true);
        pushToast('Staff App link copied', {
          description: COMPANY_BRAND.staffDomain,
          tone: 'success',
        });
        window.setTimeout(() => setCopiedStaffLink(false), 2600);
      } catch {
        setCopiedStaffLink(false);
        pushToast('Unable to copy link', {
          description: 'Please copy the Staff App URL manually from your browser.',
          tone: 'error',
        });
      }
    }
  };

  const availableDataMonths = useMemo(() => {
    const set = new Set<string>();
    for (const s of monthlySummaries) {
      if (s.monthKey) set.add(s.monthKey);
    }
    for (const b of batches) {
      if (b.periodStart && b.periodStart.length >= 7) {
        set.add(b.periodStart.slice(0, 7));
      }
    }
    for (const sl of salarySlips) {
      if (sl.monthKey) set.add(sl.monthKey);
    }
    return Array.from(set).sort((a, b) => b.localeCompare(a));
  }, [monthlySummaries, batches, salarySlips]);

  const resolvedDataMonthKey: string | undefined = useMemo(() => {
    if (dataMonthScope === 'ALL') return undefined;
    if (dataMonthScope === 'AUTO_LATEST') return availableDataMonths[0] || undefined;
    return dataMonthScope;
  }, [dataMonthScope, availableDataMonths]);

  const resolvedMonthScopeToken = resolvedDataMonthKey || 'ALL';

  /**
   * Quota-optimized core loader: serves from local IndexedDB cache while fresh (0 server reads),
   * scopes heavy salary_slips to the active month, and falls back cleanly on Free-Tier quota limits.
   */
  const refreshAll = useCallback(
    async (options?: { forceServer?: boolean; monthKeyOverride?: string | 'ALL' }) => {
      const forceServer = options?.forceServer === true;
      setLoadingData(true);
      setQuotaAlert(null);
      try {
        const coreResults = await Promise.allSettled([
          listBranches(forceServer),
          listEmployees({ forceServer }),
          listImportBatches({ forceServer }),
          listAllMonthlySummaries({ forceServer }),
          listAllEmployeeQueries({ forceServer }),
          fetchPortalVisibilitySettings(),
          fetchPayrollLockSettings(),
        ]);

        let hitQuota = false;
        const firstNonQuotaErrors: string[] = [];
        for (const r of coreResults) {
          if (r.status === 'rejected') {
            if (isFirestoreQuotaExceededError(r.reason)) {
              hitQuota = true;
            } else if (firstNonQuotaErrors.length === 0) {
              firstNonQuotaErrors.push(
                r.reason instanceof Error ? r.reason.message : String(r.reason),
              );
            }
          }
        }

        let b = coreResults[0].status === 'fulfilled' ? coreResults[0].value : null;
        let e = coreResults[1].status === 'fulfilled' ? coreResults[1].value : null;
        const ib = coreResults[2].status === 'fulfilled' ? coreResults[2].value : null;
        let ms = coreResults[3].status === 'fulfilled' ? coreResults[3].value : null;
        const qry = coreResults[4].status === 'fulfilled' ? coreResults[4].value : null;
        const vis = coreResults[5].status === 'fulfilled' ? coreResults[5].value : null;
        const locks = coreResults[6].status === 'fulfilled' ? coreResults[6].value : null;

        // Determine month scope for salary slips from freshly loaded summaries/batches
        const discoveredMonths = new Set<string>();
        for (const s of ms || []) {
          if (s.monthKey) discoveredMonths.add(s.monthKey);
        }
        for (const batch of ib || []) {
          if (batch.periodStart && batch.periodStart.length >= 7) {
            discoveredMonths.add(batch.periodStart.slice(0, 7));
          }
        }
        const latestDiscovered = Array.from(discoveredMonths).sort((x, y) => y.localeCompare(x))[0];
        const targetSalaryMonth =
          options?.monthKeyOverride === 'ALL'
            ? undefined
            : options?.monthKeyOverride
              ? options.monthKeyOverride
              : dataMonthScope === 'ALL'
                ? undefined
                : dataMonthScope === 'AUTO_LATEST'
                  ? latestDiscovered
                  : dataMonthScope;

        let sl: SalarySlip[] | null = null;
        try {
          sl = await listAllSalarySlips({ monthKey: targetSalaryMonth, forceServer });
          // If the auto-scoped month (e.g. latest incentive month) has 0 salary slips,
          // fall back to loading all uploaded salary slip months so Nov 2026 etc. are never hidden.
          if (targetSalaryMonth && sl.length === 0) {
            sl = await listAllSalarySlips({ forceServer });
            loadedSalaryMonthRef.current = 'ALL';
          } else {
            loadedSalaryMonthRef.current = targetSalaryMonth || 'ALL';
          }
        } catch (slErr) {
          if (isFirestoreQuotaExceededError(slErr)) {
            hitQuota = true;
          } else if (firstNonQuotaErrors.length === 0) {
            firstNonQuotaErrors.push(slErr instanceof Error ? slErr.message : String(slErr));
          }
        }

        if (hitQuota) {
          setQuotaAlert((prev) => ({
            exceeded: true,
            servedFromCache: prev?.servedFromCache || Boolean(b || e || ms || sl),
          }));
        } else if (firstNonQuotaErrors.length > 0) {
          setSyncWarning(`Some workspace data could not sync: ${firstNonQuotaErrors[0]}`);
        } else {
          setSyncWarning(null);
        }

        // Automatically link the 12 official branches once on load (skip if quota exceeded or branches failed)
        if (!autoSyncedBranchesRef.current && !hitQuota && b && b.length > 0) {
          const existingIds = new Set(b.map((br) => br.branchId));
          const missingOfficial = DEFAULT_12_BRANCHES.some((def) => !existingIds.has(def.code));
          const hasLegacyOrDuplicate = isMainOwner && b.some((br) => isLegacyOrDuplicateBranch(br));
          autoSyncedBranchesRef.current = true;
          if (missingOfficial || hasLegacyOrDuplicate) {
            try {
              await syncOfficial12Branches({ pruneAllNonOfficialUnreferenced: false });
              setSyncWarning(null);
              const [b2, e2, ms2] = await Promise.all([
                listBranches(true),
                listEmployees({ forceServer: true }),
                listAllMonthlySummaries({ forceServer: true }),
              ]);
              b = b2;
              e = e2;
              ms = ms2;
            } catch (syncErr) {
              if (isFirestoreQuotaExceededError(syncErr)) {
                setQuotaAlert({ exceeded: true, servedFromCache: Boolean(b) });
              } else {
                setSyncWarning(
                  syncErr instanceof Error
                    ? `Official 12 branch sync could not complete automatically: ${syncErr.message}`
                    : 'Official 12 branch sync could not complete automatically. Use Branch Master to retry.',
                );
              }
            }
          }
        }

        if (b) setBranches(b);
        if (e) setEmployees(e);
        if (ib) setBatches(ib);
        if (ms) setMonthlySummaries(ms);
        if (sl) setSalarySlips(sl);
        if (qry) setEmployeeQueries(qry);
        if (vis) setVisibilitySettings(vis);
        if (locks) setPayrollLockSettings(locks);
      } finally {
        setLoadingData(false);
      }
    },
    [isMainOwner, dataMonthScope],
  );

  /**
   * Silent, targeted single-collection refresh after mutations (uses forceServer: true ONLY on the
   * changed collection so edits show immediately while untouched collections stay cached at 0 reads).
   */
  const refreshVoiceScope = useCallback(
    async (scope: VoiceRefreshScope = 'all') => {
      try {
        if (scope === 'employees') {
          setEmployees(await listEmployees({ forceServer: true }));
          return;
        }
        if (scope === 'branches') {
          setBranches(await listBranches(true));
          return;
        }
        if (scope === 'adjustments') {
          setAdjustments(await listAllAdjustments({ forceServer: true }));
          loadedScopesRef.current.add('adjustments');
          return;
        }
        if (scope === 'payouts') {
          setPayoutRecords(await listAllPayoutRecords({ forceServer: true }));
          loadedScopesRef.current.add('payouts');
          return;
        }
        if (scope === 'salary') {
          const salaryQueryMonth =
            loadedSalaryMonthRef.current === 'ALL' ? undefined : resolvedDataMonthKey;
          const [slRaw, e] = await Promise.all([
            listAllSalarySlips({ monthKey: salaryQueryMonth, forceServer: true }),
            listEmployees({ forceServer: true }),
          ]);
          const sl =
            salaryQueryMonth && slRaw.length === 0
              ? await listAllSalarySlips({ forceServer: true })
              : slRaw;
          loadedSalaryMonthRef.current =
            salaryQueryMonth && slRaw.length > 0 ? salaryQueryMonth : 'ALL';
          setSalarySlips(sl);
          setEmployees(e);
          return;
        }
        if (scope === 'incentives') {
          const [ib, pi, ms] = await Promise.all([
            listImportBatches({ forceServer: true }),
            listAllPublishedIncentives({ monthKey: resolvedDataMonthKey, forceServer: true }),
            listAllMonthlySummaries({ forceServer: true }),
          ]);
          setBatches(ib);
          setIncentives(pi);
          setMonthlySummaries(ms);
          loadedScopesRef.current.add('incentives');
          loadedIncentiveMonthRef.current = resolvedMonthScopeToken;
          return;
        }
        if (scope === 'targets') {
          setSalesTargets(await listAllSalesTargets({ forceServer: true }));
          loadedScopesRef.current.add('targets');
          return;
        }
        if (scope === 'loans') {
          setEmployeeLoans(await listAllEmployeeLoans({ forceServer: true }));
          loadedScopesRef.current.add('loans');
          return;
        }
        if (scope === 'queries') {
          setEmployeeQueries(await listAllEmployeeQueries({ forceServer: true }));
          return;
        }
        if (scope === 'visibility') {
          setVisibilitySettings(await fetchPortalVisibilitySettings());
          return;
        }
        if (scope === 'locks') {
          setPayrollLockSettings(await fetchPayrollLockSettings());
          return;
        }

        // Refresh core + only previously-hydrated heavy scopes (never waste reads on unvisited tabs)
        await refreshAll({ forceServer: true });
        const extraTasks: Array<Promise<void>> = [];
        if (loadedScopesRef.current.has('incentives')) {
          extraTasks.push(
            listAllPublishedIncentives({
              monthKey: resolvedDataMonthKey,
              forceServer: true,
            }).then((pi) => {
              loadedIncentiveMonthRef.current = resolvedMonthScopeToken;
              setIncentives(pi);
            }),
          );
        }
        if (loadedScopesRef.current.has('history')) {
          extraTasks.push(
            Promise.all([
              listIncentiveVersions({ forceServer: true }),
              listAuditLogs({ forceServer: true }),
            ]).then(([iv, al]) => {
              setVersions(iv);
              setAuditLogs(al);
            }),
          );
        }
        if (loadedScopesRef.current.has('payouts')) {
          extraTasks.push(
            listAllPayoutRecords({ forceServer: true }).then((pr) => setPayoutRecords(pr)),
          );
        }
        if (loadedScopesRef.current.has('adjustments')) {
          extraTasks.push(
            listAllAdjustments({ forceServer: true }).then((adj) => setAdjustments(adj)),
          );
        }
        if (loadedScopesRef.current.has('targets')) {
          extraTasks.push(
            listAllSalesTargets({ forceServer: true }).then((tgt) => setSalesTargets(tgt)),
          );
        }
        if (loadedScopesRef.current.has('loans')) {
          extraTasks.push(
            listAllEmployeeLoans({ forceServer: true }).then((loans) => setEmployeeLoans(loans)),
          );
        }
        if (extraTasks.length > 0) {
          await Promise.allSettled(extraTasks);
        }
      } catch (err) {
        if (isFirestoreQuotaExceededError(err)) {
          setQuotaAlert((prev) => ({
            exceeded: true,
            servedFromCache: prev?.servedFromCache || false,
          }));
        }
      }
    },
    [refreshAll, resolvedDataMonthKey, resolvedMonthScopeToken],
  );

  // Initial mount load (cache-first when TTL is still fresh)
  const initialMountDoneRef = useRef(false);
  useEffect(() => {
    if (initialMountDoneRef.current) return;
    initialMountDoneRef.current = true;
    void refreshAll();
  }, [refreshAll]);

  // Strict Owner gate: non-Owner Admins can NEVER land on 'owner-access'
  const safeActiveTab: AdminNavTab =
    !isMainOwner && activeTab === 'owner-access' ? 'overview' : activeTab;

  // When Admin switches the Data Month Scope selector, re-load month-scoped salary slips & incentives (cache-first!)
  useEffect(() => {
    if (!initialMountDoneRef.current) return;
    let cancelled = false;
    const syncMonthChange = async () => {
      const tasks: Array<Promise<void>> = [];
      if (
        loadedSalaryMonthRef.current &&
        loadedSalaryMonthRef.current !== resolvedMonthScopeToken &&
        !(safeActiveTab === 'salary' && loadedSalaryMonthRef.current === 'ALL' && dataMonthScope === 'AUTO_LATEST')
      ) {
        tasks.push(
          listAllSalarySlips({ monthKey: resolvedDataMonthKey }).then(async (slRaw) => {
            const sl =
              resolvedDataMonthKey && slRaw.length === 0
                ? await listAllSalarySlips()
                : slRaw;
            if (!cancelled) {
              loadedSalaryMonthRef.current =
                resolvedDataMonthKey && slRaw.length > 0 ? resolvedMonthScopeToken : 'ALL';
              setSalarySlips(sl);
            }
          }),
        );
      }
      if (
        loadedScopesRef.current.has('incentives') &&
        loadedIncentiveMonthRef.current !== resolvedMonthScopeToken
      ) {
        tasks.push(
          listAllPublishedIncentives({ monthKey: resolvedDataMonthKey }).then((pi) => {
            if (!cancelled) {
              loadedIncentiveMonthRef.current = resolvedMonthScopeToken;
              setIncentives(pi);
            }
          }),
        );
      }
      if (tasks.length === 0) return;
      const settled = await Promise.allSettled(tasks);
      if (!cancelled) {
        for (const res of settled) {
          if (res.status === 'rejected' && isFirestoreQuotaExceededError(res.reason)) {
            setQuotaAlert((prev) => ({
              exceeded: true,
              servedFromCache: prev?.servedFromCache || false,
            }));
          }
        }
      }
    };
    void syncMonthChange();
    return () => {
      cancelled = true;
    };
  }, [resolvedDataMonthKey, resolvedMonthScopeToken]);

  // Lazy-load heavy secondary collections ONLY once when the Admin opens a tab that uses them
  useEffect(() => {
    const needed: Array<
      'incentives' | 'history' | 'payouts' | 'adjustments' | 'targets' | 'loans' | 'salary-all'
    > = [];
    if (
      safeActiveTab === 'import' ||
      safeActiveTab === 'analytics' ||
      safeActiveTab === 'payouts' ||
      safeActiveTab === 'salary' ||
      safeActiveTab === 'employees' ||
      safeActiveTab === 'history'
    ) {
      needed.push('incentives');
    }
    if (safeActiveTab === 'salary' || safeActiveTab === 'branch-reports') {
      needed.push('salary-all');
    }
    if (safeActiveTab === 'history') {
      needed.push('history');
    }
    if (
      safeActiveTab === 'payouts' ||
      safeActiveTab === 'analytics' ||
      safeActiveTab === 'branch-reports' ||
      safeActiveTab === 'history'
    ) {
      needed.push('payouts', 'adjustments');
    } else if (safeActiveTab === 'salary') {
      needed.push('adjustments');
    }
    if (safeActiveTab === 'analytics' || safeActiveTab === 'pro-suite') {
      needed.push('targets');
    }
    if (safeActiveTab === 'pro-suite' || safeActiveTab === 'salary') {
      needed.push('loans');
    }

    const toFetch = needed.filter((k) => {
      if (k === 'incentives') {
        return (
          !loadedScopesRef.current.has('incentives') ||
          loadedIncentiveMonthRef.current !== resolvedMonthScopeToken
        );
      }
      if (k === 'salary-all') {
        return (
          loadedSalaryMonthRef.current !== 'ALL' ||
          (!loadedScopesRef.current.has('salary-all') && salarySlips.length === 0)
        );
      }
      return !loadedScopesRef.current.has(k);
    });
    if (toFetch.length === 0) return;

    let cancelled = false;
    const run = async () => {
      const tasks: Array<Promise<void>> = [];
      for (const scope of toFetch) {
        if (scope === 'salary-all') {
          tasks.push(
            listAllSalarySlips({ forceServer: salarySlips.length === 0 }).then((sl) => {
              if (!cancelled) {
                loadedScopesRef.current.add('salary-all');
                loadedSalaryMonthRef.current = 'ALL';
                setSalarySlips(sl);
              }
            }),
          );
        } else if (scope === 'incentives') {
          tasks.push(
            listAllPublishedIncentives({ monthKey: resolvedDataMonthKey }).then((pi) => {
              if (!cancelled) {
                loadedScopesRef.current.add('incentives');
                loadedIncentiveMonthRef.current = resolvedMonthScopeToken;
                setIncentives(pi);
              }
            }),
          );
        } else if (scope === 'history') {
          tasks.push(
            Promise.all([listIncentiveVersions(), listAuditLogs()]).then(([iv, al]) => {
              if (!cancelled) {
                loadedScopesRef.current.add('history');
                setVersions(iv);
                setAuditLogs(al);
              }
            }),
          );
        } else if (scope === 'payouts') {
          tasks.push(
            listAllPayoutRecords().then((pr) => {
              if (!cancelled) {
                loadedScopesRef.current.add('payouts');
                setPayoutRecords(pr);
              }
            }),
          );
        } else if (scope === 'adjustments') {
          tasks.push(
            listAllAdjustments().then((adj) => {
              if (!cancelled) {
                loadedScopesRef.current.add('adjustments');
                setAdjustments(adj);
              }
            }),
          );
        } else if (scope === 'targets') {
          tasks.push(
            listAllSalesTargets().then((tgt) => {
              if (!cancelled) {
                loadedScopesRef.current.add('targets');
                setSalesTargets(tgt);
              }
            }),
          );
        } else if (scope === 'loans') {
          tasks.push(
            listAllEmployeeLoans().then((loans) => {
              if (!cancelled) {
                loadedScopesRef.current.add('loans');
                setEmployeeLoans(loans);
              }
            }),
          );
        }
      }
      const settled = await Promise.allSettled(tasks);
      if (!cancelled) {
        for (const res of settled) {
          if (res.status === 'rejected' && isFirestoreQuotaExceededError(res.reason)) {
            setQuotaAlert((prev) => ({
              exceeded: true,
              servedFromCache: prev?.servedFromCache || false,
            }));
          }
        }
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [safeActiveTab, resolvedDataMonthKey, resolvedMonthScopeToken]);

  const isPasswordAdmin = !isMainOwner && adminAccount?.authType === 'PASSWORD';
  const currentNavLabel =
    safeActiveTab === 'owner-access'
      ? 'Owner · Access & Rights'
      : NAV_ITEMS.find((n) => n.id === safeActiveTab)?.label || 'Dashboard';
  const pendingApprovalCount = batches.filter(
    (b) =>
      b.status === 'VALIDATED' ||
      b.status === 'APPROVED' ||
      b.status === 'FAILED' ||
      b.status === 'PROCESSING',
  ).length;
  const openQueriesCount = employeeQueries.filter((q) => q.status !== 'RESOLVED').length;
  const actorLabel = isMainOwner
    ? 'Main Owner'
    : adminAccount?.displayName || 'Super Admin';
  const actorSubLabel = isMainOwner
    ? user?.email || ''
    : `${adminAccount?.username || user?.email || ''} · Super Admin`;
  const adminInitials = (
    isMainOwner ? 'MO' : adminAccount?.username || user?.email || 'AD'
  )
    .slice(0, 2)
    .toUpperCase();

  const handleManualRefresh = useCallback(async () => {
    clearAllFirestoreCacheTimestamps();
    await refreshVoiceScope('all');
    pushToast('Workspace synced live', {
      description: resolvedDataMonthKey
        ? `Refreshed live data for ${formatMonthLabel(resolvedDataMonthKey)} (cache updated).`
        : 'Latest branches, employees, payroll, and incentive records synced.',
      tone: 'info',
    });
  }, [refreshVoiceScope, pushToast, resolvedDataMonthKey]);

  return (
    <div className="min-h-screen bg-[#F8FAFC] flex">
      {/* Desktop Executive Corporate Navy Sidebar (256px) */}
      <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:fixed lg:inset-y-0 bg-[#0F1F3D] text-white border-r border-[#1E3A5F]/60 z-20">
        <div className="h-1 w-full bg-gradient-to-r from-[#B8923A] via-[#DFC27D] to-[#B8923A]" />
        <div className="px-4 py-4 flex items-center gap-3 border-b border-white/10">
          <BrandLogo size="sm" className="border-[#B8923A]/40" />
          <div className="min-w-0">
            <span className="text-sm font-bold tracking-tight text-white block truncate">
              {COMPANY_BRAND.brandName}
            </span>
            <span className="text-[10px] font-semibold text-[#DFC27D] block truncate">
              SHRIMUKTAI MART PVT. LTD.
            </span>
          </div>
        </div>

        <nav className="flex-1 px-3 py-3.5 space-y-1 overflow-y-auto" aria-label="Admin Navigation">
          {NAV_ITEMS.map((item, idx) => {
            const Icon = item.icon;
            const active = safeActiveTab === item.id;
            const countBadge =
              item.id === 'payouts'
                ? openQueriesCount
                : item.id === 'history'
                  ? pendingApprovalCount
                  : 0;
            const prevGroup = idx > 0 ? NAV_ITEMS[idx - 1].group : null;
            const showGroupHeader = item.group !== prevGroup;
            return (
              <React.Fragment key={item.id}>
                {showGroupHeader && (
                  <p
                    className={`px-3 text-[10px] font-semibold uppercase tracking-wider text-slate-400/90 ${
                      idx === 0 ? 'pb-1' : 'pt-3.5 pb-1'
                    }`}
                  >
                    {item.group}
                  </p>
                )}
                <button
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  aria-current={active ? 'page' : undefined}
                  className={`w-full h-9.5 px-3 rounded-lg text-[13px] font-medium inline-flex items-center justify-between gap-2 transition-all whitespace-nowrap cursor-pointer ${
                    active
                      ? 'bg-white text-[#0F1F3D] font-semibold shadow-xs'
                      : 'text-slate-300 hover:bg-white/10 hover:text-white'
                  }`}
                >
                  <span className="inline-flex items-center gap-2.5 min-w-0">
                    <Icon
                      className={`w-4 h-4 shrink-0 ${
                        active ? 'text-[#B8923A]' : 'text-slate-400'
                      }`}
                    />
                    <span className="truncate">{item.label}</span>
                  </span>
                  {countBadge > 0 && (
                    <span
                      className={`min-w-5 h-5 px-1.5 rounded-md text-[11px] font-mono tabular-nums font-bold inline-flex items-center justify-center ${
                        active
                          ? 'bg-[#0F1F3D]/10 text-[#0F1F3D]'
                          : 'bg-white/10 text-[#DFC27D]'
                      }`}
                    >
                      {countBadge}
                    </span>
                  )}
                </button>
              </React.Fragment>
            );
          })}

          {/* STRICTLY VISIBLE ONLY TO REGISTERED MAIN OWNER GMAIL */}
          {isMainOwner && (
            <div className="pt-3 mt-3 border-t border-white/10 space-y-1">
              <p className="px-3 pb-1 text-[10px] font-bold uppercase tracking-wider text-[#DFC27D]/80">
                Main Owner Controls
              </p>
              <button
                type="button"
                onClick={() => setActiveTab('owner-access')}
                className={`w-full h-10 px-3 rounded-xl text-sm font-medium inline-flex items-center gap-3 transition-all whitespace-nowrap cursor-pointer ${
                  safeActiveTab === 'owner-access'
                    ? 'bg-[#B8923A] text-[#0F1F3D] font-bold shadow-xs'
                    : 'bg-[#B8923A]/15 text-[#DFC27D] hover:bg-[#B8923A]/25 border border-[#B8923A]/30'
                }`}
              >
                <Crown
                  className={`w-4 h-4 shrink-0 ${
                    safeActiveTab === 'owner-access' ? 'text-[#0F1F3D]' : 'text-[#DFC27D]'
                  }`}
                />
                <span className="truncate">Owner · Access &amp; Rights</span>
              </button>
            </div>
          )}
        </nav>

        <div className="p-4 border-t border-white/10 bg-[#0B172E] space-y-2.5">
          {isPasswordAdmin && (
            <button
              type="button"
              onClick={() => setChangePasswordOpen(true)}
              className="w-full h-9 px-3 rounded-lg border border-white/20 bg-white/10 hover:bg-white/15 text-xs font-semibold text-white inline-flex items-center justify-center gap-2 cursor-pointer transition-colors"
            >
              <KeyRound className="w-3.5 h-3.5 text-[#DFC27D] shrink-0" />
              <span className="truncate">Change Password</span>
            </button>
          )}

          <div className="flex items-center gap-2.5 px-1 pt-1">
            <div
              className={`w-8 h-8 rounded-lg text-xs font-bold flex items-center justify-center shrink-0 ${
                isMainOwner
                  ? 'bg-[#B8923A]/25 border border-[#DFC27D]/60 text-[#DFC27D]'
                  : 'bg-[#1E3A5F] border border-[#B8923A]/40 text-[#DFC27D]'
              }`}
            >
              {isMainOwner ? <Crown className="w-4 h-4" /> : adminInitials}
            </div>
            <div className="min-w-0">
              <p className="text-xs font-semibold text-white truncate">{actorLabel}</p>
              <p className="text-[11px] text-slate-400 truncate font-mono">{actorSubLabel}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={logout}
            className="w-full h-9 px-3 rounded-lg border border-white/15 bg-white/5 hover:bg-white/10 text-xs font-medium text-slate-200 inline-flex items-center justify-center gap-2 cursor-pointer transition-colors"
          >
            <LogOut className="w-3.5 h-3.5" />
            Sign Out
          </button>
        </div>
      </aside>

      {/* Mobile Animated Navigation Drawer */}
      <AnimatePresence>
        {mobileMenuOpen && (
          <div className="fixed inset-0 z-40 lg:hidden flex">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.16 }}
              className="fixed inset-0 bg-[#0F1F3D]/50 backdrop-blur-xs"
              onClick={() => setMobileMenuOpen(false)}
            />
            <motion.div
              initial={{ x: '-100%' }}
              animate={{ x: 0 }}
              exit={{ x: '-100%' }}
              transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
              className="relative w-72 max-w-[85vw] bg-[#0F1F3D] text-white h-full flex flex-col border-r border-white/10 z-50"
            >
              <div className="h-1 w-full bg-gradient-to-r from-[#B8923A] via-[#DFC27D] to-[#B8923A]" />
              <div className="px-4 py-3.5 flex items-center justify-between border-b border-white/10">
                <div className="flex items-center gap-2.5 min-w-0">
                  <BrandLogo size="sm" className="border-[#B8923A]/40" />
                  <div className="min-w-0">
                    <span className="text-sm font-bold text-white block truncate">
                      {COMPANY_BRAND.brandName}
                    </span>
                    <span className="text-[10px] font-semibold text-[#DFC27D] block truncate">
                      SHRIMUKTAI MART PVT. LTD.
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setMobileMenuOpen(false)}
                  className="p-2 text-slate-300 hover:text-white cursor-pointer"
                  aria-label="Close navigation"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
              <nav className="flex-1 p-3.5 space-y-1 overflow-y-auto">
                {NAV_ITEMS.map((item, idx) => {
                  const Icon = item.icon;
                  const active = safeActiveTab === item.id;
                  const prevGroup = idx > 0 ? NAV_ITEMS[idx - 1].group : null;
                  const showGroupHeader = item.group !== prevGroup;
                  return (
                    <React.Fragment key={item.id}>
                      {showGroupHeader && (
                        <p
                          className={`px-3 text-[10px] font-semibold uppercase tracking-wider text-slate-400/90 ${
                            idx === 0 ? 'pb-1' : 'pt-3 pb-1'
                          }`}
                        >
                          {item.group}
                        </p>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setActiveTab(item.id);
                          setMobileMenuOpen(false);
                        }}
                        aria-current={active ? 'page' : undefined}
                        className={`w-full h-11 px-3 rounded-lg text-sm font-medium inline-flex items-center gap-3 cursor-pointer transition-colors ${
                          active
                            ? 'bg-white text-[#0F1F3D] font-semibold'
                            : 'text-slate-200 hover:bg-white/10'
                        }`}
                      >
                        <Icon
                          className={`w-4 h-4 shrink-0 ${
                            active ? 'text-[#B8923A]' : 'text-slate-400'
                          }`}
                        />
                        <span>{item.label}</span>
                      </button>
                    </React.Fragment>
                  );
                })}

                {isMainOwner && (
                  <div className="pt-3 mt-3 border-t border-white/10 space-y-1">
                    <p className="px-3 pb-1 text-[10px] font-bold uppercase tracking-wider text-[#DFC27D]/80">
                      Main Owner Controls
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        setActiveTab('owner-access');
                        setMobileMenuOpen(false);
                      }}
                      className={`w-full h-11 px-3 rounded-xl text-sm font-semibold inline-flex items-center gap-3 cursor-pointer transition-colors ${
                        safeActiveTab === 'owner-access'
                          ? 'bg-[#B8923A] text-[#0F1F3D]'
                          : 'bg-[#B8923A]/15 text-[#DFC27D] border border-[#B8923A]/30'
                      }`}
                    >
                      <Crown className="w-4 h-4 shrink-0" />
                      <span>Owner · Access &amp; Rights</span>
                    </button>
                  </div>
                )}
              </nav>
              <div className="p-4 border-t border-white/10 bg-[#0B172E] space-y-2.5">
                {isPasswordAdmin && (
                  <button
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      setChangePasswordOpen(true);
                    }}
                    className="w-full h-10 px-3 rounded-lg border border-white/20 bg-white/10 text-sm font-semibold text-white inline-flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <KeyRound className="w-4 h-4 text-[#DFC27D]" />
                    Change Password
                  </button>
                )}
                <p className="text-[11px] text-slate-400 leading-snug">
                  {actorLabel} · <span className="font-mono">{actorSubLabel}</span>
                </p>
                <button
                  type="button"
                  onClick={logout}
                  className="w-full h-10 px-3 rounded-lg border border-white/15 bg-white/5 text-sm font-medium text-white inline-flex items-center justify-center gap-2 cursor-pointer"
                >
                  <LogOut className="w-4 h-4" />
                  Sign Out
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Main Content Viewport */}
      <div className="flex-1 lg:pl-64 flex flex-col min-w-0">
        <header className="sticky top-0 z-10 h-16 bg-white/95 backdrop-blur-md border-b border-slate-200 px-4 sm:px-6 lg:px-8 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden h-9 w-9 -ml-1.5 rounded-lg inline-flex items-center justify-center text-slate-600 hover:text-[#0F1F3D] hover:bg-slate-100 transition-colors cursor-pointer shrink-0"
              aria-label="Open navigation"
              title="Open navigation menu"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="text-slate-400 font-medium hidden sm:inline whitespace-nowrap">
                {isMainOwner ? 'Main Owner Panel' : 'Super Admin Panel'}
              </span>
              <span className="text-slate-300 hidden sm:inline">/</span>
              <h1 className="font-semibold text-[#0F1F3D] truncate text-sm sm:text-base tracking-tight">
                {currentNavLabel}
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {/* Password Admin Quick Change Password Button */}
            {isPasswordAdmin && (
              <button
                type="button"
                onClick={() => setChangePasswordOpen(true)}
                className="h-9 px-2.5 sm:px-3 rounded-lg bg-white hover:bg-slate-50 border border-slate-200 hover:border-slate-300 text-xs font-semibold text-slate-700 hover:text-[#0F1F3D] inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                title="Change your Admin login password anytime"
                aria-label="Change Admin Password"
              >
                <KeyRound className="w-3.5 h-3.5 text-[#9A7625] shrink-0" />
                <span className="hidden xl:inline">Change Password</span>
              </button>
            )}

            {/* Pro-Level Local Folder Sync (File System Access API + iframe fallback) */}
            <input
              ref={folderFallbackInputRef}
              type="file"
              multiple
              // @ts-expect-error webkitdirectory is supported across Chromium/Safari/Firefox for folder linking
              webkitdirectory=""
              accept=".xlsx,.csv"
              className="hidden"
              onChange={handleFallbackFolderSelected}
            />
            <button
              type="button"
              onClick={() => void handleLinkLocalFolder()}
              disabled={linkingFolderBusy}
              aria-label={linkedFolder.linked ? 'Change linked local folder' : 'Link local folder'}
              title={
                linkedFolder.linked
                  ? `Folder Linked: "${linkedFolder.folderName}" (${linkedFolder.files.length} Excel/CSV files ready for Marathi Voice Upload). Click to change folder.`
                  : 'Link Desktop or local folder once per session for instant Marathi Voice Excel Uploads'
              }
              className={`h-9 px-2.5 sm:px-3 rounded-lg border text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors disabled:opacity-60 ${
                linkedFolder.linked
                  ? 'bg-emerald-50 hover:bg-emerald-100 border-emerald-200 text-emerald-800'
                  : 'bg-white hover:bg-slate-50 border-slate-200 hover:border-slate-300 text-slate-700 hover:text-[#0F1F3D]'
              }`}
            >
              {linkedFolder.linked ? (
                <>
                  <FolderCheck className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                  <span className="hidden md:inline">Folder Linked</span>
                  <span className="px-1.5 py-0.5 rounded bg-emerald-200/70 text-[10px] font-mono tabular-nums text-emerald-900">
                    {linkedFolder.files.length}
                  </span>
                </>
              ) : (
                <>
                  <FolderOpen className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                  <span className="hidden md:inline">Link Local Folder</span>
                </>
              )}
            </button>

            {/* Global Search Trigger */}
            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              className="h-9 px-2.5 sm:px-3 rounded-lg bg-[#F8FAFC] hover:bg-slate-100 border border-slate-200 text-xs font-medium text-slate-600 hover:text-[#0F1F3D] inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
              title="Search employees, branches, and salary slips (Ctrl+K)"
              aria-label="Global Search"
            >
              <Search className="w-3.5 h-3.5 text-slate-500 shrink-0" />
              <span className="hidden md:inline">Search...</span>
              <kbd className="hidden lg:inline px-1.5 py-0.5 text-[10px] font-mono bg-white border border-slate-200 rounded text-slate-400">
                Ctrl K
              </kbd>
            </button>

            {/* Month-Scoped Data Selector (Low-Read Mode) */}
            <div
              className="hidden sm:inline-flex items-center gap-1.5 h-9 px-2.5 rounded-lg bg-[#F8FAFC] border border-slate-200 text-xs text-slate-700 shrink-0"
              title="Loads only the selected month's incentive & salary records to save up to 90% Firestore reads"
            >
              <Calendar className="w-3.5 h-3.5 text-[#9A7625] shrink-0" />
              <select
                aria-label="Data month scope"
                value={dataMonthScope}
                onChange={(e) => setDataMonthScope(e.target.value)}
                className="bg-transparent text-xs font-semibold text-[#0F1F3D] focus:outline-none cursor-pointer pr-1"
              >
                <option value="AUTO_LATEST">
                  {availableDataMonths[0]
                    ? `${formatMonthLabel(availableDataMonths[0])} (Latest)`
                    : 'Latest Month'}
                </option>
                {availableDataMonths.slice(1).map((mk) => (
                  <option key={mk} value={mk}>
                    {formatMonthLabel(mk)}
                  </option>
                ))}
                <option value="ALL">All Months</option>
              </select>
            </div>

            {/* Notification Center Bell */}
            <AdminNotificationCenter
              batches={batches}
              employeeQueries={employeeQueries}
              onNavigate={(tab) => setActiveTab(tab)}
            />

            {/* Staff App Link + Install + Refresh */}
            <div className="inline-flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={handleCopyStaffAppLink}
                title={`Copy Employee Mobile App link (${COMPANY_BRAND.staffDomain})`}
                aria-label="Copy Staff App Link"
                className={`h-9 px-2.5 sm:px-3 rounded-lg border text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                  copiedStaffLink
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    : 'bg-white hover:bg-slate-50 border-slate-200 hover:border-slate-300 text-slate-700 hover:text-[#0F1F3D]'
                }`}
              >
                {copiedStaffLink ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                    <span className="hidden sm:inline">Copied</span>
                  </>
                ) : (
                  <>
                    <Smartphone className="w-3.5 h-3.5 text-[#B8923A] shrink-0" />
                    <span className="hidden sm:inline">Staff App Link</span>
                  </>
                )}
              </button>
              <PWAInstallButton />
              <button
                type="button"
                onClick={() => void handleManualRefresh()}
                disabled={loadingData}
                title="Refresh all dashboard data"
                aria-label="Refresh workspace data"
                className="h-9 px-2.5 sm:px-3 rounded-lg bg-white hover:bg-slate-50 border border-slate-200 hover:border-slate-300 text-xs font-semibold text-slate-700 hover:text-[#0F1F3D] inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60 transition-colors"
              >
                <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${loadingData ? 'animate-spin' : ''}`} />
                <span className="hidden md:inline">Refresh</span>
              </button>
            </div>
          </div>
        </header>

        <main className="flex-1 px-4 py-5 sm:px-6 sm:py-7 lg:px-8 max-w-[1400px] w-full mx-auto">
          {isPasswordAdmin && adminAccount?.mustChangePassword && (
            <div className="mb-4 px-4 py-3 rounded-xl bg-[#FDF8EC] border border-[#B8923A]/45 text-[#0F1F3D] text-xs flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
              <div className="flex items-center gap-2.5">
                <KeyRound className="w-4 h-4 text-[#9A7625] shrink-0" />
                <span>
                  You are currently using the initial Admin password for{' '}
                  <strong className="font-mono">{adminAccount.username}</strong>. Set your own
                  private password now (you can also change it anytime later).
                </span>
              </div>
              <button
                type="button"
                onClick={() => setChangePasswordOpen(true)}
                className="h-8 px-3 rounded-lg bg-[#0F1F3D] hover:bg-[#162B50] text-white font-semibold shrink-0 cursor-pointer self-start sm:self-auto"
              >
                Change Password Now
              </button>
            </div>
          )}

          {quotaAlert?.exceeded && (
            <div
              role="alert"
              className="mb-4 px-4 py-3.5 rounded-xl bg-red-50 border border-red-200 text-red-900 text-xs flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"
            >
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                <div className="space-y-0.5 leading-relaxed">
                  <p className="font-semibold text-red-950">
                    Firestore Free-Tier Daily Read Quota Reached (50,000 reads/day)
                  </p>
                  <p className="text-red-800">
                    {quotaAlert.servedFromCache
                      ? 'Showing cached workspace data from this browser. Live database reads will resume automatically after midnight Pacific Time (~1:30 PM IST) or immediately after upgrading this database in Firebase Console.'
                      : 'Live database reads are paused until the daily quota resets at midnight Pacific Time (~1:30 PM IST), or immediately after upgrading this Firestore database from Free Tier in Firebase Console.'}
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0 self-start sm:self-center">
                <button
                  type="button"
                  onClick={() =>
                    void downloadCloudDatabaseQuotationPdf({
                      branchCount: branches.length || 12,
                      preparedBy:
                        adminAccount?.displayName || user?.displayName || user?.email || undefined,
                    })
                  }
                  className="h-8 px-3 rounded-lg bg-white border border-red-300 hover:bg-red-100 text-[#0F1F3D] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <FileText className="w-3.5 h-3.5 text-[#B8923A]" />
                  <span>Quotation PDF</span>
                </button>
                <a
                  href={FIRESTORE_UPGRADE_CONSOLE_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="h-8 px-3 rounded-lg bg-[#0F1F3D] hover:bg-[#162B50] text-white font-semibold inline-flex items-center gap-1.5"
                >
                  <span>Upgrade Database</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
                <button
                  type="button"
                  onClick={() => {
                    clearFirestoreQuotaCooldown();
                    clearAllFirestoreCacheTimestamps();
                    void refreshAll({ forceServer: true });
                  }}
                  className="h-8 px-3 rounded-lg bg-white border border-red-200 hover:bg-red-100 text-red-900 font-semibold cursor-pointer"
                >
                  Retry
                </button>
              </div>
            </div>
          )}

          {syncWarning && (
            <div className="mb-4 px-4 py-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs flex items-center justify-between gap-3">
              <span className="truncate">{syncWarning}</span>
              <button
                type="button"
                onClick={() => {
                  setSyncWarning(null);
                  autoSyncedBranchesRef.current = false;
                  void refreshAll();
                }}
                className="px-2.5 py-1 rounded-lg bg-[#0F1F3D] text-white font-medium shrink-0 cursor-pointer hover:bg-[#162B50]"
              >
                Retry Sync
              </button>
            </div>
          )}

          {loadingData && branches.length === 0 && batches.length === 0 ? (
            <WorkspaceSkeleton />
          ) : (
            <AnimatePresence mode="wait">
              <PageTransition key={safeActiveTab}>
                {safeActiveTab === 'overview' && (
                  <AdminOverview
                    branches={branches}
                    employees={employees}
                    batches={batches}
                    incentives={incentives}
                    monthlySummaries={monthlySummaries}
                    salarySlips={salarySlips}
                    payoutRecords={payoutRecords}
                    payrollLockSettings={payrollLockSettings}
                    employeeQueries={employeeQueries}
                    onNavigate={(tab) => setActiveTab(tab)}
                  />
                )}
                {safeActiveTab === 'analytics' && (
                  <Suspense fallback={<WorkspaceSkeleton />}>
                    <AdminAnalytics
                      branches={branches}
                      employees={employees}
                      incentives={incentives}
                      monthlySummaries={monthlySummaries}
                      payoutRecords={payoutRecords}
                      adjustments={adjustments}
                      salesTargets={salesTargets}
                      visibilitySettings={visibilitySettings}
                      onRefresh={async () => {
                        await Promise.all([
                          refreshVoiceScope('targets'),
                          refreshVoiceScope('visibility'),
                        ]);
                      }}
                    />
                  </Suspense>
                )}
                {safeActiveTab === 'payouts' && (
                  <Suspense fallback={<WorkspaceSkeleton />}>
                    <AdminPayoutsAndQueries
                      branches={branches}
                      employees={employees}
                      incentives={incentives}
                      monthlySummaries={monthlySummaries}
                      payoutRecords={payoutRecords}
                      adjustments={adjustments}
                      employeeQueries={employeeQueries}
                      payrollLockSettings={payrollLockSettings}
                      voiceFilter={voiceFilter}
                      onRefresh={async () => {
                        await Promise.all([
                          refreshVoiceScope('payouts'),
                          refreshVoiceScope('adjustments'),
                          refreshVoiceScope('queries'),
                        ]);
                      }}
                    />
                  </Suspense>
                )}
                {safeActiveTab === 'pro-suite' && (
                  <Suspense fallback={<WorkspaceSkeleton />}>
                    <ProExecutiveSuite
                      branches={branches}
                      employees={employees}
                      monthlySummaries={monthlySummaries}
                      salarySlips={salarySlips}
                      salesTargets={salesTargets}
                      employeeLoans={employeeLoans}
                      payrollLockSettings={payrollLockSettings}
                      isMainOwner={isMainOwner}
                      onRefresh={async () => {
                        await Promise.all([
                          refreshVoiceScope('loans'),
                          refreshVoiceScope('locks'),
                        ]);
                      }}
                    />
                  </Suspense>
                )}
                {safeActiveTab === 'salary' && (
                  <Suspense fallback={<WorkspaceSkeleton />}>
                    <SalarySlipsManager
                      branches={branches}
                      employees={employees}
                      incentives={incentives}
                      adjustments={adjustments}
                      employeeLoans={employeeLoans}
                      salarySlips={salarySlips}
                      visibilitySettings={visibilitySettings}
                      payrollLockSettings={payrollLockSettings}
                      voiceFilter={voiceFilter}
                      onRefresh={async () => {
                        await Promise.all([
                          refreshVoiceScope('salary'),
                          refreshVoiceScope('incentives'),
                          refreshVoiceScope('visibility'),
                        ]);
                      }}
                    />
                  </Suspense>
                )}
                {safeActiveTab === 'branch-reports' && (
                  <Suspense fallback={<WorkspaceSkeleton />}>
                    <BranchReportsHub
                      branches={branches}
                      employees={employees}
                      salarySlips={salarySlips}
                      monthlySummaries={monthlySummaries}
                      payoutRecords={payoutRecords}
                      adjustments={adjustments}
                      payrollLockSettings={payrollLockSettings}
                      voiceFilter={voiceFilter}
                    />
                  </Suspense>
                )}
                {safeActiveTab === 'branches' && (
                  <Suspense fallback={<WorkspaceSkeleton />}>
                    <BranchMaster
                      branches={branches}
                      employees={employees}
                      onRefresh={() => refreshVoiceScope('branches')}
                    />
                  </Suspense>
                )}
                {safeActiveTab === 'employees' && (
                  <Suspense fallback={<WorkspaceSkeleton />}>
                    <EmployeeMaster
                      branches={branches}
                      employees={employees}
                      incentives={incentives}
                      visibilitySettings={visibilitySettings}
                      voiceFilter={voiceFilter}
                      onRefresh={() => refreshVoiceScope('employees')}
                      onRefreshVisibility={() => refreshVoiceScope('visibility')}
                    />
                  </Suspense>
                )}
                {safeActiveTab === 'import' && (
                  <Suspense fallback={<WorkspaceSkeleton />}>
                    <ExcelImportWorkflow
                      branches={branches}
                      employees={employees}
                      publishedIncentives={incentives}
                      payrollLockSettings={payrollLockSettings}
                      onRefresh={() => refreshVoiceScope('incentives')}
                    />
                  </Suspense>
                )}
                {safeActiveTab === 'history' && (
                  <Suspense fallback={<WorkspaceSkeleton />}>
                    <HistoryAndReports
                      branches={branches}
                      employees={employees}
                      batches={batches}
                      incentives={incentives}
                      monthlySummaries={monthlySummaries}
                      versions={versions}
                      auditLogs={auditLogs}
                      payoutRecords={payoutRecords}
                      adjustments={adjustments}
                      salarySlips={salarySlips}
                      visibilitySettings={visibilitySettings}
                      payrollLockSettings={payrollLockSettings}
                      onRefresh={() => refreshVoiceScope('all')}
                    />
                  </Suspense>
                )}
                {safeActiveTab === 'customer-demands' && (
                  <Suspense fallback={<WorkspaceSkeleton />}>
                    <CustomerDemandsWorkspace
                      roleContext={{
                        role: 'Admin',
                        actorName: actorLabel,
                        actorUid: user?.uid || 'admin',
                        canSwitchPreview: true,
                      }}
                      branches={branches}
                      employees={employees}
                      onNotifyToast={(msg, tone) =>
                        pushToast(msg, { tone: tone || 'info', durationMs: 3600 })
                      }
                    />
                  </Suspense>
                )}
                {isMainOwner && safeActiveTab === 'owner-access' && (
                  <Suspense fallback={<WorkspaceSkeleton />}>
                    <OwnerAdminAccessManager onRefreshShell={() => refreshVoiceScope('all')} />
                  </Suspense>
                )}
              </PageTransition>
            </AnimatePresence>
          )}
          <CompanyFooter />
        </main>
      </div>

      <AdminGlobalSearch
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        branches={branches}
        employees={employees}
        batches={batches}
        salarySlips={salarySlips}
        onNavigate={(tab) => setActiveTab(tab)}
      />
      {isPasswordAdmin && (
        <AdminChangePasswordModal
          open={changePasswordOpen}
          onClose={() => setChangePasswordOpen(false)}
        />
      )}
      <MarathiVoiceAssistant
        activeTab={safeActiveTab}
        actorLabel={actorLabel}
        env={{
          isMainOwner,
          branches,
          employees,
          batches,
          incentives,
          monthlySummaries,
          payoutRecords,
          adjustments,
          salesTargets,
          employeeQueries,
          salarySlips,
          employeeLoans,
          visibilitySettings,
          payrollLockSettings,
          linkedFolder,
          setLinkedFolder,
          navigateToTab: (tab) => setActiveTab(tab),
          openModal: (modal) => {
            if (modal === 'search') setSearchOpen(true);
            else if (modal === 'change_password' && isPasswordAdmin) setChangePasswordOpen(true);
          },
          applyVoiceFilter,
          refreshAll: () => refreshVoiceScope('all'),
          refreshScope: refreshVoiceScope,
          onLiveStatus: () => {},
          onPendingConfirmation: () => {},
        }}
      />
      <ToastStack toasts={toasts} onDismiss={dismissToast} withSidebarOffset />
      <OfflineIndicator />
    </div>
  );
}
