import { useEffect, useId, useState, type ReactNode } from 'react';
import type { AppleAccount, IpaArtifact } from '../../../shared/types';
import { api, type AppleAppIdUsageRecord } from '../lib/api';
import { lostText, type InstallChoice, type InstallGroup } from '../lib/install-selection';
import { lists } from '../lib/lists';
import { Load, useLoad } from '../lib/loads';
import { deviceModelText, teamText, notSeenText } from '../lib/plain-words';
import { DevicesNote } from './DevicesNote';
import { LoadedList } from './LoadedList';

const NOT_LOADED = <p className="text-xs text-amber-400">Not loaded</p>;
const nothing = (words: string) => <p className="text-xs text-amber-400">{words}</p>;
const rowClass = (isChosen: boolean) => `w-full flex items-center gap-3 p-2.5 rounded-xl cursor-pointer transition-all ${
  isChosen ? 'bg-[var(--sl-accent)]/10 ring-1 ring-[var(--sl-accent)]/30' : 'bg-[var(--sl-surface-soft)] hover:bg-[var(--sl-surface-raised)]'
}`;

type GroupProps = { choice: InstallChoice; onChoose: (ids: string[]) => void };

function Group({ title, choice, group, children, onGoOn }: { title: string; choice: InstallChoice; group: InstallGroup; children: ReactNode; onGoOn?: () => void }) {
  const lost = lostText(choice, group);
  return (
    <fieldset className="min-w-0">
      <legend className="mb-2 block text-[11px] font-semibold uppercase tracking-wider text-[var(--sl-muted)]">{title}</legend>
      {/* Always there, so that what comes into it is read out. */}
      <div role="status">
        {lost && (
          <div className="mb-2 rounded-xl border border-amber-500/20 bg-amber-500/[0.06] px-3 py-2 text-[12px] leading-5 text-amber-200">
            <p>{lost}</p>
            {onGoOn && choice[group].ids.length > 0 && (
              <button type="button" onClick={onGoOn} className="sl-btn-ghost sl-btn-sm mt-2">
                Go on without {choice[group].lost.length === 1 ? 'it' : 'them'}
              </button>
            )}
          </div>
        )}
      </div>
      {children}
    </fieldset>
  );
}

/** One of several, so it is a radio button: a screen reader says which one is chosen, and the arrow keys change it. */
function Choice({ name, type = 'radio', isChosen, onChange, children }: { name?: string; type?: 'radio' | 'checkbox'; isChosen: boolean; onChange: () => void; children: ReactNode }) {
  return (
    <label className={rowClass(isChosen)}>
      <input type={type} name={name} checked={isChosen} onChange={onChange} className="h-4 w-4 shrink-0 border-[var(--sl-border)] accent-[var(--sl-accent)]" />
      {children}
    </label>
  );
}

