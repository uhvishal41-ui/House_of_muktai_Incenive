import React, { useMemo, useState } from 'react';
import { Eye, EyeOff, KeyRound, Loader2, LogOut, X } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { COMPANY_BRAND } from '../../lib/companyBrand';
import type { EffectiveDemandRoleContext } from '../../types/customerDemands';
import { BrandLogo, CompanyFooter } from '../common/BrandLogo';
import { OfflineIndicator } from '../common/OfflineIndicator';
import { ToastStack, useToastQueue } from '../common/ToastStack';
import { CustomerDemandsWorkspace } from './CustomerDemandsWorkspace';

/**
 * Isolated, Customer-Demands-only portal for dedicated CRM, Purchase Manager,
 * and Branch Manager accounts created from Team Roles.
 * Strictly displays ONLY their Customer Demands workflow — zero Incentive,
 * Salary Slip, Ranking, or Employee Master screens or Firestore reads.
 */
export function CustomerDemandsPortal() {
  const { user, demandOnlyAccount, logout, changeOwnPassword } = useAuth();
  const { toasts, pushToast, dismissToast } = useToastQueue();

  const [pwdModalOpen, setPwdModalOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [pwdSaving, setPwdSaving] = useState(false);
  const [pwdError, setPwdError] = useState<string | null>(null);

  const roleContext = useMemo<EffectiveDemandRoleContext | null>(() => {
    if (!demandOnlyAccount || !user?.uid) return null;
    return {
      role: demandOnlyAccount.role,
      assignedSection:
        demandOnlyAccount.role === 'Purchase_Manager' && demandOnlyAccount.assignedSection
          ? demandOnlyAccount.assignedSection
          : undefined,
      assignedBranchId:
        demandOnlyAccount.role === 'Branch_Manager'
          ? demandOnlyAccount.assignedBranchId || undefined
          : undefined,
      assignedBranchName:
        demandOnlyAccount.role === 'Branch_Manager'
          ? demandOnlyAccount.assignedBranchName || undefined
          : undefined,
      actorName: demandOnlyAccount.displayName || demandOnlyAccount.emailOrLoginId,
      actorUid: user.uid,
      canSwitchPreview: false,
    };
  }, [demandOnlyAccount, user?.uid]);

  if (!roleContext || !demandOnlyAccount) {
    return null;
  }

  const roleSubtitle =
    roleContext.role === 'CRM'
      ? 'CRM Desk · All 12 Branches'
      : roleContext.role === 'Purchase_Manager'
        ? `Purchase Manager · ${roleContext.assignedSection || 'Assigned Section'}`
        : `Branch Manager · ${roleContext.assignedBranchName || roleContext.assignedBranchId || 'Assigned Branch'}`;

  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwdError(null);
    if (!currentPassword) {
      setPwdError('Enter your current password to verify your identity.');
      return;
    }
    if (newPassword.length < 8) {
      setPwdError('New password must be at least 8 characters long.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPwdError('New password and confirmation do not match.');
      return;
    }
    if (newPassword === currentPassword) {
      setPwdError('New password must be different from your current password.');
      return;
    }

    setPwdSaving(true);
    try {
      await changeOwnPassword(newPassword, currentPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setPwdModalOpen(false);
      pushToast('Password updated successfully.', { tone: 'success', durationMs: 3600 });
    } catch (err) {
      setPwdError(
        err instanceof Error
          ? err.message
          : 'Unable to update password. Please verify your current password and try again.',
      );
    } finally {
      setPwdSaving(false);
    }
  };

  return (
    <div
      data-testid="dedicated-customer-demands-portal"
      className="min-h-[100dvh] w-full bg-[#F8FAFC] flex flex-col"
    >
      <div className="h-1 w-full bg-gradient-to-r from-[#0F1F3D] via-[#1E3A5F] to-[#B8923A]" />

      <header className="sticky top-0 z-30 h-16 bg-white/95 backdrop-blur-md border-b border-slate-200">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-full flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <BrandLogo size="xs" />
            <div className="min-w-0">
              <p className="text-sm font-bold tracking-tight text-[#0F1F3D] truncate">
                {COMPANY_BRAND.brandName} · Customer Demands
              </p>
              <p className="text-[11px] text-slate-500 truncate">{roleSubtitle}</p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <div className="hidden sm:block text-right pr-2 border-r border-slate-200">
              <p className="text-xs font-semibold text-[#0F1F3D] truncate max-w-[160px]">
                {demandOnlyAccount.displayName}
              </p>
              <p className="text-[11px] font-mono text-slate-500">
                {demandOnlyAccount.emailOrLoginId}
              </p>
            </div>

            <button
              type="button"
              onClick={() => {
                setPwdError(null);
                setPwdModalOpen(true);
              }}
              className="h-9 px-3 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 hover:text-[#0F1F3D] inline-flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              <KeyRound className="w-3.5 h-3.5 text-[#B8923A]" />
              <span className="hidden sm:inline">Change Password</span>
            </button>

            <button
              type="button"
              onClick={logout}
              className="h-9 px-3 rounded-xl bg-[#0F1F3D] hover:bg-[#162B50] text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              <LogOut className="w-3.5 h-3.5 text-[#DFC27D]" />
              <span>Sign Out</span>
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-5">
        <CustomerDemandsWorkspace
          roleContext={roleContext}
          branches={[]}
          onNotifyToast={(msg, tone) =>
            pushToast(msg, { tone: tone || 'info', durationMs: 3600 })
          }
        />
        <div className="mt-8">
          <CompanyFooter compact />
        </div>
      </main>

      {/* Change Password Modal */}
      {pwdModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-[1px] flex items-center justify-center p-4"
          onClick={() => !pwdSaving && setPwdModalOpen(false)}
        >
          <div
            className="w-full max-w-md bg-white rounded-2xl border border-slate-200 shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Change Password"
          >
            <div className="px-5 py-4 bg-[#0F1F3D] text-white flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <KeyRound className="w-4 h-4 text-[#DFC27D]" />
                <h2 className="text-sm font-semibold">Change Your Password</h2>
              </div>
              <button
                type="button"
                disabled={pwdSaving}
                onClick={() => setPwdModalOpen(false)}
                className="p-1 text-slate-300 hover:text-white cursor-pointer"
                aria-label="Close"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handlePasswordSubmit} className="p-5 space-y-4">
              {pwdError && (
                <div
                  role="alert"
                  className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800"
                >
                  {pwdError}
                </div>
              )}

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                  Current Password
                </label>
                <div className="relative">
                  <input
                    type={showCurrent ? 'text' : 'password'}
                    required
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                    autoComplete="current-password"
                    className="w-full h-11 pl-3.5 pr-11 rounded-xl border border-slate-300 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0F1F3D]/20 focus:border-[#0F1F3D]"
                  />
                  <button
                    type="button"
                    onClick={() => setShowCurrent((p) => !p)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                    aria-label={showCurrent ? 'Hide current password' : 'Show current password'}
                  >
                    {showCurrent ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                  New Password (min 8 characters)
                </label>
                <div className="relative">
                  <input
                    type={showNew ? 'text' : 'password'}
                    required
                    minLength={8}
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    autoComplete="new-password"
                    className="w-full h-11 pl-3.5 pr-11 rounded-xl border border-slate-300 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0F1F3D]/20 focus:border-[#0F1F3D]"
                  />
                  <button
                    type="button"
                    onClick={() => setShowNew((p) => !p)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                    aria-label={showNew ? 'Hide new password' : 'Show new password'}
                  >
                    {showNew ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                  Confirm New Password
                </label>
                <input
                  type={showNew ? 'text' : 'password'}
                  required
                  minLength={8}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  autoComplete="new-password"
                  className="w-full h-11 px-3.5 rounded-xl border border-slate-300 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0F1F3D]/20 focus:border-[#0F1F3D]"
                />
              </div>

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={pwdSaving}
                  onClick={() => setPwdModalOpen(false)}
                  className="h-10 px-4 rounded-xl border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={pwdSaving}
                  className="h-10 px-4 rounded-xl bg-[#0F1F3D] hover:bg-[#162B50] text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                >
                  {pwdSaving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>Update Password</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <ToastStack toasts={toasts} onDismiss={dismissToast} />
      <OfflineIndicator />
    </div>
  );
}
