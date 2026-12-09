import React, { useMemo, useState } from 'react';
import { ImagePlus, Loader2, Trash2, X } from 'lucide-react';
import {
  compressDemandImageFile,
  DEMAND_SECTIONS,
  generateNextTicketNumber,
  HOUSE_OF_MUKTAI_BRANCH_OPTIONS,
  normalizeTenDigitMobile,
} from '../../lib/customerDemandsEngine';
import { createCustomerRequirement } from '../../services/customerDemandsService';
import type { CustomerRequirement, DemandSection } from '../../types/customerDemands';
import type { Branch } from '../../types/incentive';

interface Props {
  open: boolean;
  onClose: () => void;
  branches: Branch[];
  existingTickets: CustomerRequirement[];
  actorName: string;
  actorRole: 'Admin' | 'CRM';
  onCreated: (ticket: CustomerRequirement) => void;
}

function getDefaultDeliveryDate(): string {
  const d = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000);
  const ist = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
  return `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, '0')}-${String(
    ist.getUTCDate(),
  ).padStart(2, '0')}`;
}

const fieldInputClass =
  'w-full h-11 px-3.5 rounded-xl border border-slate-300 bg-white text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-[#0F1F3D]/20 focus:border-[#0F1F3D]';
const fieldLabelClass = 'block text-xs font-semibold text-slate-700 mb-1.5';

