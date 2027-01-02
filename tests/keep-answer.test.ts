import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { keepAnswer, markOf } from '../src/server/utils/keep-answer';

let file: string;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-keep-')), 'program');
  fs.writeFileSync(file, 'one');
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
});

it('asks once, however often and at the same time it is needed, until the file changes', async () => {
  const ask = vi.fn(async () => ({ ready: true }));
  const answer = keepAnswer(ask, () => markOf(file), ({ ready }) => ready);
  await Promise.all([answer(), answer()]);
  vi.setSystemTime(Date.now() + 24 * 3_600_000);
  await answer();
  expect(ask).toHaveBeenCalledTimes(1);

  fs.writeFileSync(file, 'another one');
  await answer();
  fs.rmSync(file);
  await answer();
  await answer();
  expect(ask).toHaveBeenCalledTimes(3);
});

it.each([
  ['a bad answer', async () => ({ ready: false })],
  ['no answer', async () => { throw new Error('timed out'); }],
])('tries again a minute after %s', async (_what, work) => {
  const ask = vi.fn(work);
  const answer = keepAnswer<{ ready: boolean }>(ask, () => markOf(file), ({ ready }) => ready);
  await answer().catch(() => {});
  vi.setSystemTime(Date.now() + 45_000);
  await answer().catch(() => {});
  expect(ask).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 16_000);
  await answer().catch(() => {});
  expect(ask).toHaveBeenCalledTimes(2);
});
