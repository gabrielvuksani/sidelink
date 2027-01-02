import type { InstallJob } from '../shared/types';

type Task = Pick<InstallJob, 'receiptAppName' | 'status'>;

interface QuitSteps {
  /** What is installed or renewed right now, or waits for its turn or for a code. */
  tasks(): Task[];
  /** Shows the question. True means go on anyway. The signal takes it back. */
  ask(question: { message: string; detail: string; goOn: string }, signal: AbortSignal): Promise<boolean>;
  /** Somebody asked again while the question is open. */
  showQuestion(): void;
  /** Ends the server and the database in order. */
  stop(): Promise<void>;
  /** Lets SideLink start once more after it has ended, and delete everything then. Nobody can take that back. */
  restartToReset(): void;
  quit(): void;
}

/** `nobody` when the computer shuts down before somebody has answered. */
type Answer = 'yes' | 'no' | 'nobody';

/** A computer that shuts down does not wait for somebody who has already left. */
const SHUTDOWN_ANSWER_MS = 30_000;
/** Windows crashes when SideLink ends with the question still open, so that gets time to close. */
const CLOSE_MS = 2_000;

/**
 * The one check before SideLink ends, whoever wants that: a person, an update or the
 * computer. It asks while there are tasks, and then ends everything in order. Nothing in
 * here may keep SideLink open for good, so a step that fails does not hold up the next one.
 * A reset ends SideLink the same way.
 */
export function createQuitCheck(steps: QuitSteps) {
  let asking: Promise<Answer> | null = null;
  let isAnswered = false;
  let isStopping = false;
  let isStopped = false;
  let limit = new AbortController();
  let limitTimer: ReturnType<typeof setTimeout> | undefined;

  async function askNow(isReset: boolean): Promise<Answer> {
    const { signal } = limit;
    try {
      const tasks = steps.tasks();
      if (tasks.length === 0) return 'yes';
      const answer = await Promise.race([
        steps.ask(quitQuestion(tasks, isReset), signal),
        new Promise<boolean>((resolve) => { signal.addEventListener('abort', () => setTimeout(() => resolve(false), CLOSE_MS)); }),
      ]);
      return answer ? 'yes' : signal.aborted ? 'nobody' : 'no';
    } catch (error) {
      console.warn('[desktop] Could not ask before quitting:', error);
      // Whoever wanted this did so for a reason, such as a SideLink that no longer works.
      return 'yes';
    } finally {
      clearTimeout(limitTimer);
    }
  }

  function askOnce(isReset: boolean): Promise<Answer> {
    if (asking) steps.showQuestion();
    asking ??= askNow(isReset).finally(() => { asking = null; });
    return asking;
  }

  /** Whether SideLink may end now. For an update, this has to be asked before its installer starts. */
  async function mayQuit(): Promise<boolean> {
    // Somebody has already said yes.
    return isStopping || await askOnce(false) !== 'no';
  }

  async function leave(): Promise<void> {
    if (!isAnswered && !(await mayQuit())) return;
    await end(false);
  }

  async function end(isReset: boolean): Promise<void> {
    if (isStopping) return;
    isStopping = true;
    await steps.stop().catch((error) => console.warn('[desktop] Could not stop in order:', error));
    isStopped = true;
    if (isReset) steps.restartToReset();
    // Not in the same turn as the quit that was held back. Electron takes both back then, and on a Mac SideLink stays for good.
    setImmediate(steps.quit);
  }

  return {
    mayQuit,
    /** Nothing that fails from here on is worth a word. */
    isLeaving: () => isStopping,
    /** The question was asked already, and what quits SideLink now cannot be stopped any more. */
    skipQuestion(): void { isAnswered = true; },
    /**
     * Somebody wants to delete everything and start again. False when they let SideLink go on, and then nothing
     * is left of it: the next quit is only a quit. Nobody has answered for them when the computer shuts down.
     */
    async reset(): Promise<boolean> {
      // A question that is open already is about something else.
      if (isStopping || asking || await askOnce(true) !== 'yes') return false;
      await end(true);
      return true;
    },
    /** The computer shuts down, so the question does not stay open for long. */
    expectShutdown(): void {
      clearTimeout(limitTimer);
      limitTimer = setTimeout(() => {
        limit.abort();
        limit = new AbortController();
      }, SHUTDOWN_ANSWER_MS);
    },
    /** Holds a quit back until everything has ended, and then quits again. */
    beforeQuit(event: { preventDefault(): void }): void {
      if (isStopped) return;
      event.preventDefault();
      void leave();
    },
  };
}

export function quitQuestion(tasks: Task[], isReset = false): { message: string; detail: string; goOn: string } {
  const isOne = tasks.length === 1;
  const waiting = tasks.filter((task) => task.status === 'waiting_2fa').length;
  return {
    message: `SideLink is not done with ${isOne ? tasks[0].receiptAppName : `${tasks.length} apps`}`,
    detail: `${waiting === 0 ? '' : `${isOne ? 'It waits' : `${waiting} of them wait${waiting === 1 ? 's' : ''}`} for a code from Apple. `}${isReset
      ? `If you reset SideLink now, ${isOne ? 'it stops' : 'they stop'} in the middle, and what SideLink saved is deleted.`
      : `If you quit now, ${isOne ? 'it stops and has' : 'they stop and have'} to start again.`}`,
    goOn: isReset ? 'Reset anyway' : 'Quit anyway',
  };
}
