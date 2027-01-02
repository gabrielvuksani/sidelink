// This computer has one identity at Apple. It is made once, kept, and never replaced by itself.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APPLE_CLIENT } from '../src/server/apple/apple-client';
import { SignInGuard } from '../src/server/apple/sign-in-guard';
import { SignInNotes } from '../src/server/apple/sign-in-notes';
import { Database } from '../src/server/state/database';
import { createEncryptionProvider } from './support/encryption';

const world = vi.hoisted(() => ({ asked: [] as any[], left: [] as unknown[], whileAsking: () => {}, started: [] as any[], refuseAt: '', refusal: 0, httpStatus: undefined as number | undefined, silentAt: '', wasSent: false, without: '', routing: '84215040' as unknown, program: null as null | ((question: any) => any), bundled: '' as string, packaged: false }));
vi.mock('../src/server/apple/mac-library', () => ({ getMacLibrary: async () => '/the/library' }));
vi.mock('../src/server/apple/identity-connection', async (original) => {
  const real = await original<typeof import('../src/server/apple/identity-connection')>();
  const mid = 'https://gsa.apple.com/grandslam/MidService/';
  return { ...real, askForIdentity: async (url: string, headers: any, body?: string, left?: number) => {
    const step = url.split('/').pop()!;
    world.left.push(left);
    world.whileAsking();
    world.asked.push({ step, headers, body });
    if (step === world.silentAt) throw new real.NoAnswerError('gsa.apple.com', world.wasSent, { code: 'ECONNRESET' });
    if (step === world.refuseAt) throw new real.AppleRefusal(world.refusal, `Apple said: No. (${world.refusal})`, world.httpStatus);
    const { without } = world;
    if (step === without) return {};
    const leaveOut = (said: object) => Object.fromEntries(Object.entries(said).filter(([name]) => name !== without));
    if (step === 'lookup') return { urls: leaveOut({ midStartProvisioning: `${mid}start`, midFinishProvisioning: `${mid}finish` }) };
    return { Response: leaveOut(step === 'start' ? { spim: 'from apple' } : { ptm: 'token', tk: 'trust', 'X-Apple-I-MD-RINFO': world.routing }) };
  } };
});
// Stands in for the program with Apple's library.
vi.mock('../src/server/utils/command', () => ({ runCommand: async (command: string, options: any) => {
  const question = options.input && JSON.parse(options.input);
  world.started.push({ command, args: options.args, question });
  const say = (answer: object, exitCode = 0) => ({ exitCode, stdout: `${JSON.stringify(answer)}\n`, stderr: '', timedOut: false, durationMs: 1 });
  if (world.program) return say(world.program(question), 1);
  if (question.do === 'password') return say({ password: `password with ${Buffer.from(question.identity, 'base64')}`, machine: 'machine' });
  const given = await options.answer(JSON.stringify({ for_apple: `after ${question.from_apple}` })).catch(() => null);
  return given ? say({ identity: Buffer.from(`identity from ${JSON.parse(given).token} and ${JSON.parse(given).trust_key}`).toString('base64') }) : say({ error: 'EOFError: SideLink ended before it answered' }, 1);
} }));
vi.mock('../src/server/utils/paths', async (original) => ({
  ...await original<typeof import('../src/server/utils/paths')>(),
  findBundledProgram: () => world.bundled || null, hasBundledPython: () => world.packaged, getPythonBinaryPath: () => '/python', getScriptsPath: () => '/scripts',
}));

let folder: string;
const load = () => import('../src/server/apple/machine-identity');
const file = () => path.join(folder, 'apple-identity.json');
beforeEach(() => {
  vi.resetModules();
  Object.assign(world, { asked: [], left: [], whileAsking: () => {}, started: [], refuseAt: '', httpStatus: undefined, silentAt: '', without: '', routing: '84215040', program: null, bundled: '', packaged: false });
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-identity-'));
  vi.stubEnv('SIDELINK_DATA_DIR', folder);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(folder, { recursive: true, force: true }); });

