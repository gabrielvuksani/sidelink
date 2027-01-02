import { useEffect, useRef, useState } from 'react';

/** The one box for something that went wrong. It is read out when it appears, and again when another try fails too. */
export function ErrorBox({
  id,
  title,
  message,
  onRetry,
  className = '',
}: {
  id?: string;
  title?: string;
  message: string;
  /** Ends when the try has ended, well or not. */
  onRetry?: () => Promise<unknown>;
  className?: string;
}) {
  const [failedTries, setFailedTries] = useState(0);
  const [trying, setTrying] = useState(false);

  const retry = async () => {
    if (trying) return;
    setTrying(true);
    try {
      await onRetry?.();
    } finally {
      setTrying(false);
      setFailedTries((count) => count + 1);
    }
  };

  return (
    <div className={`sl-card sl-card-red flex items-start gap-3 p-4 ${className}`}>
      <svg className="mt-0.5 h-5 w-5 shrink-0 text-red-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
        <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z" />
      </svg>
      <div className="min-w-0 flex-1">
        {/* Only the words are read out, so the button stands outside. The new key makes them news again. */}
        <div key={failedTries} id={id} role="alert">
          {title && <p className="text-[13px] font-semibold leading-relaxed text-red-200">{title}</p>}
          {/* What Apple says can be a list with an address in it. */}
          <p className="whitespace-pre-line break-words text-[13px] leading-relaxed text-red-300">{message}</p>
        </div>
        {onRetry && (
          // Not disabled while it tries: that would take the focus away.
          <button type="button" onClick={() => { void retry(); }} aria-disabled={trying} className="sl-btn-ghost sl-btn-sm mt-3 aria-disabled:opacity-50">
            {trying ? 'Trying…' : 'Try again'}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * An ErrorBox for a form that was refused. It comes into view, and nothing typed is lost.
 * Give the same id to the fields it is about, with `aria-describedby={error ? id : undefined}`.
 * Empty the message before each try, so that the same words are read out again.
 */
export function FormError({ id, title, message, className = '' }: { id: string; title?: string; message: string; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.scrollIntoView({ block: 'nearest' }); }, [message]);
  if (!message) return null;
  return <div ref={ref} className={`scroll-my-4 ${className}`}><ErrorBox id={id} title={title} message={message} /></div>;
}

/**
 * What a form is doing. It comes into view, because the button that says so can be far below. The place for
 * the words is always there: a screen reader only reads what changes in it.
 */
export function FormStatus({ message, className = '' }: { message: string; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (message) ref.current?.scrollIntoView({ block: 'nearest' }); }, [message]);
  return (
    <div ref={ref} role="status" className="scroll-my-4">
      {message && <p className={`text-[13px] leading-relaxed text-[var(--sl-text)] ${className}`}>{message}</p>}
    </div>
  );
}

/** A hint at one field, about what stands in it. */
export function FieldError({ id, message }: { id: string; message: string }) {
  return message ? <p id={id} role="alert" className="mt-1.5 text-[12px] text-red-400">{message}</p> : null;
}
