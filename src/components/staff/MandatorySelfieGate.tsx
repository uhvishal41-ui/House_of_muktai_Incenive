import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Camera,
  CheckCircle2,
  Loader2,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import { COMPANY_BRAND } from '../../lib/companyBrand';
import {
  captureVideoFrameToEmployeePhotoDataUrl,
  compressEmployeePhotoToDataUrl,
} from '../../lib/departmentLeaderboardEngine';
import type { AppLang } from '../../lib/i18n';
import type { Employee } from '../../types/incentive';
import { BrandLogo, CompanyFooter } from '../common/BrandLogo';

interface SelfieCaptureWidgetProps {
  lang: AppLang;
  employeeName: string;
  submitLabel?: string;
  saving?: boolean;
  onSavePhoto: (photoDataUrl: string) => Promise<void>;
  onCancel?: () => void;
}

type CameraPhase = 'starting' | 'live' | 'captured' | 'error';

export const SelfieCaptureWidget: React.FC<SelfieCaptureWidgetProps> = ({
  lang,
  employeeName,
  submitLabel,
  saving = false,
  onSavePhoto,
  onCancel,
}) => {
  const isMr = lang === 'mr';
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [phase, setPhase] = useState<CameraPhase>('starting');
  const [cameraReady, setCameraReady] = useState(false);
  const [capturedPhoto, setCapturedPhoto] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [processingFallback, setProcessingFallback] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const stopCameraStream = useCallback(() => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors
        }
      }
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setCameraReady(false);
  }, []);

  const startCamera = useCallback(async () => {
    stopCameraStream();
    setCapturedPhoto(null);
    setErrorMsg(null);
    setPhase('starting');

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function'
    ) {
      setPhase('error');
      setErrorMsg(
        isMr
          ? 'या ब्राउझरमध्ये थेट कॅमेरा उपलब्ध नाही. कृपया खालील "फोन कॅमेराने सेल्फी घ्या" बटण वापरा.'
          : 'Live camera preview is not supported in this browser. Please use the "Take Selfie with Camera" button below.',
      );
      return;
    }

    try {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: 'user' },
            width: { ideal: 640 },
            height: { ideal: 640 },
          },
          audio: false,
        });
      } catch {
        // Fallback for desktop webcams that reject facingMode constraints
        stream = await navigator.mediaDevices.getUserMedia({
          video: true,
          audio: false,
        });
      }

      streamRef.current = stream;
      setPhase('live');
    } catch (err: unknown) {
      const errName = (err as { name?: string })?.name || '';
      setPhase('error');
      if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
        setErrorMsg(
          isMr
            ? 'कॅमेरा परवानगी नाकारली आहे. कृपया ब्राउझरमध्ये Camera Allow करा किंवा खालील "फोन कॅमेराने सेल्फी घ्या" बटण वापरा.'
            : 'Camera permission was blocked. Please allow camera access in your browser, or use "Take Selfie with Camera" below.',
        );
      } else if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
        setErrorMsg(
          isMr
            ? 'कॅमेरा सापडला नाही. कृपया मोबाईल कॅमेरा वापरा किंवा कॅमेरा असलेले डिव्हाइस वापरा.'
            : 'No front camera was detected on this device. Please use the camera capture option below.',
        );
      } else {
        setErrorMsg(
          isMr
            ? 'कॅमेरा सुरू होऊ शकला नाही. कृपया पुन्हा प्रयत्न करा किंवा खालील "फोन कॅमेराने सेल्फी घ्या" वापरा.'
            : 'Could not start live camera. Please retry or use "Take Selfie with Camera" below.',
        );
      }
    }
  }, [isMr, stopCameraStream]);

  // Attach active MediaStream whenever the <video> element mounts in 'live' phase
  useEffect(() => {
    if (phase !== 'live' || !streamRef.current || !videoRef.current) return;
    const videoEl = videoRef.current;
    videoEl.srcObject = streamRef.current;
    videoEl.play().catch(() => {
      // Autoplay handled on loadedmetadata / user interaction
    });
  }, [phase]);

  // Start front camera automatically on mount and clean up tracks on unmount
  useEffect(() => {
    startCamera();
    return () => {
      stopCameraStream();
    };
  }, [startCamera, stopCameraStream]);

  const handleCaptureLiveSelfie = () => {
    if (!videoRef.current) return;
    setErrorMsg(null);
    try {
      const dataUrl = captureVideoFrameToEmployeePhotoDataUrl(videoRef.current, {
        mirror: true,
        size: 200,
      });
      stopCameraStream();
      setCapturedPhoto(dataUrl);
      setPhase('captured');
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : isMr
            ? 'सेल्फी कॅप्चर करता आला नाही. कृपया पुन्हा प्रयत्न करा.'
            : 'Could not capture selfie frame. Please try again.',
      );
    }
  };

  const handleNativeCameraFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setErrorMsg(null);
    setProcessingFallback(true);
    try {
      const dataUrl = await compressEmployeePhotoToDataUrl(file);
      stopCameraStream();
      setCapturedPhoto(dataUrl);
      setPhase('captured');
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : isMr
            ? 'फोटो प्रोसेस करता आला नाही. कृपया स्पष्ट सेल्फी घ्या.'
            : 'Could not process the captured selfie. Please try again.',
      );
    } finally {
      setProcessingFallback(false);
    }
  };

  const handleConfirmUpload = async () => {
    if (!capturedPhoto || submitting || saving) return;
    setErrorMsg(null);
    setSubmitting(true);
    try {
      await onSavePhoto(capturedPhoto);
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : isMr
            ? 'सेल्फी अपलोड करताना अडचण आली. कृपया पुन्हा प्रयत्न करा.'
            : 'Failed to upload selfie photo. Please try again.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  const isBusy = saving || submitting || processingFallback;

  return (
    <div className="space-y-4">
      {/* Hidden native front-camera capture fallback input (opens front selfie camera on mobile) */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        capture="user"
        onChange={handleNativeCameraFile}
        className="sr-only"
        aria-label={isMr ? 'फोन कॅमेराने सेल्फी घ्या' : 'Take Selfie with Front Camera'}
      />

      {/* Circular Selfie Viewfinder / Preview */}
      <div className="flex flex-col items-center">
        <div className="relative w-56 h-56 sm:w-60 sm:h-60 rounded-full p-1.5 bg-gradient-to-br from-[#0F1F3D] via-[#B8923A] to-[#0F1F3D] shadow-sm">
          <div className="relative w-full h-full rounded-full overflow-hidden bg-slate-900 flex items-center justify-center">
            {phase === 'captured' && capturedPhoto ? (
              <img
                src={capturedPhoto}
                alt={employeeName}
                className="w-full h-full object-cover"
              />
            ) : phase === 'live' ? (
              <>
                <video
                  ref={videoRef}
                  autoPlay
                  playsInline
                  muted
                  onLoadedMetadata={() => setCameraReady(true)}
                  onCanPlay={() => setCameraReady(true)}
                  className="w-full h-full object-cover -scale-x-100"
                />
                {/* Subtle circular face alignment guide */}
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-4 rounded-full border-2 border-dashed border-[#DFC27D]/70"
                />
                {!cameraReady && (
                  <div className="absolute inset-0 bg-slate-900/75 flex flex-col items-center justify-center gap-2 text-white text-xs">
                    <Loader2 className="w-6 h-6 animate-spin text-[#DFC27D]" />
                    <span>{isMr ? 'कॅमेरा सुरू होत आहे...' : 'Starting camera...'}</span>
                  </div>
                )}
              </>
            ) : phase === 'starting' ? (
              <div className="flex flex-col items-center justify-center gap-2 text-slate-200 text-xs px-4 text-center">
                <Loader2 className="w-7 h-7 animate-spin text-[#DFC27D]" />
                <span>{isMr ? 'फ्रंट कॅमेरा सुरू होत आहे...' : 'Opening front camera...'}</span>
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center gap-2 text-slate-300 text-xs px-6 text-center">
                <Camera className="w-9 h-9 text-[#DFC27D]" />
                <span className="font-medium text-white">
                  {isMr ? 'कॅमेरा प्रीव्ह्यू बंद आहे' : 'Live Preview Unavailable'}
                </span>
                <span className="text-[11px] text-slate-300/90 leading-snug">
                  {isMr
                    ? 'खालील बटणावर क्लिक करून कॅमेराने सेल्फी घ्या'
                    : 'Tap the button below to take a selfie with your camera'}
                </span>
              </div>
            )}
          </div>

          {phase === 'captured' && (
            <div className="absolute -bottom-1 right-3 w-9 h-9 rounded-full bg-emerald-600 text-white border-2 border-white flex items-center justify-center shadow-sm">
              <CheckCircle2 className="w-5 h-5" />
            </div>
          )}
        </div>

        <p className="mt-2.5 text-[11px] text-slate-500 text-center max-w-xs leading-snug">
          {phase === 'captured'
            ? isMr
              ? 'तुमचा सेल्फी स्पष्ट दिसत आहे का ते तपासा आणि अपलोड करा.'
              : 'Review your selfie and confirm to save it as your profile photo.'
            : isMr
              ? 'चांगल्या प्रकाशात तुमचा चेहरा वर्तुळाच्या मध्यभागी ठेवा आणि सेल्फी घ्या.'
              : 'Keep your face clearly centered in good lighting before capturing.'}
        </p>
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

      {/* Action Buttons */}
      {phase === 'captured' ? (
        <div className="space-y-2.5">
          <button
            type="button"
            disabled={isBusy}
            onClick={handleConfirmUpload}
            className="w-full h-12 px-4 rounded-xl bg-[#0F1F3D] hover:bg-[#162B50] active:scale-[0.99] text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-all disabled:opacity-60 cursor-pointer"
          >
            {isBusy ? (
              <Loader2 className="w-4 h-4 animate-spin text-[#DFC27D]" />
            ) : (
              <ShieldCheck className="w-4 h-4 text-[#DFC27D]" />
            )}
            <span>
              {isBusy
                ? isMr
                  ? 'सेल्फी अपलोड होत आहे...'
                  : 'Uploading Selfie...'
                : submitLabel ||
                  (isMr
                    ? 'सेल्फी अपलोड करा आणि पोर्टल सुरू करा'
                    : 'Upload Selfie & Continue to Portal')}
            </span>
          </button>

          <button
            type="button"
            disabled={isBusy}
            onClick={startCamera}
            className="w-full h-10 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-60 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>{isMr ? 'पुन्हा सेल्फी घ्या' : 'Retake Selfie'}</span>
          </button>
        </div>
      ) : (
        <div className="space-y-2.5">
          {phase === 'live' ? (
            <button
              type="button"
              disabled={!cameraReady || isBusy}
              onClick={handleCaptureLiveSelfie}
              className="w-full h-12 px-4 rounded-xl bg-[#0F1F3D] hover:bg-[#162B50] active:scale-[0.99] text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-all disabled:opacity-60 cursor-pointer"
            >
              <Camera className="w-4 h-4 text-[#DFC27D]" />
              <span>{isMr ? 'सेल्फी घ्या (Capture Selfie)' : 'Capture Selfie'}</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => fileInputRef.current?.click()}
              className="w-full h-12 px-4 rounded-xl bg-[#0F1F3D] hover:bg-[#162B50] active:scale-[0.99] text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-all disabled:opacity-60 cursor-pointer"
            >
              {processingFallback ? (
                <Loader2 className="w-4 h-4 animate-spin text-[#DFC27D]" />
              ) : (
                <Smartphone className="w-4 h-4 text-[#DFC27D]" />
              )}
              <span>
                {isMr ? 'फोन कॅमेराने सेल्फी घ्या' : 'Take Selfie with Camera'}
              </span>
            </button>
          )}

          <div className="flex items-center gap-2">
            {phase === 'live' ? (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => fileInputRef.current?.click()}
                className="flex-1 h-10 px-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
              >
                <Smartphone className="w-3.5 h-3.5 text-slate-500" />
                <span>
                  {isMr ? 'मोबाईल कॅमेरा पर्याय वापरा' : 'Use Device Camera Instead'}
                </span>
              </button>
            ) : (
              <button
                type="button"
                disabled={isBusy}
                onClick={startCamera}
                className="flex-1 h-10 px-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5 text-slate-500" />
                <span>{isMr ? 'पुन्हा कॅमेरा सुरू करा' : 'Retry Live Camera'}</span>
              </button>
            )}

            {onCancel && (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => {
                  stopCameraStream();
                  onCancel();
                }}
                className="h-10 px-4 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-600 text-xs font-semibold cursor-pointer"
              >
                {isMr ? 'रद्द करा' : 'Cancel'}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

interface MandatorySelfieGateProps {
  employee: Employee;
  lang: AppLang;
  onToggleLang: (next: AppLang) => void;
  onLogout: () => void;
  onSavePhoto: (photoDataUrl: string) => Promise<void>;
  signOutLabel: string;
}

export const MandatorySelfieGate: React.FC<MandatorySelfieGateProps> = ({
  employee,
  lang,
  onToggleLang,
  onLogout,
  onSavePhoto,
  signOutLabel,
}) => {
  const isMr = lang === 'mr';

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
        <div className="w-full max-w-md bg-white border border-slate-200/90 rounded-2xl overflow-hidden shadow-xs">
          <div className="bg-[#0F1F3D] text-white px-5 py-4 relative">
            <div className="absolute top-0 inset-x-0 h-1 bg-gradient-to-r from-[#B8923A] via-[#DFC27D] to-[#B8923A]" />
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl bg-white/10 border border-[#B8923A]/40 text-[#DFC27D] flex items-center justify-center shrink-0">
                <Camera className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <h1 className="text-base font-semibold text-white">
                  {isMr ? 'सेल्फी प्रोफाईल फोटो अनिवार्य' : 'Mandatory Selfie Profile Photo'}
                </h1>
                <p className="text-[11px] text-slate-300 truncate">
                  {employee.fullName} · #{employee.employeeId} · {employee.branchName}
                </p>
              </div>
            </div>
          </div>

          <div className="p-5 space-y-4">
            <div className="rounded-xl bg-[#FDF8EC] border border-[#B8923A]/35 px-3.5 py-2.5 text-xs text-[#0F1F3D] leading-snug">
              {isMr
                ? 'एम्प्लॉयी पोर्टल सुरू करण्यापूर्वी तुमचा स्पष्ट सेल्फी फोटो अपलोड करणे अनिवार्य आहे. हा फोटो तुमच्या प्रोफाईल व लीडरबोर्डवर दिसेल.'
                : 'Uploading a clear live selfie is mandatory before entering the Employee Portal. This photo will appear on your official profile.'}
            </div>

            <SelfieCaptureWidget
              lang={lang}
              employeeName={employee.fullName}
              onSavePhoto={onSavePhoto}
            />
          </div>
        </div>
      </main>

      <div className="max-w-lg w-full mx-auto px-4 pb-6">
        <CompanyFooter />
      </div>
    </div>
  );
};
