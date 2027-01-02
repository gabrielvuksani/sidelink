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

/** Needs a faked Date. */
export function setClock(minutes: number): void {
  setBy += minutes * 60_000;
  vi.setSystemTime(Date.now() + minutes * 60_000);
}
