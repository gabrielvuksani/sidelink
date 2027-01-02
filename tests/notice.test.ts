import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');

it.each([
  ['sidelink-identity', 'unicorn', 'python-bundle/requirements-identity-build.lock'],
  ['sidelink-python', 'pymobiledevice3', 'python-bundle/requirements-build.lock'],
])('names each part of %s that asks for it, with the version that ships', (program, mainPart, lock) => {
  const locked = new Map([...read(lock).matchAll(/^([a-z0-9-]+)==([^\s;]+)/gm)].map(([, name, version]) => [name, version]));
  // Each program has a chapter that starts with its name and ends before the next one.
  const chapter = read('NOTICE').split(/\n\n\n(?=sidelink-|Both programs)/).find((text) => text.startsWith(program))!;
  const named = new Map([...chapter.matchAll(/https:\/\/pypi\.org\/project\/([a-z0-9-]+)\/([^/\s]+)\//g)]
    .map(([, name, version]) => [name, version]));

  expect(named.get(mainPart)).toBeDefined();
  for (const [name, version] of named) expect(`${name} ${version}`).toBe(`${name} ${locked.get(name)}`);
  expect(read('README.md')).toContain(`${mainPart} ${locked.get(mainPart)}`);
});

it('ships the notice and license inside the packaged app', () => {
  const resources = JSON.parse(read('package.json')).build.extraResources.map((entry: { from: string }) => entry.from);
  expect(resources).toEqual(expect.arrayContaining(['LICENSE', 'NOTICE']));
});
