// ─── How often a person can change certificates ─────────────────────
// Replace ends a certificate and makes one. Without one that works, Install and Renew make
// one too. Nobody knows how many of those Apple takes, so an account has as many presses as
// it has sign-ins. What SideLink does by itself has its own count, see `certificateWait`.

import { createHash } from 'node:crypto';
import type { Database } from '../state/database';
import { CertificatePausedError, putBack, saveFirst, wasNeverAsked } from '../utils/errors';
import { appleIdKey } from './code-request';

const HOUR_MS = 60 * 60 * 1000;
const LIMITS = [{ withinMs: HOUR_MS, most: 4 }, { withinMs: 24 * HOUR_MS, most: 6 }];

/** One press of somebody. However much it changes at Apple, it counts once, and not at all when Apple heard nothing of it. */
export class Press {
  private isCounted = false;

  constructor(private db: Database, private accountId: string) {}

  /** Around every change at Apple. Throws when the account has no press left, or when this one cannot be saved. */
  async count<T>(change: () => Promise<T>): Promise<T> {
    if (this.isCounted) return change();
    const id = this.save();
    this.isCounted = true;
    try {
      return await change();
    } catch (error) {
      if (wasNeverAsked(error)) {
        this.isCounted = false;
        putBack(() => this.db.deleteCertificatePress(id));
      }
      throw error;
    }
  }

  /** Looks and saves in one step, so two presses never share the last place. */
  private save(): number {
    const account = keyOf(this.db.getAppleAccount(this.accountId)?.appleId ?? this.accountId);
    const times = this.db.listCertificatePresses(account);
    const untilMs = Math.max(...LIMITS.map(({ withinMs, most }) => {
      const recent = times.filter(at => at > Date.now() - withinMs);
      return recent.length < most ? 0 : recent[recent.length - most] + withinMs;
    }));
    if (untilMs > 0) throw new CertificatePausedError(untilMs);
    return saveFirst(() => this.db.addCertificatePress(account));
  }
}

/** The address itself is not kept: people remove accounts, and the count has to stay. */
function keyOf(appleId: string): string {
  return createHash('sha256').update(`apple account ${appleIdKey(appleId)}`).digest('hex');
}