export function AppChoice({ choice, onChoose }: GroupProps) {
  const name = useId();
  return (
    <Group title="App" choice={choice} group="app">
      <LoadedList from={lists.appFiles} isErrorElsewhere loading={null} failed={NOT_LOADED} empty={nothing('No app files yet. Upload one in Library.')}>
        {(files: IpaArtifact[]) => (
          <div className="space-y-1.5 max-h-56 overflow-y-auto p-0.5 pr-1">
            {files.map((file) => (
              <Choice key={file.id} name={name} isChosen={choice.app.ids.includes(file.id)} onChange={() => onChoose([file.id])}>
                {file.iconData ? (
                  <img src={`data:image/png;base64,${file.iconData}`} alt="" className="w-9 h-9 rounded-lg" />
                ) : (
                  <span className="w-9 h-9 rounded-lg bg-[var(--sl-surface-soft)] flex items-center justify-center">
                    <svg aria-hidden="true" className="w-4 h-4 text-[var(--sl-muted)]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}><path strokeLinecap="round" strokeLinejoin="round" d="M20.25 7.5l-.625 10.632a2.25 2.25 0 01-2.247 2.118H6.622a2.25 2.25 0 01-2.247-2.118L3.75 7.5M10 11.25h4M3.375 7.5h17.25c.621 0 1.125-.504 1.125-1.125v-1.5c0-.621-.504-1.125-1.125-1.125H3.375c-.621 0-1.125.504-1.125 1.125v1.5c0 .621.504 1.125 1.125 1.125z" /></svg>
                  </span>
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] text-[var(--sl-text)]">{file.bundleName ?? file.originalName}</span>
                  <span className="block break-words text-[11px] text-[var(--sl-muted)]">{[file.bundleId, `v${file.bundleShortVersion}`].filter(Boolean).join(' · ')}</span>
                </span>
              </Choice>
            ))}
          </div>
        )}
      </LoadedList>
    </Group>
  );
}

export function DeviceChoice({ choice, onChoose }: GroupProps) {
  const chosen = choice.device.ids;
  return (
    <Group title="Devices" choice={choice} group="device" onGoOn={() => onChoose(chosen)}>
      <LoadedList from={lists.devices} isEmpty={({ found }) => found.length === 0} isErrorElsewhere loading={null} failed={NOT_LOADED} empty={nothing('No devices connected')}>
        {({ found: devices, problem }) => (
          <>
          <DevicesNote problem={problem} />
          <div className="space-y-1.5 max-h-56 overflow-y-auto p-0.5 pr-1">
            {devices.length > 1 && (
              <label className="flex items-center gap-2.5 px-2.5 py-1.5 rounded-lg cursor-pointer hover:bg-[var(--sl-surface-soft)] transition-all">
                <input
                  type="checkbox"
                  checked={chosen.length === devices.length}
                  onChange={(e) => onChoose(e.target.checked ? devices.map((device) => device.udid) : [])}
                  className="w-4 h-4 accent-[var(--sl-accent)]"
                />
                <span className="text-[12px] font-medium text-[var(--sl-muted)]">Select all ({devices.length})</span>
              </label>
            )}
            {devices.map((device) => {
              const isChosen = chosen.includes(device.udid);
              const model = deviceModelText(device.productType, device.model);
              return (
                <Choice
                  key={device.udid}
                  type="checkbox"
                  isChosen={isChosen}
                  onChange={() => onChoose(isChosen ? chosen.filter((udid) => udid !== device.udid) : [...chosen, device.udid])}
                >
                  <span className="w-9 h-9 rounded-lg bg-[var(--sl-surface-soft)] flex items-center justify-center">
                    <svg aria-hidden="true" className="w-4 h-4 text-[var(--sl-muted)]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}><path strokeLinecap="round" strokeLinejoin="round" d="M10.5 1.5H8.25A2.25 2.25 0 006 3.75v16.5a2.25 2.25 0 002.25 2.25h7.5A2.25 2.25 0 0018 20.25V3.75a2.25 2.25 0 00-2.25-2.25H13.5m-3 0V3h3V1.5m-3 0h3m-3 18.75h3" /></svg>
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] text-[var(--sl-text)]">{device.name || 'iOS device'}</span>
                    <span className="block text-[11px] text-[var(--sl-muted)]">
                      {device.isUncertain ? <span className="text-amber-300">{notSeenText(problem)}</span> : device.transport === 'usb' ? 'USB' : 'Wi-Fi'}
                      {device.iosVersion ? ` · iOS ${device.iosVersion}` : ''}
                      {model ? ` · ${model}` : ''}
                    </span>
                  </span>
                </Choice>
              );
            })}
          </div>
          </>
        )}
      </LoadedList>
    </Group>
  );
}

export const signedIn = (accounts: AppleAccount[]) => accounts.filter((account) => account.status === 'active');

