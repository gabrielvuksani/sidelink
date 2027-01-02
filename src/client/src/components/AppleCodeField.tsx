import { useEffect, useId, useRef, useState, type ReactNode, type Ref } from 'react';
import type { Apple2FAChallenge } from '../../../shared/types';
import { api } from '../lib/api';
import { challengeAfter, cleanCode, enterCodeText } from '../lib/apple-code';
import { getErrorMessage } from '../lib/errors';

/**
 * The one place to type a code from Apple: it says where the code went, and
 * offers another phone or a new code. Used by every page that asks for one.
 */
export function AppleCodeField({
  challenge,
  onChallenge,
  code,
  onCode,
  onSubmit,
  error,
  disabled = false,
  autoFocus = false,
  label = 'Code from Apple',
  inputRef,
  children,
}: {
  challenge: Apple2FAChallenge | null;
  /** Null when the request is over and only a new sign-in helps. The reason says why. */
  onChallenge: (challenge: Apple2FAChallenge | null, reason?: string) => void;
  code: string;
  onCode: (code: string) => void;
  onSubmit: () => void;
  error?: string | null;
  disabled?: boolean;
  autoFocus?: boolean;
  label?: string;
  inputRef?: Ref<HTMLInputElement>;
  /** The button that sends the code, next to the field. */
  children?: ReactNode;
}) {
  const id = useId();
  const [sending, setSending] = useState(false);
  const [sendResult, setSendResult] = useState<{ text: string; failed: boolean } | null>(null);
  // An answer for a field that is gone says nothing about the one that stands there now.
  const isHere = useRef(true);
  useEffect(() => { isHere.current = true; return () => { isHere.current = false; }; }, []);
  const problem = sendResult?.failed ? sendResult.text : challenge?.problem;

  const send = async (phoneId?: number) => {
    if (!challenge || sending) return;
    setSending(true);
    setSendResult(null);
    try {
      const { data } = await (phoneId === undefined ? api.resendAppleCode(challenge.appleId) : api.requestAppleSMS(challenge.appleId, phoneId));
      if (!isHere.current) return;
      if (data) onChallenge(data);
      onCode('');
      setSendResult({ text: 'Apple sent a new code.', failed: false });
    } catch (cause: unknown) {
      if (!isHere.current) return;
      const text = getErrorMessage(cause, 'The code could not be sent');
      setSendResult({ text, failed: true });
      const next = challengeAfter(cause);
      if (next !== undefined) onChallenge(next, text);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="space-y-2.5">
      <label htmlFor={`${id}-code`} className="sr-only">{label}</label>
      <p id={`${id}-hint`} className="text-[12px] leading-5 text-[var(--sl-muted)]">
        {challenge && <span className="block font-semibold text-[var(--sl-text)] [overflow-wrap:anywhere]">For {challenge.appleId}</span>}
        {enterCodeText(challenge)}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <div className="w-40">
          <input
            ref={inputRef}
            id={`${id}-code`}
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder="000000"
            value={code}
            // Not disabled: that would take the cursor out of the field while Apple checks.
            readOnly={disabled}
            aria-disabled={disabled || undefined}
            autoFocus={autoFocus}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${id}-hint ${id}-error` : `${id}-hint`}
            onChange={(event) => onCode(cleanCode(event.target.value))}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || code.length !== 6 || disabled) return;
              event.preventDefault();
              onSubmit();
            }}
            className="sl-input text-center font-mono tracking-[0.3em] read-only:opacity-50"
          />
        </div>
        {children}
      </div>
      {error && <p id={`${id}-error`} role="alert" className="text-[12px] text-red-400">{error}</p>}
      {problem && <p role="alert" className="text-[12px] text-amber-400">{problem}</p>}
      {challenge && (
        <div className="flex flex-wrap items-center gap-x-1 gap-y-1.5 text-[12px] text-[var(--sl-muted)]">
          <span className="mr-1">No code?</span>
          <button type="button" onClick={() => { void send(); }} disabled={sending || disabled} className="sl-btn-ghost sl-btn-xs">
            {sending ? 'Sending…' : 'Send a new code'}
          </button>
          {challenge.trustedPhoneNumbers.map((phone) => (
            <button key={phone.id} type="button" onClick={() => { void send(phone.id); }} disabled={sending || disabled} className="sl-btn-ghost sl-btn-xs">
              SMS to {phone.numberWithDialCode}
            </button>
          ))}
        </div>
      )}
      <p role="status" className="text-[12px] text-[var(--sl-muted)] empty:hidden">{sendResult && !sendResult.failed ? sendResult.text : ''}</p>
    </div>
  );
}
