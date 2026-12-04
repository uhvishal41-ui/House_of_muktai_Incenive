import React, { useCallback, useRef, useState } from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';

export type ToastTone = 'success' | 'info' | 'warning' | 'error';

export interface ToastItem {
  id: string;
  title: string;
  description?: string;
  tone: ToastTone;
}

/**
 * Lightweight hook for non-intrusive toast notifications across Admin and Staff views.
 */
export function useToastQueue() {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const timersRef = useRef<Map<string, number>>(new Map());

  const dismissToast = useCallback((id: string) => {
    const existingTimer = timersRef.current.get(id);
    if (existingTimer) {
      window.clearTimeout(existingTimer);
      timersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushToast = useCallback(
    (
      title: string,
      options?: { description?: string; tone?: ToastTone; durationMs?: number },
    ) => {
      const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const tone: ToastTone = options?.tone ?? 'success';
      const durationMs = options?.durationMs ?? 3600;

      setToasts((prev) => [...prev.slice(-2), { id, title, description: options?.description, tone }]);

      const timer = window.setTimeout(() => {
        timersRef.current.delete(id);
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, durationMs);
      timersRef.current.set(id, timer);
    },
    [],
  );

  return { toasts, pushToast, dismissToast };
}

interface ToastStackProps {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
  /** Offset left on desktop when a fixed 256px sidebar is visible */
  withSidebarOffset?: boolean;
}

const TONE_META: Record<
  ToastTone,
  {
    icon: React.ComponentType<{ className?: string }>;
    iconClass: string;
    ringClass: string;
  }
> = {
  success: {
    icon: CheckCircle2,
    iconClass: 'text-emerald-600',
    ringClass: 'border-emerald-200/90',
  },
  info: {
    icon: Info,
    iconClass: 'text-blue-600',
    ringClass: 'border-blue-200/90',
  },
  warning: {
    icon: AlertTriangle,
    iconClass: 'text-amber-600',
    ringClass: 'border-amber-200/90',
  },
  error: {
    icon: AlertCircle,
    iconClass: 'text-red-600',
    ringClass: 'border-red-200/90',
  },
};

export function ToastStack({
  toasts,
  onDismiss,
  withSidebarOffset = false,
}: ToastStackProps) {
  return (
    <div
      aria-live="polite"
      aria-atomic="true"
      className={`no-print fixed z-50 pointer-events-none flex flex-col gap-2.5 w-[calc(100vw-2rem)] max-w-sm ${
        withSidebarOffset
          ? 'bottom-5 left-4 lg:left-[17.25rem]'
          : 'bottom-20 sm:bottom-5 left-1/2 -translate-x-1/2 sm:left-5 sm:translate-x-0'
      }`}
    >
      <AnimatePresence initial={false}>
        {toasts.map((toast) => {
          const meta = TONE_META[toast.tone];
          const Icon = meta.icon;
          return (
            <motion.div
              key={toast.id}
              role="status"
              initial={{ opacity: 0, y: 12, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 8, scale: 0.98 }}
              transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
              className={`pointer-events-auto bg-white border ${meta.ringClass} rounded-xl shadow-lg shadow-slate-900/8 px-4 py-3 flex items-start gap-3`}
            >
              <Icon className={`w-4 h-4 mt-0.5 shrink-0 ${meta.iconClass}`} />
              <div className="min-w-0 flex-1">
                <p className="text-xs sm:text-sm font-semibold text-[#0F1F3D] leading-snug">
                  {toast.title}
                </p>
                {toast.description && (
                  <p className="text-xs text-slate-500 mt-0.5 leading-relaxed">
                    {toast.description}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => onDismiss(toast.id)}
                aria-label="Dismiss notification"
                className="p-1 -m-1 rounded-md text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </motion.div>
          );
        })}
      </AnimatePresence>
    </div>
  );
}
