import { useState } from 'react';
import { api, type SetupAccess } from '../../lib/api';
import { getErrorMessage } from '../../lib/errors';
import { FieldError, FormError } from '../../components/ErrorBox';
import { useToast } from '../../components/Toast';
import { Field, InlineNotice, StepActions } from './shared';

export function AccountStep({ access = 'here', onNext, onBack }: { access?: SetupAccess; onNext: () => void; onBack: () => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
  const [setupCode, setSetupCode] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [isMade, setMade] = useState(false);
  const [touched, setTouched] = useState<{ username?: boolean; password?: boolean; confirm?: boolean }>({});
  const { toast } = useToast();

  const usernameValid = username.length >= 3;
  const passwordValid = password.length >= 8;
  const confirmValid = confirmPwd.length > 0 && confirmPwd === password;
  const allValid = usernameValid && passwordValid && confirmValid && (access !== 'code' || setupCode.trim().length > 0);

  const usernameError = touched.username && username.length > 0 && !usernameValid ? 'The username needs at least 3 characters' : '';
  const passwordError = touched.password && password.length > 0 && !passwordValid ? 'The password needs at least 8 characters' : '';
  const confirmError = touched.confirm && confirmPwd.length > 0 && !confirmValid ? 'Passwords do not match' : '';

  const submit = async () => {
    if (!allValid) return;
    setLoading(true);
    setError('');
    try {
      await api.setup(username, password, access === 'code' ? setupCode : undefined);
      toast('success', 'Login created');
      onNext();
    } catch (err: unknown) {
      // Another window may have made it, or SideLink made it and the answer got lost.
      setMade(await api.authStatus().then(({ data }) => data?.setupComplete === true, () => false));
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  if (access === 'elsewhere') {
    return (
      <div>
        <InlineNotice title="Not from this computer" tone="warning">
          Create the login on the computer SideLink runs on. Open SideLink there and finish this step, then reload this page and sign in.
        </InlineNotice>
        <StepActions onBack={onBack} onNext={() => window.location.reload()} nextLabel="Reload" />
      </div>
    );
  }

  if (isMade) {
    return (
      <div>
        <InlineNotice title="There is a login already" tone="warning">
          SideLink has one login, and it is made. Reload this page and sign in with it. You can add your Apple Account and your device after that.
        </InlineNotice>
        <StepActions onNext={() => window.location.reload()} nextLabel="Reload" />
      </div>
    );
  }

  return (
    <div>
      <InlineNotice title="Your own login">
        You choose the username and the password now. SideLink comes without a ready-made one.
      </InlineNotice>

      <form id="wiz-login-form" noValidate onSubmit={(event) => { event.preventDefault(); void submit(); }} className="mt-5 grid gap-4">
        {access === 'code' && (
          <Field htmlFor="wiz-code" label="Setup code" hint="From the terminal">
            <input
              id="wiz-code"
              type="text"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              aria-describedby={error ? 'wiz-code-help wiz-login-error' : 'wiz-code-help'}
              value={setupCode}
              onChange={e => setSetupCode(e.target.value)}
              className="sl-input w-full font-mono uppercase"
            />
            <p id="wiz-code-help" className="mt-1.5 text-[12px] text-[var(--sl-muted)]">
              You are on another computer. The code is in the terminal where SideLink was started.
            </p>
          </Field>
        )}
        <Field htmlFor="wiz-user" label="Username" hint="Your choice">
          <input
            id="wiz-user"
            type="text"
            autoComplete="username"
            aria-label="Username"
            value={username}
            onChange={e => setUsername(e.target.value)}
            onBlur={() => setTouched(t => ({ ...t, username: true }))}
            aria-invalid={usernameError ? true : undefined}
            aria-describedby={usernameError ? 'wiz-user-error' : error ? 'wiz-login-error' : undefined}
            minLength={3}
            placeholder="Choose a username"
            className="sl-input w-full"
          />
          <FieldError id="wiz-user-error" message={usernameError} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field htmlFor="wiz-pwd" label="Password" hint="At least 8 characters">
          <input
            id="wiz-pwd"
            type="password"
            autoComplete="new-password"
            aria-label="Password"
            value={password}
            onChange={e => setPassword(e.target.value)}
            onBlur={() => setTouched(t => ({ ...t, password: true }))}
            aria-invalid={passwordError ? true : undefined}
            aria-describedby={passwordError ? 'wiz-pwd-error' : error ? 'wiz-login-error' : undefined}
            minLength={8}
            placeholder="Password"
            className="sl-input w-full"
          />
          <FieldError id="wiz-pwd-error" message={passwordError} />
          </Field>
          <Field htmlFor="wiz-confirm" label="Confirm password">
          <input
            id="wiz-confirm"
            type="password"
            autoComplete="new-password"
            aria-label="Confirm password"
            value={confirmPwd}
            onChange={e => setConfirmPwd(e.target.value)}
            onBlur={() => setTouched(t => ({ ...t, confirm: true }))}
            aria-invalid={confirmError ? true : undefined}
            aria-describedby={confirmError ? 'wiz-confirm-error' : error ? 'wiz-login-error' : undefined}
            className="sl-input w-full"
          />
          <FieldError id="wiz-confirm-error" message={confirmError} />
          </Field>
        </div>
      </form>
      <FormError id="wiz-login-error" title="The login was not created" message={error} className="mt-4" />
      <StepActions
        onBack={onBack}
        onNext={submit}
        form="wiz-login-form"
        nextLabel="Create login"
        nextDisabled={!allValid}
        loading={loading}
      />
    </div>
  );
}
