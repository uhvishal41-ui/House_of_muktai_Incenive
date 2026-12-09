import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  Shield,
  Trash2,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { getShareableStaffAppUrl } from '../../lib/companyBrand';
import {
  DEMAND_SECTIONS,
  HOUSE_OF_MUKTAI_BRANCH_OPTIONS,
  normalizeDemandLoginId,
} from '../../lib/customerDemandsEngine';
import { generateStrongTemporaryPassword } from '../../lib/firebase';
import {
  createDedicatedCustomerDemandAccount,
  listCustomerDemandRoles,
  removeCustomerDemandRole,
  resetCustomerDemandAccountPassword,
  saveCustomerDemandRole,
  toggleCustomerDemandRoleActive,
} from '../../services/customerDemandsService';
import type {
  CustomerDemandRoleAssignment,
  DemandSection,
} from '../../types/customerDemands';
import type { Branch, Employee } from '../../types/incentive';

interface Props {
  open: boolean;
  onClose: () => void;
  employees: Employee[];
  branches: Branch[];
}

interface IssuedCredentialsNotice {
  displayName: string;
  loginId: string;
  password: string;
  roleSummary: string;
  action: 'CREATED' | 'RESET';
}

const inputClass =
  'w-full h-10 px-3 rounded-xl border border-slate-300 bg-white text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-[#0F1F3D]/20 focus:border-[#0F1F3D]';

