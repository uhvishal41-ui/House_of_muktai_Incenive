import React, { useEffect, useState } from 'react';
import {
  Camera,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  Maximize2,
  Minimize2,
  X,
} from 'lucide-react';
import type { Employee } from '../../types/incentive';

export function getEmployeePhotoDownloadFilename(employee: Pick<Employee, 'employeeId' | 'fullName' | 'photoDataUrl'>): string {
  const safeId = String(employee.employeeId || 'EMP')
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '_');
  const safeName = String(employee.fullName || 'Employee')
    .trim()
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  const dataUrl = employee.photoDataUrl || '';
  const mimeMatch = dataUrl.match(/^data:image\/(jpeg|jpg|png|webp);base64,/i);
  const rawExt = mimeMatch ? mimeMatch[1].toLowerCase() : 'jpg';
  const ext = rawExt === 'jpeg' ? 'jpg' : rawExt;
  return `${safeId}_${safeName || 'Profile'}_Photo.${ext}`;
}

export function triggerEmployeePhotoDownload(employee: Pick<Employee, 'employeeId' | 'fullName' | 'photoDataUrl'>): void {
  if (!employee.photoDataUrl) return;
  const link = document.createElement('a');
  link.href = employee.photoDataUrl;
  link.download = getEmployeePhotoDownloadFilename(employee);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

function formatPhotoUpdatedLabel(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function getInitials(fullName: string): string {
  return (
    String(fullName || '')
      .split(' ')
      .filter(Boolean)
      .map((s) => s[0])
      .join('')
      .slice(0, 2)
      .toUpperCase() || 'EM'
  );
}

interface Props {
  employee: Employee | null;
  gallery?: Employee[];
  onSelectEmployee?: (emp: Employee) => void;
  onOpenProfile?: (emp: Employee) => void;
  onClose: () => void;
}

export function EmployeePhotoModal({
  employee,
  gallery = [],
  onSelectEmployee,
  onOpenProfile,
  onClose,
}: Props) {
  const [fitMode, setFitMode] = useState<'contain' | 'cover'>('contain');
  const [imgFailed, setImgFailed] = useState(false);

  const currentIdx =
    employee && gallery.length > 0
      ? gallery.findIndex((item) => item.employeeId === employee.employeeId)
      : -1;
  const canNavigate = currentIdx >= 0 && gallery.length > 1 && Boolean(onSelectEmployee);
  const prevEmp = canNavigate
    ? gallery[(currentIdx - 1 + gallery.length) % gallery.length]
    : null;
  const nextEmp = canNavigate ? gallery[(currentIdx + 1) % gallery.length] : null;

  useEffect(() => {
    setImgFailed(false);
  }, [employee?.employeeId, employee?.photoDataUrl]);

  useEffect(() => {
    if (!employee) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        onClose();
      } else if (ev.key === 'ArrowLeft' && prevEmp && onSelectEmployee) {
        onSelectEmployee(prevEmp);
      } else if (ev.key === 'ArrowRight' && nextEmp && onSelectEmployee) {
        onSelectEmployee(nextEmp);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [employee, prevEmp, nextEmp, onSelectEmployee, onClose]);

  if (!employee) return null;

  const hasValidPhoto = Boolean(employee.photoDataUrl) && !imgFailed;
  const updatedLabel = formatPhotoUpdatedLabel(employee.updatedAt);

  return (
    <div
      className="fixed inset-0 z-[60] bg-[#0F1F3D]/75 backdrop-blur-[2px] flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Profile photo of ${employee.fullName}`}
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg bg-white border border-slate-200 rounded-2xl shadow-2xl overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Executive Header */}
        <div className="px-5 py-3.5 bg-[#0F1F3D] text-white flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-sm sm:text-base font-semibold tracking-tight truncate">
                {employee.fullName}
              </h2>
              <span
                className={`text-[11px] font-semibold ${
                  employee.status === 'ACTIVE' ? 'text-emerald-300' : 'text-rose-300'
                }`}
              >
                · {employee.status}
              </span>
            </div>
            <p className="text-xs text-slate-300 truncate mt-0.5">
              {employee.branchName}
              {employee.departmentName ? ` · ${employee.departmentName}` : ''}
              {employee.designation ? ` · ${employee.designation}` : ''}
            </p>
            <p className="text-[11px] font-mono text-[#DFC27D] mt-0.5 tabular-nums">
              EMP: {employee.employeeId}
              {employee.saleId ? ` · Sale: ${employee.saleId}` : ''} · Login: {employee.loginId}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close profile photo viewer"
            className="p-1.5 text-slate-300 hover:text-white cursor-pointer shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Full-Resolution Photo Stage */}
        <div className="relative bg-slate-950 flex items-center justify-center min-h-[320px] sm:min-h-[380px] max-h-[62vh] overflow-hidden">
          {hasValidPhoto ? (
            <img
              src={employee.photoDataUrl}
              alt={`${employee.fullName} profile photo`}
              referrerPolicy="no-referrer"
              onError={() => setImgFailed(true)}
              className={`w-full max-h-[62vh] transition-all duration-200 ${
                fitMode === 'contain' ? 'object-contain p-4' : 'object-cover h-[380px]'
              }`}
            />
          ) : (
            <div className="flex flex-col items-center justify-center text-center px-6 py-12 text-slate-300">
              <div className="w-24 h-24 rounded-full bg-[#1B315C] border border-[#B8923A]/60 text-[#DFC27D] text-2xl font-bold flex items-center justify-center mb-3">
                {getInitials(employee.fullName)}
              </div>
              <p className="text-sm font-semibold text-white">No Profile Photo Uploaded Yet</p>
              <p className="text-xs text-slate-400 mt-1 max-w-xs">
                When {employee.fullName} logs into the Employee Portal, they will be prompted to
                upload a live selfie profile photo.
              </p>
            </div>
          )}

          {canNavigate && prevEmp && (
            <button
              type="button"
              onClick={() => onSelectEmployee?.(prevEmp)}
              aria-label={`Previous photo: ${prevEmp.fullName}`}
              title={`Previous: ${prevEmp.fullName}`}
              className="absolute left-3 top-1/2 -translate-y-1/2 w-9 h-9 rounded-full bg-[#0F1F3D]/80 hover:bg-[#0F1F3D] text-white border border-white/20 flex items-center justify-center cursor-pointer transition-colors"
            >
              <ChevronLeft className="w-5 h-5" />
            </button>
          )}
          {canNavigate && nextEmp && (
            <button
              type="button"
              onClick={() => onSelectEmployee?.(nextEmp)}
              aria-label={`Next photo: ${nextEmp.fullName}`}
              title={`Next: ${nextEmp.fullName}`}
              className="absolute right-3 top-1/2 -translate-y-1/2 w-9 h-9 rounded-full bg-[#0F1F3D]/80 hover:bg-[#0F1F3D] text-white border border-white/20 flex items-center justify-center cursor-pointer transition-colors"
            >
              <ChevronRight className="w-5 h-5" />
            </button>
          )}

          {hasValidPhoto && (
            <button
              type="button"
              onClick={() => setFitMode((m) => (m === 'contain' ? 'cover' : 'contain'))}
              title={fitMode === 'contain' ? 'Fill frame' : 'Fit full image'}
              className="absolute bottom-3 right-3 h-8 px-2.5 rounded-lg bg-[#0F1F3D]/80 hover:bg-[#0F1F3D] text-white border border-white/15 text-[11px] font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              {fitMode === 'contain' ? (
                <>
                  <Maximize2 className="w-3.5 h-3.5" />
                  <span>Fill</span>
                </>
              ) : (
                <>
                  <Minimize2 className="w-3.5 h-3.5" />
                  <span>Fit</span>
                </>
              )}
            </button>
          )}
        </div>

        {/* Footer Metadata & Actions */}
        <div className="px-5 py-3.5 bg-white border-t border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs text-slate-500 flex items-center gap-2 tabular-nums">
            <Camera className="w-3.5 h-3.5 text-[#B8923A] shrink-0" />
            <span>
              {hasValidPhoto ? 'Employee Profile Photo' : 'Photo Pending'}
              {updatedLabel ? ` · Updated ${updatedLabel}` : ''}
              {canNavigate ? ` · ${currentIdx + 1} / ${gallery.length}` : ''}
            </span>
          </div>

          <div className="flex items-center gap-2 ml-auto">
            {onOpenProfile && (
              <button
                type="button"
                onClick={() => {
                  const target = employee;
                  onClose();
                  onOpenProfile(target);
                }}
                className="h-9 px-3 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-medium text-slate-800 inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
              >
                <ExternalLink className="w-3.5 h-3.5 text-[#0F1F3D]" />
                <span>Full Profile</span>
              </button>
            )}
            {hasValidPhoto && (
              <button
                type="button"
                onClick={() => triggerEmployeePhotoDownload(employee)}
                className="h-9 px-3.5 rounded-lg bg-[#0F1F3D] hover:bg-[#162B50] text-white text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
              >
                <Download className="w-3.5 h-3.5 text-[#DFC27D]" />
                <span>Download Photo</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
