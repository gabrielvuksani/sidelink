import { useState, useEffect } from 'react';
import { api } from '../../lib/api';
import { useAppleSignIn } from '../../hooks/useAppleSignIn';
import { useFocusBack } from '../../hooks/useFocusBack';
import { SIGNING_IN } from '../../lib/apple-sign-in';
import { AppleCodeField } from '../../components/AppleCodeField';
import { AppleUnlockedCheck } from '../../components/AppleUnlockedCheck';
import { FieldError, FormError, FormStatus } from '../../components/ErrorBox';
import { Field, InlineNotice, StepActions } from './shared';

type HelperDoctorSnapshot = {
  appleAuthReady?: boolean;
  appleAuthError?: string | null;
};

/** There is no way back from here: the login is made, and it cannot be made twice. */
export function AppleStep({ onNext }: { onNext: () => void }) {
  const [isDone, setDone] = useState(false);
  const [appleId, setAppleId] = useState('');
  const [password, setPassword] = useState('');
  const [emailProblem, setEmailProblem] = useState('');
  const [signIn, { step, challenge, code, error: refused, isBusy, isSending }] = useAppleSignIn();
  const error = emailProblem || refused;
  const [doctor, setDoctor] = useState<HelperDoctorSnapshot | null>(null);
  const [addedAccounts, setAddedAccounts] = useState<string[]>([]);
  const [appleIdTouched, setAppleIdTouched] = useState(false);
  const lock = signIn.lockOn(appleId);
  useFocusBack(error ? 'wiz-apple-pwd' : 'wiz-apple-id', !isDone && step === 'form' && !isBusy);
  useFocusBack('wiz-apple-done', isDone);

  const isValidEmail = (email: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  const appleIdError = appleIdTouched && appleId.length > 0 && !isValidEmail(appleId) ? 'Enter an email address like name@example.com' : '';

  useEffect(() => {
    let cancelled = false;

    const loadDoctor = async () => {
      try {
        const res = await api.helperDoctor();
        if (!cancelled) {
          setDoctor(res.data ?? null);
        }
      } catch {
        if (!cancelled) {
          setDoctor(null);
        }
      }
    };

    void loadDoctor();
    return () => {
      cancelled = true;
    };
  }, []);

  const packagedRuntimeBlocked = doctor?.appleAuthReady === false;

  // It is not needed on the page any more.
  useEffect(() => { if (step === 'code') setPassword(''); }, [step]);

  const noteAdded = (account: string) => {
    setAddedAccounts((before) => [...before.filter((id) => id !== account), account]);
    setDone(true);
  };
  const finish = async (account: string, signingIn: Promise<boolean>) => { if (await signingIn) noteAdded(account); };
  const submit = () => {
    const isEmail = isValidEmail(appleId);
    setEmailProblem(isEmail ? '' : 'Enter the email address of your Apple Account');
    if (isEmail) void finish(appleId, signIn.start(appleId, password));
  };
  const submitCode = () => { void finish(challenge?.appleId ?? appleId, signIn.sendCode()); };

  const addAnother = () => {
    setAppleId('');
    setAppleIdTouched(false);
    setPassword('');
    setDone(false);
  };

  if (isDone) {
    return (
      <div>
        <div id="wiz-apple-done" tabIndex={-1} className="mb-4">
          <InlineNotice title={addedAccounts.length === 1 ? 'Signed in' : `Signed in with ${addedAccounts.length} Apple Accounts`} tone="success">
            <div className="space-y-1">
              {addedAccounts.map((id) => (
                <p key={id} className="font-medium text-emerald-50 [overflow-wrap:anywhere]">{id}</p>
              ))}
              <p>SideLink can sign apps with {addedAccounts.length === 1 ? 'it' : 'them'} now.</p>
            </div>
          </InlineNotice>
        </div>
        <div className="sl-card sl-card-emerald p-6 text-center mb-4">
          <svg aria-hidden="true" className="w-10 h-10 text-emerald-400 mx-auto mb-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          <p className="text-emerald-400 font-medium">{addedAccounts.length === 1 ? 'Apple Account added' : `${addedAccounts.length} Apple Accounts added`}</p>
          <p className="text-emerald-400/60 text-xs mt-1">You can add more now or later.</p>
        </div>
        <button
          onClick={addAnother}
          className="sl-btn-ghost w-full mb-4 flex items-center justify-center gap-2"
        >
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" /></svg>
          Add another Apple Account
        </button>
        <StepActions onNext={onNext} />
      </div>
    );
  }

  return (
    <div>
      <InlineNotice title="If this does not work" tone="default">
        If signing in is slow or keeps failing, the fault can be in SideLink and not in your password.
      </InlineNotice>

      {packagedRuntimeBlocked && (
        <div className="mt-4">
          <InlineNotice title="SideLink cannot sign in to Apple now" tone="warning">
            {doctor?.appleAuthError ?? 'The part of SideLink that signs in to Apple does not work, so signing in would fail.'}
          </InlineNotice>
        </div>
      )}

      {step === 'form' ? (
        <form id="wiz-apple-form" noValidate onSubmit={(event) => { event.preventDefault(); submit(); }} className="mt-5 space-y-4">
          <Field htmlFor="wiz-apple-id" label="Apple Account" hint="Your Apple email">
            <input
              id="wiz-apple-id"
              type="email"
              autoComplete="email"
              aria-label="Apple Account email"
              placeholder="name@example.com"
              pattern="[^\s@]+@[^\s@]+\.[^\s@]+"
              value={appleId}
              readOnly={isBusy}
              onChange={e => setAppleId(e.target.value)}
              onBlur={() => setAppleIdTouched(true)}
              aria-invalid={appleIdError ? true : undefined}
              aria-describedby={appleIdError ? 'wiz-apple-id-error' : error ? 'wiz-apple-error' : undefined}
              className="sl-input w-full"
            />
            <FieldError id="wiz-apple-id-error" message={appleIdError} />
          </Field>
          <Field htmlFor="wiz-apple-pwd" label="Password">
            <input
              id="wiz-apple-pwd"
              type="password"
              autoComplete="off"
              placeholder="Password"
              value={password}
              readOnly={isBusy}
              onChange={e => setPassword(e.target.value)}
              aria-describedby={error ? 'wiz-apple-error' : undefined}
              className="sl-input w-full"
            />
          </Field>
          <AppleUnlockedCheck lock={lock} onTick={signIn.tickLock} />
          <p className="text-xs text-[var(--sl-muted)] opacity-60">
            SideLink saves your password encrypted, and uses it only to sign in to Apple.
          </p>
        </form>
      ) : (
        <div className="mt-5">
          <AppleCodeField
            challenge={challenge}
            onChallenge={signIn.receiveChallenge}
            onSignedIn={() => { signIn.leave(); noteAdded(challenge?.appleId ?? appleId); }}
            isSending={isSending}
            onSending={signIn.noteSending}
            code={code}
            onCode={signIn.typeCode}
            onSubmit={submitCode}
            error={error}
            disabled={isBusy}
            autoFocus
          />
        </div>
      )}

      <FormStatus message={step === 'form' && isBusy ? SIGNING_IN : ''} className="mt-4" />
      {step === 'form' && <FormError id="wiz-apple-error" title="Signing in did not work" message={error} className="mt-4" />}

      <StepActions
        onBack={step === 'code' ? () => signIn.leave() : undefined}
        onNext={step === 'code' ? submitCode : submit}
        form={step === 'code' ? undefined : 'wiz-apple-form'}
        nextLabel={step === 'code' ? 'Submit code' : isBusy ? 'Signing in...' : 'Sign in'}
        nextDisabled={step === 'code' ? code.length !== 6 || isSending : !appleId || !password || !isValidEmail(appleId) || packagedRuntimeBlocked || lock?.isTicked === false}
        loading={isBusy}
        showSkip
        onSkip={onNext}
      />
    </div>
  );
}
