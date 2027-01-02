// What the pages know of the things they ask for: it is on its way, it did not come, or it is here.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/client/src/lib/api';
import { addLogLine, jobLog, keepJobLogs, logLines } from '../src/client/src/lib/lists';
import { Load, both, countText } from '../src/client/src/lib/loads';
import { endLogin } from '../src/client/src/lib/login';
import type { JobLogEntry, LogEntry } from '../src/shared/types';

/** Requests that are answered by hand, in any order. */
function byHand<T>(join?: (answer: T, before: T | undefined) => T) {
  const open: { answer: (value: T) => void; fail: (why: string) => void }[] = [];
  const load = new Load<T>('Your devices', () => new Promise((answer, fail) => { open.push({ answer, fail: (why) => fail(new Error(why)) }); }), { join });
  return { load, open };
}

describe('something that was asked for', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('is counted only when it is here', async () => {
    const { load, open } = byHand<string[]>();
    const count = () => countText(load.get(), (all) => all.length);
    expect(count()).toBe('…');
    const reading = load.read();
    open[0].fail('busy');
    await reading;
    expect(count()).toBe('Not known');
    load.arrived(['a', 'b']);
    expect(count()).toBe('2');
  });

  it('goes by the newest answer, in whatever order they come', async () => {
    const { load, open } = byHand<string>();
    const reading = [load.read(), load.read()];
    open[1].answer('new');
    open[0].answer('old');
    await Promise.all(reading);
    expect(load.get()).toMatchObject({ value: 'new', problem: null });
  });

  it('does not take a failure seriously that a later request makes up for', async () => {
    const { load, open } = byHand<string>();
    const reading = [load.read(), load.read()];
    open[0].fail('busy');
    await reading[0];
    expect(load.get().state).toBe('loading');
    open[1].answer('new');
    await reading[1];
    expect(load.get()).toMatchObject({ value: 'new', problem: null });
  });

  it('leaves out an answer that is older than what SideLink sent by itself', async () => {
    const { load, open } = byHand<string>();
    const reading = load.read();
    load.arrived('sent by itself');
    open[0].answer('asked before that');
    await reading;
    expect(load.get()).toMatchObject({ value: 'sent by itself' });
  });

  it('is gone after signing out, also when the answer is still on its way', async () => {
    const { load, open } = byHand<string>();
    load.arrived('mine');
    const reading = load.read();
    load.forget();
    open[0].answer('mine too');
    await reading;
    expect(load.get()).toEqual({ state: 'loading' });
  });

  it('stays for a while after a page is left, without what went wrong there', async () => {
    const { load, open } = byHand<string>();
    load.arrived('kept');
    const leave = load.subscribe(() => {});
    const reading = load.read();
    open[0].fail('busy');
    await reading;
    expect(load.get()).toMatchObject({ value: 'kept', problem: 'busy' });
    leave();
    expect(load.get()).toMatchObject({ value: 'kept', problem: null });
    vi.advanceTimersByTime(6 * 60_000);
    expect(load.get()).toEqual({ state: 'loading' });
  });

  it('can be changed here without becoming new', async () => {
    const { load, open } = byHand<string>();
    load.change(() => 'never');
    expect(load.get()).toEqual({ state: 'loading' });
    load.arrived('a');
    const reading = load.read();
    open[0].fail('busy');
    await reading;
    load.change((value) => value + 'b');
    expect(load.get()).toMatchObject({ value: 'ab', problem: 'busy' });
  });

  it('keeps a change that is made while an answer is on its way', async () => {
    const { load, open } = byHand<string>();
    load.arrived('a');
    load.change((value) => value + '1');
    const first = load.read();
    load.change((value) => value + '2');
    const second = load.read();
    load.change((value) => value + '3');
    open[0].answer('b');
    await first;
    expect(load.get()).toMatchObject({ value: 'b23' });
    // This one was asked for after the second change, so it knows of that one.
    open[1].answer('c');
    await second;
    expect(load.get()).toMatchObject({ value: 'c3' });
    const third = load.read();
    open[2].answer('d');
    await third;
    expect(load.get()).toMatchObject({ value: 'd' });
  });

  it('is known together with another one only when both are', () => {
    const here = { state: 'loaded', value: 1, at: 5, problem: null } as const;
    expect(both(here, { state: 'loading' })).toEqual({ state: 'loading' });
    expect(both({ state: 'loading' }, { state: 'failed', problem: 'busy' })).toEqual({ state: 'failed', problem: 'busy' });
    expect(both(here, { ...here, value: 2, at: 3, problem: 'busy' })).toEqual({ state: 'loaded', value: [1, 2], at: 3, problem: 'busy' });
  });
});

