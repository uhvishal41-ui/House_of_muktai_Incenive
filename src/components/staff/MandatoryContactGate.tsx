import React, { useState } from 'react';
import {
  AlertCircle,
  Loader2,
  LogOut,
  MapPin,
  Phone,
  ShieldCheck,
} from 'lucide-react';
import { COMPANY_BRAND } from '../../lib/companyBrand';
import {
  isValidEmployeeAddress,
  isValidIndianMobile,
  normalizeIndianMobile,
} from '../../lib/departmentLeaderboardEngine';
import type { AppLang } from '../../lib/i18n';
import type { Employee } from '../../types/incentive';
import { BrandLogo, CompanyFooter } from '../common/BrandLogo';

interface MandatoryContactGateProps {
  employee: Employee;
  lang: AppLang;
  onToggleLang: (next: AppLang) => void;
  onLogout: () => void;
  onSaveContact: (data: { phone: string; address: string }) => Promise<void>;
  signOutLabel: string;
}

export const MandatoryContactGate: React.FC<MandatoryContactGateProps> = ({
  employee,
  lang,
  onToggleLang,
  onLogout,
  onSaveContact,
  signOutLabel,
}) => {
  const isMr = lang === 'mr';
  const [phone, setPhone] = useState<string>(() => normalizeIndianMobile(employee.phone) || '');
  const [address, setAddress] = useState<string>(() =>
    isValidEmployeeAddress(employee.address) ? String(employee.address || '').trim() : '',
  );
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const cleanPhone = normalizeIndianMobile(phone);
    if (!isValidIndianMobile(cleanPhone)) {
      setErrorMsg(
        isMr
          ? 'कृपया वैध १० अंकी मोबाईल नंबर टाका (उदा. 98XXXXXXXX).'
          : 'Please enter a valid 10-digit Indian mobile number (e.g., 98XXXXXXXX).',
      );
      return;
    }

    const cleanAddress = address.trim().replace(/\s+/g, ' ');
    if (!isValidEmployeeAddress(cleanAddress)) {
      setErrorMsg(
        isMr
          ? 'कृपया तुमचा संपूर्ण व वैध घरचा पत्ता (किमान ८ अक्षरे — गाव/शहर, गल्ली/भाग व तालुका) भरा.'
          : 'Please enter your complete residential address (at least 8 characters including area/village/city).',
      );
      return;
    }

    setSaving(true);
    try {
      await onSaveContact({
        phone: cleanPhone,
        address: cleanAddress,
      });
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error && err.message
          ? err.message
          : isMr
            ? 'माहिती सेव्ह करताना अडचण आली. कृपया पुन्हा प्रयत्न करा.'
            : 'Unable to save mobile number & address. Please try again.',
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="min-h-[100dvh] w-full overflow-x-hidden bg-[#F8FAFC] flex flex-col">
      <div className="h-1 w-full bg-gradient-to-r from-[#0F1F3D] via-[#1E3A5F] to-[#B8923A]" />
      <header className="sticky top-0 z-30 h-14 bg-white/95 backdrop-blur-md border-b border-slate-200">
        <div className="max-w-md mx-auto px-3.5 h-full flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <BrandLogo size="xs" />
            <p className="text-sm font-bold text-[#0F1F3D] truncate leading-tight">
              {COMPANY_BRAND.brandName}
            </p>
          </div>
          <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-100/90 border border-slate-200/80 shrink-0">
            <div role="group" aria-label="Language switch" className="inline-flex text-[11px]">
              <button
                type="button"
                onClick={() => onToggleLang('en')}
                className={`h-7 px-2 rounded-lg font-semibold cursor-pointer ${
                  lang === 'en' ? 'bg-[#0F1F3D] text-white shadow-xs' : 'text-slate-600'
                }`}
              >
                EN
              </button>
              <button
                type="button"
                onClick={() => onToggleLang('mr')}
                className={`h-7 px-2 rounded-lg font-semibold cursor-pointer ${
                  lang === 'mr' ? 'bg-[#0F1F3D] text-white shadow-xs' : 'text-slate-600'
                }`}
              >
                मराठी
              </button>
            </div>
            <button
              type="button"
              onClick={onLogout}
              aria-label={signOutLabel}
              className="h-7 w-8 rounded-lg bg-white border border-slate-200/80 text-slate-600 hover:text-[#0F1F3D] inline-flex items-center justify-center cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center p-3.5 sm:p-6">
        <div
          data-testid="mandatory-contact-gate"
          className="w-full max-w-md bg-white border border-slate-200/90 rounded-2xl overflow-hidden shadow-xs"
        >
          <div className="bg-[#0F1F3D] text-white px-5 py-4 relative">
            <div className="absolute top-0 inset-x-0 h-1 bg-gradient-to-r from-[#B8923A] via-[#DFC27D] to-[#B8923A]" />
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl bg-white/10 border border-[#B8923A]/40 text-[#DFC27D] flex items-center justify-center shrink-0">
                <Phone className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <h1 className="text-base font-semibold text-white">
                  {isMr ? 'मोबाईल नंबर व पत्ता भरणे अनिवार्य' : 'Mandatory Mobile & Address'}
                </h1>
                <p className="text-[11px] text-slate-300 truncate">
                  {employee.fullName} · #{employee.employeeId}
                  {employee.saleId ? ` (${employee.saleId})` : ''} · {employee.branchName}
                </p>
              </div>
            </div>
          </div>

          <div className="p-5 space-y-4">
            <div className="rounded-xl bg-[#FDF8EC] border border-[#B8923A]/35 px-3.5 py-2.5 text-xs text-[#0F1F3D] leading-snug">
              {isMr
                ? 'पोर्टल सुरू करण्यापूर्वी तुमचा चालू १० अंकी मोबाईल नंबर व संपूर्ण घरचा पत्ता भरणे आवश्यक आहे. ही माहिती थेट ऑफिस HR रेकॉर्डमध्ये अपडेट होईल.'
                : 'Before entering the Employee Portal, please fill in your active 10-digit mobile number and complete residential address for HR records.'}
            </div>

            {errorMsg && (
              <div
                role="alert"
                className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-800 text-xs leading-relaxed flex items-start gap-2"
              >
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
                <span>{errorMsg}</span>
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label
                  htmlFor="mandatory-mobile-input"
                  className="block text-xs font-semibold text-slate-700 mb-1.5"
                >
                  {isMr ? 'मोबाईल नंबर (१० अंकी)' : 'Mobile Number (10 Digits)'}{' '}
                  <span className="text-red-600">*</span>
                </label>
                <div className="relative">
                  <Phone className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    id="mandatory-mobile-input"
                    type="tel"
                    inputMode="numeric"
                    required
                    maxLength={14}
                    autoComplete="tel"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value.replace(/[^\d+\s-]/g, ''))}
                    placeholder={isMr ? 'उदा. 98XXXXXXXX' : 'e.g. 98XXXXXXXX'}
                    className="w-full h-12 pl-10 pr-3.5 rounded-xl border border-slate-300 bg-white text-sm font-mono text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0F1F3D]/20 focus:border-[#0F1F3D]"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="mandatory-address-input"
                  className="block text-xs font-semibold text-slate-700 mb-1.5"
                >
                  {isMr ? 'संपूर्ण पत्ता (Address)' : 'Complete Residential Address'}{' '}
                  <span className="text-red-600">*</span>
                </label>
                <div className="relative">
                  <MapPin className="w-4 h-4 text-slate-400 absolute left-3.5 top-3.5 pointer-events-none" />
                  <textarea
                    id="mandatory-address-input"
                    required
                    rows={3}
                    maxLength={240}
                    autoComplete="street-address"
                    value={address}
                    onChange={(e) => setAddress(e.target.value)}
                    placeholder={
                      isMr
                        ? 'घर क्र. / गल्ली / गाव किंवा शहर / तालुका / पिनकोड'
                        : 'House No., Street, Village / City, Taluka, Pincode'
                    }
                    className="w-full pl-10 pr-3.5 py-3 rounded-xl border border-slate-300 bg-white text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0F1F3D]/20 focus:border-[#0F1F3D] resize-none"
                  />
                </div>
                <p className="text-[11px] text-slate-400 mt-1 text-right font-mono">
                  {address.trim().length} / 240
                </p>
              </div>

              <button
                type="submit"
                disabled={saving}
                className="w-full h-12 px-4 rounded-xl bg-[#0F1F3D] hover:bg-[#162B50] active:scale-[0.99] text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-all disabled:opacity-60 cursor-pointer"
              >
                {saving ? (
                  <Loader2 className="w-4 h-4 animate-spin text-[#DFC27D]" />
                ) : (
                  <ShieldCheck className="w-4 h-4 text-[#DFC27D]" />
                )}
                <span>
                  {saving
                    ? isMr
                      ? 'माहिती सेव्ह होत आहे...'
                      : 'Saving Details...'
                    : isMr
                      ? 'मोबाईल नंबर व पत्ता सेव्ह करा आणि पोर्टल सुरू करा'
                      : 'Save Mobile & Address & Continue'}
                </span>
              </button>
            </form>
          </div>
        </div>
      </main>

      <div className="max-w-lg w-full mx-auto px-4 pb-6">
        <CompanyFooter />
      </div>
    </div>
  );
};
