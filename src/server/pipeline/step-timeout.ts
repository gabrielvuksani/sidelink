import type { PipelineStepName } from '../../shared/types';
import { PipelineError } from '../utils/errors';

/**
 * Wall-clock budget for each pipeline step. Authentication and provisioning
 * include the interactive 2FA wait; validate unpacks and signs the whole app once to try it; install allows
 * for iOS in-place upgrade work and slower Wi-Fi devices.
 */
const STEP_TIMEOUT_MS: Record<PipelineStepName, number> = {
  validate: 6 * 60_000,
  authenticate: 15 * 60_000,
  provision: 15 * 60_000,
  sign: 3 * 60_000,
  install: 6 * 60_000,
  register: 30_000,
};

/**
 * Report an expired budget, but do not reject until the underlying operation
 * settles. Most pipeline dependencies are not cooperatively abortable, so an
 * early rejection would release device ownership while an external side effect
 * could still be running. The eventual result remains authoritative: a slow
 * successful side effect must not be recorded as a failure.
 */
export function withStepTimeout<T>(
  stepName: PipelineStepName,
  fn: () => Promise<T>,
): Promise<T> {
  const budget = STEP_TIMEOUT_MS[stepName];
  return new Promise<T>((resolve, reject) => {
    let timeoutError: PipelineError | null = null;
    const timer = setTimeout(() => {
      timeoutError = new PipelineError(
        'STEP_TIMEOUT',
        `Step "${stepName}" timed out after ${Math.round(budget / 1000)}s ` +
        '— likely stuck on an Apple portal call, keychain prompt, or device response.',
      );
      console.warn(`[WARN] [JOB_STEP] ${timeoutError.message} Waiting for the active operation to stop safely.`);
    }, budget);
    timer.unref();
    fn().then(
      (value) => {
        clearTimeout(timer);
        if (timeoutError) {
          console.warn(`[WARN] [JOB_STEP] Step "${stepName}" eventually completed after exceeding its budget.`);
        }
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        if (timeoutError) {
          console.warn(`[WARN] [JOB_STEP] Step "${stepName}" eventually failed after exceeding its budget.`);
        }
        reject(error);
      },
    );
  });
}
