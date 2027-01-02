import base from './vitest.checks.config';
export default { ...base, test: { ...(base as any).test, setupFiles: ['./year-ahead/shift-clock.ts', 'tests/support/time.ts'] } };
