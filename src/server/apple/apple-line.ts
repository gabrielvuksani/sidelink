// ─── One line for each account and team ─────────────────────────────
// Two jobs that look at Apple at the same moment both find nothing there, and both make it.
// And a list that was asked for before a change says nothing about it. So whatever belongs
// together, the look and what follows from it, has its turn alone.
//
// What a job has got is in use until the job ends. Replace, Delete and making room for a
// new certificate ask here first and leave it alone. They have to ask during their turn,
// because that is also when a job takes its certificate.

/** One line for each key. Signing in has one of its own for each address. */
export class Line {
  private last = new Map<string, Promise<unknown>>();

  /** Waits for its turn. Never call it from inside another turn with the same key. */
  take<T>(key: string, ask: () => Promise<T>): Promise<T> {
    const turn = (this.last.get(key) ?? Promise.resolve()).then(ask, ask);
    this.last.set(key, turn);
    const leave = () => { if (this.last.get(key) === turn) this.last.delete(key); };
    turn.then(leave, leave);
    return turn;
  }
}

const teams = new Line();
export const inLine = <T>(accountId: string, teamId: string, ask: () => Promise<T>): Promise<T> => teams.take(`${accountId}::${teamId}`, ask);

/** What one job in progress uses at Apple. */
export interface AppleUse {
  readonly accountId: string;
  readonly appName: string;
  certificateId: string | null;
  readonly bundleIds: Set<string>;
  /** Apple has heard a question about certificates in this job. However many it takes, it is one try, also with a new sign-in in between. */
  isTryCounted: boolean;
}

const uses = new Map<string, AppleUse>();

export function beginUse(jobId: string, accountId: string, appName: string): AppleUse {
  const use: AppleUse = { accountId, appName, certificateId: null, bundleIds: new Set(), isTryCounted: false };
  uses.set(jobId, use);
  return use;
}

export function endUse(jobId: string): void {
  uses.delete(jobId);
}

/** The app that is being signed with this certificate or installed right now, by another job than this one. */
export function appSignedWith(certificateId: string, own?: AppleUse): string | null {
  return [...uses.values()].find(use => use !== own && use.certificateId === certificateId)?.appName ?? null;
}

/** The app that is being installed with this App ID right now. */
export function appInstalledAs({ accountId, bundleId }: { accountId: string; bundleId: string }): string | null {
  return [...uses.values()].find(use => use.accountId === accountId && use.bundleIds.has(bundleId))?.appName ?? null;
}
