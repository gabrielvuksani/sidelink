import { useEffect, useId, useRef, useState, type ReactNode, type Ref } from 'react';
import type { Apple2FAChallenge } from '../../../shared/types';
import { useCodeState } from '../hooks/useCodeState';
import { useFocusBack } from '../hooks/useFocusBack';
import { api } from '../lib/api';
import { afterRefusal, cleanCode, CODE_IS_OVER, CODE_WAS_REPLACED, enterCodeText, isAnotherCode, saysMore, typedAfter, type CodePress } from '../lib/apple-code';
import { getErrorMessage } from '../lib/errors';

/**
 * The one place to type a code from Apple: it says where the code went, and
 * offers another phone or a new code. Used by every page that asks for one.
 */
export function AppleCodeField({
  challenge,
  onChallenge,
  onSignedIn,
  isSending,
  onSending,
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
  /**
   * Null when the request is over and only a new sign-in helps. The reason says why.
   * `refusal` is the whole answer, because Apple can lock the account here too.
   */
  onChallenge: (challenge: Apple2FAChallenge | null, reason?: string, refusal?: unknown) => void;
  /** Somebody has entered this code in another place, and it worked. */
  onSignedIn?: () => void;
  /** A new code is on its way. It belongs to the form, because no button there may send a code until then. */
  isSending: boolean;
  onSending: (isSending: boolean) => void;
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
  const [sendResult, setSendResult] = useState<{ text: string; failed: boolean } | null>(null);
  // An answer for a field that is gone says nothing about the one that stands there now.
  const isHere = useRef(true);
  useEffect(() => { isHere.current = true; return () => { isHere.current = false; onSending(false); }; }, []);
  // While Apple checks a code or sends another one, that answer says it.
  useCodeState(disabled || isSending ? undefined : challenge?.id, ({ request, isSignedIn }) => {
    if (!request) return isSignedIn ? onSignedIn?.() : onChallenge(null, CODE_IS_OVER);
    if (!challenge || !saysMore(challenge, request)) return;
    if (request.id !== challenge.id) setSendResult({ text: CODE_WAS_REPLACED, failed: false });
    onChallenge(request);
  });
  const pressed = useRef<CodePress | null>(null);
  const shown = useRef(challenge);
  // The new one can have been asked for here or on any other screen.
  useEffect(() => {
    const before = shown.current;
    if (challenge) shown.current = challenge;
    if (!before || !challenge) return;
    const left = typedAfter(code, before, challenge, pressed.current);
    if (left !== code) onCode(left);
    if (challenge.id === before.id && challenge.codesSent !== before.codesSent) setSendResult({ text: 'Apple sent a new code.', failed: false });
  }, [challenge]);
  const problem = sendResult?.failed ? sendResult.text : challenge?.problem;
  const toTheField = () => document.getElementById(`${id}-code`)?.focus();
  useFocusBack(`${id}-code`, Boolean(error) && !disabled);

  const send = async (phoneId?: number) => {
    if (!challenge || isSending) return;
    pressed.current = { on: challenge, code };
    onSending(true);
    setSendResult(null);
    try {
      const { data } = await (phoneId === undefined ? api.resendAppleCode(challenge) : api.requestAppleSMS(challenge, phoneId));
      if (!isHere.current) return;
      // Apple can have asked for another one meanwhile, and this answer is about the one before.
      if (data && shown.current?.id === challenge.id) onChallenge(data);
      toTheField();
    } catch (cause: unknown) {
      const { request, isSignedIn } = await afterRefusal(challenge.id, cause);
      if (!isHere.current) return;
      const hasAnother = !!request && isAnotherCode(challenge, request);
      // None came, so nobody waits here any more.
      if (!hasAnother) pressed.current = null;
      if (isSignedIn) return onSignedIn?.();
      const text = getErrorMessage(cause, 'The code could not be sent');
      setSendResult({ text, failed: true });
      if (request !== undefined) onChallenge(request, text, cause);
      // There is another one to type, or the button that was pressed goes with the request.
      if (hasAnother || request === null) toTheField();
    } finally {
      if (isHere.current) onSending(false);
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
              if (event.key !== 'Enter' || code.length !== 6 || disabled || isSending) return;
              event.preventDefault();
              onSubmit();
            }}
            className="sl-input text-center font-mono tracking-[0.3em] read-only:opacity-50"
          />
        </div>
        {children}
      </div>
      {error && <p id={`${id}-error`} role="alert" className="text-[12px] text-red-400">{error}</p>}
      {problem && problem !== error && <p role="alert" className="text-[12px] text-amber-400">{problem}</p>}
      {challenge && (
        <div className="flex flex-wrap items-center gap-x-1 gap-y-1.5 text-[12px] text-[var(--sl-muted)]">
          <span className="mr-1">No code?</span>
          <button type="button" onClick={() => { void send(); }} disabled={disabled} aria-disabled={isSending || undefined} className="sl-btn-ghost sl-btn-xs aria-disabled:opacity-50">
            {isSending ? 'Sending…' : 'Send a new code'}
          </button>
          {challenge.trustedPhoneNumbers.map((phone) => (
            <button key={phone.id} type="button" onClick={() => { void send(phone.id); }} disabled={disabled} aria-disabled={isSending || undefined} className="sl-btn-ghost sl-btn-xs aria-disabled:opacity-50">
              SMS to {phone.numberWithDialCode}
            </button>
          ))}
        </div>
      )}
      <p role="status" className="text-[12px] text-[var(--sl-muted)] empty:hidden">{sendResult && !sendResult.failed ? sendResult.text : ''}</p>
    </div>
  );
}
