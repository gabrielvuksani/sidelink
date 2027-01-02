import { useState, useEffect } from 'react';
import { api } from '../lib/api';
import { getErrorMessage } from '../lib/errors';
import { BrandIcon } from '../components/BrandIcon';
import { FieldError, FormError } from '../components/ErrorBox';
import { PasswordInput } from '../components/Shared';
import { getElectronAPI } from '../lib/electron';

/** `fromNpx`: SideLink was started with npx, so those commands work on its computer. */
export default function LoginPage({ onLogin, sessionExpired, fromNpx }: { onLogin: () => void; sessionExpired?: boolean; fromNpx?: boolean }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [recoveryError, setRecoveryError] = useState('');
  const [loading, setLoading] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [showRecovery, setShowRecovery] = useState(false);
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [recoveryMessage, setRecoveryMessage] = useState('');
  const nativeRecovery = getElectronAPI()?.recoverDashboardAccess;
  const [touched, setTouched] = useState<{ username?: boolean; password?: boolean }>({});

  const usernameError = touched.username && username.length > 0 && username.length < 3 ? 'The username needs at least 3 characters' : '';
  const passwordError = touched.password && password.length > 0 && password.length < 4 ? 'The password needs at least 4 characters' : '';
  const submitDisabled = loading || !username || !password;

  useEffect(() => { document.title = 'Sign in · SideLink'; }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    try {
      await api.login(username, password);
      onLogin();
    } catch (err: unknown) {
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const handleRecovery = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!nativeRecovery || recovering) return;
    setRecoveryError('');
    if (newPassword !== confirmPassword) {
      setRecoveryError('The new passwords do not match');
      return;
    }
    setRecovering(true);
    try {
      const result = await nativeRecovery({ username, newPassword });
      if (result.status === 'recovered') {
        setShowRecovery(false);
        setPassword('');
        setRecoveryMessage('Password changed. Sign in with your new password. Your apps and Apple Accounts are still there.');
      }
    } catch (err: unknown) {
      setRecoveryError(getErrorMessage(err));
    } finally {
      setNewPassword('');
      setConfirmPassword('');
      setRecovering(false);
    }
  };

  return (
    <div className="relative flex min-h-screen items-start justify-center overflow-clip bg-[var(--sl-bg)] py-8">
      <div className="pointer-events-none absolute -left-32 -top-32 h-[420px] w-[420px] rounded-full bg-[var(--sl-accent)]/[0.07] blur-[100px]" />
      <div className="pointer-events-none absolute -bottom-24 -right-24 h-[340px] w-[340px] rounded-full bg-[var(--sl-accent-2)]/[0.06] blur-[80px]" />

      <div className="relative z-10 my-auto w-full max-w-[400px] px-5 animate-fadeIn">
        <div className="sl-card overflow-hidden p-0">
          <div className="relative border-b border-[var(--sl-border)] bg-[linear-gradient(135deg,var(--sl-surface),var(--sl-bg-soft))] px-7 pb-7 pt-8 text-center">
            <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-[var(--sl-border)] bg-[var(--sl-surface-soft)] shadow-lg">
              <BrandIcon className="h-9 w-9" />
            </div>
            <h1 className="text-xl font-semibold tracking-tight text-[var(--sl-text)]">Welcome back</h1>
            <p className="mt-1.5 text-[13px] text-[var(--sl-muted)]">Sign in to SideLink to continue.</p>
          </div>

          <div className="px-7 py-6">
            {recoveryMessage && <p role="status" className="mb-4 text-[13px] text-[var(--sl-success)]">{recoveryMessage}</p>}
            {sessionExpired && (
              <div className="mb-5 flex items-start gap-2.5 rounded-xl border border-amber-500/20 bg-amber-500/[0.04] px-3.5 py-3">
                <svg className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}><path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" /></svg>
                <p className="text-[13px] leading-relaxed text-amber-300">You were signed out. Sign in again.</p>
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label htmlFor="login-user" className="mb-1.5 block text-[11px] font-semibold uppercase tracking-wider text-[var(--sl-muted)]">Username</label>
                <input
                  id="login-user"
                  type="text"
                  autoComplete="username"
                  aria-label="Username"
                  value={username}
                  onChange={e => setUsername(e.target.value)}
                  onBlur={() => setTouched(t => ({ ...t, username: true }))}
                  minLength={3}
                  aria-invalid={usernameError ? true : undefined}
                  aria-describedby={usernameError ? 'login-user-error' : error ? 'login-error' : undefined}
                  className="sl-input"
                  autoFocus
                  required
                />
                <FieldError id="login-user-error" message={usernameError} />
              </div>
              <div>
                <label htmlFor="login-pwd" className="mb-1.5 block text-[11px] font-semibold uppercase tracking-wider text-[var(--sl-muted)]">Password</label>
                <PasswordInput
                  id="login-pwd"
                  autoComplete="current-password"
                  aria-label="Password"
                  value={password}
                  onChange={setPassword}
                  onBlur={() => setTouched(t => ({ ...t, password: true }))}
                  minLength={4}
                  required
                  aria-describedby={passwordError ? 'login-pwd-error' : error ? 'login-error' : undefined}
                />
                <FieldError id="login-pwd-error" message={passwordError} />
              </div>

              <FormError id="login-error" title="Signing in did not work" message={error} />

              <button type="submit" disabled={submitDisabled} className="sl-btn-primary sl-btn-lg w-full">
                {loading ? (
                  <span className="flex items-center justify-center gap-2">
                    <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                    Signing in...
                  </span>
                ) : 'Sign in'}
              </button>
            </form>
          </div>
        </div>

        <div className="mt-4 text-center">
          <button type="button" onClick={() => setShowRecovery(!showRecovery)}
            aria-expanded={showRecovery} aria-controls="dashboard-recovery"
            className="text-[12px] text-[var(--sl-muted)] hover:text-[var(--sl-accent)]">
            Forgot your password?
          </button>
          {showRecovery && (
            <div id="dashboard-recovery" className="sl-card mt-3 p-4 text-left">
              <h2 className="text-sm font-semibold">Set a new password</h2>
              <p className="mt-2 text-[13px] text-[var(--sl-muted)]">
                You can do this on the computer SideLink runs on. Your Apple Accounts and apps stay. This login is signed out everywhere.
              </p>
              {nativeRecovery ? (
                <form onSubmit={handleRecovery} className="mt-4 space-y-3">
                  <label className="block text-[12px]">Username
                    <input className="sl-input mt-1" autoComplete="username" required value={username}
                      onChange={event => setUsername(event.target.value)} disabled={recovering} />
                  </label>
                  <label className="block text-[12px]">New password
                    <PasswordInput autoComplete="new-password" minLength={8} maxLength={128} required
                      value={newPassword} onChange={setNewPassword} disabled={recovering} aria-describedby={recoveryError ? 'recovery-error' : undefined} />
                  </label>
                  <label className="block text-[12px]">Confirm new password
                    <PasswordInput autoComplete="new-password" minLength={8} maxLength={128} required
                      value={confirmPassword} onChange={setConfirmPassword} disabled={recovering} aria-describedby={recoveryError ? 'recovery-error' : undefined} />
                  </label>
                  <FormError id="recovery-error" title="The password was not changed" message={recoveryError} />
                  <button type="submit" className="sl-btn-primary w-full" disabled={recovering || !username || newPassword.length < 8 || !confirmPassword}>
                    {recovering ? 'Changing…' : 'Change password'}
                  </button>
                </form>
              ) : fromNpx ? (
                <div className="mt-3 text-[13px] text-[var(--sl-muted)]">
                  <p>Run these one after the other in a terminal there. This page stops with the first one and comes back with the last.</p>
                  <pre className="mt-2 overflow-x-auto rounded-lg bg-[var(--sl-surface-soft)] p-3 text-[12px] leading-relaxed text-[var(--sl-text)]">{'npx sidelink stop\nnpx sidelink password\nnpx sidelink'}</pre>
                </div>
              ) : (
                <div className="mt-3 space-y-3 text-[13px] text-[var(--sl-muted)]">
                  <p>In the desktop app, choose “Forgot your password?” there.</p>
                  <p>If you run SideLink from source, the guide “Set a new SideLink password” shows how.</p>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="mt-4 text-center">
          <p className="text-[11px] text-[var(--sl-muted)]/50">SideLink</p>
        </div>
      </div>
    </div>
  );
}
