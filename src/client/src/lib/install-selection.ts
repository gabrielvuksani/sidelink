import type { InstallJob } from '../../../shared/types';

export type InstallPreselection = Partial<Pick<InstallJob,
  'accountId' | 'deviceUdid' | 'includeExtensions' | 'bundleIdStrategy' | 'customDisplayName'
>> & { ipaId?: string };

export function getRetryInstallPreselection(job: InstallJob): InstallPreselection {
  if (!job.ipaId) throw new Error('The app file is gone. Upload it again');
  return {
    ipaId: job.ipaId,
    accountId: job.accountId,
    deviceUdid: job.deviceUdid,
    includeExtensions: job.includeExtensions,
    bundleIdStrategy: job.bundleIdStrategy,
    customDisplayName: job.customDisplayName,
  };
}

export type InstallGroup = 'app' | 'device' | 'account';
type Item = { id: string; name: string };

interface GroupChoice {
  ids: string[];
  /** What was chosen and is gone, until there is a new choice. The name is null when it was never on the list. */
  lost: { id: string; name: string | null }[];
  /** Something has been chosen here before, by the person or by SideLink. */
  hadChoice: boolean;
}

/** What Install sends. Nothing else decides where an app goes. */
export type InstallChoice = Record<InstallGroup, GroupChoice> & {
  /** The person has chosen or unchosen something. From then on SideLink suggests nothing. */
  isTouched: boolean;
  names: Record<string, string>;
};

/** Install was opened for these, so they are chosen already. */
export function startChoice({ ipaId, deviceUdid, accountId }: InstallPreselection): InstallChoice {
  const of = (id: string | undefined): GroupChoice => ({ ids: id ? [id] : [], lost: [], hadChoice: Boolean(id) });
  return { app: of(ipaId), device: of(deviceUdid), account: of(accountId), isTouched: false, names: {} };
}

/**
 * A list arrived. What is chosen and no longer on it is let go and named, and nothing takes its place.
 * A suggestion is only for a group that never had a choice, and only until the person makes the first one.
 */
export function receiveList(choice: InstallChoice, group: InstallGroup, items: Item[], remembered = ''): InstallChoice {
  const now = choice[group];
  const available = new Map(items.map(({ id, name }) => [id, name]));
  const gone = now.ids.filter((id) => !available.has(id));
  if (gone.length > 0) {
    return {
      ...choice,
      [group]: {
        ...now,
        ids: now.ids.filter((id) => available.has(id)),
        lost: [...now.lost, ...gone.map((id) => ({ id, name: choice.names[id] ?? null }))],
      },
    };
  }
  const suggestion = available.has(remembered) ? remembered : items.length === 1 ? items[0].id : '';
  if (suggestion && !choice.isTouched && !now.hadChoice) {
    return receiveList({ ...choice, [group]: { ids: [suggestion], lost: [], hadChoice: true } }, group, items);
  }
  // Whatever is chosen next, its name is needed when it is gone.
  const unnamed = items.filter(({ id, name }) => choice.names[id] !== name);
  if (unnamed.length === 0) return choice;
  return { ...choice, names: { ...choice.names, ...Object.fromEntries(unnamed.map(({ id, name }) => [id, name])) } };
}

/** The person chose. That also settles what was lost in this group. */
export const choose = (choice: InstallChoice, group: InstallGroup, ids: string[]): InstallChoice =>
  ({ ...choice, isTouched: true, [group]: { ids, lost: [], hadChoice: true } });

/** After an install that did not work everywhere. Where it worked, it is not done again. */
export function keepDevices(choice: InstallChoice, udids: string[]): InstallChoice {
  const { ids, lost } = choice.device;
  return { ...choice, isTouched: true, device: { ids: ids.filter((id) => udids.includes(id)), lost: lost.filter(({ id }) => udids.includes(id)), hadChoice: true } };
}

const all = (words: string[]) => new Intl.ListFormat('en').format(words);

/** What to say when something chosen is gone. Install waits until there is a new choice. */
export function lostText(choice: InstallChoice, group: InstallGroup): string | null {
  const { ids, lost } = choice[group];
  if (lost.length === 0) return null;
  const names = lost.flatMap(({ name }) => name ?? []);
  if (group === 'app') {
    return names.length === 0
      ? 'The app file for this install is not in Library. Upload it again and choose it here, or choose another app.'
      : `${all(names)} is gone from Library, so it is not chosen any more. Choose an app.`;
  }
  if (group === 'account') {
    return names.length === 0
      ? 'The Apple Account for this install is not signed in. Sign in again and choose it here, or choose another one.'
      : `SideLink can no longer sign with ${all(names)}, so it is not chosen any more. Choose an Apple Account.`;
  }
  if (names.length === 0) return 'The device for this install is not connected. Connect it and choose it here, or choose another one.';
  const gone = `The connection to ${all(names)} was lost, so ${names.length === 1 ? 'it is' : 'they are'} not chosen any more.`;
  return ids.length === 0 ? `${gone} Choose a device.` : `${gone} Choose again, or go on without ${names.length === 1 ? 'it' : 'them'}.`;
}

export const isChoiceComplete = (choice: InstallChoice): boolean =>
  ([choice.app, choice.device, choice.account]).every(({ ids, lost }) => ids.length > 0 && lost.length === 0);
