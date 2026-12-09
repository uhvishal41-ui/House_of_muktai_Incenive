import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardList,
  Clock,
  Eye,
  Layers,
  Loader2,
  MessageCircle,
  PackageCheck,
  Plus,
  RefreshCw,
  Search,
  Shield,
  Truck,
  X,
} from 'lucide-react';
import {
  buildMarathiWhatsAppUrl,
  buildSmartDemandGroups,
  computeDemandKpis,
  computeDemandSla,
  DEMAND_MAIN_STATUSES,
  DEMAND_SECTIONS,
  getCurrentMonthKeyIST,
  getDemandPermissions,
  getRecentMonthKeys,
  HOUSE_OF_MUKTAI_BRANCH_OPTIONS,
} from '../../lib/customerDemandsEngine';
import { formatMonthLabel } from '../../lib/format';
import { listCustomerRequirements } from '../../services/customerDemandsService';
import type {
  CustomerDemandRole,
  CustomerRequirement,
  DemandMainStatus,
  DemandSection,
  EffectiveDemandRoleContext,
} from '../../types/customerDemands';
import type { Branch, Employee } from '../../types/incentive';
import { CreateDemandModal } from './CreateDemandModal';
import { DemandDetailDrawer } from './DemandDetailDrawer';
import { DemandRoleManagerModal } from './DemandRoleManagerModal';

interface Props {
  roleContext: EffectiveDemandRoleContext;
  branches: Branch[];
  employees?: Employee[];
  onNotifyToast?: (message: string, tone?: 'success' | 'error' | 'info') => void;
}

function formatShortDateDisplay(isoOrYmd: string): string {
  if (!isoOrYmd) return '—';
  const normalized = isoOrYmd.length === 10 ? `${isoOrYmd}T00:00:00` : isoOrYmd;
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) return isoOrYmd;
  return new Date(ms).toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function getStatusTextClass(status: DemandMainStatus): string {
  switch (status) {
    case 'Pending Review':
      return 'text-amber-700';
    case 'Under Process':
      return 'text-[#0F1F3D]';
    case 'Ready at Branch':
      return 'text-emerald-700';
    case 'Closed / Purchased':
      return 'text-slate-600';
    case 'Cancelled':
      return 'text-red-700';
  }
}

