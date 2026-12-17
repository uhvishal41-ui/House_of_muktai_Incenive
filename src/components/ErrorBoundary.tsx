import React from 'react';
import { AlertTriangle, ExternalLink, FileText, RotateCcw } from 'lucide-react';
import { FIRESTORE_UPGRADE_CONSOLE_URL, isFirestoreQuotaExceededError } from '../lib/firebase';
import { downloadCloudDatabaseQuotationPdf } from '../lib/pdfGenerator';

interface State {
  hasError: boolean;
  errorMessage: string;
}

const STALE_RELOAD_STORAGE_KEY = 'muktai_stale_module_reload_ts';

function isStaleModuleSkewError(message: string): boolean {
  const lower = String(message || '').toLowerCase();
  return (
    lower.includes("reading 'usestate'") ||
    lower.includes("reading 'useeffect'") ||
    lower.includes("reading 'usecontext'") ||
    lower.includes("reading 'usememo'") ||
    lower.includes("reading 'useref'") ||
    lower.includes("reading 'usecallback'") ||
    lower.includes('invalid hook call') ||
    lower.includes('failed to fetch dynamically imported module') ||
    lower.includes('importing a module script failed') ||
    lower.includes('error loading dynamically imported module')
  );
}

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, errorMessage: '' };
  }

  static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      errorMessage: error.message || 'An unexpected application error occurred.',
    };
  }

  componentDidCatch(error: Error) {
    console.error('Application ErrorBoundary caught:', error);
    const msg = error?.message || '';
    if (isStaleModuleSkewError(msg) && typeof window !== 'undefined') {
      try {
        const lastReloadRaw = window.sessionStorage.getItem(STALE_RELOAD_STORAGE_KEY);
        const lastReloadTs = lastReloadRaw ? Number(lastReloadRaw) : 0;
        const now = Date.now();
        if (!lastReloadTs || now - lastReloadTs > 15_000) {
          window.sessionStorage.setItem(STALE_RELOAD_STORAGE_KEY, String(now));
          window.location.reload();
        }
      } catch {
        // Ignore storage errors in restricted contexts
      }
    }
  }

  render() {
    if (this.state.hasError) {
      let readableMessage = this.state.errorMessage;
      try {
        const parsed = JSON.parse(this.state.errorMessage);
        if (parsed.error) {
          readableMessage = `${parsed.error} (${parsed.operationType || 'operation'} on ${parsed.path || 'database'})`;
        }
      } catch {
        // Not a JSON FirestoreErrorInfo payload
      }

      const isQuotaError = isFirestoreQuotaExceededError(readableMessage);
      const isStaleSkew = !isQuotaError && isStaleModuleSkewError(readableMessage);

      return (
        <div className="min-h-screen bg-[#F5F7FA] flex items-center justify-center p-6">
          <div className="max-w-lg w-full bg-white border border-slate-200 rounded-xl p-8">
            <div className="flex items-center gap-3 text-[#0F1F3D] mb-4">
              <AlertTriangle className="w-6 h-6 shrink-0 text-[#B8923A]" />
              <h1 className="text-lg font-semibold text-[#0F1F3D]">
                {isQuotaError
                  ? 'Firestore Daily Read Quota Reached'
                  : isStaleSkew
                    ? 'App Update Ready — Reload Required'
                    : 'Application Error'}
              </h1>
            </div>
            <p className="text-sm text-slate-600 leading-relaxed mb-6 break-words">
              {isQuotaError
                ? 'This Firestore free-tier database has reached its daily read limit (50,000 read units/day). The quota resets automatically at midnight Pacific Time (~1:30 PM IST), or you can upgrade the database immediately in the Firebase Console.'
                : isStaleSkew
                  ? 'The app was updated while this tab stayed open. Click Reload Application below to load the latest modules cleanly.'
                  : readableMessage}
            </p>
            <div className="flex flex-wrap items-center gap-3">
              {isQuotaError && (
                <>
                  <button
                    type="button"
                    onClick={() => void downloadCloudDatabaseQuotationPdf({ branchCount: 12 })}
                    className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-[#0F1F3D] bg-amber-50 border border-amber-300 rounded-lg hover:bg-amber-100 transition-colors cursor-pointer"
                  >
                    <FileText className="w-4 h-4 text-[#B8923A]" />
                    Download Quotation PDF
                  </button>
                  <a
                    href={FIRESTORE_UPGRADE_CONSOLE_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-[#0F1F3D] rounded-lg hover:bg-[#162B50] transition-colors"
                  >
                    Upgrade in Firebase Console
                    <ExternalLink className="w-4 h-4" />
                  </a>
                </>
              )}
              <button
                type="button"
                onClick={() => window.location.reload()}
                className={`inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg transition-colors cursor-pointer ${
                  isQuotaError
                    ? 'text-[#0F1F3D] bg-slate-100 hover:bg-slate-200'
                    : 'text-white bg-[#0F1F3D] hover:bg-[#162B50]'
                }`}
              >
                <RotateCcw className="w-4 h-4" />
                Reload Application
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