it('is made in three steps, always as the same device, and saved with what Apple gave', async () => {
  const { makeMachineIdentity, readMachineIdentity } = await load();
  const made = await makeMachineIdentity();
  expect(world.asked.map(({ step }) => step)).toEqual(['lookup', 'start', 'finish']);
  expect(world.asked[2].body).toContain('<string>after from apple</string>');
  const names = new Set(world.asked.map(({ headers }) => `${headers['X-Mme-Device-Id']} ${headers['X-Apple-I-MD-LU']}`));
  expect([...names]).toEqual([expect.stringMatching(/^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12} [0-9A-F]{64}$/)]);
  expect(made).toMatchObject({ identity: Buffer.from('identity from token and trust').toString('base64'), routing: '84215040', client: APPLE_CLIENT, takenAt: null });
  expect(readMachineIdentity()).toEqual(made);
  if (process.platform !== 'win32') expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
  // The program ran once and got no more than it needs.
  expect(world.started).toEqual([{ command: '/python', args: [path.join('/scripts', 'identity-helper.py')], question: { do: 'start', library: '/the/library', host: made.host, from_apple: 'from apple' } }]);
});

it('goes with every request in the same words, also when a newer SideLink names itself in another way', async () => {
  const { makeMachineIdentity, readMachineIdentity, identityHeaders } = await load();
  const made = await makeMachineIdentity();
  fs.writeFileSync(file(), JSON.stringify({ ...made, client: { ...made.client, 'X-MMe-Client-Info': '<the old one>' } }));
  const headers = await identityHeaders(readMachineIdentity()!);
  expect(headers).toEqual({
    ...APPLE_CLIENT, 'X-MMe-Client-Info': '<the old one>', 'X-Mme-Device-Id': world.asked[0].headers['X-Mme-Device-Id'], 'X-Apple-I-MD-LU': world.asked[0].headers['X-Apple-I-MD-LU'],
    'X-Apple-I-MD': 'password with identity from token and trust', 'X-Apple-I-MD-M': 'machine', 'X-Apple-I-MD-RINFO': '84215040',
  });
});

it('has a minute for all three questions together', async () => {
  let passed = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => passed);
  world.whileAsking = () => { passed += 25_000; };
  await (await load()).makeMachineIdentity().finally(() => clock.mockRestore());
  expect(world.left).toEqual([60_000, 35_000, 10_000]);
});

it('has the routing number as Apple wrote it, or the usual one when Apple names none', async () => {
  const { makeMachineIdentity, readMachineIdentity } = await load();
  for (const [routing, kept] of [[84215040, '84215040'], ['84215040', '84215040'], [undefined, '50660608']]) {
    Object.assign(world, { routing });
    expect((await makeMachineIdentity()).routing).toBe(kept);
    expect(readMachineIdentity()?.routing).toBe(kept);
    fs.rmSync(file());
  }
});

it.each(['', 'none', {}, -1, 1.5])('is not kept with a routing number nobody can read, which would count as damaged the next time: %j', async (routing) => {
  Object.assign(world, { routing });
  const { makeMachineIdentity } = await load();
  await expect(makeMachineIdentity()).rejects.toMatchObject({ code: 'GSA_UNANSWERED', message: 'Apple gave no clear answer when SideLink asked for an identity' });
  expect(fs.readdirSync(folder)).toEqual([]);
});

it('is never made over one that is there', async () => {
  const { makeMachineIdentity } = await load();
  await makeMachineIdentity();
  const before = fs.readFileSync(file(), 'utf8');
  await expect(makeMachineIdentity()).rejects.toThrow('already has an identity');
  expect(fs.readFileSync(file(), 'utf8')).toBe(before);
  expect(world.asked).toHaveLength(3);
});

it.each([
  ['start', -29004, 'APPLE_REFUSES_IDENTITY'], ['finish', -29003, 'APPLE_REFUSES_IDENTITY'], ['finish', 433, 'APPLE_REFUSES_IDENTITY'],
  ['start', 503, 'GSA_UNANSWERED'],
])('is not kept when Apple refuses at %s with %d', async (step, number, code) => {
  Object.assign(world, { refuseAt: step, refusal: number });
  const { makeMachineIdentity } = await load();
  await expect(makeMachineIdentity()).rejects.toMatchObject({ code });
  expect(fs.readdirSync(folder)).toEqual([]);
});

