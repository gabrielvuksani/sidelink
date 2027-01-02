import { api } from './api';
import { Load, listIn, problemOf } from './loads';
import { onSignOut } from './login';
import { mergeJobLogs } from './job-observer';
import type { DeviceInfo, JobLogEntry, LogEntry, SourceManifest } from '../../../shared/types';
import { UI_LIMITS } from '../../../shared/constants';

/** With a `problem` SideLink could look for some and not for others, so the list may be incomplete. */
export interface DevicesFound { found: DeviceInfo[]; problem: string | null }
export const devicesIn = (answer: { data?: DeviceInfo[]; problem?: string }): DevicesFound => ({ found: listIn(answer), problem: answer.problem ?? null });

async function pairingCode(fresh: boolean) {
  const { data } = await api.helperPairingCode(fresh);
  if (!data?.code || !data.qrPayload) throw new Error('SideLink sent an answer without a code');
  return { code: data.code, ttlMs: data.ttlMs, qrPayload: data.qrPayload, backendUrl: data.backendUrl ?? null, candidateAddresses: data.candidateAddresses ?? [] };
}
export type PairingCode = Awaited<ReturnType<typeof pairingCode>>;

/** The person's own source, and which version that is. A save starts from one, and counts only while it is still the one. */
export interface OwnSource { source: SourceManifest; version: string }
export function ownSourceIn({ data, version = '' }: { data?: SourceManifest; version?: string }): OwnSource {
  if (!Array.isArray(data?.apps)) throw new Error('SideLink sent an answer without it');
  return { source: data, version };
}

/** Everything the pages ask SideLink for, once. */
export const lists = {
  today: new Load('Today', async () => {
    const { data } = await api.today();
    if (!data) throw new Error('SideLink sent no data for Today');
    return data;
  }),
  appFiles: new Load('Your app files', () => api.listIpas().then(listIn)),
  devices: new Load('Your devices', () => api.listDevices().then(devicesIn)),
  accounts: new Load('Your Apple Accounts', () => api.listAppleAccounts().then(listIn)),
  appIds: new Load('Your App IDs', async () => {
    const [ids, usage] = await Promise.all([
      api.listAppleAppIds().then(listIn),
      api.listAppleAppIdUsage().then(listIn),
    ]);
    return { ids, usage };
  }),
  certificates: new Load('Your certificates', () => api.listAppleCertificates().then(listIn)),
  apps: new Load('Your apps', () => api.listInstalledApps().then(listIn)),
  renewals: new Load('The renewal times', () => api.getAutoRefreshStates().then(listIn)),
  updates: new Load('The updates', () => api.checkAppUpdates().then(listIn)),
  jobs: new Load('This list', () => api.listJobs().then(listIn)),
  sources: new Load('Your sources', () => api.listSources().then(listIn)),
  sourceApps: new Load('The apps of your sources', () => api.getCombinedSources().then(({ data }) => listIn({ data: data?.apps }))),
  suggestedSources: new Load('The suggested sources', async () => {
    const [trusted, community] = await Promise.all([
      api.listTrustedSources().then(listIn),
      api.listCommunitySources().then(listIn),
    ]);
    return { trusted, community };
  }),
  ownSource: new Load('Your own source', () => api.getSelfHostedSource().then(ownSourceIn)),
  health: new Load('The state of SideLink', async () => {
    const { data } = await api.desktopHealth();
    if (!data) throw new Error('SideLink did not say how it is doing');
    return data;
  }),
  renewalSettings: new Load('These settings', async () => {
    const { data } = await api.getScheduler();
    if (!data) throw new Error('SideLink sent no settings.');
    return data;
  }),
  pairingCode: new Load('The pairing code', () => pairingCode(false), { staysUnsure: true }),
};

let isMakingCode = false;

/** Ends the code that is open, and asks for another one. */
export async function newPairingCode() {
  isMakingCode = true;
  const now = await lists.pairingCode.take(() => pairingCode(true));
  isMakingCode = false;
  return now;
}

/** Looks if the code still counts. Not while a new one is made: such a look could still find the old one, and come last. */
export function lookAtPairingCode(): void {
  if (!isMakingCode) void lists.pairingCode.read();
}

/** Looks for devices now, and gives the ones SideLink sees. One can be gone again by the time that answer is here, so the list asks once more, and that one counts. */
export async function findDevices(): Promise<DeviceInfo[]> {
  await api.refreshDevices();
  const now = await lists.devices.read();
  if (now.state !== 'loaded' || now.problem !== null) throw new Error(problemOf(now) ?? 'SideLink did not say what it found');
  return now.value.found.filter((device) => !device.isUncertain);
}

// SideLink sends the newest line first. The page reads like a log, with the newest one at the end.
const linesOf = (level?: LogEntry['level']) => new Load('The log', () => (
  api.listLogs(level).then(listIn).then((lines) => [...lines].reverse())
));

/** The page Logs asks for all lines, or for the last ones of one kind. */
export const logLines = { '': linesOf(), info: linesOf('info'), warn: linesOf('warn'), error: linesOf('error'), debug: linesOf('debug') };

/** A line that came by itself. */
export function addLogLine(line: LogEntry) {
  for (const load of [logLines[''], logLines[line.level]]) {
    load.change((lines) => lines.some(({ id }) => id === line.id) ? lines : [...lines, line].slice(-UI_LIMITS.maxVisibleLogs));
  }
}

/** The log of one install or renewal. Lines also arrive one by one while it runs. */
function makeJobLog(jobId: string) {
  /** Lines that came before the log was read. Alone they would look like all of it. */
  let early: JobLogEntry[] = [];
  const load = new Load<JobLogEntry[]>('The log', () => api.getJobLogs(jobId).then(listIn), {
    join: (lines, before = []) => mergeJobLogs(lines, [...before, ...early.splice(0)]),
    whenOld: 'What you see here may not be all of it.',
  });
  const showEarly = () => {
    const now = load.get();
    if (now.state === 'failed' && early.length > 0) load.arrivedInPart(mergeJobLogs([], early.splice(0)), now.problem);
  };
  const read = async () => { await load.read(); showEarly(); };
  return {
    load,
    read,
    /** Reads it, unless all of it is here or on its way. */
    ensure: async () => {
      const now = load.get();
      if (!load.isUnderWay && (now.state !== 'loaded' || now.problem !== null)) await read();
    },
    /** A line that came while it runs. */
    add: (line: JobLogEntry) => {
      if (load.get().state === 'loaded') {
        load.change((lines) => mergeJobLogs(lines, [line]));
        return;
      }
      early = mergeJobLogs(early, [line]);
      showEarly();
    },
  };
}

type JobLog = ReturnType<typeof makeJobLog>;
const jobLogs = new Map<string, JobLog>();

export function jobLog(jobId: string): JobLog {
  const log = jobLogs.get(jobId) ?? makeJobLog(jobId);
  jobLogs.set(jobId, log);
  return log;
}

/** Lets go of the logs of tasks that are no longer on the list, unless one is open. */
export function keepJobLogs(jobIds: ReadonlySet<string>) {
  for (const [jobId, { load }] of jobLogs) if (!jobIds.has(jobId) && !load.isWatched) jobLogs.delete(jobId);
}

onSignOut(() => {
  for (const load of [...Object.values(lists), ...Object.values(logLines)]) load.forget();
  jobLogs.clear();
});