export function CustomerDemandsWorkspace({
  roleContext,
  branches,
  employees = [],
  onNotifyToast,
}: Props) {
  const currentMonthKey = useMemo(() => getCurrentMonthKeyIST(), []);
  const recentMonths = useMemo(() => getRecentMonthKeys(6), []);

  const branchOptions = useMemo(() => {
    const active = branches
      .filter((b) => b.active !== false)
      .map((b) => ({ branchId: b.branchId, branchName: b.branchName }));
    if (active.length > 0) {
      return active.sort((a, b) => a.branchName.localeCompare(b.branchName));
    }
    return [...HOUSE_OF_MUKTAI_BRANCH_OPTIONS];
  }, [branches]);

  // Admin-only role preview switcher so Admin can inspect CRM, Purchase Manager, and Branch Manager views
  const [previewRole, setPreviewRole] = useState<CustomerDemandRole>(roleContext.role);
  const [previewSection, setPreviewSection] = useState<DemandSection>(
    roleContext.assignedSection || 'Ladieswear',
  );
  const [previewBranchId, setPreviewBranchId] = useState<string>(
    roleContext.assignedBranchId || branchOptions[0]?.branchId || 'BARAMATI_MIDC',
  );

  useEffect(() => {
    if (!roleContext.canSwitchPreview) {
      setPreviewRole(roleContext.role);
      if (roleContext.assignedSection) setPreviewSection(roleContext.assignedSection);
      if (roleContext.assignedBranchId) setPreviewBranchId(roleContext.assignedBranchId);
    }
  }, [roleContext]);

  const effectiveRoleContext = useMemo<EffectiveDemandRoleContext>(() => {
    if (!roleContext.canSwitchPreview || previewRole === roleContext.role) {
      return roleContext;
    }
    const branchObj = branchOptions.find((b) => b.branchId === previewBranchId);
    return {
      role: previewRole,
      assignedSection: previewRole === 'Purchase_Manager' ? previewSection : undefined,
      assignedBranchId: previewRole === 'Branch_Manager' ? previewBranchId : undefined,
      assignedBranchName:
        previewRole === 'Branch_Manager' ? branchObj?.branchName || previewBranchId : undefined,
      actorName: roleContext.actorName,
      actorUid: roleContext.actorUid,
      canSwitchPreview: true,
    };
  }, [roleContext, previewRole, previewSection, previewBranchId, branchOptions]);

  const perms = useMemo(
    () => getDemandPermissions(effectiveRoleContext),
    [effectiveRoleContext],
  );

  // Blaze-friendly data scope: Active Open Queue (default) OR specific Month
  const [scopeMode, setScopeMode] = useState<'ACTIVE_OPEN' | 'MONTH'>('ACTIVE_OPEN');
  const [selectedMonth, setSelectedMonth] = useState<string>(currentMonthKey);

  // Loaded dataset
  const [tickets, setTickets] = useState<CustomerRequirement[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Filters
  const [searchQuery, setSearchQuery] = useState('');
  const [branchFilter, setBranchFilter] = useState<string>('ALL');
  const [sectionFilter, setSectionFilter] = useState<DemandSection | 'ALL'>('ALL');
  const [statusFilter, setStatusFilter] = useState<DemandMainStatus | 'ALL'>('ALL');
  const [slaOnly, setSlaOnly] = useState(false);
  const [smartGroupingOpen, setSmartGroupingOpen] = useState(false);
  const [activeClusterDocIds, setActiveClusterDocIds] = useState<string[] | null>(null);
  const [activeClusterLabel, setActiveClusterLabel] = useState<string | null>(null);

  // Modals & Drawer
  const [createOpen, setCreateOpen] = useState(false);
  const [rolesOpen, setRolesOpen] = useState(false);
  const [selectedTicketId, setSelectedTicketId] = useState<string | null>(null);

  const loadTickets = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (opts?.silent) setRefreshing(true);
      else setLoading(true);
      setLoadError(null);
      try {
        const rows = await listCustomerRequirements({
          roleContext: effectiveRoleContext,
          scopeMode,
          monthKey: selectedMonth,
        });
        setTickets(rows);
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Unable to load customer requirements right now.';
        setLoadError(msg);
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [effectiveRoleContext, scopeMode, selectedMonth],
  );

  useEffect(() => {
    void loadTickets();
  }, [loadTickets]);

  // Reset incompatible filters when role preview switches
  useEffect(() => {
    setActiveClusterDocIds(null);
    setActiveClusterLabel(null);
    if (effectiveRoleContext.role === 'Purchase_Manager') {
      setSectionFilter('ALL');
    }
    if (effectiveRoleContext.role === 'Branch_Manager') {
      setBranchFilter('ALL');
    }
  }, [
    effectiveRoleContext.role,
    effectiveRoleContext.assignedSection,
    effectiveRoleContext.assignedBranchId,
  ]);

  // Strictly enforce role scope on loaded list as well (belt + suspenders with Firestore rules)
  const roleScopedTickets = useMemo(() => {
    if (effectiveRoleContext.role === 'Purchase_Manager' && effectiveRoleContext.assignedSection) {
      return tickets.filter((t) => t.section === effectiveRoleContext.assignedSection);
    }
    if (effectiveRoleContext.role === 'Branch_Manager' && effectiveRoleContext.assignedBranchId) {
      return tickets.filter((t) => t.branchId === effectiveRoleContext.assignedBranchId);
    }
    return tickets;
  }, [tickets, effectiveRoleContext]);

  const kpis = useMemo(
    () => computeDemandKpis(roleScopedTickets, currentMonthKey),
    [roleScopedTickets, currentMonthKey],
  );

  const smartGroups = useMemo(
    () => (perms.canUpdatePurchaseWorkflow ? buildSmartDemandGroups(roleScopedTickets) : []),
    [roleScopedTickets, perms.canUpdatePurchaseWorkflow],
  );

  const incomingBranchDispatches = useMemo(() => {
    if (effectiveRoleContext.role !== 'Branch_Manager') return [];
    return roleScopedTickets.filter(
      (t) =>
        t.status === 'Under Process' &&
        (t.subStage === 'Dispatched to Branch' || t.branchAlertUnread),
    );
  }, [roleScopedTickets, effectiveRoleContext.role]);

  const filteredTickets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return roleScopedTickets.filter((ticket) => {
      if (activeClusterDocIds && !activeClusterDocIds.includes(ticket.docId)) return false;
      if (branchFilter !== 'ALL' && ticket.branchId !== branchFilter) return false;
      if (sectionFilter !== 'ALL' && ticket.section !== sectionFilter) return false;
      if (statusFilter !== 'ALL' && ticket.status !== statusFilter) return false;
      if (slaOnly && !computeDemandSla(ticket).isDelayed) return false;
      if (q) {
        const haystack = [
          ticket.ticketNumber,
          ticket.customerName,
          ticket.customerMobile,
          ticket.branchName,
          ticket.section,
          ticket.productTitle,
          ticket.productDescription,
          ticket.status,
          ticket.subStage,
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [
    roleScopedTickets,
    activeClusterDocIds,
    branchFilter,
    sectionFilter,
    statusFilter,
    slaOnly,
    searchQuery,
  ]);

  const selectedTicket = useMemo(
    () => tickets.find((t) => t.docId === selectedTicketId) || null,
    [tickets, selectedTicketId],
  );

  const handleCreated = (created: CustomerRequirement) => {
    setTickets((prev) => [created, ...prev.filter((t) => t.docId !== created.docId)]);
    setSelectedTicketId(created.docId);
    onNotifyToast?.(
      `Ticket ${created.ticketNumber} created & routed to ${created.section} Purchase Manager.`,
      'success',
    );
  };

  const handleUpdated = (updated: CustomerRequirement) => {
    setTickets((prev) => prev.map((t) => (t.docId === updated.docId ? updated : t)));
    onNotifyToast?.(
      `${updated.ticketNumber} updated to ${updated.subStage ? `${updated.status} · ${updated.subStage}` : updated.status}.`,
      'success',
    );
  };

  const activeFiltersCount =
    (branchFilter !== 'ALL' ? 1 : 0) +
    (sectionFilter !== 'ALL' ? 1 : 0) +
    (statusFilter !== 'ALL' ? 1 : 0) +
    (slaOnly ? 1 : 0) +
    (activeClusterDocIds ? 1 : 0) +
    (searchQuery.trim() ? 1 : 0);

  const resetFilters = () => {
    setSearchQuery('');
    setBranchFilter('ALL');
    setSectionFilter('ALL');
    setStatusFilter('ALL');
    setSlaOnly(false);
    setActiveClusterDocIds(null);
    setActiveClusterLabel(null);
  };

  const roleScopeLine = useMemo(() => {
    if (effectiveRoleContext.role === 'Admin') {
      return 'Admin · Full visibility across all 12 branches & 7 sections';
    }
    if (effectiveRoleContext.role === 'CRM') {
      return 'CRM (Head Office) · All 12 branches & customer follow-up';
    }
    if (effectiveRoleContext.role === 'Purchase_Manager') {
      return `Purchase Manager · ${effectiveRoleContext.assignedSection || 'Assigned Section'} only`;
    }
    return `Branch Manager · ${effectiveRoleContext.assignedBranchName || effectiveRoleContext.assignedBranchId || 'Assigned Branch'} only`;
  }, [effectiveRoleContext]);

  return (
    <div className="space-y-5">
      {/* Header & Primary Controls */}
      <div className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-[#0F1F3D] text-[#DFC27D] flex items-center justify-center shrink-0">
                <ClipboardList className="w-4.5 h-4.5" />
              </div>
              <div className="min-w-0">
                <h2 className="text-lg font-bold tracking-tight text-[#0F1F3D] truncate">
                  Customer Demands &amp; Purchase Ticketing
                </h2>
                <p className="text-xs text-slate-500 truncate">{roleScopeLine}</p>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {roleContext.role === 'Admin' && (
              <button
                type="button"
                onClick={() => setRolesOpen(true)}
                className="h-10 px-3.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-[#0F1F3D] inline-flex items-center gap-1.5 cursor-pointer transition-colors"
              >
                <Shield className="w-3.5 h-3.5 text-[#B8923A]" />
                <span>Team Roles</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => void loadTickets({ silent: true })}
              disabled={refreshing || loading}
              className="h-10 px-3.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer transition-colors disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>

            {perms.canCreateTicket && (
              <button
                type="button"
                onClick={() => setCreateOpen(true)}
                className="h-10 px-4 rounded-xl bg-[#0F1F3D] hover:bg-[#162B50] text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors"
              >
                <Plus className="w-4 h-4 text-[#DFC27D]" />
                <span>New Requirement</span>
              </button>
            )}
          </div>
        </div>

        {/* Admin-Only Live Role Preview Bar */}
        {roleContext.canSwitchPreview && (
          <div className="mt-4 pt-3.5 border-t border-slate-200 flex flex-wrap items-center gap-2.5 text-xs">
            <span className="inline-flex items-center gap-1.5 font-semibold text-slate-600">
              <Eye className="w-3.5 h-3.5 text-[#B8923A]" />
              Role View:
            </span>
            <select
              aria-label="Preview Customer Demands role"
              value={previewRole}
              onChange={(e) => setPreviewRole(e.target.value as CustomerDemandRole)}
              className="h-8.5 px-2.5 rounded-lg border border-slate-300 bg-slate-50 text-xs font-semibold text-[#0F1F3D]"
            >
              <option value="Admin">Admin (All Branches &amp; Sections)</option>
              <option value="CRM">CRM (Head Office)</option>
              <option value="Purchase_Manager">Purchase Manager (Section Scoped)</option>
              <option value="Branch_Manager">Branch Manager (Branch Scoped)</option>
            </select>

            {previewRole === 'Purchase_Manager' && (
              <select
                aria-label="Preview Purchase Manager section"
                value={previewSection}
                onChange={(e) => setPreviewSection(e.target.value as DemandSection)}
                className="h-8.5 px-2.5 rounded-lg border border-slate-300 bg-white text-xs font-medium text-slate-800"
              >
                {DEMAND_SECTIONS.map((sec) => (
                  <option key={sec} value={sec}>
                    Section: {sec}
                  </option>
                ))}
              </select>
            )}

            {previewRole === 'Branch_Manager' && (
              <select
                aria-label="Preview Branch Manager branch"
                value={previewBranchId}
                onChange={(e) => setPreviewBranchId(e.target.value)}
                className="h-8.5 px-2.5 rounded-lg border border-slate-300 bg-white text-xs font-medium text-slate-800"
              >
                {branchOptions.map((b) => (
                  <option key={b.branchId} value={b.branchId}>
                    Branch: {b.branchName}
                  </option>
                ))}
              </select>
            )}

            {previewRole !== 'Admin' && (
              <button
                type="button"
                onClick={() => setPreviewRole('Admin')}
                className="h-8 px-2.5 rounded-lg border border-slate-200 text-[11px] font-semibold text-slate-600 hover:text-[#0F1F3D] hover:bg-slate-50 cursor-pointer"
              >
                Reset to Admin
              </button>
            )}
          </div>
        )}
      </div>

      {/* Top 5 Summary KPI Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        <button
          type="button"
          onClick={() => {
            setStatusFilter('ALL');
            setSlaOnly(false);
          }}
          className="text-left bg-white border border-slate-200 hover:border-[#0F1F3D]/40 rounded-2xl p-4 transition-colors cursor-pointer"
        >
          <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            Total Open
          </p>
          <p className="text-2xl font-bold font-mono tabular-nums text-[#0F1F3D] mt-1">
            {kpis.totalOpen}
          </p>
          <p className="text-[11px] text-slate-500 mt-1">Active tickets</p>
        </button>

        <button
          type="button"
          onClick={() => {
            setStatusFilter('Under Process');
            setSlaOnly(false);
          }}
          className="text-left bg-white border border-slate-200 hover:border-[#0F1F3D]/40 rounded-2xl p-4 transition-colors cursor-pointer"
        >
          <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            Under Process
          </p>
          <p className="text-2xl font-bold font-mono tabular-nums text-[#0F1F3D] mt-1">
            {kpis.underProcess}
          </p>
          <p className="text-[11px] text-slate-500 mt-1">Purchase pipeline</p>
        </button>

        <button
          type="button"
          onClick={() => {
            setStatusFilter('Ready at Branch');
            setSlaOnly(false);
          }}
          className="text-left bg-white border border-slate-200 hover:border-emerald-400 rounded-2xl p-4 transition-colors cursor-pointer"
        >
          <p className="text-[11px] font-semibold uppercase tracking-wider text-emerald-700">
            Ready at Branch
          </p>
          <p className="text-2xl font-bold font-mono tabular-nums text-emerald-700 mt-1">
            {kpis.readyAtBranch}
          </p>
          <p className="text-[11px] text-slate-500 mt-1">Awaiting customer pickup</p>
        </button>

        <button
          type="button"
          onClick={() => {
            setStatusFilter('ALL');
            setSlaOnly((prev) => !prev);
          }}
          className={`text-left rounded-2xl p-4 border transition-colors cursor-pointer ${
            kpis.slaDelayed > 0
              ? slaOnly
                ? 'bg-red-50 border-red-400'
                : 'bg-red-50/60 border-red-200 hover:border-red-400'
              : 'bg-white border-slate-200 hover:border-slate-300'
          }`}
        >
          <div className="flex items-center justify-between gap-1">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-red-700">
              SLA Delayed
            </p>
            {kpis.slaDelayed > 0 && <AlertTriangle className="w-3.5 h-3.5 text-red-600 shrink-0" />}
          </div>
          <p
            className={`text-2xl font-bold font-mono tabular-nums mt-1 ${
              kpis.slaDelayed > 0 ? 'text-red-700' : 'text-slate-800'
            }`}
          >
            {kpis.slaDelayed}
          </p>
          <p className="text-[11px] text-red-700/80 mt-1">48h+ without update</p>
        </button>

        <button
          type="button"
          onClick={() => {
            setScopeMode('MONTH');
            setSelectedMonth(currentMonthKey);
            setStatusFilter('Closed / Purchased');
            setSlaOnly(false);
          }}
          className="col-span-2 sm:col-span-1 text-left bg-white border border-slate-200 hover:border-[#B8923A] rounded-2xl p-4 transition-colors cursor-pointer"
        >
          <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            Closed This Month
          </p>
          <p className="text-2xl font-bold font-mono tabular-nums text-[#0F1F3D] mt-1">
            {kpis.closedThisMonth}
          </p>
          <p className="text-[11px] text-slate-500 mt-1">{formatMonthLabel(currentMonthKey)}</p>
        </button>
      </div>

      {/* Branch Manager Incoming Dispatch Alert Banner */}
      {incomingBranchDispatches.length > 0 && (
        <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-4 space-y-2.5">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-emerald-900">
              <Truck className="w-4 h-4 text-emerald-700 shrink-0" />
              <p className="text-xs font-bold">
                Incoming Stock Dispatched to Your Branch ({incomingBranchDispatches.length})
              </p>
            </div>
            <span className="text-[11px] font-medium text-emerald-800">
              Confirm arrival to mark Ready at Branch
            </span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            {incomingBranchDispatches.map((t) => (
              <div
                key={t.docId}
                className="bg-white border border-emerald-200 rounded-xl p-3 flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-[#0F1F3D] truncate">
                    <span className="font-mono">{t.ticketNumber}</span> · {t.productTitle}
                  </p>
                  <p className="text-[11px] text-slate-600 truncate mt-0.5">
                    {t.customerName}
                    {t.dispatchCourierNote ? ` · ${t.dispatchCourierNote}` : ''}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedTicketId(t.docId)}
                  className="h-8 px-3 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-[11px] font-semibold inline-flex items-center gap-1 shrink-0 cursor-pointer"
                >
                  <PackageCheck className="w-3.5 h-3.5" />
                  <span>Confirm Arrival</span>
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Smart Demand Grouping Banner (Purchase Manager & Admin) */}
      {perms.canUpdatePurchaseWorkflow && (
        <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
          <div className="px-4 py-3 flex flex-wrap items-center justify-between gap-3 bg-[#0F1F3D]/[0.03]">
            <div className="flex items-center gap-2.5 min-w-0">
              <Layers className="w-4 h-4 text-[#B8923A] shrink-0" />
              <div className="min-w-0">
                <p className="text-xs font-bold text-[#0F1F3D]">
                  Smart Demand Grouping · Club Similar Demands
                </p>
                <p className="text-[11px] text-slate-600">
                  {smartGroups.length > 0
                    ? `${smartGroups.length} bulk-order cluster${smartGroups.length > 1 ? 's' : ''} detected across open tickets for consolidated vendor purchasing.`
                    : 'No duplicate or similar open product demands across branches yet.'}
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setSmartGroupingOpen((prev) => !prev)}
              disabled={smartGroups.length === 0}
              className={`h-8.5 px-3 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 border cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-not-allowed ${
                smartGroupingOpen
                  ? 'bg-[#0F1F3D] text-white border-[#0F1F3D]'
                  : 'bg-white text-[#0F1F3D] border-slate-300 hover:bg-slate-50'
              }`}
            >
              <Layers className="w-3.5 h-3.5 text-[#B8923A]" />
              <span>
                {smartGroupingOpen
                  ? 'Hide Similar Demand Groups'
                  : `Club Similar Demands (${smartGroups.length})`}
              </span>
            </button>
          </div>

          {smartGroupingOpen && smartGroups.length > 0 && (
            <div className="p-4 border-t border-slate-200 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {smartGroups.map((group) => {
                const isSelected = activeClusterLabel === `${group.section}: ${group.groupTitle}`;
                return (
                  <div
                    key={group.groupId}
                    className={`rounded-xl border p-3.5 flex flex-col justify-between gap-3 ${
                      isSelected
                        ? 'border-[#0F1F3D] bg-[#0F1F3D]/[0.03]'
                        : 'border-slate-200 bg-white'
                    }`}
                  >
                    <div className="space-y-1.5">
                      <div className="flex items-start justify-between gap-2">
                        <p className="text-xs font-bold text-[#0F1F3D] leading-snug">
                          {group.groupTitle}
                        </p>
                        <span className="text-xs font-mono font-bold tabular-nums text-[#9A7625] shrink-0">
                          {group.totalCount} reqs
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-600">
                        {group.section} · {group.branchNames.join(', ')}
                      </p>
                      <p className="text-[11px] font-mono text-slate-500">
                        Keywords: {group.matchedKeywords.join(', ')}
                      </p>
                      <p className="text-[11px] font-mono text-slate-500 truncate">
                        Tickets: {group.tickets.map((t) => t.ticketNumber).join(', ')}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        if (isSelected) {
                          setActiveClusterDocIds(null);
                          setActiveClusterLabel(null);
                        } else {
                          setActiveClusterDocIds(group.tickets.map((t) => t.docId));
                          setActiveClusterLabel(`${group.section}: ${group.groupTitle}`);
                        }
                      }}
                      className={`h-8 px-3 rounded-lg text-[11px] font-semibold cursor-pointer transition-colors ${
                        isSelected
                          ? 'bg-[#0F1F3D] text-white'
                          : 'border border-slate-300 bg-white hover:bg-slate-50 text-[#0F1F3D]'
                      }`}
                    >
                      {isSelected ? 'Showing Cluster · Clear' : 'Focus This Bulk Group'}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Filter & Blaze Scope Toolbar */}
      <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center gap-2.5">
          {/* Blaze Scope Switcher */}
          <div className="inline-flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setScopeMode('ACTIVE_OPEN')}
              className={`h-9 px-3 rounded-xl text-xs font-semibold border cursor-pointer transition-colors ${
                scopeMode === 'ACTIVE_OPEN'
                  ? 'bg-[#0F1F3D] text-white border-[#0F1F3D]'
                  : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
              }`}
            >
              Active Open Queue
            </button>
            <button
              type="button"
              onClick={() => setScopeMode('MONTH')}
              className={`h-9 px-3 rounded-xl text-xs font-semibold border cursor-pointer transition-colors ${
                scopeMode === 'MONTH'
                  ? 'bg-[#0F1F3D] text-white border-[#0F1F3D]'
                  : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
              }`}
            >
              By Month
            </button>
            {scopeMode === 'MONTH' && (
              <select
                aria-label="Filter demands by month"
                value={selectedMonth}
                onChange={(e) => setSelectedMonth(e.target.value)}
                className="h-9 px-2.5 rounded-xl border border-slate-300 bg-white text-xs font-semibold text-[#0F1F3D]"
              >
                {recentMonths.map((mk) => (
                  <option key={mk} value={mk}>
                    {formatMonthLabel(mk)}
                  </option>
                ))}
              </select>
            )}
          </div>

          {/* Search */}
          <div className="relative flex-1 min-w-[200px]">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search ticket ID, customer, mobile, product, fabric..."
              className="w-full h-9 pl-9 pr-3 rounded-xl border border-slate-300 bg-white text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-[#0F1F3D]/20 focus:border-[#0F1F3D]"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Branch filter (hidden when Branch Manager is locked to 1 branch) */}
          {effectiveRoleContext.role !== 'Branch_Manager' && (
            <select
              aria-label="Filter by Branch"
              value={branchFilter}
              onChange={(e) => setBranchFilter(e.target.value)}
              className="h-9 px-2.5 rounded-xl border border-slate-300 bg-white text-xs font-medium text-slate-800"
            >
              <option value="ALL">All 12 Branches</option>
              {branchOptions.map((b) => (
                <option key={b.branchId} value={b.branchId}>
                  {b.branchName}
                </option>
              ))}
            </select>
          )}

          {/* Section filter (hidden when Purchase Manager is locked to 1 section) */}
          {effectiveRoleContext.role !== 'Purchase_Manager' && (
            <select
              aria-label="Filter by Section"
              value={sectionFilter}
              onChange={(e) => setSectionFilter(e.target.value as DemandSection | 'ALL')}
              className="h-9 px-2.5 rounded-xl border border-slate-300 bg-white text-xs font-medium text-slate-800"
            >
              <option value="ALL">All 7 Sections</option>
              {DEMAND_SECTIONS.map((sec) => (
                <option key={sec} value={sec}>
                  {sec}
                </option>
              ))}
            </select>
          )}

          {/* Status filter */}
          <select
            aria-label="Filter by Status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as DemandMainStatus | 'ALL')}
            className="h-9 px-2.5 rounded-xl border border-slate-300 bg-white text-xs font-medium text-slate-800"
          >
            <option value="ALL">All Statuses</option>
            {DEMAND_MAIN_STATUSES.map((st) => (
              <option key={st} value={st}>
                {st}
              </option>
            ))}
          </select>

          {/* SLA Delayed Filter Button */}
          <button
            type="button"
            onClick={() => setSlaOnly((prev) => !prev)}
            className={`h-9 px-3 rounded-xl text-xs font-semibold border inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
              slaOnly
                ? 'bg-red-600 text-white border-red-600'
                : 'bg-white text-red-700 border-red-200 hover:bg-red-50'
            }`}
          >
            <AlertTriangle className="w-3.5 h-3.5" />
            <span>SLA Delayed (48h+)</span>
          </button>

          {activeClusterLabel && (
            <button
              type="button"
              onClick={() => {
                setActiveClusterDocIds(null);
                setActiveClusterLabel(null);
              }}
              className="h-9 px-3 rounded-xl bg-[#0F1F3D]/10 text-[#0F1F3D] text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
            >
              <span>Group: {activeClusterLabel}</span>
              <X className="w-3.5 h-3.5" />
            </button>
          )}

          {activeFiltersCount > 0 && (
            <button
              type="button"
              onClick={resetFilters}
              className="h-9 px-2.5 text-xs font-semibold text-slate-500 hover:text-[#0F1F3D] cursor-pointer"
            >
              Reset Filters
            </button>
          )}

          <span className="ml-auto text-xs font-mono tabular-nums text-slate-500">
            Showing {filteredTickets.length} of {roleScopedTickets.length}
          </span>
        </div>
      </div>

      {/* Error State */}
      {loadError && (
        <div
          role="alert"
          className="bg-red-50 border border-red-200 rounded-2xl p-4 flex items-center justify-between gap-3 text-xs text-red-800"
        >
          <span>{loadError}</span>
          <button
            type="button"
            onClick={() => void loadTickets()}
            className="h-8 px-3 rounded-lg bg-red-700 text-white font-semibold cursor-pointer shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* Tickets List (Desktop Table + Mobile Cards) */}
      <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
        {loading ? (
          <div className="py-16 flex flex-col items-center justify-center gap-2 text-xs text-slate-500">
            <Loader2 className="w-5 h-5 animate-spin text-[#0F1F3D]" />
            <span>Loading customer requirement tickets...</span>
          </div>
        ) : filteredTickets.length === 0 ? (
          <div className="py-16 px-6 text-center space-y-2.5">
            <ClipboardList className="w-8 h-8 text-slate-300 mx-auto" />
            <p className="text-sm font-semibold text-[#0F1F3D]">
              No customer requirement tickets match this view
            </p>
            <p className="text-xs text-slate-500 max-w-md mx-auto">
              {scopeMode === 'ACTIVE_OPEN'
                ? 'Switch to "By Month" to review historical closed tickets, or adjust your active filters.'
                : 'No tickets were created in this month for your selected filters.'}
            </p>
            {perms.canCreateTicket && activeFiltersCount === 0 && (
              <div className="pt-2">
                <button
                  type="button"
                  onClick={() => setCreateOpen(true)}
                  className="h-10 px-4 rounded-xl bg-[#0F1F3D] hover:bg-[#162B50] text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Plus className="w-4 h-4 text-[#DFC27D]" />
                  <span>Create First Requirement Ticket</span>
                </button>
              </div>
            )}
          </div>
        ) : (
          <>
            {/* Desktop Table */}
            <div className="hidden lg:block overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    <th className="py-3 px-4">Ticket &amp; SLA</th>
                    <th className="py-3 px-4">Customer</th>
                    <th className="py-3 px-4">Branch &amp; Section</th>
                    <th className="py-3 px-4">Requirement Details</th>
                    <th className="py-3 px-4">Live Status &amp; Stage</th>
                    <th className="py-3 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 text-xs">
                  {filteredTickets.map((ticket) => {
                    const sla = computeDemandSla(ticket);
                    const isWhatsAppTriggerStage =
                      ticket.status === 'Ready at Branch' ||
                      ticket.subStage === 'Photo Shared for Customer Approval';
                    const whatsappUrl =
                      perms.canSendWhatsApp && isWhatsAppTriggerStage
                        ? buildMarathiWhatsAppUrl(ticket)
                        : null;
                    return (
                      <tr
                        key={ticket.docId}
                        className={`transition-colors ${
                          sla.isDelayed ? 'bg-red-50/40 hover:bg-red-50/70' : 'hover:bg-slate-50/70'
                        }`}
                      >
                        <td className="py-3.5 px-4 align-top whitespace-nowrap">
                          <p className="font-mono font-bold text-[#0F1F3D]">
                            {ticket.ticketNumber}
                          </p>
                          <p className="text-[11px] font-mono tabular-nums text-slate-500 mt-0.5">
                            {formatShortDateDisplay(ticket.createdAt)}
                          </p>
                          {sla.isDelayed ? (
                            <p className="text-[11px] font-bold text-red-700 inline-flex items-center gap-1 mt-1">
                              <AlertTriangle className="w-3 h-3 shrink-0" />
                              <span>SLA Delayed · {sla.elapsedHours}h</span>
                            </p>
                          ) : (
                            <p className="text-[11px] text-slate-400 inline-flex items-center gap-1 mt-1">
                              <Clock className="w-3 h-3 shrink-0" />
                              <span>{sla.label}</span>
                            </p>
                          )}
                        </td>

                        <td className="py-3.5 px-4 align-top">
                          <p className="font-semibold text-slate-900">{ticket.customerName}</p>
                          <p className="font-mono tabular-nums text-[11px] text-slate-500 mt-0.5">
                            {ticket.customerMobile}
                          </p>
                        </td>

                        <td className="py-3.5 px-4 align-top">
                          <p className="font-semibold text-[#0F1F3D]">{ticket.branchName}</p>
                          <p className="text-[11px] font-medium text-[#9A7625] mt-0.5">
                            {ticket.section}
                          </p>
                        </td>

                        <td className="py-3.5 px-4 align-top max-w-xs">
                          <p className="font-semibold text-slate-900 leading-snug">
                            {ticket.productTitle}
                          </p>
                          <p className="text-[11px] text-slate-600 line-clamp-2 mt-0.5 leading-relaxed">
                            {ticket.productDescription}
                          </p>
                          <p className="text-[11px] font-mono tabular-nums text-slate-500 mt-1">
                            Expected: {formatShortDateDisplay(ticket.expectedDeliveryDate)}
                            {ticket.approvalPhotos && ticket.approvalPhotos.length > 0
                              ? ` · ${ticket.approvalPhotos.length} option photo${ticket.approvalPhotos.length > 1 ? 's' : ''}`
                              : ''}
                          </p>
                        </td>

                        <td className="py-3.5 px-4 align-top">
                          <p className={`font-bold ${getStatusTextClass(ticket.status)}`}>
                            {ticket.status}
                          </p>
                          {ticket.subStage && (
                            <p className="text-[11px] font-medium text-slate-700 mt-0.5">
                              {ticket.subStage}
                            </p>
                          )}
                          {ticket.vendorExpectedArrivalDate && (
                            <p className="text-[11px] font-mono tabular-nums text-slate-500 mt-0.5">
                              ETA: {formatShortDateDisplay(ticket.vendorExpectedArrivalDate)}
                            </p>
                          )}
                          {ticket.dispatchCourierNote && (
                            <p className="text-[11px] text-slate-500 truncate max-w-[200px] mt-0.5">
                              Courier: {ticket.dispatchCourierNote}
                            </p>
                          )}
                        </td>

                        <td className="py-3.5 px-4 align-top text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            {whatsappUrl && (
                              <a
                                href={whatsappUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                title="Send Marathi WhatsApp Update to Customer"
                                className="h-8 px-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-semibold inline-flex items-center gap-1 transition-colors"
                              >
                                <MessageCircle className="w-3.5 h-3.5" />
                                <span>WhatsApp</span>
                              </a>
                            )}
                            <button
                              type="button"
                              onClick={() => setSelectedTicketId(ticket.docId)}
                              className="h-8 px-3 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-[#0F1F3D] text-[11px] font-semibold cursor-pointer transition-colors"
                            >
                              {ticket.status === 'Closed / Purchased' ||
                              ticket.status === 'Cancelled'
                                ? 'View Timeline'
                                : 'Open / Update'}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Mobile Card List */}
            <div className="lg:hidden divide-y divide-slate-200">
              {filteredTickets.map((ticket) => {
                const sla = computeDemandSla(ticket);
                const isWhatsAppTriggerStage =
                  ticket.status === 'Ready at Branch' ||
                  ticket.subStage === 'Photo Shared for Customer Approval';
                const whatsappUrl =
                  perms.canSendWhatsApp && isWhatsAppTriggerStage
                    ? buildMarathiWhatsAppUrl(ticket)
                    : null;
                return (
                  <div
                    key={ticket.docId}
                    className={`p-4 space-y-2.5 ${sla.isDelayed ? 'bg-red-50/40' : 'bg-white'}`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-xs font-mono font-bold text-[#0F1F3D]">
                          {ticket.ticketNumber} ·{' '}
                          <span className="font-sans font-semibold text-[#9A7625]">
                            {ticket.section}
                          </span>
                        </p>
                        <p className="text-sm font-semibold text-slate-900 mt-0.5 leading-snug">
                          {ticket.productTitle}
                        </p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className={`text-xs font-bold ${getStatusTextClass(ticket.status)}`}>
                          {ticket.status}
                        </p>
                        {ticket.subStage && (
                          <p className="text-[11px] text-slate-600 mt-0.5">{ticket.subStage}</p>
                        )}
                      </div>
                    </div>

                    <p className="text-xs text-slate-600 leading-relaxed line-clamp-2">
                      {ticket.productDescription}
                    </p>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500">
                      <span className="font-semibold text-slate-700">{ticket.customerName}</span>
                      <span className="font-mono tabular-nums">{ticket.customerMobile}</span>
                      <span>· {ticket.branchName}</span>
                      <span className="font-mono tabular-nums">
                        · Delivery: {formatShortDateDisplay(ticket.expectedDeliveryDate)}
                      </span>
                    </div>

                    {sla.isDelayed && (
                      <p className="text-[11px] font-bold text-red-700 inline-flex items-center gap-1">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                        <span>SLA Delayed · No update for {sla.elapsedHours}h</span>
                      </p>
                    )}

                    <div className="pt-1 flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setSelectedTicketId(ticket.docId)}
                        className="flex-1 min-h-[38px] px-3 rounded-xl bg-[#0F1F3D] hover:bg-[#162B50] text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5 text-[#DFC27D]" />
                        <span>Open Ticket &amp; Timeline</span>
                      </button>

                      {whatsappUrl && (
                        <a
                          href={whatsappUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="min-h-[38px] px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5"
                        >
                          <MessageCircle className="w-3.5 h-3.5" />
                          <span>Send WhatsApp Update</span>
                        </a>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>

      {/* Modals & Drawer */}
      <CreateDemandModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        branches={branches}
        existingTickets={tickets}
        actorName={effectiveRoleContext.actorName}
        actorRole={effectiveRoleContext.role === 'CRM' ? 'CRM' : 'Admin'}
        onCreated={handleCreated}
      />

      <DemandDetailDrawer
        ticket={selectedTicket}
        roleContext={effectiveRoleContext}
        onClose={() => setSelectedTicketId(null)}
        onUpdated={handleUpdated}
      />

      {roleContext.role === 'Admin' && (
        <DemandRoleManagerModal
          open={rolesOpen}
          onClose={() => setRolesOpen(false)}
          employees={employees}
          branches={branches}
        />
      )}
    </div>
  );
}