it('is set aside and not deleted when the file or what is in it is damaged', async () => {
  const { makeMachineIdentity, readMachineIdentity, identityHeaders } = await load();
  fs.writeFileSync(file(), '{"host": ');
  expect(readMachineIdentity()).toBeNull();
  expect(fs.readdirSync(folder)).toEqual([expect.stringMatching(/^apple-identity\.json\.damaged-\d+$/)]);
  const made = await makeMachineIdentity();
  world.program = () => ({ error: 'LibraryError: the library could not make a one-time password (-45061)' });
  await expect(identityHeaders(made)).rejects.toThrow('(-45061)');
  expect(fs.existsSync(file())).toBe(false);
  expect(fs.readdirSync(folder)).toHaveLength(2);
});

describe('one that is damaged inside', () => {
  const whole = { host: Buffer.alloc(16, 7).toString('base64'), identity: Buffer.alloc(64, 9).toString('base64'), routing: '84215040', client: { ...APPLE_CLIENT }, madeAt: '2026-12-31T10:00:00.000Z', takenAt: null };

  it.each<[string, object]>([
    ['a letter of the identity is missing', { identity: whole.identity.slice(1) }], ['the identity is no Base64', { identity: 'not!base64!' }], ['the identity is empty', { identity: '' }],
    ['the device number is too short', { host: Buffer.alloc(8).toString('base64') }], ['the device number is no text', { host: 16 }],
    ['the routing number is no text', { routing: 84215040 }], ['the names are a text', { client: 'Xcode' }], ['there are no names', { client: {} }], ['a name is no text', { client: { ...APPLE_CLIENT, 'User-Agent': 1 } }],
    ['a name is empty', { client: { ...APPLE_CLIENT, 'User-Agent': '' } }], ...Object.keys(APPLE_CLIENT).map((name): [string, object] => [`${name} is missing`, { client: { ...APPLE_CLIENT, [name]: undefined } }]),
    ['the day Apple took it is none', { takenAt: 'yes' }],
  ])('is set aside once, and the next sign-in makes another: %s', async (_name, change) => {
    const { readMachineIdentity, makeMachineIdentity } = await load();
    fs.writeFileSync(file(), JSON.stringify({ ...whole, ...change }));
    expect([readMachineIdentity(), readMachineIdentity()]).toEqual([null, null]);
    expect(fs.readdirSync(folder)).toEqual([expect.stringMatching(/^apple-identity\.json\.damaged-\d+$/)]);
    expect(await makeMachineIdentity()).toMatchObject({ takenAt: null });
  });

  it('is looked at for the very names that the program which signs in reads', () => {
    const [, names] = fs.readFileSync(path.join(__dirname, '../scripts/gsa-auth-helper.py'), 'utf8').match(/^CLIENT_HEADERS = \(([^)]*)\)/m)!;
    expect(names.match(/[\w-]+/g)!.sort()).toEqual(Object.keys(APPLE_CLIENT).sort());
  });

  it('but not when a newer SideLink gave it another name as well', async () => {
    const { readMachineIdentity } = await load();
    const newer = { ...whole, client: { ...APPLE_CLIENT, 'X-Apple-Something': 'new' } };
    fs.writeFileSync(file(), JSON.stringify(newer));
    expect(readMachineIdentity()).toEqual(newer);
  });

  it('but not when it is whole, whatever else is wrong', async () => {
    const { readMachineIdentity } = await load();
    fs.writeFileSync(file(), JSON.stringify(whole));
    expect(readMachineIdentity()).toEqual(whole);
    vi.spyOn(fs, 'readFileSync').mockImplementation(() => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); });
    expect(() => readMachineIdentity()).toThrow('cannot read the identity');
    vi.restoreAllMocks();
    expect(readMachineIdentity()).toEqual(whole);
  });
});

it('keeps what Apple said only with the very identity that Apple was asked about', async () => {
  const { makeMachineIdentity, noteIdentityTaken, readMachineIdentity } = await load();
  const asked = await makeMachineIdentity();
  for (const other of [{ ...asked, host: Buffer.alloc(16, 7).toString('base64') }, { ...asked, identity: 'b2xkZXI=' }]) {
    fs.writeFileSync(file(), JSON.stringify(other));
    expect(noteIdentityTaken(asked)).toBeNull();
    expect(readMachineIdentity()).toEqual(other);
  }
  for (const isThere of [true, false]) {
    fs.rmSync(file());
    if (isThere) fs.writeFileSync(file(), JSON.stringify(asked));
    expect(noteIdentityTaken(asked)).toEqual({ ...asked, takenAt: expect.any(String) });
    expect(readMachineIdentity()).toEqual({ ...asked, takenAt: expect.any(String) });
  }
});

