// ─── Toast System ────────────────────────────────────────────────────
// Global toast notifications to replace alert()/confirm().

import { useState, useCallback, createContext, useContext, useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useMessagePlace } from '../lib/open-windows';
import { noteTimeMs } from '../lib/plain-words';

export type ToastType = 'success' | 'error' | 'info' | 'warning';

interface Toast {
  id: number;
  type: ToastType;
  message: string;
  dismissing?: boolean;
}

interface ToastCtx {
  toasts: Toast[];
  toast: (type: ToastType, message: string) => void;
  dismiss: (id: number) => void;
}

const ToastContext = createContext<ToastCtx>({
  toasts: [],
  toast: () => {},
  dismiss: () => {},
});

export function useToast() {
  return useContext(ToastContext);
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(0);

  const dismiss = useCallback((id: number) => {
    setToasts(prev => prev.map(t => t.id === id ? { ...t, dismissing: true } : t));
    setTimeout(() => {
      setToasts(prev => prev.filter(t => t.id !== id));
    }, 200);
  }, []);

  const toast = useCallback((type: ToastType, message: string) => {
    const id = ++nextId.current;
    setToasts(prev => [...prev.slice(-4), { id, type, message }]); // max 5
    setTimeout(() => dismiss(id), noteTimeMs(message));
  }, [dismiss]);

  // Outside an open window a message lies behind it, cannot be pressed and is not read out.
  const place = useMessagePlace();
  const told = useRef(new Set<number>()).current;
  const stack = <ToastContainer toasts={toasts} dismiss={dismiss} told={told} />;

  return (
    <ToastContext value={{ toasts, toast, dismiss }}>
      {children}
      {place ? createPortal(stack, place) : stack}
    </ToastContext>
  );
}

const toastIcons: Record<ToastType, React.ReactNode> = {
  success: <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>,
  error: <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M9.75 9.75l4.5 4.5m0-4.5l-4.5 4.5M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>,
  info: <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M11.25 11.25l.041-.02a.75.75 0 011.063.852l-.708 2.836a.75.75 0 001.063.853l.041-.021M21 12a9 9 0 11-18 0 9 9 0 0118 0zm-9-3.75h.008v.008H12V8.25z" /></svg>,
  warning: <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z" /></svg>,
};

const toastColors: Record<ToastType, string> = {
  success: 'bg-green-500/[0.12] border-green-500/20 text-green-200',
  error: 'bg-red-500/[0.12] border-red-500/20 text-red-200',
  info: 'bg-sky-500/[0.12] border-sky-500/20 text-sky-200',
  warning: 'bg-amber-500/[0.12] border-amber-500/20 text-amber-200',
};

function ToastContainer({ toasts, dismiss, told }: { toasts: Toast[]; dismiss: (id: number) => void; told: Set<number> }) {
  if (toasts.length === 0) return null;

  return (
    <div className="sl-toast-stack fixed flex max-w-sm flex-col gap-2 right-[max(1rem,env(safe-area-inset-right))] left-[max(1rem,env(safe-area-inset-left))] sm:left-auto">
      {toasts.map(t => <ToastMessage key={t.id} toast={t} onDismiss={() => dismiss(t.id)} told={told} />)}
    </div>
  );
}

function ToastMessage({ toast, onDismiss, told }: { toast: Toast; onDismiss: () => void; told: Set<number> }) {
  // It moves when a window opens or closes, and is not news again then.
  const [isNew] = useState(() => !told.has(toast.id));
  useEffect(() => { told.add(toast.id); }, [told, toast.id]);

  return (
    <div
      className={`flex items-start gap-3 px-4 py-3 rounded-xl border shadow-lg backdrop-blur-md ${toast.dismissing ? 'animate-slideOutBottom' : isNew ? 'animate-slideInBottom' : ''} ${toastColors[toast.type]}`}
      role={isNew ? 'alert' : undefined}
    >
      <span className="shrink-0 mt-0.5">{toastIcons[toast.type]}</span>
      <p className="min-w-0 flex-1 text-[13px] leading-relaxed [overflow-wrap:anywhere]">{toast.message}</p>
      <button
        onClick={onDismiss}
        className="-my-1.5 -mr-2 shrink-0 rounded-md p-2.5 text-current opacity-50 transition-opacity hover:opacity-100"
        aria-label="Dismiss notification"
      >
        <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
      </button>
    </div>
  );
}
