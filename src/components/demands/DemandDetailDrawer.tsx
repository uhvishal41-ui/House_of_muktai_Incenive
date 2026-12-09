import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  ImagePlus,
  Loader2,
  MessageCircle,
  PackageCheck,
  Send,
  Trash2,
  Truck,
  X,
} from 'lucide-react';
import {
  buildMarathiWhatsAppUrl,
  compressDemandImageFile,
  computeDemandSla,
  DEMAND_SUB_STAGES,
  getDemandPermissions,
  MAX_APPROVAL_PHOTOS,
} from '../../lib/customerDemandsEngine';
import { updateCustomerRequirementWorkflow } from '../../services/customerDemandsService';
import type {
  CustomerRequirement,
  DemandMainStatus,
  DemandSubStage,
  EffectiveDemandRoleContext,
} from '../../types/customerDemands';

interface Props {
  ticket: CustomerRequirement | null;
  roleContext: EffectiveDemandRoleContext;
  onClose: () => void;
  onUpdated: (updated: CustomerRequirement) => void;
}

function formatTimestampIST(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const inputClass =
  'w-full h-11 px-3.5 rounded-xl border border-slate-300 bg-white text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-[#0F1F3D]/20 focus:border-[#0F1F3D]';

export function DemandDetailDrawer({ ticket, roleContext, onClose, onUpdated }: Props) {
  const [nextStatus, setNextStatus] = useState<DemandMainStatus>('Under Process');
  const [nextSubStage, setNextSubStage] = useState<DemandSubStage>('Vendor Sourcing');
  const [vendorExpectedArrivalDate, setVendorExpectedArrivalDate] = useState('');
  const [dispatchCourierNote, setDispatchCourierNote] = useState('');
  const [approvalPhotos, setApprovalPhotos] = useState<string[]>([]);
  const [remark, setRemark] = useState('');
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [zoomPhotoUrl, setZoomPhotoUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!ticket) return;
    setNextStatus(ticket.status === 'Pending Review' ? 'Under Process' : ticket.status);
    setNextSubStage(ticket.subStage || 'Vendor Sourcing');
    setVendorExpectedArrivalDate(ticket.vendorExpectedArrivalDate || '');
    setDispatchCourierNote(ticket.dispatchCourierNote || '');
    setApprovalPhotos(ticket.approvalPhotos || []);
    setRemark('');
    setError(null);
  }, [ticket]);

  if (!ticket) return null;

  const perms = getDemandPermissions(roleContext, ticket);
  const sla = computeDemandSla(ticket);
  const whatsappUrl = buildMarathiWhatsAppUrl(ticket);
  const showPriorityWhatsApp =
    Boolean(whatsappUrl) &&
    perms.canSendWhatsApp &&
    (ticket.status === 'Ready at Branch' ||
      ticket.subStage === 'Photo Shared for Customer Approval');

  const handleApprovalPhotoPick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;

    const remainingSlots = MAX_APPROVAL_PHOTOS - approvalPhotos.length;
    if (remainingSlots <= 0) {
      setError(`Maximum ${MAX_APPROVAL_PHOTOS} approval photos allowed per ticket.`);
      return;
    }

    setError(null);
    setUploadingPhoto(true);
    try {
      const added: string[] = [];
      for (const file of files.slice(0, remainingSlots)) {
        const compressed = await compressDemandImageFile(file);
        added.push(compressed);
      }
      setApprovalPhotos((prev) => [...prev, ...added].slice(0, MAX_APPROVAL_PHOTOS));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to compress photo.');
    } finally {
      setUploadingPhoto(false);
    }
  };

  const submitTransition = async (override?: {
    status: DemandMainStatus;
    subStage: DemandSubStage;
  }) => {
    setError(null);
    const targetStatus = override ? override.status : nextStatus;
    const targetSubStage = override
      ? override.subStage
      : targetStatus === 'Under Process'
        ? nextSubStage
        : '';

    setSaving(true);
    try {
      const updated = await updateCustomerRequirementWorkflow({
        ticket,
        nextStatus: targetStatus,
        nextSubStage: targetSubStage,
        remark,
        vendorExpectedArrivalDate,
        dispatchCourierNote,
        approvalPhotos,
        actorName: roleContext.actorName,
        actorRole: roleContext.role,
      });
      setRemark('');
      onUpdated(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save status update.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/45 backdrop-blur-[1px] flex justify-end"
      onClick={onClose}
    >
      <aside
        className="w-full max-w-2xl bg-white h-full shadow-2xl border-l border-slate-200 flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
        aria-label={`Customer Requirement ${ticket.ticketNumber}`}
      >
        {/* Top Executive Navy Header */}
        <div className="px-5 py-4 bg-[#0F1F3D] text-white flex items-start justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
              <span className="font-mono font-bold text-[#DFC27D] tabular-nums">
                {ticket.ticketNumber}
              </span>
              <span className="text-slate-400">·</span>
              <span className="text-slate-200">{ticket.section}</span>
              <span className="text-slate-400">·</span>
              <span className="text-slate-200">{ticket.branchName}</span>
            </div>
            <h2 className="text-base font-semibold tracking-tight mt-1 truncate">
              {ticket.productTitle}
            </h2>
            <p className="text-xs text-slate-300 mt-0.5">
              {ticket.customerName} · <span className="font-mono tabular-nums">{ticket.customerMobile}</span> · Expected{' '}
              <span className="font-mono tabular-nums">{ticket.expectedDeliveryDate}</span>
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-300 hover:text-white cursor-pointer shrink-0"
            aria-label="Close ticket drawer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto px-5 py-5 space-y-6">
          {/* SLA Delay Alert */}
          {sla.isDelayed && (
            <div
              role="alert"
              className="p-3.5 rounded-xl bg-red-50 border border-red-200 text-red-900 flex items-start gap-2.5"
            >
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
              <div className="text-xs leading-relaxed">
                <p className="font-semibold text-red-950">
                  SLA Delayed ({sla.elapsedHours}h without update · {sla.overdueHours}h past 48h SLA)
                </p>
                <p className="text-red-800 mt-0.5">
                  Immediate follow-up required from {ticket.section} Purchase Team or Branch Manager.
                </p>
              </div>
            </div>
          )}

          {/* Priority One-Click Marathi WhatsApp Notification Banner for CRM */}
          {showPriorityWhatsApp && (
            <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-emerald-950">
                  {ticket.status === 'Ready at Branch'
                    ? `Stock Ready at ${ticket.branchName} — Notify Customer on WhatsApp`
                    : 'Market Option Photos Ready — Share with Customer for Approval'}
                </p>
                <p className="text-[11px] text-emerald-800 mt-0.5">
                  Opens WhatsApp with a polite pre-filled Marathi message for {ticket.customerName}.
                </p>
              </div>
              {whatsappUrl && (
                <a
                  href={whatsappUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="demand-whatsapp-cta"
                  className="h-10 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center justify-center gap-2 whitespace-nowrap shrink-0 transition-colors"
                >
                  <MessageCircle className="w-4 h-4" />
                  <span>Send WhatsApp Update</span>
                </a>
              )}
            </div>
          )}

          {/* Requirement Summary & Live Stage */}
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-100">
              <h3 className="text-xs font-semibold text-[#0F1F3D]">Requirement Details &amp; Live Progress</h3>
              <span className="text-xs font-semibold text-[#0F1F3D]">
                {ticket.status}
                {ticket.subStage ? ` / ${ticket.subStage}` : ''}
              </span>
            </div>

            <p className="text-sm text-slate-700 leading-relaxed whitespace-pre-wrap">
              {ticket.productDescription}
            </p>

            <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs pt-1">
              <div className="py-2 border-b border-slate-100">
                <dt className="text-slate-500">Target Branch</dt>
                <dd className="font-semibold text-slate-900 mt-0.5">{ticket.branchName}</dd>
              </div>
              <div className="py-2 border-b border-slate-100">
                <dt className="text-slate-500">Assigned Section</dt>
                <dd className="font-semibold text-slate-900 mt-0.5">{ticket.section}</dd>
              </div>
              {ticket.vendorExpectedArrivalDate && (
                <div className="py-2 border-b border-slate-100">
                  <dt className="text-slate-500">Vendor Expected Arrival</dt>
                  <dd className="font-mono font-semibold text-slate-900 mt-0.5 tabular-nums">
                    {ticket.vendorExpectedArrivalDate}
                  </dd>
                </div>
              )}
              {ticket.dispatchCourierNote && (
                <div className="py-2 border-b border-slate-100">
                  <dt className="text-slate-500">Dispatch Courier / Transport Note</dt>
                  <dd className="font-semibold text-slate-900 mt-0.5 flex items-center gap-1.5">
                    <Truck className="w-3.5 h-3.5 text-[#B8923A] shrink-0" />
                    <span>{ticket.dispatchCourierNote}</span>
                  </dd>
                </div>
              )}
            </dl>
          </section>

          {/* Reference Image & Market/Approval Photos */}
          {(ticket.referenceImageDataUrl || approvalPhotos.length > 0) && (
            <section className="space-y-3">
              <h3 className="text-xs font-semibold text-[#0F1F3D] pb-2 border-b border-slate-100">
                Reference &amp; Market Option Photos
              </h3>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                {ticket.referenceImageDataUrl && (
                  <button
                    type="button"
                    onClick={() => setZoomPhotoUrl(ticket.referenceImageDataUrl || null)}
                    className="group text-left cursor-pointer"
                  >
                    <div className="aspect-square rounded-xl overflow-hidden border border-slate-200 bg-slate-50">
                      <img
                        src={ticket.referenceImageDataUrl}
                        alt="Customer reference"
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                      />
                    </div>
                    <p className="text-[11px] font-medium text-slate-600 mt-1">Customer Ref</p>
                  </button>
                )}

                {approvalPhotos.map((photo, idx) => (
                  <div key={idx} className="relative">
                    <button
                      type="button"
                      onClick={() => setZoomPhotoUrl(photo)}
                      className="group w-full text-left cursor-pointer"
                    >
                      <div className="aspect-square rounded-xl overflow-hidden border border-slate-200 bg-slate-50">
                        <img
                          src={photo}
                          alt={`Market option ${idx + 1}`}
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                        />
                      </div>
                      <p className="text-[11px] font-medium text-slate-600 mt-1">
                        Option Photo #{idx + 1}
                      </p>
                    </button>
                    {perms.canUploadApprovalPhotos && (
                      <button
                        type="button"
                        onClick={() =>
                          setApprovalPhotos((prev) => prev.filter((_, i) => i !== idx))
                        }
                        className="absolute top-1.5 right-1.5 p-1.5 rounded-lg bg-slate-900/75 text-white hover:bg-red-600 cursor-pointer"
                        aria-label={`Remove option photo ${idx + 1}`}
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Role-Aware Workflow Action Panel */}
          {(perms.canUpdatePurchaseWorkflow ||
            perms.canConfirmBranchArrival ||
            perms.canCloseOrCancel ||
            perms.canUploadApprovalPhotos) && (
            <section className="rounded-xl border border-slate-200 bg-[#F8FAFC] p-4 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-[#0F1F3D]">
                  Update Workflow Stage ({roleContext.role.replace('_', ' ')})
                </h3>
                {whatsappUrl && perms.canSendWhatsApp && !showPriorityWhatsApp && (
                  <a
                    href={whatsappUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs font-semibold text-emerald-700 hover:text-emerald-800 inline-flex items-center gap-1"
                  >
                    <MessageCircle className="w-3.5 h-3.5" />
                    <span>WhatsApp Customer</span>
                  </a>
                )}
              </div>

              {error && (
                <div
                  role="alert"
                  className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800"
                >
                  {error}
                </div>
              )}

              {/* Purchase Manager / Admin Sub-Process Controls */}
              {perms.canUpdatePurchaseWorkflow && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                  <div>
                    <label htmlFor="wf-main-status" className="block text-xs font-semibold text-slate-700 mb-1.5">
                      Main Status
                    </label>
                    <select
                      id="wf-main-status"
                      value={nextStatus}
                      onChange={(e) => {
                        const val = e.target.value as DemandMainStatus;
                        setNextStatus(val);
                        if (val === 'Under Process' && !nextSubStage) {
                          setNextSubStage('Vendor Sourcing');
                        }
                      }}
                      className={inputClass}
                    >
                      <option value="Pending Review">Pending Review</option>
                      <option value="Under Process">Under Process</option>
                      {perms.canConfirmBranchArrival && (
                        <option value="Ready at Branch">Ready at Branch</option>
                      )}
                      {perms.canCloseOrCancel && (
                        <option value="Closed / Purchased">Closed / Purchased</option>
                      )}
                      {perms.canCloseOrCancel && <option value="Cancelled">Cancelled</option>}
                    </select>
                  </div>

                  {nextStatus === 'Under Process' && (
                    <div>
                      <label htmlFor="wf-sub-stage" className="block text-xs font-semibold text-slate-700 mb-1.5">
                        Purchase Sub-Stage *
                      </label>
                      <select
                        id="wf-sub-stage"
                        value={nextSubStage}
                        onChange={(e) => setNextSubStage(e.target.value as DemandSubStage)}
                        className={inputClass}
                      >
                        {DEMAND_SUB_STAGES.map((stage) => (
                          <option key={stage} value={stage}>
                            {stage}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  {nextStatus === 'Under Process' && nextSubStage === 'Order Placed with Vendor' && (
                    <div className="sm:col-span-2">
                      <label htmlFor="wf-vendor-eta" className="block text-xs font-semibold text-slate-700 mb-1.5">
                        Vendor Expected Arrival Date *
                      </label>
                      <input
                        id="wf-vendor-eta"
                        type="date"
                        value={vendorExpectedArrivalDate}
                        onChange={(e) => setVendorExpectedArrivalDate(e.target.value)}
                        className={`${inputClass} font-mono tabular-nums`}
                      />
                    </div>
                  )}

                  {nextStatus === 'Under Process' && nextSubStage === 'Dispatched to Branch' && (
                    <div className="sm:col-span-2">
                      <label htmlFor="wf-courier-note" className="block text-xs font-semibold text-slate-700 mb-1.5">
                        Courier / Transport Note (Auto-alerts {ticket.branchName} Manager) *
                      </label>
                      <input
                        id="wf-courier-note"
                        type="text"
                        maxLength={240}
                        value={dispatchCourierNote}
                        onChange={(e) => setDispatchCourierNote(e.target.value)}
                        placeholder="e.g. Sent via HO Van #2 / LR No. 4821 — 1 parcel"
                        className={inputClass}
                      />
                    </div>
                  )}
                </div>
              )}

              {/* Approval Photos Uploader (Purchase Manager for market options OR CRM for customer approval photos) */}
              {perms.canUploadApprovalPhotos &&
                (roleContext.role === 'CRM' ||
                  nextSubStage === 'Photo Shared for Customer Approval' ||
                  roleContext.role === 'Admin') && (
                  <div>
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <span className="text-xs font-semibold text-slate-700">
                        Market / Customer Approval Photos ({approvalPhotos.length}/{MAX_APPROVAL_PHOTOS})
                      </span>
                    </div>
                    {approvalPhotos.length < MAX_APPROVAL_PHOTOS && (
                      <label className="flex items-center justify-center gap-2 h-11 px-3.5 rounded-xl border border-dashed border-slate-300 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 cursor-pointer transition-colors">
                        {uploadingPhoto ? (
                          <>
                            <Loader2 className="w-4 h-4 animate-spin text-[#0F1F3D]" />
                            <span>Compressing photo...</span>
                          </>
                        ) : (
                          <>
                            <ImagePlus className="w-4 h-4 text-[#B8923A]" />
                            <span>
                              Upload Option / Approval Photos (up to {MAX_APPROVAL_PHOTOS})
                            </span>
                          </>
                        )}
                        <input
                          type="file"
                          accept="image/*"
                          multiple
                          onChange={handleApprovalPhotoPick}
                          className="hidden"
                        />
                      </label>
                    )}
                  </div>
                )}

              {/* Mandatory Activity Remark */}
              <div>
                <label htmlFor="wf-remark" className="block text-xs font-semibold text-slate-700 mb-1.5">
                  Mandatory Activity Log Remark *
                </label>
                <textarea
                  id="wf-remark"
                  rows={2}
                  maxLength={400}
                  value={remark}
                  onChange={(e) => setRemark(e.target.value)}
                  placeholder="Enter exact update note (vendor spoken to, photo sent, parcel received, customer purchased, etc.)..."
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 bg-white text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-[#0F1F3D]/20 focus:border-[#0F1F3D]"
                />
              </div>

              {/* Action Buttons per Role */}
              <div className="flex flex-wrap items-center gap-2.5 pt-1">
                {perms.canUpdatePurchaseWorkflow && (
                  <button
                    type="button"
                    disabled={saving || uploadingPhoto}
                    onClick={() => void submitTransition()}
                    className="h-10 px-4 rounded-xl bg-[#0F1F3D] hover:bg-[#162B50] text-white text-xs font-semibold inline-flex items-center gap-2 disabled:opacity-60 cursor-pointer"
                  >
                    {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5 text-[#DFC27D]" />}
                    <span>Save Stage Update</span>
                  </button>
                )}

                {perms.canConfirmBranchArrival && roleContext.role === 'Branch_Manager' && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() =>
                      void submitTransition({ status: 'Ready at Branch', subStage: '' })
                    }
                    className="h-10 px-4 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-2 disabled:opacity-60 cursor-pointer"
                  >
                    {saving ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <PackageCheck className="w-4 h-4" />
                    )}
                    <span>Confirm Arrival (Ready at Branch)</span>
                  </button>
                )}

                {roleContext.role === 'CRM' && perms.canCloseOrCancel && (
                  <>
                    <button
                      type="button"
                      disabled={saving || uploadingPhoto}
                      onClick={() =>
                        void submitTransition({
                          status: ticket.status,
                          subStage: ticket.subStage,
                        })
                      }
                      className="h-10 px-4 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-60 cursor-pointer"
                    >
                      <span>Save Photos / Remark</span>
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() =>
                        void submitTransition({ status: 'Closed / Purchased', subStage: '' })
                      }
                      className="h-10 px-4 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-60 cursor-pointer"
                    >
                      <CheckCircle2 className="w-4 h-4" />
                      <span>Mark Closed / Purchased</span>
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void submitTransition({ status: 'Cancelled', subStage: '' })}
                      className="h-10 px-4 rounded-xl border border-red-200 bg-red-50 hover:bg-red-100 text-red-800 text-xs font-semibold cursor-pointer disabled:opacity-60"
                    >
                      Cancel Ticket
                    </button>
                  </>
                )}
              </div>
            </section>
          )}

          {/* Chronological Activity Log Timeline */}
          <section className="space-y-3">
            <h3 className="text-xs font-semibold text-[#0F1F3D] flex items-center gap-1.5 pb-2 border-b border-slate-100">
              <Clock className="w-3.5 h-3.5 text-[#B8923A]" />
              Activity Log &amp; Audit Timeline ({ticket.activityLog.length})
            </h3>

            <ol className="space-y-3.5">
              {[...ticket.activityLog].reverse().map((entry, idx) => (
                <li
                  key={`${entry.timestamp}_${idx}`}
                  className="pb-3.5 border-b border-slate-100 last:border-b-0 space-y-1"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-[#0F1F3D]">{entry.stage}</span>
                    <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                      {formatTimestampIST(entry.timestamp)}
                    </span>
                  </div>
                  <p className="text-xs text-slate-700 leading-relaxed">{entry.remark}</p>
                  <p className="text-[11px] text-slate-500">
                    {entry.updatedBy} · {entry.role.replace('_', ' ')}
                  </p>
                </li>
              ))}
            </ol>
          </section>
        </div>
      </aside>

      {/* Lightbox for Photo Preview */}
      {zoomPhotoUrl && (
        <div
          className="fixed inset-0 z-60 bg-slate-950/85 flex items-center justify-center p-4"
          onClick={() => setZoomPhotoUrl(null)}
        >
          <div className="relative max-w-3xl max-h-[88dvh]" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              onClick={() => setZoomPhotoUrl(null)}
              className="absolute -top-10 right-0 text-white hover:text-[#DFC27D] text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
            >
              <X className="w-4 h-4" />
              <span>Close Preview</span>
            </button>
            <img
              src={zoomPhotoUrl}
              alt="Full size requirement photo"
              referrerPolicy="no-referrer"
              className="max-w-full max-h-[82dvh] rounded-xl object-contain bg-white"
            />
          </div>
        </div>
      )}
    </div>
  );
}