export function DemandRoleManagerModal({ open, onClose, employees, branches }: Props) {
  const [roles, setRoles] = useState<CustomerDemandRoleAssignment[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<'DEDICATED' | 'LINK_STAFF'>('DEDICATED');

  // Dedicated Login ID + Password form state
  const [displayName, setDisplayName] = useState('');
  const [loginId, setLoginId] = useState('');
  const [initialPassword, setInitialPassword] = useState(() =>
    generateStrongTemporaryPassword('Muktai@'),
  );
  const [showInitialPassword, setShowInitialPassword] = useState(true);

  // Optional Link Existing Staff state
  const [selectedEmpUid, setSelectedEmpUid] = useState('');

  // Shared role scope fields
  const [roleType, setRoleType] = useState<'CRM' | 'Purchase_Manager' | 'Branch_Manager'>('CRM');
  const [assignedSection, setAssignedSection] = useState<DemandSection>('Ladieswear');
  const [assignedBranchId, setAssignedBranchId] = useState('BARAMATI_MIDC');

  // One-time credentials banner after create / password reset
  const [issuedCreds, setIssuedCreds] = useState<IssuedCredentialsNotice | null>(null);
  const [copiedCreds, setCopiedCreds] = useState(false);

  // Inline password reset state for a specific existing account
  const [resetTargetUid, setResetTargetUid] = useState<string | null>(null);
  const [resetPasswordVal, setResetPasswordVal] = useState('');
  const [showResetPassword, setShowResetPassword] = useState(true);
  const [resetBusy, setResetBusy] = useState(false);
  const [rowBusyUid, setRowBusyUid] = useState<string | null>(null);

  const branchOptions = useMemo(() => {
    const active = branches
      .filter((b) => b.active !== false)
      .map((b) => ({ branchId: b.branchId, branchName: b.branchName }));
    if (active.length > 0) {
      return active.sort((a, b) => a.branchName.localeCompare(b.branchName));
    }
    return [...HOUSE_OF_MUKTAI_BRANCH_OPTIONS];
  }, [branches]);

  const provisionedEmployees = useMemo(
    () =>
      employees
        .filter((e) => e.status === 'ACTIVE' && Boolean(e.authUid))
        .sort((a, b) => a.fullName.localeCompare(b.fullName)),
    [employees],
  );

  useEffect(() => {
    if (!open) return;
    setLoading(true);
    setError(null);
    setResetTargetUid(null);
    void listCustomerDemandRoles()
      .then((list) => setRoles(list))
      .catch((err) => setError(err instanceof Error ? err.message : 'Unable to load team roles.'))
      .finally(() => setLoading(false));
  }, [open]);

  if (!open) return null;

  const formatRoleSummary = (
    role: 'CRM' | 'Purchase_Manager' | 'Branch_Manager',
    section?: string,
    branchName?: string,
  ): string => {
    if (role === 'CRM') return 'CRM (Head Office · All 12 Branches)';
    if (role === 'Purchase_Manager') return `Purchase Manager · ${section || ''}`;
    return `Branch Manager · ${branchName || ''}`;
  };

  const handleCreateDedicated = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setIssuedCreds(null);

    const normalizedLogin = normalizeDemandLoginId(loginId);
    if (!normalizedLogin) {
      setError('Enter a valid Login ID (3–32 letters/numbers, e.g. CRM01, PM_LADIES, BM_BEED).');
      return;
    }
    if (initialPassword.length < 8) {
      setError('Password must be at least 8 characters long.');
      return;
    }

    const branchObj = branchOptions.find((b) => b.branchId === assignedBranchId);
    const branchLabel = branchObj?.branchName || assignedBranchId;

    setSaving(true);
    try {
      const saved = await createDedicatedCustomerDemandAccount({
        displayName,
        loginId: normalizedLogin,
        initialPassword,
        role: roleType,
        assignedSection: roleType === 'Purchase_Manager' ? assignedSection : '',
        assignedBranchId: roleType === 'Branch_Manager' ? assignedBranchId : '',
        assignedBranchName: roleType === 'Branch_Manager' ? branchLabel : '',
        existingRoles: roles,
      });

      setRoles((prev) =>
        [...prev.filter((r) => r.authUid !== saved.authUid), saved].sort((a, b) =>
          a.displayName.localeCompare(b.displayName),
        ),
      );
      setIssuedCreds({
        displayName: saved.displayName,
        loginId: saved.emailOrLoginId,
        password: initialPassword,
        roleSummary: formatRoleSummary(saved.role, saved.assignedSection, saved.assignedBranchName),
        action: 'CREATED',
      });
      setCopiedCreds(false);
      setDisplayName('');
      setLoginId('');
      setInitialPassword(generateStrongTemporaryPassword('Muktai@'));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create dedicated login.');
    } finally {
      setSaving(false);
    }
  };

  const handleLinkStaff = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setIssuedCreds(null);

    const emp = provisionedEmployees.find((item) => item.authUid === selectedEmpUid);
    if (!emp || !emp.authUid) {
      setError('Select an active staff member with a provisioned login.');
      return;
    }

    const branchObj = branchOptions.find((b) => b.branchId === assignedBranchId);
    setSaving(true);
    try {
      const saved = await saveCustomerDemandRole({
        authUid: emp.authUid,
        displayName: emp.fullName,
        emailOrLoginId: emp.loginId || emp.linkedGoogleEmail || emp.employeeId,
        accountType: 'LINKED_STAFF',
        role: roleType,
        assignedSection: roleType === 'Purchase_Manager' ? assignedSection : '',
        assignedBranchId: roleType === 'Branch_Manager' ? assignedBranchId : '',
        assignedBranchName:
          roleType === 'Branch_Manager' ? branchObj?.branchName || assignedBranchId : '',
        active: true,
      });
      setRoles((prev) =>
        [...prev.filter((r) => r.authUid !== saved.authUid), saved].sort((a, b) =>
          a.displayName.localeCompare(b.displayName),
        ),
      );
      setSelectedEmpUid('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to link staff role.');
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmPasswordReset = async (roleDoc: CustomerDemandRoleAssignment) => {
    setError(null);
    if (resetPasswordVal.length < 8) {
      setError('New password must be at least 8 characters long.');
      return;
    }
    setResetBusy(true);
    try {
      const updated = await resetCustomerDemandAccountPassword({
        existingRole: roleDoc,
        newPassword: resetPasswordVal,
      });
      setRoles((prev) =>
        [
          ...prev.filter((r) => r.authUid !== roleDoc.authUid && r.authUid !== updated.authUid),
          updated,
        ].sort((a, b) => a.displayName.localeCompare(b.displayName)),
      );
      setIssuedCreds({
        displayName: updated.displayName,
        loginId: updated.emailOrLoginId,
        password: resetPasswordVal,
        roleSummary: formatRoleSummary(
          updated.role,
          updated.assignedSection,
          updated.assignedBranchName,
        ),
        action: 'RESET',
      });
      setCopiedCreds(false);
      setResetTargetUid(null);
      setResetPasswordVal('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reset password.');
    } finally {
      setResetBusy(false);
    }
  };

  const handleToggleActive = async (roleDoc: CustomerDemandRoleAssignment) => {
    setError(null);
    setRowBusyUid(roleDoc.authUid);
    try {
      const nextActive = !roleDoc.active;
      await toggleCustomerDemandRoleActive(roleDoc.authUid, nextActive);
      setRoles((prev) =>
        prev.map((r) => (r.authUid === roleDoc.authUid ? { ...r, active: nextActive } : r)),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update account status.');
    } finally {
      setRowBusyUid(null);
    }
  };

  const handleRemove = async (uid: string) => {
    setError(null);
    setRowBusyUid(uid);
    try {
      await removeCustomerDemandRole(uid);
      setRoles((prev) => prev.filter((r) => r.authUid !== uid));
      if (resetTargetUid === uid) setResetTargetUid(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to remove account.');
    } finally {
      setRowBusyUid(null);
    }
  };

  const handleCopyIssuedCreds = async () => {
    if (!issuedCreds) return;
    const portalUrl = getShareableStaffAppUrl();
    const text = [
      `House of Muktai — Customer Demands Login`,
      `Name: ${issuedCreds.displayName}`,
      `Role: ${issuedCreds.roleSummary}`,
      `Portal URL (Employee Login): ${portalUrl}`,
      `Login ID: ${issuedCreds.loginId}`,
      `Password: ${issuedCreds.password}`,
    ].join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopiedCreds(true);
    } catch {
      setCopiedCreds(false);
    }
  };

  const cleanedPreviewId = normalizeDemandLoginId(loginId);

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-[1px] flex items-center justify-center p-3 sm:p-5 overflow-y-auto"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl bg-white rounded-2xl border border-slate-200 shadow-2xl overflow-hidden my-auto"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Manage Customer Demands Team Logins & Roles"
      >
        <div className="px-5 py-4 bg-[#0F1F3D] text-white flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Shield className="w-4 h-4 text-[#DFC27D]" />
            <div>
              <h2 className="text-base font-semibold tracking-tight">
                Customer Demands Team Logins &amp; Roles
              </h2>
              <p className="text-[11px] text-slate-300">
                Create and manage dedicated Login IDs &amp; Passwords — zero Incentive or Salary access.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-300 hover:text-white cursor-pointer"
            aria-label="Close modal"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 space-y-5 max-h-[82dvh] overflow-y-auto">
          {error && (
            <div
              role="alert"
              className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800"
            >
              {error}
            </div>
          )}

          {/* One-time Share Credentials Card */}
          {issuedCreds && (
            <div
              data-testid="demand-issued-credentials"
              className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 space-y-2.5"
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="text-xs font-bold text-emerald-950">
                    {issuedCreds.action === 'CREATED'
                      ? `Account Ready — ${issuedCreds.displayName}`
                      : `Password Reset Complete — ${issuedCreds.displayName}`}
                  </p>
                  <p className="text-[11px] text-emerald-800 mt-0.5">
                    Share these credentials now (password is not stored in the database). They log in via the Employee Login screen and will see ONLY Customer Demands.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setIssuedCreds(null)}
                  className="p-1 text-emerald-700 hover:text-emerald-950 cursor-pointer"
                  aria-label="Dismiss credentials banner"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 bg-white border border-emerald-200 rounded-xl p-3 text-xs">
                <div>
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 block">
                    Login ID
                  </span>
                  <span className="font-mono font-bold text-[#0F1F3D]">{issuedCreds.loginId}</span>
                </div>
                <div>
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 block">
                    Password
                  </span>
                  <span className="font-mono font-bold text-emerald-800">
                    {issuedCreds.password}
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] text-emerald-900 font-medium">
                  Role: {issuedCreds.roleSummary}
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopyIssuedCreds()}
                  className="h-8 px-3 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  {copiedCreds ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedCreds ? 'Copied!' : 'Copy Login Details'}</span>
                </button>
              </div>
            </div>
          )}

          {/* Mode Toggle: Dedicated Customer Demands Account vs Link Existing Staff */}
          <div className="inline-flex p-1 rounded-xl bg-slate-100 border border-slate-200">
            <button
              type="button"
              onClick={() => {
                setMode('DEDICATED');
                setError(null);
              }}
              className={`h-8.5 px-3 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                mode === 'DEDICATED'
                  ? 'bg-[#0F1F3D] text-white'
                  : 'text-slate-600 hover:text-[#0F1F3D]'
              }`}
            >
              <UserPlus className="w-3.5 h-3.5" />
              <span>Create Dedicated Login (Demands Only)</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('LINK_STAFF');
                setError(null);
              }}
              className={`h-8.5 px-3 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                mode === 'LINK_STAFF'
                  ? 'bg-[#0F1F3D] text-white'
                  : 'text-slate-600 hover:text-[#0F1F3D]'
              }`}
            >
              <Users className="w-3.5 h-3.5" />
              <span>Link Existing Employee</span>
            </button>
          </div>

          {mode === 'DEDICATED' ? (
            <form
              onSubmit={handleCreateDedicated}
              className="p-4 rounded-xl bg-[#F8FAFC] border border-slate-200 space-y-3.5"
            >
              <div>
                <h3 className="text-xs font-semibold text-[#0F1F3D]">
                  New Dedicated Login ID &amp; Password
                </h3>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Signs in via the Employee Login page and opens ONLY the Customer Demands workspace (no Incentive, Salary Slip, or Selfie screens).
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                    Full Name *
                  </label>
                  <input
                    type="text"
                    required
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder="e.g. Snehal Joshi"
                    className={inputClass}
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                    Login ID *
                  </label>
                  <input
                    type="text"
                    required
                    value={loginId}
                    onChange={(e) => setLoginId(e.target.value.toUpperCase())}
                    placeholder="e.g. CRM01, PM_LADIES, BM_BEED"
                    className={`${inputClass} font-mono uppercase`}
                  />
                  {loginId.trim().length > 0 && (
                    <p className="text-[10px] text-slate-500 mt-0.5 font-mono">
                      {cleanedPreviewId
                        ? `Login ID: ${cleanedPreviewId}`
                        : 'Min 3 letters/numbers (A-Z, 0-9, _ or -)'}
                    </p>
                  )}
                </div>

                <div className="sm:col-span-2">
                  <div className="flex items-center justify-between mb-1">
                    <label className="block text-[11px] font-semibold text-slate-700">
                      Initial Password (min 8 chars) *
                    </label>
                    <button
                      type="button"
                      onClick={() => setInitialPassword(generateStrongTemporaryPassword('Muktai@'))}
                      className="text-[11px] font-semibold text-[#9A7625] hover:text-[#0F1F3D] inline-flex items-center gap-1 cursor-pointer"
                    >
                      <RefreshCw className="w-3 h-3" />
                      <span>Generate Strong</span>
                    </button>
                  </div>
                  <div className="relative">
                    <input
                      type={showInitialPassword ? 'text' : 'password'}
                      required
                      minLength={8}
                      value={initialPassword}
                      onChange={(e) => setInitialPassword(e.target.value)}
                      placeholder="Minimum 8 characters"
                      className={`${inputClass} font-mono pr-10`}
                    />
                    <button
                      type="button"
                      onClick={() => setShowInitialPassword((p) => !p)}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
                      aria-label={showInitialPassword ? 'Hide password' : 'Show password'}
                    >
                      {showInitialPassword ? (
                        <EyeOff className="w-4 h-4" />
                      ) : (
                        <Eye className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                    Customer Demands Role *
                  </label>
                  <select
                    value={roleType}
                    onChange={(e) =>
                      setRoleType(e.target.value as 'CRM' | 'Purchase_Manager' | 'Branch_Manager')
                    }
                    className={inputClass}
                  >
                    <option value="CRM">CRM (Head Office — All 12 Branches)</option>
                    <option value="Purchase_Manager">Purchase Manager (Section-Scoped)</option>
                    <option value="Branch_Manager">Branch Manager (Branch-Scoped)</option>
                  </select>
                </div>

                {roleType === 'Purchase_Manager' && (
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                      Assigned Section *
                    </label>
                    <select
                      value={assignedSection}
                      onChange={(e) => setAssignedSection(e.target.value as DemandSection)}
                      className={inputClass}
                    >
                      {DEMAND_SECTIONS.map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {roleType === 'Branch_Manager' && (
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                      Assigned Branch *
                    </label>
                    <select
                      value={assignedBranchId}
                      onChange={(e) => setAssignedBranchId(e.target.value)}
                      className={inputClass}
                    >
                      {branchOptions.map((b) => (
                        <option key={b.branchId} value={b.branchId}>
                          {b.branchName}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              <div className="flex justify-end pt-1">
                <button
                  type="submit"
                  disabled={saving}
                  className="h-9.5 px-4 rounded-xl bg-[#0F1F3D] hover:bg-[#162B50] text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                >
                  {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>Create Login &amp; Assign Role</span>
                </button>
              </div>
            </form>
          ) : (
            <form
              onSubmit={handleLinkStaff}
              className="p-4 rounded-xl bg-[#F8FAFC] border border-slate-200 space-y-3"
            >
              <div>
                <h3 className="text-xs font-semibold text-[#0F1F3D]">
                  Link an Existing Employee Master Account
                </h3>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Adds a Customer Demands tab inside an existing employee&apos;s regular portal (they still see their own Incentives &amp; Salary).
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="sm:col-span-2">
                  <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                    Select Active Staff Login
                  </label>
                  <select
                    value={selectedEmpUid}
                    onChange={(e) => {
                      setSelectedEmpUid(e.target.value);
                      const emp = provisionedEmployees.find((i) => i.authUid === e.target.value);
                      if (emp?.branchId) setAssignedBranchId(emp.branchId);
                    }}
                    className={inputClass}
                  >
                    <option value="">-- Select staff member --</option>
                    {provisionedEmployees.map((emp) => (
                      <option key={emp.employeeId} value={emp.authUid}>
                        {emp.fullName} ({emp.loginId} · {emp.branchName})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                    Customer Demands Role
                  </label>
                  <select
                    value={roleType}
                    onChange={(e) =>
                      setRoleType(e.target.value as 'CRM' | 'Purchase_Manager' | 'Branch_Manager')
                    }
                    className={inputClass}
                  >
                    <option value="CRM">CRM (Head Office — All 12 Branches)</option>
                    <option value="Purchase_Manager">Purchase Manager (Section-Scoped)</option>
                    <option value="Branch_Manager">Branch Manager (Branch-Scoped)</option>
                  </select>
                </div>

                {roleType === 'Purchase_Manager' && (
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                      Assigned Section *
                    </label>
                    <select
                      value={assignedSection}
                      onChange={(e) => setAssignedSection(e.target.value as DemandSection)}
                      className={inputClass}
                    >
                      {DEMAND_SECTIONS.map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {roleType === 'Branch_Manager' && (
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                      Assigned Branch *
                    </label>
                    <select
                      value={assignedBranchId}
                      onChange={(e) => setAssignedBranchId(e.target.value)}
                      className={inputClass}
                    >
                      {branchOptions.map((b) => (
                        <option key={b.branchId} value={b.branchId}>
                          {b.branchName}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              <div className="flex justify-end pt-1">
                <button
                  type="submit"
                  disabled={saving}
                  className="h-9 px-4 rounded-xl bg-[#0F1F3D] hover:bg-[#162B50] text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                >
                  {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>Save Staff Role</span>
                </button>
              </div>
            </form>
          )}

          {/* Managed Team Accounts List */}
          <div className="space-y-2">
            <h3 className="text-xs font-semibold text-[#0F1F3D]">
              Managed Customer Demands Team ({roles.length})
            </h3>
            {loading ? (
              <p className="text-xs text-slate-500 py-4 text-center">Loading team accounts...</p>
            ) : roles.length === 0 ? (
              <p className="text-xs text-slate-500 py-5 text-center border border-dashed border-slate-200 rounded-xl">
                No CRM, Purchase Manager, or Branch Manager accounts created yet. Create a dedicated Login ID &amp; Password above.
              </p>
            ) : (
              <div className="divide-y divide-slate-200 border border-slate-200 rounded-xl overflow-hidden">
                {roles.map((r) => {
                  const isDedicated = r.accountType !== 'LINKED_STAFF';
                  const isResetting = resetTargetUid === r.authUid;
                  const isRowBusy = rowBusyUid === r.authUid;
                  return (
                    <div key={r.authUid} className="px-4 py-3 bg-white space-y-2.5 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <p className="font-semibold text-slate-900 truncate">{r.displayName}</p>
                            <span
                              className={`text-[11px] font-semibold ${
                                r.active ? 'text-emerald-700' : 'text-red-700'
                              }`}
                            >
                              · {r.active ? 'Active' : 'Suspended'}
                            </span>
                            <span className="text-[11px] text-slate-500">
                              · {isDedicated ? 'Demands Only' : 'Linked Staff'}
                            </span>
                          </div>
                          <p className="text-[11px] text-slate-500 mt-0.5">
                            <span className="font-mono font-semibold text-[#0F1F3D]">
                              {r.emailOrLoginId}
                            </span>
                            {' · '}
                            {r.role.replace('_', ' ')}
                            {r.assignedSection ? ` · ${r.assignedSection}` : ''}
                            {r.assignedBranchName ? ` · ${r.assignedBranchName}` : ''}
                          </p>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          {isDedicated && (
                            <button
                              type="button"
                              disabled={isRowBusy}
                              onClick={() => {
                                if (isResetting) {
                                  setResetTargetUid(null);
                                } else {
                                  setResetTargetUid(r.authUid);
                                  setResetPasswordVal(generateStrongTemporaryPassword('Muktai@'));
                                }
                              }}
                              className="h-8 px-2.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-[11px] font-semibold text-[#0F1F3D] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                            >
                              <KeyRound className="w-3.5 h-3.5 text-[#B8923A]" />
                              <span>Reset Password</span>
                            </button>
                          )}

                          <button
                            type="button"
                            disabled={isRowBusy}
                            onClick={() => void handleToggleActive(r)}
                            title={r.active ? 'Suspend account' : 'Reactivate account'}
                            className="h-8 px-2.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-[11px] font-semibold text-slate-700 inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                          >
                            {r.active ? (
                              <>
                                <PauseCircle className="w-3.5 h-3.5 text-amber-600" />
                                <span>Suspend</span>
                              </>
                            ) : (
                              <>
                                <PlayCircle className="w-3.5 h-3.5 text-emerald-600" />
                                <span>Activate</span>
                              </>
                            )}
                          </button>

                          <button
                            type="button"
                            disabled={isRowBusy}
                            onClick={() => void handleRemove(r.authUid)}
                            className="h-8 w-8 rounded-lg border border-slate-200 text-slate-400 hover:text-red-600 hover:border-red-200 inline-flex items-center justify-center cursor-pointer disabled:opacity-50"
                            aria-label={`Remove ${r.displayName}`}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      {/* Inline Password Reset Form */}
                      {isResetting && (
                        <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 flex flex-col sm:flex-row sm:items-center gap-2">
                          <div className="relative flex-1">
                            <input
                              type={showResetPassword ? 'text' : 'password'}
                              value={resetPasswordVal}
                              onChange={(e) => setResetPasswordVal(e.target.value)}
                              minLength={8}
                              placeholder="New password (min 8 chars)"
                              className="w-full h-9 pl-3 pr-9 rounded-lg border border-slate-300 bg-white font-mono text-xs text-slate-900"
                            />
                            <button
                              type="button"
                              onClick={() => setShowResetPassword((p) => !p)}
                              className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
                              aria-label="Toggle new password visibility"
                            >
                              {showResetPassword ? (
                                <EyeOff className="w-3.5 h-3.5" />
                              ) : (
                                <Eye className="w-3.5 h-3.5" />
                              )}
                            </button>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() =>
                                setResetPasswordVal(generateStrongTemporaryPassword('Muktai@'))
                              }
                              className="h-9 px-2.5 rounded-lg border border-slate-300 bg-white text-[11px] font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
                            >
                              Generate
                            </button>
                            <button
                              type="button"
                              disabled={resetBusy}
                              onClick={() => void handleConfirmPasswordReset(r)}
                              className="h-9 px-3 rounded-lg bg-[#0F1F3D] hover:bg-[#162B50] text-white text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-60"
                            >
                              {resetBusy && <Loader2 className="w-3 h-3 animate-spin" />}
                              <span>Save New Password</span>
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