it('leaves no unfinished file when it cannot be saved', async () => {
  const { makeMachineIdentity } = await load();
  for (const step of ['fsyncSync', 'renameSync'] as const) {
    vi.spyOn(fs, step).mockImplementationOnce(() => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); });
    await expect(makeMachineIdentity()).rejects.toThrow('ENOSPC');
    expect(fs.readdirSync(folder)).toEqual([]);
  }
});

describe('the limit on new ones', () => {
  let db: Database;
  let guard: SignInGuard;
  let door: { guard: SignInGuard; isWanted: () => boolean };
  beforeEach(() => {
    const encryption = createEncryptionProvider('a made-up secret');
    db = new Database(path.join(folder, 'guard.sqlite'), encryption);
    guard = new SignInGuard(new SignInNotes(db), encryption);
    door = { guard, isWanted: () => true };
  });
  afterEach(() => db.close());

  it('does not count what never reached Apple, and says so', async () => {
    const { makeMachineIdentity } = await load();
    Object.assign(world, { silentAt: 'lookup', wasSent: false });
    for (let press = 0; press < 5; press += 1) await expect(makeMachineIdentity(door)).rejects.toMatchObject({ code: 'GSA_NOT_REACHED', message: 'SideLink could not reach Apple (ECONNRESET)' });
    world.silentAt = '';
    await expect(makeMachineIdentity(door)).resolves.toBeTruthy();
  });

  it.each([['lookup', true, 'GSA_UNANSWERED'], ['finish', false, 'GSA_NOT_REACHED']])('counts from the moment Apple may know the number of this computer: %s', async (silentAt, wasSent, code) => {
    const { makeMachineIdentity } = await load();
    Object.assign(world, { silentAt, wasSent });
    for (let press = 0; press < 2; press += 1) await expect(makeMachineIdentity(door)).rejects.toMatchObject({ code });
    await expect(makeMachineIdentity(door)).rejects.toMatchObject({ code: 'APPLE_SIGN_IN_PAUSED' });
  });

  it.each([['lookup', 1], ['midStartProvisioning', 1], ['midFinishProvisioning', 1], ['start', 2], ['spim', 2], ['finish', 3], ['ptm', 3], ['tk', 3]])('takes an answer without what it needs for no clear one, and it counts: %s', async (without, asked) => {
    const { makeMachineIdentity } = await load();
    Object.assign(world, { without });
    await expect(makeMachineIdentity(door)).rejects.toMatchObject({ code: 'GSA_UNANSWERED', message: 'Apple gave no clear answer when SideLink asked for an identity' });
    expect([world.asked.length, fs.existsSync(file())]).toEqual([asked, false]);
    await expect(makeMachineIdentity(door)).rejects.toMatchObject({ code: 'GSA_UNANSWERED' });
    await expect(makeMachineIdentity(door)).rejects.toMatchObject({ code: 'APPLE_SIGN_IN_PAUSED' });
  });

  it.each([[429, undefined, 'APPLE_WANTS_A_PAUSE'], [-29004, 429, 'APPLE_REFUSES_IDENTITY']])('begins a pause for every account when Apple wants one, also beside a number of its own: %s', async (refusal, httpStatus, code) => {
    const { makeMachineIdentity } = await load();
    Object.assign(world, { refuseAt: 'lookup', refusal, httpStatus });
    await expect(makeMachineIdentity(door)).rejects.toMatchObject({ code });
    expect(guard.pausedUntil('somebody@example.com')).toBeGreaterThan(Date.now() + 59 * 60_000);
  });
});

it('stays when it is not the one that did not work', async () => {
  const { makeMachineIdentity, identityHeaders, readMachineIdentity } = await load();
  const used = await makeMachineIdentity();
  const other = { ...used, host: Buffer.alloc(16, 7).toString('base64') };
  fs.writeFileSync(file(), JSON.stringify(other));
  world.program = () => ({ error: 'LibraryError: the library could not make a one-time password (-45061)' });
  await expect(identityHeaders(used)).rejects.toThrow('(-45061)');
  expect(readMachineIdentity()).toEqual(other);
});

