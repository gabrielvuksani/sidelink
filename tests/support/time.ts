// Loaded before every test file. A test that sets the time means that so much time has passed, so the
// computer has been on for that long as well. Only `setClock` is somebody who sets the clock.
import os from 'node:os';
import { vi } from 'vitest';

let setBy = 0;
os.uptime = () => (Date.now() - setBy) / 1000;

const turnOfTheLoop = globalThis.setImmediate;

/**
 * For after each test, in a file whose tests never wait for anything real. Vitest sends a message for each
 * of them, and fails the run when one has no answer for a minute. Windows lets in one answer with each turn
 * of the loop, so with a single turn they pile up, and the run fails although every test has passed.
 */
export async function letAnswersIn(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await new Promise<void>(resolve => { turnOfTheLoop(resolve); });
}

/** As if everything that was noted about signing in had happened so much earlier. */
export function signInsWereEarlier(db: { prepare(sql: string): { run(...values: unknown[]): unknown } }, minutes: number): void {
  db.prepare('UPDATE apple_sign_ins SET sent_at = move_time(sent_at, ?), paused_at = move_time(paused_at, ?)').run(-minutes * 60_000, -minutes * 60_000);
}

/** Needs a faked Date. */
export function setClock(minutes: number): void {
  setBy += minutes * 60_000;
  vi.setSystemTime(Date.now() + minutes * 60_000);
}
