import { api } from './api';
import { saveAndAskAgain } from './draft';
import { getErrorMessage } from './errors';
import { lists, ownSourceIn } from './lists';
import { valueOf } from './loads';
import { loginStore, whileSignedIn } from './login';
import { sentence } from './plain-words';
import { getActivityCommandFailureDisposition } from '../features/activity/activity-model';
import type { SettingsImport, SourceManifest } from '../../../shared/types';

/** One part of what an import did. `isProblem` is something the person still has to do something about. */
export interface ImportPart {
  label: string;
  items: string[];
  isProblem?: boolean;
}

/** The file has another own source than SideLink. The one that is here stays until its owner replaces it. */
export interface OwnSourceQuestion {
  source: SourceManifest;
  inFile: { name: string; appCount: number };
  here: { name: string; appCount: number };
  /** Of the one that is here. Only that one is replaced. */
  version: string;
  /** Why the last try did not replace it. */
  problem: string;
}

const NOTHING = { isRunning: false, parts: [] as ImportPart[], question: null as OwnSourceQuestion | null, isReplacing: false };

/** The import, and what came of it, until the next one. Both are still here when Settings was left in between. */
export const settingsImport = loginStore(NOTHING);

class UnreadableFile extends Error {}

const countApps = (count: number) => `${count} app${count === 1 ? '' : 's'}`;
const OWN_SOURCE = 'Your own source';

export const describeQuestion = ({ here, inFile }: OwnSourceQuestion): string =>
  `Here you have "${here.name}" with ${countApps(here.appCount)}. The file has "${inFile.name}" with ${countApps(inFile.appCount)}.`;

/** Imports a settings file, and says what became of each part. Null when there is nobody left to tell. */
export async function importSettings(read: () => Promise<string>): Promise<typeof NOTHING | null> {
  settingsImport.set({ ...NOTHING, isRunning: true });
  const outcome = await whileSignedIn(async () => {
    const text = await read();
    let config: { selfHostedSource?: SourceManifest };
    try {
      config = JSON.parse(text);
    } catch {
      throw new UnreadableFile('This file does not hold SideLink settings');
    }
    const { data } = await api.importConfig(config);
    if (!data) throw new Error('SideLink did not say what it imported');
    return describeImport(data, config.selfHostedSource);
  });
  if (!outcome) return null;
  settingsImport.set({ ...NOTHING, ...(outcome.ok ? outcome.value : { parts: [whyNot(outcome.cause)] }) });
  return settingsImport.get();
}

function whyNot(cause: unknown): ImportPart {
  const reason = getErrorMessage(cause, 'The settings were not imported');
  // A file that cannot be read never left this page.
  if (cause instanceof UnreadableFile || getActivityCommandFailureDisposition(cause) !== 'ambiguous') return { label: 'Not imported', items: [reason], isProblem: true };
  return { label: 'Not known', items: [`${sentence(reason)} It may have been imported all the same. You can import the file again, and nothing is added twice.`], isProblem: true };
}

function describeImport({ added, existing, failed, ownSource, renewalSettings }: SettingsImport, source?: SourceManifest) {
  const parts: ImportPart[] = [];
  if (added.length > 0) parts.push({ label: 'Added', items: added });
  if (existing.length > 0) parts.push({ label: 'Already there', items: existing });
  if (failed.length > 0) parts.push({ label: 'Not added', items: failed.map(({ name, reason }) => `${name}: ${reason}`), isProblem: true });
  if (ownSource?.state === 'added') parts.push({ label: OWN_SOURCE, items: [`${ownSource.inFile.name}, added`] });
  if (ownSource?.state === 'same') parts.push({ label: OWN_SOURCE, items: [`${ownSource.here.name}, already there`] });
  if (renewalSettings) parts.push({ label: 'Renewal settings', items: ['Now as in the file'] });
  const question = ownSource?.state === 'different' && source ? { source, inFile: ownSource.inFile, here: ownSource.here, version: ownSource.version, problem: '' } : null;
  if (parts.length === 0 && !question) parts.push({ label: 'Nothing to import', items: ['There are no sources and no renewal settings in this file.'] });
  return { parts, question };
}

/** Puts the own source from the file in the place of the one the question was about. */
export async function replaceOwnSource(question: OwnSourceQuestion): Promise<void> {
  settingsImport.set({ ...settingsImport.get(), isReplacing: true });
  const outcome = await saveAndAskAgain(lists.ownSource, () => api.updateSelfHostedSource(question.source, question.version).then(ownSourceIn));
  if (!outcome) return;
  const now = { ...settingsImport.get(), isReplacing: false };
  if (outcome.ok) {
    settingsImport.set({ ...now, question: null, parts: [...now.parts, { label: OWN_SOURCE, items: [`${question.inFile.name}, replaced the one that was here`] }] });
    return;
  }
  // Another one can be here by now. The next answer is about that one.
  const load = lists.ownSource.get();
  const here = load.state === 'loaded' && load.problem === null ? valueOf(load, null) : null;
  settingsImport.set({ ...now, question: {
    ...question,
    ...(here ? { here: { name: here.source.name, appCount: here.source.apps.length }, version: here.version } : {}),
    problem: sentence(getErrorMessage(outcome.cause, 'It was not replaced')),
  } });
}

/** For somebody who is on another page when it ends. */
export function importNote({ parts, question }: Pick<typeof NOTHING, 'parts' | 'question'>): ['success' | 'warning', string] {
  if (parts.some(({ isProblem }) => isProblem)) return ['warning', 'Not everything was imported. Settings says under System what is missing.'];
  if (question) return ['warning', 'The settings are imported. One thing is left for you to decide in Settings, under System.'];
  return ['success', 'The settings are imported. Settings says under System what came of it.'];
}
