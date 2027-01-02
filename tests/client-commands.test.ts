// An answer belongs to what was sent: signing in to Apple, starting an install, signing out, an upload and an import.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/client/src/lib/api';
import { CODE_IS_OVER, helpfulProblem } from '../src/client/src/lib/apple-code';
import { AppleSignIn } from '../src/client/src/lib/apple-sign-in';
import { copyText } from '../src/client/src/lib/copy';
import { FileDeletion } from '../src/client/src/lib/delete-file';
import { hideUnanswered, sendInstall, sendRepair, unansweredInstalls } from '../src/client/src/lib/install-requests';
import { installToShow } from '../src/client/src/lib/job-observer';
import { linkImport, runLinkImport, runUpload, runWork, sourceImports, upload } from '../src/client/src/lib/library-transfers';
import { endLogin } from '../src/client/src/lib/login';
import { OpenQuestion } from '../src/client/src/lib/open-question';
import { signOut } from '../src/client/src/lib/sign-out';
import type { Apple2FAChallenge, InstallJob } from '../src/shared/types';
import { answerByHand, settle, type Asked } from './support/by-hand';

const refused = (status: number, message: string, data?: unknown) => Object.assign(new Error(message), { status, data });
const why = (cause: unknown) => (cause as Error).message;
/** An answer that comes when the test says so. */
function later<T>() {
  let answer!: (value: T) => void; let fail!: (cause: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => { answer = resolve; fail = reject; });
  return { promise, answer, fail };
}
beforeEach(() => {
  endLogin();
  vi.spyOn(api, 'listAppleAccounts').mockResolvedValue({ ok: true, data: [] });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('signing in to Apple', () => {
  it('says that a code is over only when to sign in again is what helps', () => {
    expect((['sign-in', 'unlock', 'password', 'code', null] as const).map((needs) => helpfulProblem(CODE_IS_OVER, needs))).toEqual([CODE_IS_OVER, '', '', '', '']);
    expect(helpfulProblem('Apple did not accept it', 'unlock')).toBe('Apple did not accept it');
  });

  const challenge = (appleId: string): Apple2FAChallenge => ({ requires2FA: true, id: `for ${appleId}`, appleId, sentTo: 'devices', trustedPhoneNumbers: [] } as unknown as Apple2FAChallenge);

  it('sends the code with the account and the password that were sent first, and for the request on the screen', async () => {
    vi.spyOn(api, 'appleSignIn').mockResolvedValue({ ok: true, data: challenge('sam@example.com') } as never);
    const submit = vi.spyOn(api, 'submitApple2FA').mockResolvedValue({ ok: true } as never);
    const signIn = new AppleSignIn();
    expect(await signIn.start('sam@example.com', 'first')).toBe(false);
    expect(signIn.state.get()).toMatchObject({ step: 'code', isBusy: false, challenge: { appleId: 'sam@example.com' } });
    signIn.typeCode('123456');
    expect(await signIn.sendCode()).toBe(true);
    expect(submit).toHaveBeenCalledWith({ appleId: 'sam@example.com', password: 'first', code: '123456', requestId: 'for sam@example.com' });
    expect(api.listAppleAccounts).toHaveBeenCalled();
  });

  it('leaves out an answer that comes after the form was left, or after another attempt', async () => {
    const [slow, next] = [later<never>(), later<never>()];
    vi.spyOn(api, 'appleSignIn').mockReturnValueOnce(slow.promise).mockReturnValueOnce(next.promise);
    const signIn = new AppleSignIn();
    const first = signIn.start('sam@example.com', 'first');
    signIn.leave();
    const second = signIn.start('alex@example.com', 'second');
    slow.answer({ ok: true, data: challenge('sam@example.com') } as never);
    expect(await first).toBe(false);
    expect(signIn.state.get()).toMatchObject({ step: 'form', isBusy: true });
    next.answer({ ok: true, data: challenge('alex@example.com') } as never);
    await second;
    expect(signIn.state.get().challenge?.appleId).toBe('alex@example.com');
  });

  it('asks for the code when that comes as a refusal, and says why anything else was refused', async () => {
    vi.spyOn(api, 'appleSignIn').mockRejectedValueOnce(refused(409, 'x', challenge('sam@example.com'))).mockRejectedValueOnce(refused(401, 'Wrong password'));
    const signIn = new AppleSignIn();
    await signIn.start('sam@example.com', 'first');
    expect(signIn.state.get().step).toBe('code');
    await signIn.start('sam@example.com', 'second');
    expect(signIn.state.get()).toMatchObject({ step: 'form', error: 'Wrong password', isBusy: false });
  });

  it('goes back to the password when Apple closed the request, and stays when only the code was wrong', async () => {
    vi.spyOn(api, 'appleSignIn').mockResolvedValue({ ok: true, data: challenge('sam@example.com') } as never);
    vi.spyOn(api, 'submitApple2FA').mockRejectedValueOnce(refused(401, 'That code was wrong')).mockRejectedValueOnce(refused(401, 'Sign in again', { data: null }));
    const signIn = new AppleSignIn();
    await signIn.start('sam@example.com', 'first');
    signIn.typeCode('111111');
    await signIn.sendCode();
    expect(signIn.state.get()).toMatchObject({ step: 'code', code: '', error: 'That code was wrong' });
    await signIn.sendCode();
    expect(signIn.state.get()).toMatchObject({ step: 'form', error: 'Sign in again' });
    expect(await signIn.sendCode()).toBe(false);
    expect(api.submitApple2FA).toHaveBeenCalledTimes(2);
  });

  it('sends no code while a new one is on its way', async () => {
    vi.spyOn(api, 'appleSignIn').mockResolvedValue({ ok: true, data: challenge('sam@example.com') } as never);
    const submit = vi.spyOn(api, 'submitApple2FA').mockResolvedValue({ ok: true } as never);
    const signIn = new AppleSignIn();
    await signIn.start('sam@example.com', 'first');
    signIn.typeCode('123456');
    signIn.noteSending(true);
    expect([await signIn.sendCode(), submit.mock.calls.length, signIn.state.get().code]).toEqual([false, 0, '123456']);
    signIn.noteSending(false);
    expect(await signIn.sendCode()).toBe(true);
  });

  it('is signed in when somebody else was faster, and starts over only when nobody is', async () => {
    vi.spyOn(api, 'appleSignIn').mockResolvedValue({ ok: true, data: { ...challenge('sam@example.com'), id: 'request' } } as never);
    vi.spyOn(api, 'submitApple2FA').mockRejectedValue(refused(401, 'That code is no longer valid', { data: null }));
    const look = vi.spyOn(api, 'getAppleCodeState').mockResolvedValueOnce({ ok: true, data: { request: null, isSignedIn: true } } as never)
      .mockResolvedValueOnce({ ok: true, data: { request: { ...challenge('sam@example.com'), id: 'next' }, isSignedIn: false } } as never).mockResolvedValueOnce({ ok: true, data: { request: null, isSignedIn: false } } as never);
    const signIn = new AppleSignIn();
    await signIn.start('sam@example.com', 'first');
    expect(await signIn.sendCode()).toBe(true);
    await signIn.start('sam@example.com', 'first');
    expect([await signIn.sendCode(), signIn.state.get()]).toEqual([false, expect.objectContaining({ step: 'code', challenge: expect.objectContaining({ id: 'next' }) })]);
    expect([await signIn.sendCode(), signIn.state.get()]).toEqual([false, expect.objectContaining({ step: 'form', error: 'That code is no longer valid' })]);
    expect(look.mock.calls).toEqual([['request'], ['request'], ['next']]);
  });

  it('goes back to the password when the code belongs to a sign-in with another one, and keeps what that says', async () => {
    const words = 'This code belongs to a newer sign-in with another password. Enter it where that one was started.';
    vi.spyOn(api, 'appleSignIn').mockResolvedValue({ ok: true, data: challenge('sam@example.com') } as never);
    vi.spyOn(api, 'submitApple2FA').mockRejectedValue(refused(401, words, { code: 'APPLE_2FA_OTHER_SIGN_IN', data: null }));
    // The other sign-in still waits for it, and here nobody can enter it all the same.
    const look = vi.spyOn(api, 'getAppleCodeState').mockResolvedValue({ ok: true, data: { request: challenge('sam@example.com'), isSignedIn: false } } as never);
    const signIn = new AppleSignIn();
    await signIn.start('sam@example.com', 'first');
    signIn.typeCode('123456');
    expect([await signIn.sendCode(), signIn.state.get()]).toEqual([false, expect.objectContaining({ step: 'form', challenge: null, code: '', error: words })]);
    expect(look).not.toHaveBeenCalled();
  });

  it('asks about a lock for that address alone, and for each lock anew', async () => {
    const start = vi.spyOn(api, 'appleSignIn').mockRejectedValue(refused(423, 'Locked', { lock: 7 }));
    const signIn = new AppleSignIn();
    const press = async () => { await signIn.start('sam@example.com', 'x'); return start.mock.lastCall![2]; };
    expect(await press()).toBe(null);
    expect([signIn.lockOn('sam@example.com'), signIn.lockOn('alex@example.com')]).toEqual([{ appleId: 'sam@example.com', number: 7, isCertain: true, isNew: true, isTicked: false }, null]);
    signIn.tickLock(true);
    // The same lock still holds, so the tick stays. Another one needs another tick.
    expect(await press()).toBe(7);
    expect(signIn.lockOn('sam@example.com')).toMatchObject({ number: 7, isNew: false, isTicked: true });
    start.mockRejectedValue(refused(423, 'Locked', { lock: 8 }));
    expect(await press()).toBe(7);
    expect(signIn.lockOn('sam@example.com')).toMatchObject({ number: 8, isNew: true, isTicked: false });
    expect(await press()).toBe(null);
    // SideLink was cut off, so its owner has to say something else.
    start.mockRejectedValue(refused(401, 'Cut off', { lock: 9, isLocked: false }));
    await press();
    expect(signIn.lockOn('sam@example.com')).toMatchObject({ number: 9, isCertain: false });
    start.mockRejectedValue(refused(401, 'Wrong password', { lock: null }));
    await press();
    expect(signIn.lockOn('sam@example.com')).toBe(null);
  });

  it('hears of a lock at the code too, and when another code is asked for', async () => {
    vi.spyOn(api, 'appleSignIn').mockResolvedValue({ ok: true, data: challenge('sam@example.com') } as never);
    vi.spyOn(api, 'submitApple2FA').mockRejectedValue(refused(401, 'Locked', { lock: 7, data: null }));
    const signIn = new AppleSignIn({ appleId: 'sam@example.com', number: 6, isCertain: true });
    expect(signIn.lockOn('sam@example.com')).toMatchObject({ number: 6, isNew: false });
    await signIn.start('sam@example.com', 'x');
    signIn.typeCode('123456');
    await signIn.sendCode();
    expect(signIn.state.get()).toMatchObject({ step: 'form', error: 'Locked', lock: { number: 7, isNew: true } });
    await signIn.start('sam@example.com', 'x');
    signIn.receiveChallenge(null, 'Locked', refused(401, 'Locked', { lock: 8, data: null }));
    expect(signIn.state.get()).toMatchObject({ step: 'form', error: 'Locked', lock: { number: 8, isNew: true } });
  });
});

describe('starting an install', () => {
  const POST = 'POST /install';
  const install = { accountId: 'one', ipaId: 'notes', deviceUdid: 'river', includeExtensions: false };
  const names = { app: 'Notes', device: 'River' };
  let sideLink: ReturnType<typeof answerByHand>;
  beforeEach(() => { endLogin(); sideLink = answerByHand(); });
  afterEach(() => { vi.unstubAllGlobals(); });
  const asked = () => sideLink.of(POST);
  const keyOf = (index: number) => asked()[index].headers['Idempotency-Key'];
  const send = async (what: Partial<typeof install>, end: (request: Asked) => Promise<void>) => {
    const answer = sendInstall({ ...install, ...what }, names);
    await end(asked().at(-1)!);
    return answer;
  };
  const waiting = () => unansweredInstalls.get().map(({ app, device, reason }) => ({ app, device, reason }));
  const job = { id: 'job' };

  it('is the same request again when the answer got lost, whatever was sent in between', async () => {
    expect(await send({}, (request) => request.lose())).toMatchObject({ job: null, isUnclear: true, problem: expect.stringMatching(/[a-z]\. This install may have started all the same\. You can try again, and the app is not installed twice\.$/) });
    expect(waiting()).toEqual([{ ...names, reason: expect.stringContaining('did not answer') }]);
    // The window is closed and opened again for another app on the same device, and for another device.
    await send({ ipaId: 'maps' }, (request) => request.answer(job));
    await send({ deviceUdid: 'alex' }, (request) => request.lose());
    await send({ includeExtensions: true }, (request) => request.refuse(404, 'SideLink does not see this device now'));
    expect(waiting()).toHaveLength(2);
    expect(await send({}, (request) => request.answer(job))).toEqual({ job });
    expect(keyOf(4)).toBe(keyOf(0));
    expect(new Set([0, 1, 2, 3].map(keyOf)).size).toBe(4);
    expect(waiting()).toHaveLength(1);
    // That one is settled, so the same again is a new install.
    await send({}, (request) => request.answer(job));
    expect(keyOf(5)).not.toBe(keyOf(0));
  });

  it.each([
    ['an error inside SideLink', 500, 'The database is busy'],
    ['a request that took too long', 408, 'This took too long'],
  ])('may have started after %s, and the words and the key both say so', async (_name, status, why) => {
    expect(await send({}, (request) => request.refuse(status, why))).toMatchObject({ isUnclear: true, problem: expect.stringContaining('may have started') });
    expect(waiting()).toEqual([{ ...names, reason: why }]);
    await send({}, (request) => request.answer(job));
    expect(keyOf(1)).toBe(keyOf(0));
  });

  it('did not start when SideLink refused it, and is a new one the next time', async () => {
    expect(await send({}, (request) => request.refuse(404, 'SideLink does not see this device now'))).toEqual({ job: null, isUnclear: false, problem: 'SideLink does not see this device now' });
    expect(waiting()).toEqual([]);
    await send({}, (request) => request.answer(job));
    expect(keyOf(1)).not.toBe(keyOf(0));
  });

  it('stays open when the next try was only too early, because that says nothing of the one before', async () => {
    await send({}, (request) => request.lose());
    expect(await send({}, (request) => request.refuse(429, 'That was too often'))).toMatchObject({ isUnclear: true });
    await send({}, (request) => request.answer(job));
    expect(keyOf(2)).toBe(keyOf(0));
    expect(await send({}, (request) => request.refuse(429, 'That was too often'))).toMatchObject({ isUnclear: false });
  });

  it('is no longer shown once it was dismissed, and still does not run twice', async () => {
    await send({}, (request) => request.lose());
    hideUnanswered(unansweredInstalls.get()[0].what);
    expect(unansweredInstalls.get()).toMatchObject([{ isHidden: true }]);
    await send({}, (request) => request.lose());
    expect(unansweredInstalls.get()).toMatchObject([{ isHidden: false }]);
    expect(keyOf(1)).toBe(keyOf(0));
  });

  it('is nothing to whoever signs in next, also when its answer comes only then', async () => {
    await send({}, (request) => request.lose());
    const late = sendInstall({ ...install, ipaId: 'maps' }, names);
    endLogin();
    expect(waiting()).toEqual([]);
    await asked()[1].lose();
    expect(await late).toBeNull();
    expect(waiting()).toEqual([]);
    await send({}, (request) => request.answer(job));
    expect(keyOf(2)).not.toBe(keyOf(0));
  });

  it('goes for the renewal settings somebody confirmed as well', async () => {
    const choice = { includeExtensions: true, artifactSha256: 'a'.repeat(64) };
    const first = sendRepair('app', choice, names);
    await sideLink.asked[0].lose();
    expect(await first).toMatchObject({ isUnclear: true });
    expect(unansweredInstalls.get()).toMatchObject([{ repairs: 'app', install: null }]);
    const second = sendRepair('app', choice, names);
    await sideLink.asked[1].answer(job);
    expect(await second).toEqual({ job });
    expect(sideLink.asked[1].headers['Idempotency-Key']).toBe(sideLink.asked[0].headers['Idempotency-Key']);
  });
});

describe('the install that is shown', () => {
  const at = (id: string, status: string) => ({ id, status }) as InstallJob;
  it('stays the one somebody is entering a code for, whatever the others do', () => {
    const typing = at('b', 'waiting_2fa');
    expect(installToShow(typing, [at('a', 'waiting_2fa'), typing], at('a', 'waiting_2fa'))).toBe(typing);
  });

  it('is one that waits for a code, then one that runs, then the last one', () => {
    const [done, runs, waits] = [at('a', 'completed'), at('b', 'running'), at('c', 'waiting_2fa')];
    expect(installToShow(runs, [done, runs, waits], waits)).toBe(waits);
    expect(installToShow(done, [done, runs], runs)).toBe(runs);
    expect(installToShow(runs, [done, runs], done)).toBe(runs);
    expect(installToShow(done, [done], done)).toBe(done);
    expect(installToShow(null, [done], done)).toBe(done);
  });
});

it.each([
  ['it was answered', undefined, true],
  ['there is no session any more', refused(401, 'Not signed in'), true],
  ['no answer came', new TypeError('Failed to fetch'), false],
  ['SideLink could not do it', refused(500, 'Busy'), false],
])('is signed out only when %s', async (_name, cause, isSignedOut) => {
  const logout = vi.spyOn(api, 'logout');
  if (cause) logout.mockRejectedValue(cause); else logout.mockResolvedValue({ ok: true } as never);
  expect(await signOut()).toBe(isSignedOut);
});

describe('what Library sends', () => {
  const file = { name: 'Notes.ipa', size: 5 };
  const IMPORT = 'POST /ipas/import-url';
  const type = (link: string) => linkImport.set({ ...linkImport.get(), isOpen: true, link });
  const importLink = () => runLinkImport(api.importIpaFromUrl, why);
  let sideLink: ReturnType<typeof answerByHand>;
  beforeEach(() => { sideLink = answerByHand(); });
  afterEach(() => { vi.unstubAllGlobals(); });
  const asked = (index: number) => sideLink.of(IMPORT)[index];

  it('keeps a failed upload for when somebody comes back', async () => {
    const sent = later<string>();
    const sending = runUpload(file, (onPercent) => { onPercent(40); return sent.promise; }, why);
    expect(upload.get()).toMatchObject({ file, isRunning: true, percent: 40 });
    sent.fail(new Error('The disk is full'));
    expect(await sending).toMatchObject({ ok: false });
    expect(upload.get()).toMatchObject({ file, isRunning: false, problem: 'The disk is full' });
  });

  it('says nothing of an upload to whoever signs in next', async () => {
    const sent = later<string>();
    const sending = runUpload(file, () => sent.promise, why);
    endLogin();
    sent.fail(new Error('The disk is full'));
    expect(await sending).toBeNull();
    expect(upload.get()).toMatchObject({ file: null, problem: '' });
  });

  it('clears the link that was imported, and not the next one', async () => {
    type('https://example.com/a.ipa ');
    const first = importLink();
    await asked(0).answer({});
    await first;
    expect(linkImport.get()).toMatchObject({ isOpen: false, link: '' });

    type('https://example.com/a.ipa');
    const importing = importLink();
    type('https://example.com/b.ipa');
    await asked(1).answer({});
    await importing;
    expect(linkImport.get()).toMatchObject({ isOpen: true, link: 'https://example.com/b.ipa', isRunning: false });
  });

  it('opens the link again with what went wrong, and says which link when another one stands there', async () => {
    type('https://example.com/a.ipa');
    const importing = importLink();
    linkImport.set({ ...linkImport.get(), isOpen: false });
    await asked(0).refuse(400, 'There is no app file at this link');
    await importing;
    expect(linkImport.get()).toMatchObject({ isOpen: true, link: 'https://example.com/a.ipa', problem: 'There is no app file at this link' });

    const again = importLink();
    type('https://example.com/b.ipa');
    await asked(1).refuse(400, 'There is no app file at this link');
    await again;
    expect(linkImport.get()).toMatchObject({ link: 'https://example.com/b.ipa', problem: 'There is no app file at this link. That was https://example.com/a.ipa' });
  });

  it.each([
    ['fails first', ['old', 'new']],
    ['fails last', ['new', 'old']],
  ])('an import from before signing out never speaks for the new one, also of the same link, when it %s', async (_name, order) => {
    const link = 'https://example.com/a.ipa';
    type(link);
    const old = importLink();
    endLogin();
    type(link);
    const mine = importLink();
    const end: Record<string, () => Promise<void>> = {
      old: () => asked(0).refuse(400, 'The old one failed'),
      new: async () => {
        expect(linkImport.get()).toMatchObject({ isRunning: true, problem: '', link });
        await asked(1).answer({ bundleName: 'Mine' });
      },
    };
    for (const which of order) await end[which]();
    expect(await old).toBeNull();
    expect(await mine).toMatchObject({ ok: true, value: { data: { bundleName: 'Mine' } } });
    expect(linkImport.get()).toMatchObject({ isRunning: false, problem: '', link: '' });
  });

  it('says whether a page shows it now, also when that is not the one that started it', async () => {
    const leave = linkImport.subscribe(() => {});
    type('https://example.com/a.ipa');
    const importing = importLink();
    leave();
    expect(linkImport.isWatched).toBe(false);
    const leaveAgain = linkImport.subscribe(() => {});
    await asked(0).refuse(400, 'There is no app file at this link');
    await importing;
    // It stands on the page, so no message is needed.
    expect(linkImport.isWatched).toBe(true);
    leaveAgain();
  });

  it('knows each app that comes from a source, whichever page is open', async () => {
    const [notes, maps] = ['com.example.notes', 'com.example.maps'];
    const get = (what: string) => runWork(sourceImports, what, () => api.importIpaFromUrl(what), why);
    const first = get(notes);
    const second = get(maps);
    // It runs already, so a second press starts nothing.
    expect(await get(notes)).toBeNull();
    expect(sideLink.of(IMPORT)).toHaveLength(2);
    expect(sourceImports.get()).toEqual({ [notes]: { isRunning: true, problem: '' }, [maps]: { isRunning: true, problem: '' } });
    await asked(0).refuse(400, 'This link no longer works');
    await asked(1).answer({});
    await Promise.all([first, second]);
    expect(sourceImports.get()).toEqual({ [notes]: { isRunning: false, problem: 'This link no longer works' }, [maps]: { isRunning: false, problem: '' } });
    endLogin();
    expect(sourceImports.get()).toEqual({});
  });
});

describe('a question', () => {
  it('stays the one it was. A second one gets a no, and both end', async () => {
    const question = new OpenQuestion<string>();
    const first = question.ask('Delete Notes?');
    expect(await question.ask('Delete Maps?')).toBe(false);
    expect(question.now.get()).toBe('Delete Notes?');
    question.answer(true);
    expect(await first).toBe(true);
    expect(question.now.get()).toBeNull();
    const next = question.ask('Delete Maps?');
    // Signing out takes it away.
    question.answer(false);
    expect(await next).toBe(false);
  });

  it('about a file stays about the file that was chosen first, however long SideLink looks for what needs it', async () => {
    const sideLink = answerByHand();
    const question = new OpenQuestion<{ message: string }>();
    const deletion = new FileDeletion();
    const removed: string[] = [];
    const press = (name: string) => deletion.start([{ id: name, bundleName: name } as never], question.ask, async () => { removed.push(name); });
    const first = press('Notes');
    const second = press('Maps');
    await settle();
    const looks = sideLink.of('GET /install/apps');
    // The second answer comes first, if anybody asked for it.
    if (looks[1]) await looks[1].answer([]);
    await looks[0].answer([]);
    expect(question.now.get()?.message).toContain('Notes');
    question.answer(true);
    await Promise.all([first, second]);
    expect(removed).toEqual(['Notes']);

    // It is free again, also after a look that failed.
    const third = expect(press('Maps')).rejects.toThrow();
    await sideLink.of('GET /install/apps').at(-1)!.lose();
    await third;
    expect(deletion.isBusy.get()).toBe(false);
    vi.unstubAllGlobals();
  });
});

describe('copying', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  it.each([
    ['there is no way to copy, as on a page over home Wi-Fi', {}, false],
    ['the browser refuses', { clipboard: { writeText: async () => { throw new Error('denied'); } } }, false],
    ['it worked', { clipboard: { writeText: async () => {} } }, true],
  ])('says so when %s', async (_name, navigator, isCopied) => {
    vi.stubGlobal('navigator', navigator);
    expect(await copyText('a line')).toBe(isCopied);
  });
});
