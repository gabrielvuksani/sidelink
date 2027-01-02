import { api } from './api';
import { NO_DRAFT, afterSending, hasChanges, notSent, saveAndAskAgain, startSending, tidy, typeInto, type Draft, type Saved } from './draft';
import { lists } from './lists';
import { valueOf } from './loads';
import type { Outcome } from './login';
import { Store } from './store';
import type { SchedulerSnapshot } from '../../../shared/types';

type Settings = Pick<SchedulerSnapshot, 'enabled' | 'checkIntervalMs'>;

/** What counts is what somebody can choose. The time of the last check is no new version. */
export const savedRenewal = ({ enabled, checkIntervalMs }: SchedulerSnapshot): Saved<Settings> =>
  ({ values: { enabled, checkIntervalMs }, version: `${enabled} ${checkIntervalMs}` });

/** The renewal settings on a page, while a phone or another page can change them too. Only what was changed here is sent, so saving never undoes a change made elsewhere. */
export class RenewalForm {
  readonly draft = new Store<Draft<Settings>>(NO_DRAFT);

  readonly change = (part: Partial<Settings>): void => this.withSaved((saved) => typeInto(saved, this.draft.get(), part));

  /** SideLink said how things are. What a phone chose the same is no change here any more. */
  readonly look = (): void => this.withSaved((saved) => tidy(saved, this.draft.get()));

  /** With `isChangedSince` somebody else has changed them after they were saved here. */
  async save(): Promise<Outcome<{ isChangedSince: boolean }> | null> {
    const { changes } = this.draft.get();
    this.draft.set(startSending(this.draft.get()));
    const outcome = await saveAndAskAgain(lists.renewalSettings, async () => {
      const { data } = await api.updateScheduler(changes);
      if (!data) throw new Error('SideLink sent no settings.');
      return data;
    });
    if (!outcome) return null;
    if (!outcome.ok) {
      this.withSaved((saved) => notSent(saved, this.draft.get()));
      return outcome;
    }
    const { version } = savedRenewal(outcome.value);
    let isChangedSince = false;
    this.withSaved((saved) => {
      const left = afterSending(saved, this.draft.get(), version);
      isChangedSince = saved.version !== version && !hasChanges(left);
      return left;
    });
    return { ok: true, value: { isChangedSince } };
  }

  private withSaved(next: (saved: Saved<Settings>) => Draft<Settings>) {
    const now = valueOf(lists.renewalSettings.get(), null);
    if (now) this.draft.set(next(savedRenewal(now)));
  }
}
