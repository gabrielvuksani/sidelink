import { describe, expect, it } from 'vitest';
import { compareAppVersions, offeredVersion } from '../src/shared/app-version';
import examples from './app-versions.json';

describe('which app version is newer', () => {
  it.each(examples.order)('%s comes before %s', (older, newer) => {
    expect(compareAppVersions(older, newer)).toBeLessThan(0);
    expect(compareAppVersions(newer, older)).toBeGreaterThan(0);
  });

  it.each(examples.same)('%j and %j are the same', (a, b) => {
    expect(compareAppVersions(a, b)).toBe(0);
    expect(compareAppVersions(b, a)).toBe(0);
  });
});

it.each(examples.offered)('a source offers $what', ({ app, version, downloadURL }) => {
  expect(offeredVersion(app)).toEqual({ version, downloadURL });
});
