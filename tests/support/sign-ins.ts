import type { Database } from '../../src/server/state/database';

/** As if something had gone to Apple, and this had become of it. Without an outcome nobody knows. */
export function noteSignIn(db: Database, about: string, { kind = 'password', outcome, isPause = false }: { kind?: string; outcome?: string; isPause?: boolean } = {}): number {
  const id = db.addAppleSignIn({ about, kind, unlocked: null });
  if (outcome) db.endAppleSignIn(id, { outcome, refusedPassword: null, pausedAt: isPause ? Date.now() : null });
  return id;
}

/** As if the account had signed in a while ago. */
export function saveSession(db: Database, id: string, session: { cookiesJson: string; sessionId: string; status?: string }): void {
  const account = db.getAppleAccount(id)!;
  db.upsertAppleAccount({ ...account, passwordEncrypted: account.passwordEncrypted ?? '', ...session, status: session.status ?? account.status });
}
