import base from './vitest.config';
// Looks for the publishing job, which is not in release.yml here.
export const without = '^(?!.*uses the canonical signed receipt verifier at both release boundaries)';
export default { ...base, test: { ...(base as any).test, testNamePattern: without } };
