// ─── Confirm Modal ───────────────────────────────────────────────────
// Drop-in replacement for window.confirm() that matches the dark theme.

import { useState, useEffect, createContext, useContext, useRef, useId } from 'react';
import type { ReactNode } from 'react';
import { OpenQuestion } from '../lib/open-question';
import { useStore } from '../lib/store';
import { ModalWindow } from './ModalWindow';

export interface ConfirmOptions {
  title: string;
  message: string;
  /** What it is about, or what is lost, one on each line. */
  details?: string[];
  confirmLabel?: string;
  danger?: boolean;
}

interface ConfirmCtx {
  confirm: (opts: ConfirmOptions) => Promise<boolean>;
}

const ConfirmContext = createContext<ConfirmCtx>({ confirm: () => Promise.resolve(false) });

export function useConfirm() {
  return useContext(ConfirmContext).confirm;
}

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [question] = useState(() => new OpenQuestion<ConfirmOptions>());
  const dialog = useStore(question.now);
  // Signing out takes the question away. Whoever waits for the answer gets a "no".
  useEffect(() => () => question.answer(false), [question]);

  return (
    <ConfirmContext value={{ confirm: question.ask }}>
      {children}
      {dialog && (
        <ConfirmDialog dialog={dialog} onClose={question.answer} />
      )}
    </ConfirmContext>
  );
}

function ConfirmDialog({
  dialog,
  onClose,
}: {
  dialog: ConfirmOptions;
  onClose: (result: boolean) => void;
}) {
  const titleId = useId();
  const descId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);

  return (
    <ModalWindow
      labelledBy={titleId}
      describedBy={descId}
      onClose={() => onClose(false)}
      initialFocus={dialog.danger ? cancelRef : confirmRef}
      panelClassName="sl-modal-panel sl-card w-full max-w-sm overflow-hidden p-0 shadow-2xl animate-scaleIn"
    >
      <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-white/25 to-transparent" />
      <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6">
        <h3 id={titleId} className="text-[1.05rem] font-semibold tracking-[-0.02em] text-[var(--sl-text)] [overflow-wrap:anywhere]">{dialog.title}</h3>
        {/* A number or a name without spaces would run out of the window. */}
        <div id={descId} className="mt-2 text-[13px] leading-6 text-[var(--sl-muted)] [overflow-wrap:anywhere]">
          <p>{dialog.message}</p>
          {dialog.details && dialog.details.length > 0 && (
            <ul className="mt-3 list-disc space-y-1 pl-5">
              {dialog.details.map((detail) => <li key={detail}>{detail}</li>)}
            </ul>
          )}
        </div>
      </div>
      <div className="shrink-0 flex justify-end gap-3 border-t border-[var(--sl-border)] px-5 py-4 sm:px-6">
        <button
          onClick={() => onClose(false)}
          ref={cancelRef}
          className="sl-btn-ghost justify-center"
        >
          Cancel
        </button>
        <button
          onClick={() => onClose(true)}
          ref={confirmRef}
          className={`${dialog.danger ? 'sl-btn-danger' : 'sl-btn-primary'} justify-center`}
        >
          {dialog.confirmLabel ?? 'Confirm'}
        </button>
      </div>
    </ModalWindow>
  );
}