it('that is new never takes the place of one that is there', async () => {
  const { makeMachineIdentity } = await load();
  const other = { host: Buffer.alloc(16, 7).toString('base64'), identity: 'QUJD', routing: '1', client: { ...APPLE_CLIENT, 'User-Agent': 'older' }, madeAt: 'then', takenAt: '2026-12-31T10:00:00.000Z' };
  const making = makeMachineIdentity();
  // Somebody puts back an older folder while Apple is asked.
  fs.writeFileSync(file(), JSON.stringify(other));
  expect(await making).toEqual(other);
  expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual(other);
});

it('stays when only the program had a problem', async () => {
  const { makeMachineIdentity, identityHeaders } = await load();
  const made = await makeMachineIdentity();
  world.program = () => ({ error: 'MemoryError: no memory left' });
  await expect(identityHeaders(made)).rejects.toThrow('no memory left');
  expect(fs.existsSync(file())).toBe(true);
});

it('leaves the older kind of identity where it is, and knows when it is the only one', async () => {
  const { makeMachineIdentity, hasOnlyOlderIdentity } = await load();
  expect(hasOnlyOlderIdentity()).toBe(false);
  fs.writeFileSync(path.join(folder, 'anisette.provisioning'), 'the older one');
  expect(hasOnlyOlderIdentity()).toBe(true);
  await makeMachineIdentity();
  expect(hasOnlyOlderIdentity()).toBe(false);
  expect(fs.readFileSync(path.join(folder, 'anisette.provisioning'), 'utf8')).toBe('the older one');
});

it('comes from the finished program in the packaged app, and says so when that is missing', async () => {
  const { checkIdentityProgram, makeMachineIdentity } = await load();
  Object.assign(world, { bundled: '/app/sidelink-identity', packaged: true });
  await makeMachineIdentity();
  expect(world.started[0]).toMatchObject({ command: '/app/sidelink-identity', args: [] });
  world.program = () => ({ ok: true });
  await checkIdentityProgram();
  expect(world.started[1]).toEqual({ command: '/app/sidelink-identity', args: ['--check'], question: undefined });
  expect(world.asked).toHaveLength(3);
  world.bundled = '';
  expect(() => checkIdentityProgram()).toThrow(/sidelink-identity/);
});

it('gives no headers, asks nothing and makes nothing when there is none', async () => {
  const { getAnisetteData } = await import('../src/server/apple/anisette');
  await expect(getAnisetteData()).rejects.toMatchObject({ code: 'APPLE_NO_IDENTITY' });
  expect([world.asked, world.started, fs.readdirSync(folder)]).toEqual([[], [], []]);
});

it('gives no headers when Apple refuses the identity for somebody else while they are made, also not for the developer pages', async () => {
  const { makeMachineIdentity } = await load();
  const made = await makeMachineIdentity();
  const { buildAppleHeaders, getAnisetteData, noteRefused } = await import('../src/server/apple/anisette');
  for (const ask of [buildAppleHeaders, getAnisetteData]) {
    const asking = ask();
    noteRefused(made);
    await expect(asking).rejects.toMatchObject({ code: 'APPLE_NO_IDENTITY' });
  }
});

it('makes one password for each half minute, and leaves out what the developer pages do not need', async () => {
  const { makeMachineIdentity } = await load();
  await makeMachineIdentity();
  const { buildAppleHeaders, getAnisetteData } = await import('../src/server/apple/anisette');
  vi.useFakeTimers({ now: 60_000_000 });
  try {
    const [first] = await Promise.all([getAnisetteData(), getAnisetteData(), buildAppleHeaders()]);
    expect(world.started.filter(({ question }) => question.do === 'password')).toHaveLength(1);
    const { 'X-Apple-I-MD-LU': _, 'X-Apple-I-MD-RINFO': __, ...rest } = first;
    expect(await buildAppleHeaders({ Accept: 'text/x-xml-plist' })).toEqual({ ...rest, Accept: 'text/x-xml-plist' });
    vi.setSystemTime(60_030_000);
    await getAnisetteData();
    expect(world.started.filter(({ question }) => question.do === 'password')).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});
