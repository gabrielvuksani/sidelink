// The release script, in a made-up repository with a made-up origin next to it. Nothing here leaves the folder.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let root: string;
let repo: string;
const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'A', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'A', GIT_COMMITTER_EMAIL: 'a@example.com' };
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const write = (file: string, text: string) => fs.writeFileSync(path.join(repo, file), text);
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const versions = () => {
  const lock = JSON.parse(fs.readFileSync(path.join(repo, 'package-lock.json'), 'utf8'));
  return [JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version, lock.version, lock.packages[''].version];
};
const release = (...args: string[]) => {
  const ended = spawnSync('bash', ['scripts/release.sh', ...args], { cwd: repo, env, encoding: 'utf8' });
  return { code: ended.status, said: ended.stdout + ended.stderr };
};
const state = () => [git('rev-parse', 'HEAD'), git('tag', '-l'), git('status', '--porcelain'), ...versions()];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-release-'));
  repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  fs.copyFileSync(path.resolve(__dirname, '../scripts/release.sh'), path.join(repo, 'scripts/release.sh'));
  write('package.json', json({ name: 'x', version: '1.0.0' }));
  write('package-lock.json', json({ name: 'x', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'x', version: '1.0.0' }, 'node_modules/y': { version: '4.0.0' } } }));
  write('CHANGELOG.md', '## [1.1.0]\n\n## [1.0.0]\n');
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'first');
  execFileSync('git', ['init', '-q', '--bare', path.join(root, 'origin.git')], { env });
  git('remote', 'add', 'origin', path.join(root, 'origin.git'));
  git('push', '-q', 'origin', 'main');
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

// It is a bash script, and releases are made on a Mac.
describe.skipIf(process.platform === 'win32')('a release', { timeout: 30_000 }, () => {
  it('raises every version number, commits once and names only main and its own tag', () => {
    git('tag', 'v0.9.0');
    git('tag', 'v0.9.1-mine');
    const before = Number(git('rev-list', '--count', 'HEAD'));
    const { code, said } = release('v1.1.0');
    expect([code, said]).toEqual([0, expect.stringMatching(/To push: {2}git push origin main refs\/tags\/v1\.1\.0\n/)]);
    expect(said).not.toMatch(/--tags|v0\.9/);
    expect(versions()).toEqual(['1.1.0', '1.1.0', '1.1.0']);
    expect(Number(git('rev-list', '--count', 'HEAD'))).toBe(before + 1);
    expect(git('show', '--name-only', '--format=%s', 'HEAD').split('\n').filter(Boolean)).toEqual(['v1.1.0', 'package-lock.json', 'package.json']);
    expect(git('rev-parse', 'v1.1.0^{commit}')).toBe(git('rev-parse', 'HEAD'));
    expect(git('status', '--porcelain')).toBe('');
  });

  it('tags the commit that is there when it has the version already', () => {
    const head = git('rev-parse', 'HEAD');
    expect(release('v1.0.0').code).toBe(0);
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(git('rev-parse', 'v1.0.0^{commit}')).toBe(head);
  });

  it('raises the lock file when only that one is behind', () => {
    write('package.json', json({ name: 'x', version: '1.1.0' }));
    git('commit', '-q', '-am', 'half');
    git('push', '-q', 'origin', 'main');
    expect(release('v1.1.0').code).toBe(0);
    expect(versions()).toEqual(['1.1.0', '1.1.0', '1.1.0']);
  });

  it.each([
    ['the tag is here already', () => { git('tag', 'v1.1.0'); }, 'v1.1.0', 'already exists locally'],
    ['the tag was published', () => { git('tag', 'v1.1.0'); git('push', '-q', 'origin', 'v1.1.0'); git('tag', '-d', 'v1.1.0'); }, 'v1.1.0', 'already exists'],
    ['a newer one exists', () => { git('tag', 'v2.0.0'); }, 'v1.1.0', 'older than latest tag'],
    ['the change notes do not know it', () => {}, 'v1.2.0', 'CHANGELOG.md has no entry'],
    ['something is not committed', () => { write('CHANGELOG.md', '## [1.1.0] changed\n'); }, 'v1.1.0', 'uncommitted changes'],
    ['main has gone on', () => { git('commit', '-q', '--allow-empty', '-m', 'more'); }, 'v1.1.0', 'not aligned with origin/main'],
  ])('stops in a dry run just as in a real one when %s', (_, prepare, tag, why) => {
    prepare();
    const before = state();
    for (const mode of [['--dry-run'], []]) {
      const { code, said } = release(tag, ...mode);
      expect([mode, code, said]).toEqual([mode, 1, expect.stringContaining(why)]);
    }
    expect(state().filter((_entry, index) => index !== 1)).toEqual(before.filter((_entry, index) => index !== 1));
  });

  it('changes nothing in a dry run, and says what it would do', () => {
    const before = state();
    const { code, said } = release('v1.1.0', '--dry-run');
    expect([code, state()]).toEqual([0, before]);
    expect(said).toContain('Would run: git add package.json package-lock.json');
    expect(release('v1.0.0', '--dry-run').said).not.toContain('git commit');
  });
});
