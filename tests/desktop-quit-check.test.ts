import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQuitCheck, quitQuestion } from '../src/desktop/quit-check';

const task = (status: 'running' | 'queued' | 'waiting_2fa' = 'running', receiptAppName = 'Notes') => ({ receiptAppName, status });
const setUp = (change: object = {}) => {
  let answer!: (isQuitting: boolean) => void;
  const steps = {
    tasks: vi.fn(() => [task()]), ask: vi.fn((_question: unknown, _signal: AbortSignal) => new Promise<boolean>((resolve) => { answer = resolve; })),
    showQuestion: vi.fn(), stop: vi.fn(async () => {}), restartToReset: vi.fn(), quit: vi.fn(), ...change,
  };
  const check = createQuitCheck(steps);
  const quit = () => {
    const event = { preventDefault: vi.fn() };
    check.beforeQuit(event);
    return event.preventDefault.mock.calls.length > 0;
  };
  return { steps, check, quit, answer: (isQuitting: boolean) => answer(isQuitting) };
};
const soon = () => vi.advanceTimersByTimeAsync(0);
/** The stand-in clock puts what is meant for the next turn a millisecond later. */
const nextTurn = () => vi.advanceTimersByTimeAsync(1);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('SideLink always ends', () => {
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

  it.each([
    ['nobody can say what runs', { tasks: () => { throw new Error('the database is closed'); } }],
    ['the question cannot be shown', { ask: async () => { throw new Error('no window'); } }],
    ['the server cannot be stopped', { tasks: () => [], stop: async () => { throw new Error('stuck'); } }],
  ])('when %s', async (_name, change) => {
    const { steps, quit } = setUp(change);
    expect(quit()).toBe(true);
    await soon();
    expect(steps.quit).toHaveBeenCalledTimes(1);
    // Now nothing holds it back any more.
    expect(quit()).toBe(false);
  });

  it('when the computer shuts down and nobody answers', async () => {
    const { steps, check, quit, answer } = setUp();
    check.expectShutdown();
    expect(quit()).toBe(true);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(steps.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(steps.ask.mock.calls[0][1].aborted).toBe(true);
    // The question closes first. It says "keep running", because nobody chose anything.
    expect(steps.quit).not.toHaveBeenCalled();
    answer(false);
    await soon();
    expect(steps.quit).toHaveBeenCalledTimes(1);
  });

  it('when the question does not even close', async () => {
    const { steps, check, quit } = setUp();
    check.expectShutdown();
    quit();
    await vi.advanceTimersByTimeAsync(32_000);
    await nextTurn();
    expect(steps.quit).toHaveBeenCalledTimes(1);
  });

  it('when the question was open before that', async () => {
    const { steps, check, quit } = setUp();
    quit();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(steps.stop).not.toHaveBeenCalled();
    check.expectShutdown();
    quit();
    await vi.advanceTimersByTimeAsync(32_000);
    expect(steps.ask).toHaveBeenCalledTimes(1);
    await nextTurn();
    expect(steps.quit).toHaveBeenCalledTimes(1);
  });
});

it('a shutdown that somebody called off limits no later question', async () => {
  const { steps, check, quit, answer } = setUp();
  check.expectShutdown();
  await vi.advanceTimersByTimeAsync(40_000);
  quit();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(steps.stop).not.toHaveBeenCalled();
  answer(false);
  await soon();
  check.expectShutdown();
  quit();
  await soon();
  answer(false);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(steps.stop).not.toHaveBeenCalled();
});

it('asks nothing more once it stops, however often somebody quits', async () => {
  let end = () => {};
  const { steps, check, quit, answer } = setUp({ stop: vi.fn(() => new Promise<void>((resolve) => { end = resolve; })) });
  quit();
  answer(true);
  await soon();
  expect(steps.stop).toHaveBeenCalledTimes(1);
  expect(quit()).toBe(true);
  await expect(check.mayQuit()).resolves.toBe(true);
  end();
  await soon();
  expect(steps.ask).toHaveBeenCalledTimes(1);
  expect(steps.stop).toHaveBeenCalledTimes(1);
  expect(steps.quit).toHaveBeenCalledTimes(1);
});

it('asks one question for an update and a quit, and stops once', async () => {
  const { steps, check, quit, answer } = setUp();
  const update = check.mayQuit();
  quit();
  quit();
  expect(steps.showQuestion).toHaveBeenCalledTimes(2);
  answer(true);
  await expect(update).resolves.toBe(true);
  await soon();
  for (const step of [steps.ask, steps.stop, steps.quit]) expect(step).toHaveBeenCalledTimes(1);
});

it.each([
  [[task()], 'SideLink is not done with Notes', 'If you quit now, it stops and has to start again.'],
  [[task('waiting_2fa')], 'SideLink is not done with Notes', 'It waits for a code from Apple. If you quit now, it stops and has to start again.'],
  [[task(), task('queued', 'Trail')], 'SideLink is not done with 2 apps', 'If you quit now, they stop and have to start again.'],
  [[task(), task('waiting_2fa', 'Trail')], 'SideLink is not done with 2 apps', '1 of them waits for a code from Apple. If you quit now, they stop and have to start again.'],
  [[task('waiting_2fa'), task('waiting_2fa', 'Trail')], 'SideLink is not done with 2 apps', '2 of them wait for a code from Apple. If you quit now, they stop and have to start again.'],
])('says what is not done (%#)', (tasks, message, detail) => {
  expect(quitQuestion(tasks)).toEqual({ message, detail, goOn: 'Quit anyway' });
});

describe('a reset', () => {
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  const order = (steps: ReturnType<typeof setUp>['steps']) => [steps.stop, steps.restartToReset, steps.quit].map((step) => step.mock.invocationCallOrder[0]);

  it('ends everything in order first, and only then asks to be started again', async () => {
    const { steps, check } = setUp({ tasks: () => [] });
    const reset = check.reset();
    await nextTurn();
    await expect(reset).resolves.toBe(true);
    expect(steps.ask).not.toHaveBeenCalled();
    expect(order(steps)).toEqual([...order(steps)].sort((one, other) => one - other));
    expect([steps.stop, steps.restartToReset, steps.quit].map((step) => step.mock.calls.length)).toEqual([1, 1, 1]);
  });

  it('is forgotten when somebody lets the task go on: the next quit is only a quit', async () => {
    const { steps, check, quit, answer } = setUp();
    const reset = check.reset();
    await soon();
    expect(steps.ask.mock.calls[0][0]).toEqual({ message: 'SideLink is not done with Notes', detail: 'If you reset SideLink now, it stops in the middle, and what SideLink saved is deleted.', goOn: 'Reset anyway' });
    answer(false);
    await expect(reset).resolves.toBe(false);
    expect([check.isLeaving(), steps.stop.mock.calls.length]).toEqual([false, 0]);

    quit();
    await soon();
    expect(steps.ask.mock.calls[1][0]).toMatchObject({ goOn: 'Quit anyway' });
    answer(true);
    await nextTurn();
    expect(steps.quit).toHaveBeenCalledTimes(1);
    expect(steps.restartToReset).not.toHaveBeenCalled();
  });

  it('does not happen when the computer shuts down before somebody has answered', async () => {
    const { steps, check, quit } = setUp();
    const reset = check.reset();
    await soon();
    check.expectShutdown();
    quit();
    await vi.advanceTimersByTimeAsync(33_000);
    await expect(reset).resolves.toBe(false);
    expect(steps.quit).toHaveBeenCalledTimes(1);
    expect(steps.restartToReset).not.toHaveBeenCalled();
  });

  it('happens when somebody quits while its question is open and then says yes', async () => {
    const { steps, check, quit, answer } = setUp();
    const reset = check.reset();
    await soon();
    quit();
    answer(true);
    await nextTurn();
    await expect(reset).resolves.toBe(true);
    expect([steps.ask, steps.stop, steps.restartToReset, steps.quit].map((step) => step.mock.calls.length)).toEqual([1, 1, 1, 1]);
  });

  it('happens also when somebody quits while SideLink is ending for it', async () => {
    let isDown!: () => void;
    const { steps, check, quit } = setUp({ tasks: () => [], stop: vi.fn(() => new Promise<void>((resolve) => { isDown = resolve; })) });
    const reset = check.reset();
    await soon();
    quit();
    await nextTurn();
    expect([steps.restartToReset, steps.quit].map((step) => step.mock.calls.length)).toEqual([0, 0]);
    isDown();
    await nextTurn();
    await expect(reset).resolves.toBe(true);
    expect([steps.stop, steps.restartToReset, steps.quit].map((step) => step.mock.calls.length)).toEqual([1, 1, 1]);
  });

  it.each([
    ['nobody can say what runs', { tasks: () => { throw new Error('the database is closed'); } }],
    ['the server cannot be stopped', { tasks: () => [], stop: vi.fn(async () => { throw new Error('stuck'); }) }],
  ])('works also when %s, because that is what it is for', async (_name, change) => {
    const { steps, check } = setUp(change);
    const reset = check.reset();
    await nextTurn();
    await expect(reset).resolves.toBe(true);
    expect([steps.restartToReset.mock.calls.length, steps.quit.mock.calls.length]).toEqual([1, 1]);
  });
});
