// ─── What SideLink notes about signing in ───────────────────────────
// Whatever goes to Apple about signing in has a row before it goes, and what Apple said is written into
// that row. When the disk takes nothing then, it waits here with the time it happened, and everybody who
// looks sees it all the same. After a restart only the row is left. When it says nothing, nobody knows
// what Apple said.

import type { AppleAccount } from '../../shared/types';
import type { Database } from '../state/database';
import { Moment } from '../utils/clock-watch';
import { CannotSaveError, isAboutTheDisk, saveFirst } from '../utils/errors';

/** `taken` when Apple let SideLink in and the session is not saved yet, `done` for what is no sign-in, `over` for a lock that has ended. */
export type Outcome = 'saved' | 'taken' | 'code' | 'refused' | 'wrong-password' | 'locked' | 'unanswered' | 'done' | 'over';

/** Something that went to Apple. */
export interface Sent {
  id: number;
  /** The mark of an address, or of this computer. */
  about: string;
  kind: string;
  sentAt: number;
  /** `null` while it is under way, `unknown` when SideLink was cut off. */
  outcome: Outcome | 'unknown' | null;
  refusedPassword: string | null;
  /** When Apple said that it gets too many requests. */
  pausedAt: number | null;
  /** The lock that its owner said is over. */
  unlocked: number | null;
}

export interface Heard { outcome: Outcome; refusedPassword?: string | null; isPause?: boolean }

type Unsaved =
  | { sent: number; heard: Heard | null; at: Moment }
  | { account: string; status: AppleAccount['status']; reason: string | null; endsSession: boolean };

export class SignInNotes {
  private unsaved: Unsaved[] = [];
  /** What this SideLink has sent and not heard about yet. */
  private underWay = new Set<number>();

  constructor(private db: Database) {}

  /** Comes before it is sent. Throws when it cannot be saved, because SideLink would forget that it asked. */
  begin(what: Pick<Sent, 'about' | 'kind' | 'unlocked'>): number {
    const id = saveFirst(() => this.db.addAppleSignIn(what));
    this.underWay.add(id);
    return id;
  }

  /** What became of it. An end that is there already stays. Only what was taken can still be saved. */
  hear(sent: number, heard: Heard): void {
    if (sent) this.keep({ sent, heard, at: new Moment() });
    this.underWay.delete(sent);
  }

  /** It never reached Apple, so there is nothing to count. */
  takeBack(sent: number): void {
    this.keep({ sent, heard: null, at: new Moment() });
    this.underWay.delete(sent);
  }

  /** How an account stands after that. `endsSession` when what is saved of its sign-in is worth nothing any more. */
  stand(account: string, status: AppleAccount['status'], reason: string | null, endsSession = false): void {
    this.keep({ account, status, reason, endsSession });
  }

  /** Throws as long as something waits for the disk. */
  needSaved(): void {
    if (!this.save()) throw new CannotSaveError();
  }

  /** The oldest first. */
  all(): Sent[] {
    this.save();
    const rows = this.db.listAppleSignIns().map((row): Sent => ({ ...row, outcome: row.outcome as Outcome | null ?? (this.underWay.has(row.id) ? null : 'unknown') }));
    for (const entry of this.unsaved) {
      if (!('sent' in entry)) continue;
      const place = rows.findIndex(({ id }) => id === entry.sent);
      if (place < 0) continue;
      const { heard, at } = entry;
      if (!heard) rows.splice(place, 1);
      else rows[place] = { ...rows[place], outcome: isOpen(rows[place].outcome) ? heard.outcome : rows[place].outcome, refusedPassword: heard.refusedPassword ?? rows[place].refusedPassword, pausedAt: heard.isPause ? at.at : rows[place].pausedAt };
    }
    return rows;
  }

  /** The account as it stands, also when the disk does not know yet. */
  standOf(account: AppleAccount): AppleAccount {
    const last = this.unsaved.filter((entry) => 'account' in entry && entry.account === account.id).at(-1);
    return last && 'account' in last ? { ...account, status: last.status, statusReason: last.reason } : account;
  }

  private keep(entry: Unsaved): void {
    this.unsaved.push(entry);
    this.save();
  }

  private save(): boolean {
    for (; this.unsaved.length > 0; this.unsaved.shift()) {
      try {
        this.write(this.unsaved[0]);
      } catch (error) {
        if (!isAboutTheDisk(error)) throw error;
        return false;
      }
    }
    return true;
  }

  private write(entry: Unsaved): void {
    if ('account' in entry) {
      if (entry.endsSession) this.db.forgetAppleSession(entry.account);
      this.db.updateAppleAccountStatus(entry.account, entry.status, entry.reason);
    } else if (!entry.heard) {
      this.db.deleteAppleSignIn(entry.sent);
    } else {
      const { outcome, refusedPassword = null, isPause } = entry.heard;
      this.db.endAppleSignIn(entry.sent, { outcome, refusedPassword, pausedAt: isPause ? entry.at.at : null });
    }
  }
}

const isOpen = (outcome: Sent['outcome']) => outcome === null || outcome === 'unknown' || outcome === 'taken';