describe('the lines in Logs', () => {
  const line = (id: string, level: LogEntry['level'] = 'info'): LogEntry => ({ id, level, code: '', message: id, meta: null, at: '2026-01-01T00:00:00.000Z' });
  const ids = (level: keyof typeof logLines) => { const now = logLines[level].get(); return now.state === 'loaded' ? now.value.map(({ id }) => id) : now.state; };
  let answer: (lines: LogEntry[]) => void;
  beforeEach(() => {
    endLogin();
    vi.spyOn(api, 'listLogs').mockImplementation(() => new Promise((done) => { answer = (data) => done({ ok: true, data }); }));
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('stand in the order they came, with a line that came during the read, once', async () => {
    const reading = logLines[''].read();
    addLogLine(line('3'));
    addLogLine(line('4', 'error'));
    answer([line('3'), line('2'), line('1')]);
    await reading;
    expect(ids('')).toEqual(['1', '2', '3', '4']);
    addLogLine(line('5'));
    expect(ids('')).toEqual(['1', '2', '3', '4', '5']);
    // Nobody asked for the errors yet, and one line is not all of them.
    expect(ids('error')).toBe('loading');
  });

  it('are gone when the log was cleared in another window', async () => {
    logLines[''].arrived([line('1')]);
    const reading = logLines[''].read();
    answer([]);
    await reading;
    expect(ids('')).toEqual([]);
  });
});

describe('the log of a task', () => {
  const line = (jobId: string, sequence: number): JobLogEntry => ({ id: `${jobId}-${sequence}`, jobId, sequence, level: 'info', step: null, message: `line ${sequence}`, at: '2026-01-01T00:00:00.000Z', meta: null });
  const seen = (jobId: string) => { const now = jobLog(jobId).load.get(); return now.state === 'loaded' ? { lines: now.value.map((entry) => entry.sequence), problem: now.problem } : now.state; };
  let logs: Record<string, JobLogEntry[] | Error>;
  beforeEach(() => {
    keepJobLogs(new Set());
    logs = {};
    vi.spyOn(api, 'getJobLogs').mockImplementation(async (jobId) => { const log = logs[jobId]; if (log instanceof Error) throw log; return { ok: true, data: log }; });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('puts the lines that came meanwhile after the ones that were read, each once', async () => {
    logs.a = [line('a', 1), line('a', 2)];
    const reading = jobLog('a').read();
    jobLog('a').add(line('a', 3));
    jobLog('a').add(line('a', 2));
    expect(seen('a')).toBe('loading');
    await reading;
    expect(seen('a')).toEqual({ lines: [1, 2, 3], problem: null });
    jobLog('a').add(line('a', 4));
    expect(seen('a')).toEqual({ lines: [1, 2, 3, 4], problem: null });
  });

  it('shows the lines it has and says that the rest is missing when it cannot be read', async () => {
    logs.a = new Error('busy');
    await jobLog('a').read();
    expect(seen('a')).toBe('failed');
    jobLog('a').add(line('a', 7));
    expect(seen('a')).toEqual({ lines: [7], problem: 'busy' });
    logs.a = [line('a', 6), line('a', 7)];
    await jobLog('a').ensure();
    expect(seen('a')).toEqual({ lines: [6, 7], problem: null });
  });

  it('never mixes two tasks, and asks again only when something is missing', async () => {
    logs.a = [line('a', 1)];
    logs.b = [line('b', 9)];
    await Promise.all([jobLog('a').read(), jobLog('b').read()]);
    expect([seen('a'), seen('b')]).toEqual([{ lines: [1], problem: null }, { lines: [9], problem: null }]);
    await jobLog('a').ensure();
    expect(api.getJobLogs).toHaveBeenCalledTimes(2);
  });

  it('lets go of tasks that left the list, but not of one that is open', async () => {
    logs.a = logs.b = [];
    await Promise.all([jobLog('a').read(), jobLog('b').read()]);
    const close = jobLog('b').load.subscribe(() => {});
    keepJobLogs(new Set());
    expect([seen('a'), seen('b')]).toEqual(['loading', { lines: [], problem: null }]);
    close();
  });
});