export function AccountChoice({ choice, onChoose, usage }: GroupProps & { usage: AppleAppIdUsageRecord[] }) {
  const name = useId();
  return (
    <Group title="Apple Account" choice={choice} group="account">
      <LoadedList
        from={lists.accounts}
        isEmpty={(accounts) => signedIn(accounts).length === 0}
        isErrorElsewhere
        loading={null}
        failed={NOT_LOADED}
        empty={nothing('No Apple Account is signed in. Sign in on the Apple Account page.')}
      >
        {(accounts) => (
          <div className="space-y-1.5 max-h-56 overflow-y-auto p-0.5 pr-1">
            {signedIn(accounts).map((account) => {
              const week = usage.find((entry) => entry.accountId === account.id);
              return (
                <Choice key={account.id} name={name} isChosen={choice.account.ids.includes(account.id)} onChange={() => onChoose([account.id])}>
                  <span className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0 bg-[var(--sl-accent)]/10">
                    <svg aria-hidden="true" className="w-4 h-4 text-[var(--sl-accent)]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}><path strokeLinecap="round" strokeLinejoin="round" d="M15.75 5.25a3 3 0 013 3m3 0a6 6 0 01-7.029 5.912c-.563-.097-1.159.026-1.563.43L10.5 17.25H8.25v2.25H6v2.25H2.25v-2.818c0-.597.237-1.17.659-1.591l6.499-6.499c.404-.404.527-1 .43-1.563A6 6 0 1121.75 8.25z" /></svg>
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] text-[var(--sl-text)]">{account.appleId}</span>
                    <span className="block text-[11px] text-[var(--sl-muted)]">{teamText(account.teamName, account.accountType)}</span>
                    {week && (
                      <span className="mt-0.5 block text-[10px] text-[var(--sl-muted)]">
                        New App IDs this week: {week.weeklyCreated}{week.weeklyLimit !== null && ` of ${week.weeklyLimit}`}
                      </span>
                    )}
                  </span>
                </Choice>
              );
            })}
          </div>
        )}
      </LoadedList>
    </Group>
  );
}

type Target = Parameters<typeof api.countNewAppIds>[0];

/** What an install needs of Apple. Until an app, a device and an Apple Account are chosen there is nothing to say. */
export function NewAppIds({ target, usage }: { target: Target; usage?: AppleAppIdUsageRecord }) {
  const [count] = useState(() => new Load('The number of new App IDs', () => api.countNewAppIds(target).then(({ data }) => {
    if (!data) throw new Error('SideLink sent no number');
    return data.newAppIds;
  })));
  const appIds = useLoad(lists.appIds);
  // Another install can have made some since.
  const madeAt = appIds.state === 'loaded' ? appIds.at : 0;
  useEffect(() => { void count.read(); }, [count, madeAt]);
  return <NewAppIdsText count={count} hasEachItsOwn={target.deviceUdids.length > 1 && target.bundleIdStrategy !== 'deterministic'} usage={usage} />;
}

export function NewAppIdsText({ count, hasEachItsOwn, usage }: { count: Load<number | null>; hasEachItsOwn: boolean; usage?: AppleAppIdUsageRecord }) {
  const card = (says: ReactNode) => (
    <div className="sl-card p-3">
      <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--sl-muted)]">App IDs</p>
      {says}
    </div>
  );
  return (
    <LoadedList from={count} isEmpty={(needed) => needed === null} loading={card(<p className="mt-1 text-[12px] text-[var(--sl-muted)]">Loading App IDs…</p>)} empty={null}>
      {(needed) => needed === null ? null : card(needed === 0
        ? <p className="mt-1 text-[12px] text-[var(--sl-text)]">This install can use App IDs you already have.</p>
        : (
          <>
            <p className="mt-1 text-[12px] text-[var(--sl-text)]">
              This install needs {needed} new App ID{needed === 1 ? '' : 's'}.{hasEachItsOwn && ' Each device has its own.'}
            </p>
            {/* Only a warning. Apple counts too, and Apple decides. */}
            {usage && usage.weeklyLimit !== null && usage.weeklyCreated + needed > usage.weeklyLimit && (
              <p className="mt-3 rounded-xl border border-amber-500/20 bg-amber-500/[0.06] px-3 py-2 text-[12px] leading-5 text-amber-200">
                Apple may refuse this. A free Apple Account can make {usage.weeklyLimit} new App IDs in seven days. SideLink made {usage.weeklyCreated}, and this install needs {needed} more. If Apple refuses, try again in a few days.
              </p>
            )}
          </>
        ))}
    </LoadedList>
  );
}
