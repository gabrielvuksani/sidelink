import { api } from './api';
import { getErrorMessage } from './errors';
import { loginStore, whileSignedIn } from './login';
import { sentence } from './plain-words';
import { keyFor, type RequestKey } from './request-key';
import { getActivityCommandFailureDisposition } from '../features/activity/activity-model';
import type { InstallJob } from '../../../shared/types';

export type Install = Parameters<typeof api.startInstall>[0];
/** For telling somebody later which one it was, when the lists may have changed. */
export interface InstallNames { app: string; device: string }

/** An install that may have started, and nobody knows. With its key the same one can be asked for again, and SideLink does it only once. */
export interface UnansweredInstall extends RequestKey, InstallNames {
  install: Install | null;
  /** The app in Apps whose renewal settings were confirmed. That signs and installs it too. */
  repairs: string | null;
  reason: string;
  /** The person has read it. Its key is kept, so that the same install still does not run twice. */
  isHidden: boolean;
}

/** One for each choice. They are still here when the window was closed, until there is an answer. */
export const unansweredInstalls = loginStore<readonly UnansweredInstall[]>([]);

const other = (what: string) => unansweredInstalls.get().filter((entry) => entry.what !== what);

export const hideUnanswered = (what: string): void =>
  unansweredInstalls.set(unansweredInstalls.get().map((entry) => entry.what === what ? { ...entry, isHidden: true } : entry));

export type InstallAnswer = { job: InstallJob } | { job: null; problem: string; isUnclear: boolean };

/** Null when whoever asked has signed out since. */
async function send(
  entry: Pick<UnansweredInstall, 'what' | 'install' | 'repairs'> & InstallNames,
  ask: (key: string) => Promise<{ data?: InstallJob }>,
): Promise<InstallAnswer | null> {
  const before = unansweredInstalls.get().find(({ what }) => what === entry.what) ?? null;
  const { key } = keyFor(before, entry.what);
  const outcome = await whileSignedIn(async () => {
    const { data } = await ask(key);
    if (!data) throw new Error('SideLink did not say whether it started this install');
    return data;
  });
  if (!outcome) return null;
  if (outcome.ok) {
    // Installing the same again later is a new install.
    unansweredInstalls.set(other(entry.what));
    return { job: outcome.value };
  }
  const reason = getErrorMessage(outcome.cause);
  // The one test for "nobody knows". The key and the words both go by it. Being asked too often is an
  // answer about this try alone, so it does not settle the one before it.
  const isUnclear = getActivityCommandFailureDisposition(outcome.cause) === 'ambiguous'
    || (before !== null && (outcome.cause as { status?: number }).status === 429);
  unansweredInstalls.set(isUnclear ? [...other(entry.what), { ...entry, key, reason, isHidden: false }] : other(entry.what));
  return {
    job: null,
    problem: isUnclear ? `${sentence(reason)} This install may have started all the same. You can try again, and the app is not installed twice.` : reason,
    isUnclear,
  };
}

export const sendInstall = (install: Install, names: InstallNames) =>
  send({ what: JSON.stringify(install), install, repairs: null, ...names }, (key) => api.startInstall(install, key));

export const sendRepair = (appId: string, choice: Parameters<typeof api.repairInstalledApp>[1], names: InstallNames) =>
  send({ what: `repair ${appId} ${JSON.stringify(choice)}`, install: null, repairs: appId, ...names }, (key) => api.repairInstalledApp(appId, choice, key));
