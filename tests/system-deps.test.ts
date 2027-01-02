import { createRequire } from 'node:module';
import path from 'node:path';
import { expect, it } from 'vitest';

const require = createRequire(path.join(process.cwd(), 'tests', 'system-deps.test.ts'));
const { isSupportedPython } = require('../scripts/system-deps-preflight.cjs') as { isSupportedPython: (minor: number | null) => boolean };

it('takes only the Python versions the locked packages install on', () => {
  expect([null, 9, 10, 11, 12, 13, 14, 15].filter(isSupportedPython)).toEqual([11, 12, 13, 14]);
});
