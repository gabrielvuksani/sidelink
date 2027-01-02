import { useEffect, useId, useState } from 'react';
import { Link } from 'react-router-dom';
import type { InstallJob, InstallRepairInfo } from '../../../shared/types';
import { api } from '../lib/api';
import { getErrorMessage } from '../lib/errors';
import { sendRepair, unansweredInstalls } from '../lib/install-requests';
import { sentence } from '../lib/plain-words';
import { useStore } from '../lib/store';
import { ErrorBox, FormError } from './ErrorBox';
import { ModalWindow } from './ModalWindow';

/** An older version saved no settings, so the owner has to choose them once. */
export function RenewalRepairDialog({ appId, onClose, onAccepted }: {
  appId: string;
  onClose: () => void;
  onAccepted: (job: InstallJob) => void;
}) {
  const titleId = useId();
  const [info, setInfo] = useState<InstallRepairInfo | null>(null);
  const [includeExtensions, setIncludeExtensions] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  /** From before this window was opened, or from just now. */
  const unanswered = useStore(unansweredInstalls).find(({ repairs }) => repairs === appId);

  useEffect(() => {
    const controller = new AbortController();
    void api.getInstallRepair(appId, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) {
        if (!result.data) throw new Error('Could not load the renewal settings');
        setInfo(result.data);
        if (!result.data.artifact?.extensions.length) setIncludeExtensions(false);
      }
    }).catch(err => {
      if (!controller.signal.aborted) setError(getErrorMessage(err, 'Could not load the renewal settings'));
    });
    return () => controller.abort();
  }, [appId]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || !info?.artifact || info.unavailableReason || includeExtensions === null) return;
    const hash = info.artifact.sha256;
    setBusy(true);
    setError('');
    const answer = await sendRepair(appId, { includeExtensions, artifactSha256: hash }, { app: info.appName, device: info.deviceName || info.deviceUdid });
    if (!answer) return;
    setBusy(false);
    if (!answer.job) {
      setError(answer.isUnclear ? '' : answer.problem);
      return;
    }
    onAccepted(answer.job);
    onClose();
  };

  return (
    <ModalWindow labelledBy={titleId} onClose={onClose} canClose={!busy} panelClassName="sl-card max-h-[90dvh] w-full max-w-[480px] overflow-y-auto p-6">
      <h2 id={titleId} className="text-lg font-semibold">Review renewal settings</h2>
      {info && !info.unavailableReason && <p className="mt-2 text-sm text-[var(--sl-muted)]">
        {info.olderVersion ? 'An older version of SideLink installed this app.' : 'SideLink cannot renew this app with the settings it saved.'} Check the details once. SideLink then signs and installs it again, and can renew it from then on.
      </p>}
      {!info && !error && <p className="mt-4" role="status">Loading…</p>}
      {info && (
        <form onSubmit={submit} className="mt-4 space-y-4">
          <dl className="space-y-2 text-sm">
            <div><dt className="text-[var(--sl-muted)]">App and device</dt><dd>{info.appName}{info.deviceName && <> · {info.deviceName}</>}<span className="mt-1 block break-all font-mono text-xs">{info.deviceUdid}</span></dd></div>
            <div><dt className="text-[var(--sl-muted)]">Bundle ID</dt><dd className="break-all font-mono text-xs">{info.bundleId}</dd></div>
            <div><dt className="text-[var(--sl-muted)]">Apple Account</dt><dd className="break-all">{info.accountAppleId ?? 'No longer in SideLink'}</dd></div>
            <div><dt className="text-[var(--sl-muted)]">On the device</dt><dd>{info.installedVersion.version && <>Version {info.installedVersion.version}, </>}build {info.installedVersion.build}</dd></div>
            {info.artifact && <div><dt className="text-[var(--sl-muted)]">File</dt><dd>{info.artifact.name} · Version {info.artifact.version}, build {info.artifact.build}</dd></div>}
          </dl>
          {info.unavailableReason ? <p role="alert" className="text-sm text-amber-300">{info.unavailableReason}</p> : (
            <>
              {info.artifact?.replacesDeletedFile && (
                <p className="rounded-xl border border-amber-500/20 bg-amber-500/[0.06] p-3 text-sm text-amber-200">
                  The file this app was installed from was deleted. This one is the same app and {info.installedVersion.version ? 'version' : 'build'}, but SideLink cannot tell whether it is the same file. Go on only if it is.
                </p>
              )}
              {info.artifact?.hasChanged && (
                <p className="rounded-xl border border-amber-500/20 bg-amber-500/[0.06] p-3 text-sm text-amber-200">
                  The file on your computer has changed since this app was installed from it. It is still the same app and version, but SideLink cannot tell what is different. Go on only if you changed it yourself. Otherwise upload the original file again in Library, and SideLink renews the app with that.
                </p>
              )}
              {!!info.artifact?.extensions.length && (
                <fieldset disabled={busy} className="space-y-2 text-sm">
                  <legend className="mb-2 font-medium">Extensions</legend>
                  <p className="mb-2 text-xs text-[var(--sl-muted)]">
                    This app comes with: {info.artifact.extensions.map(extension => extension.name).join(', ')}. On a free Apple Account each one can use up another App ID.
                  </p>
                  <label className="flex gap-2"><input type="radio" name="repair-extensions" checked={includeExtensions === false} onChange={() => setIncludeExtensions(false)} />App only</label>
                  <label className="flex gap-2"><input type="radio" name="repair-extensions" checked={includeExtensions === true} onChange={() => setIncludeExtensions(true)} />App and all extensions</label>
                </fieldset>
              )}
              <p className="text-xs text-[var(--sl-muted)]">The Apple Account, device, bundle ID and name stay the same. SideLink does not back up the data in the app.</p>
            </>
          )}
          <FormError id="repair-error" message={error} />
          <div role="status">
            {unanswered && !busy && (
              <div className="sl-card sl-card-amber-strong p-4 text-[13px] leading-6 text-amber-100">
                <p className="font-semibold">This may have started</p>
                <p className="mt-1 [overflow-wrap:anywhere]">{sentence(unanswered.reason)} Activity shows it if it did. You can try again, and the app is not installed twice.</p>
              </div>
            )}
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" className="sl-btn-ghost" disabled={busy} onClick={onClose}>Cancel</button>
            {info.unavailableReason
              ? <Link to="/apps" className="sl-btn-primary">Open Library</Link>
              : <button type="submit" className="sl-btn-primary" disabled={busy || !info.artifact || includeExtensions === null}>
                  {busy ? 'Starting…' : info.artifact?.replacesDeletedFile ? 'Use this file and renew' : 'Renew with these settings'}
                </button>}
          </div>
        </form>
      )}
      {!info && <>{error && <ErrorBox message={error} className="mt-4" />}<button className="sl-btn-ghost mt-4" onClick={onClose}>Close</button></>}
    </ModalWindow>
  );
}