export function CreateDemandModal({
  open,
  onClose,
  branches,
  existingTickets,
  actorName,
  actorRole,
  onCreated,
}: Props) {
  const branchOptions = useMemo(() => {
    const activeBranches = branches
      .filter((b) => b.active !== false)
      .map((b) => ({ branchId: b.branchId, branchName: b.branchName }));
    if (activeBranches.length > 0) {
      return activeBranches.sort((a, b) => a.branchName.localeCompare(b.branchName));
    }
    return [...HOUSE_OF_MUKTAI_BRANCH_OPTIONS];
  }, [branches]);

  const autoTicketNumber = useMemo(
    () => generateNextTicketNumber(existingTickets),
    [existingTickets],
  );

  const [customerName, setCustomerName] = useState('');
  const [customerMobile, setCustomerMobile] = useState('');
  const [branchId, setBranchId] = useState(branchOptions[0]?.branchId || 'BARAMATI_MIDC');
  const [section, setSection] = useState<DemandSection>('Ladieswear');
  const [productTitle, setProductTitle] = useState('');
  const [productDescription, setProductDescription] = useState('');
  const [expectedDeliveryDate, setExpectedDeliveryDate] = useState(getDefaultDeliveryDate);
  const [referenceImageDataUrl, setReferenceImageDataUrl] = useState('');
  const [compressingImage, setCompressingImage] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const selectedBranch =
    branchOptions.find((b) => b.branchId === branchId) || branchOptions[0];

  const handleImagePick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    setCompressingImage(true);
    try {
      const compressed = await compressDemandImageFile(file);
      setReferenceImageDataUrl(compressed);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to process selected image.');
    } finally {
      setCompressingImage(false);
    }
  };

  const resetForm = () => {
    setCustomerName('');
    setCustomerMobile('');
    setProductTitle('');
    setProductDescription('');
    setExpectedDeliveryDate(getDefaultDeliveryDate());
    setReferenceImageDataUrl('');
    setError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const normalizedMobile = normalizeTenDigitMobile(customerMobile);
    if (!normalizedMobile) {
      setError('Customer Mobile Number must be a valid 10-digit number (e.g. 9876543210).');
      return;
    }
    if (!customerName.trim()) {
      setError('Enter the customer name.');
      return;
    }
    if (!productTitle.trim()) {
      setError('Enter the product title (e.g. Maroon Paithani Saree).');
      return;
    }
    if (!productDescription.trim()) {
      setError('Enter product details such as color, size, and fabric or design.');
      return;
    }
    if (!expectedDeliveryDate) {
      setError('Select an expected delivery date.');
      return;
    }

    setSubmitting(true);
    try {
      const created = await createCustomerRequirement({
        ticketNumber: autoTicketNumber,
        existingTickets,
        customerName,
        customerMobile: normalizedMobile,
        branchId: selectedBranch.branchId,
        branchName: selectedBranch.branchName,
        section,
        productTitle,
        productDescription,
        expectedDeliveryDate,
        referenceImageDataUrl,
        actorName,
        actorRole,
      });
      resetForm();
      onCreated(created);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create customer requirement.');
    } finally {
      setSubmitting(false);
    }
  };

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
        aria-label="Create Customer Requirement Ticket"
      >
        <div className="px-5 py-4 bg-[#0F1F3D] text-white flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[11px] font-mono text-[#DFC27D] tabular-nums">
              Ticket ID: {autoTicketNumber} · Auto-routes to {section} Purchase Manager
            </p>
            <h2 className="text-base font-semibold tracking-tight mt-0.5">
              New Customer Requirement Ticket
            </h2>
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

        <form onSubmit={handleSubmit} className="p-5 sm:p-6 space-y-4 max-h-[82dvh] overflow-y-auto">
          {error && (
            <div
              role="alert"
              className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800 leading-relaxed"
            >
              {error}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="demand-customer-name" className={fieldLabelClass}>
                Customer Name *
              </label>
              <input
                id="demand-customer-name"
                type="text"
                required
                maxLength={120}
                value={customerName}
                onChange={(e) => setCustomerName(e.target.value)}
                placeholder="e.g. Sunita Deshmukh"
                className={fieldInputClass}
              />
            </div>

            <div>
              <label htmlFor="demand-customer-mobile" className={fieldLabelClass}>
                Customer Mobile (10 digits) *
              </label>
              <input
                id="demand-customer-mobile"
                type="tel"
                required
                maxLength={14}
                value={customerMobile}
                onChange={(e) => setCustomerMobile(e.target.value)}
                placeholder="e.g. 9876543210"
                className={`${fieldInputClass} font-mono tabular-nums`}
              />
            </div>

            <div>
              <label htmlFor="demand-branch" className={fieldLabelClass}>
                Target Branch (12 Branches) *
              </label>
              <select
                id="demand-branch"
                value={branchId}
                onChange={(e) => setBranchId(e.target.value)}
                className={fieldInputClass}
              >
                {branchOptions.map((b) => (
                  <option key={b.branchId} value={b.branchId}>
                    {b.branchName}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="demand-section" className={fieldLabelClass}>
                Department / Section *
              </label>
              <select
                id="demand-section"
                value={section}
                onChange={(e) => setSection(e.target.value as DemandSection)}
                className={fieldInputClass}
              >
                {DEMAND_SECTIONS.map((sec) => (
                  <option key={sec} value={sec}>
                    {sec}
                  </option>
                ))}
              </select>
            </div>

            <div className="sm:col-span-2">
              <label htmlFor="demand-product-title" className={fieldLabelClass}>
                Product Title *
              </label>
              <input
                id="demand-product-title"
                type="text"
                required
                maxLength={140}
                value={productTitle}
                onChange={(e) => setProductTitle(e.target.value)}
                placeholder="e.g. Yeola Semi-Paithani Saree / Embroidered Sherwani"
                className={fieldInputClass}
              />
            </div>

            <div className="sm:col-span-2">
              <label htmlFor="demand-product-desc" className={fieldLabelClass}>
                Detailed Description (Color, Size, Fabric / Design) *
              </label>
              <textarea
                id="demand-product-desc"
                required
                rows={3}
                maxLength={800}
                value={productDescription}
                onChange={(e) => setProductDescription(e.target.value)}
                placeholder="Specify exact color shade, size/measurements, border work, budget range, or occasion..."
                className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 bg-white text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-[#0F1F3D]/20 focus:border-[#0F1F3D]"
              />
            </div>

            <div>
              <label htmlFor="demand-expected-date" className={fieldLabelClass}>
                Expected Delivery Date *
              </label>
              <input
                id="demand-expected-date"
                type="date"
                required
                value={expectedDeliveryDate}
                onChange={(e) => setExpectedDeliveryDate(e.target.value)}
                className={`${fieldInputClass} font-mono tabular-nums`}
              />
            </div>

            <div>
              <span className={fieldLabelClass}>Reference Image (Optional, auto-compressed)</span>
              {referenceImageDataUrl ? (
                <div className="flex items-center gap-3 p-2 rounded-xl border border-slate-200 bg-slate-50">
                  <img
                    src={referenceImageDataUrl}
                    alt="Customer reference preview"
                    referrerPolicy="no-referrer"
                    className="w-12 h-12 rounded-lg object-cover border border-slate-200 shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-medium text-slate-800 truncate">Photo attached</p>
                    <p className="text-[11px] text-slate-500 font-mono tabular-nums">
                      {Math.round(referenceImageDataUrl.length / 1024)} KB compressed
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setReferenceImageDataUrl('')}
                    className="p-2 text-slate-500 hover:text-red-600 cursor-pointer"
                    aria-label="Remove reference photo"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ) : (
                <label className="flex items-center justify-center gap-2 h-11 px-3.5 rounded-xl border border-dashed border-slate-300 bg-slate-50 hover:bg-slate-100 text-xs font-medium text-slate-700 cursor-pointer transition-colors">
                  {compressingImage ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin text-[#0F1F3D]" />
                      <span>Compressing...</span>
                    </>
                  ) : (
                    <>
                      <ImagePlus className="w-4 h-4 text-[#B8923A]" />
                      <span>Upload Reference Photo</span>
                    </>
                  )}
                  <input
                    type="file"
                    accept="image/*"
                    onChange={handleImagePick}
                    className="hidden"
                  />
                </label>
              )}
            </div>
          </div>

          <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-2.5">
            <button
              type="button"
              onClick={onClose}
              className="h-10 px-4 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting || compressingImage}
              className="h-10 px-5 rounded-xl bg-[#0F1F3D] hover:bg-[#162B50] text-white text-xs font-semibold disabled:opacity-60 inline-flex items-center gap-2 cursor-pointer transition-colors"
            >
              {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{submitting ? 'Creating Ticket...' : `Create ${autoTicketNumber}`}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
