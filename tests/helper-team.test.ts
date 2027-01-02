// Which Apple team the iPhone app is built with. Xcode is made up, and nothing of this Mac is asked.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const command = vi.hoisted(() => ({ runCommandStrict: vi.fn() }));
vi.mock('../src/server/utils/command', async (original) => ({ ...await original<object>(), commandExists: async () => true, runCommandStrict: command.runCommandStrict }));

import { buildHelperIpa } from '../src/server/services/helper-build-service';
import { seedHelperSources, writeTestIpa } from './support/phone-app.js';
import { startTestServer, type TestServer } from './support/test-server';

const SIGNED_IN = 'AAAAAAAAAA';
const OTHER = 'BBBBBBBBBB';
const TYPED = 'AB12CD34EF';
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
let sidelink: TestServer;
/** The teams Xcode was asked to build with. */
let tried: string[];
/** Those it cannot use. */
let refused: string[];
const at = (...names: string[]) => path.join(sidelink.root, ...names);

beforeAll(async () => {
  sidelink = await startTestServer();
  await seedHelperSources(sidelink.root);
  fs.rmSync(at('scripts'), { recursive: true });
  fs.symlinkSync(path.resolve('scripts'), at('scripts'), 'junction');
  fs.cpSync(at('ios-helper', 'SidelinkHelper'), at('project'), { recursive: true });
  fs.mkdirSync(at('project', 'SidelinkHelper.xcodeproj'));
  fs.writeFileSync(at('project', 'ExportOptions.plist'), 'my own');
  vi.stubEnv('SIDELINK_HELPER_PROJECT_DIR', at('project'));
  vi.stubEnv('SIDELINK_HELPER_IPA_PATH', '');
  vi.stubEnv('SIDELINK_TEAM_ID', '');
  vi.spyOn(process, 'cwd').mockReturnValue(sidelink.root);
  vi.spyOn(sidelink.ctx.ipas, 'processUpload').mockResolvedValue({ bundleName: 'SideLink' } as never);
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
  for (const teamId of [SIGNED_IN, OTHER]) {
    sidelink.ctx.db.upsertAppleAccount({ appleId: `${teamId}@example.com`, teamId, teamName: teamId, accountType: 'free', passwordEncrypted: 'x', cookiesJson: 'x', status: 'active' });
  }
});
afterAll(() => {
  Object.defineProperty(process, 'platform', platform);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  sidelink.close();
});
beforeEach(() => {
  tried = [];
  refused = [];
  fs.rmSync(at('tmp'), { recursive: true, force: true });
  command.runCommandStrict.mockReset().mockImplementation(async (program: string, { args, env }: { args: string[]; env?: Record<string, string> }) => {
    if (program !== 'xcodebuild') return { stdout: '', stderr: '' };
    if (args.at(-1) === 'archive') {
      const team = env!.SIDELINK_TEAM_ID;
      tried.push(team);
      if (refused.includes(team)) throw new Error(`xcodebuild failed (65): SidelinkHelper.xcodeproj: error: No Account for Team "${team}". Add a new account in Accounts settings. (in target 'SidelinkHelper' from project 'SidelinkHelper')`);
    } else writeTestIpa(path.join(args[args.indexOf('-exportPath') + 1], 'SidelinkHelper.ipa'), 'com.sidelink.ioshelper', 'an app');
    return { stdout: '', stderr: '' };
  });
});

const build = (body: object) => sidelink.request.post('/api/system/helper/ensure').set(sidelink.page).send(body);

it.each(['SHORT', 'AB12CD34EFG', 'AB12-CD34E', 12, { team: TYPED }])('something typed that is no team ID is refused, and nothing is built: %j', async (teamId) => {
  const answer = await build({ teamId });
  expect([answer.status, answer.body]).toEqual([400, { ok: false, error: 'A team ID has 10 letters and numbers. Check the one you typed.' }]);
  expect(tried).toEqual([]);
});

it.each([TYPED, ' ab12cd34ef '])('the team somebody typed is used: "%s"', async (teamId) => {
  expect((await build({ teamId })).body.data).toMatchObject({ built: true, teamId: TYPED, teamIdSource: 'request' });
  expect(tried).toEqual([TYPED]);
});

it('when Xcode cannot use the team somebody typed, no other is tried and they hear what Xcode says', async () => {
  refused = [TYPED];
  const answer = await build({ teamId: TYPED });
  expect([answer.status, answer.body.error]).toEqual([422, `Xcode could not build the iPhone app with the team ${TYPED}. It says: No Account for Team "${TYPED}". Add a new account in Accounts settings.`]);
  expect(tried).toEqual([TYPED]);
});

it.each([{}, { teamId: '' }, { teamId: '  ' }, { teamId: null }])('with nothing typed SideLink chooses, and tries the next one: %j', async (body) => {
  const first = sidelink.ctx.appleAccounts.list()[0].teamId;
  const second = first === SIGNED_IN ? OTHER : SIGNED_IN;
  refused = [first];
  expect((await build(body)).body.data).toMatchObject({ built: true, teamId: second });
  expect(tried).toEqual([first, second]);
});

it('leaves the finished app with its receipt, and what else is in the folder', async () => {
  fs.mkdirSync(at('tmp/helper/export'), { recursive: true });
  fs.writeFileSync(at('tmp/helper/export/notes.txt'), 'mine');
  expect((await build({ teamId: TYPED })).body.data).toMatchObject({ built: true, helperIpaPath: at('tmp/helper/SidelinkHelper.ipa') });
  expect(fs.readdirSync(at('tmp/helper')).sort()).toEqual(['SidelinkHelper.ipa', 'SidelinkHelper.provenance.json', 'export']);
  expect(fs.readFileSync(at('tmp/helper/export/notes.txt'), 'utf8')).toBe('mine');
});

it('only reads the file SIDELINK_HELPER_IPA_PATH names, whether the build works or not', async () => {
  const mine = at('mine', 'My App.ipa');
  fs.mkdirSync(at('mine'), { recursive: true });
  fs.writeFileSync(mine, 'mine');
  vi.stubEnv('SIDELINK_HELPER_IPA_PATH', mine);
  try {
    expect(await buildHelperIpa(TYPED)).toBe(TYPED);
    const finished = fs.readFileSync(at('tmp/helper/SidelinkHelper.ipa'));
    refused = [OTHER];
    await expect(buildHelperIpa(OTHER)).rejects.toThrow('could not build the iPhone app');
    expect(fs.readFileSync(at('tmp/helper/SidelinkHelper.ipa'))).toEqual(finished);
    expect(fs.readdirSync(at('tmp/helper')).sort()).toEqual(['SidelinkHelper.ipa', 'SidelinkHelper.provenance.json']);
    expect(fs.readdirSync(at('mine'))).toEqual(['My App.ipa']);
    expect(fs.readFileSync(mine, 'utf8')).toBe('mine');

    fs.rmSync(mine);
    tried = [];
    const answer = await build({});
    expect([answer.status, answer.body.error]).toEqual([422, expect.stringMatching(/^There is no app file at .*My App\.ipa\. The setting SIDELINK_HELPER_IPA_PATH names that place\./)]);
    expect([tried, fs.readdirSync(at('mine'))]).toEqual([[], []]);
  } finally {
    vi.stubEnv('SIDELINK_HELPER_IPA_PATH', '');
  }
});
