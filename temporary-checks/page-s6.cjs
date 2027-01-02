// This round's states on the real page. Only Apple is made up.
const { chromium } = require(process.env.PLAYWRIGHT);
const look = async main => {
 const DIR = process.env.RUNNER_TEMP + "/pictures";
 const one = async (base, width) => { const context = await main.context().browser().newContext(); const page = await context.newPage(); const out = []; try { await go(page, base, width, out); } catch (error) { await page.screenshot({ path: `${process.env.RUNNER_TEMP}/stopped-${width}.png` }); out.push(`FAIL STOPPED ${width} ${String(error).slice(0, 300)}`); } finally { await context.close(); } return [`${width}: ${out.filter((l) => l.startsWith('ok')).length} ok`, ...out.filter((l) => !l.startsWith('ok'))]; };
 const go = async (page, base, width, out) => {
  page.setDefaultTimeout(5000); await page.setViewportSize({ width, height: width === 390 ? 844 : 800 }); const wait = (ms = 700) => page.waitForTimeout(ms);
  const fact = (what, ok, got) => out.push(`${ok ? 'ok  ' : 'FAIL'} ${width} ${what}${ok ? '' : ` | got ${JSON.stringify(got)}`}`);
  const step = async (what, run) => { try { await run(); } catch (error) { await page.screenshot({ path: `${process.env.RUNNER_TEMP}/stopped-${width}-${what.slice(0, 14).replace(/\W/g, '-')}.png` }); fact(what, false, String(error).split('\n')[0].slice(0, 200)); } };
  const control = async (query) => JSON.parse(await (await page.request.get(`http://127.0.0.1:${base + 9}/?` + query)).text());
  const code = page.locator('input[autocomplete=one-time-code]'); const shot = async (name, near) => { await page.mouse.move(2, 2); if (near) await near.evaluate((e) => e.scrollIntoView({ block: 'center' })); await wait(250); await page.screenshot({ path: `${DIR}/${width}-${name}.png` }); };
  await page.route('**/api/system/helper/doctor*', async (route) => { const answer = await route.fetch(); const body = await answer.json(); await route.fulfill({ response: answer, json: { ...body, data: { ...body.data, appleAuthReady: true } } }); });
  await page.goto(`http://127.0.0.1:${base + 1}/`); await wait(); await page.locator('input').nth(0).fill('owner'); await page.locator('input[type=password]').first().fill('made-up password'); await page.keyboard.press('Enter'); await wait(1200);
  const S4 = async ({ page, base, width, control, step, fact, wait, code, shot }) => {
    const setup = `http://127.0.0.1:${base + 2}/`, home = `http://127.0.0.1:${base + 1}`; const ENDED = 'That code is no longer valid. Sign in again to get a new one.', REPLACED = 'Apple sent another code. Enter that one.', NEWS = 'Apple sent a new code.', READY = 'You can add more now or later.';
    const ROBIN = 'who=robin%40example.com&password=saved';
    const inView = (l) => l.evaluate((e) => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && r.height > 0; });
    const narrow = async (what) => { const w = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]); fact(`${what}: nothing is wider than the page`, w[0] <= w[1], w); };
    const sent = async (kind) => (await control('')).sent.filter((one) => one === kind).length;
    const again = page.getByRole('button', { name: 'Send a new code' }), sending = page.getByRole('button', { name: 'Sending…' }), ended = page.getByText(ENDED), ready = page.getByText(READY);
    const says = (text) => page.getByText(text, { exact: true }).count();
    const posts = []; page.on('request', (request) => { if (request.method() === 'POST' && /\/2fa$/.test(new URL(request.url()).pathname)) posts.push(request.url()); });
    const first = async () => { await page.goto(setup); await page.context().clearCookies(); await page.reload(); await wait(); for (let i = 0; i < 6 && !(await page.locator('#wiz-apple-id').count()); i += 1) { if (await page.locator('input[type=password]').count()) { const all = page.locator('input'); for (let n = 0; n < await all.count(); n += 1) await all.nth(n).fill((await all.nth(n).getAttribute('type')) === 'password' ? 'made-up password' : 'owner'); } await page.getByRole('button', { name: /Get started|Start|Continue|Create|Next|Sign in/i }).last().click(); await page.locator('#wiz-apple-id').waitFor({ timeout: 2500 }).catch(() => {}); } await page.getByText('Login created').waitFor({ state: 'detached', timeout: 15000 }); };
    const openSetup = async (query = '') => { await control(`first=1${query}&reset=1&calm=1&codes=none&where=setup&slow=120&lasts=600000&forget=1`); const another = page.getByRole('button', { name: 'Add another Apple Account' }); if (await another.count()) await another.click(); if (await code.count()) await page.getByRole('button', { name: /Back/ }).click(); await page.locator('#wiz-apple-id').waitFor(); await control('next=code&next='); await page.locator('#wiz-apple-id').fill('new@example.com'); await page.locator('#wiz-apple-pwd').fill('a password'); await page.locator('#wiz-apple-pwd').press('Enter'); await code.waitFor(); await wait(300); };
    const openForm = async (query = '') => { await control(`first=1${query}&reset=1&calm=1&codes=none&end=active&where=page&slow=120&lasts=600000&forget=1`); await page.goto(`${home}/apple`); await page.getByRole('button', { name: 'Add Apple Account' }).first().click(); await page.locator('#apple-id').fill('new@example.com'); await page.locator('#apple-pwd').fill('a password'); await control('next=code&next='); await page.locator('#apple-pwd').press('Enter'); await code.waitFor(); await wait(300); };

    // The same in all places that use the field: a slow answer, one that fails, and a press on another screen.
    const whileSending = async (name, submit, elsewhere) => {
      const sms = page.getByRole('button', { name: /^SMS to .*34$/ }), checks = await sent('2fa_validate'); posts.length = 0;
      const back = async () => { await again.waitFor({ timeout: 15000 }); await control('slow=120'); await wait(500); };
      await code.fill('111'); await control('slow=2500'); await again.click(); await sending.waitFor(); await code.fill('654321'); await code.press('Enter'); const isOff = await submit.isDisabled(); await shot(`${name}-sending`, code); await back();
      fact(`${name}, a code typed while a new one is on its way: it stays, and nothing was sent`, isOff && posts.length === 0 && await sent('2fa_validate') === checks && await code.inputValue() === '654321' && !(await submit.isDisabled()) && await says(NEWS) === 1, [isOff, posts, await code.inputValue(), await submit.isDisabled(), await says(NEWS)]);
      await code.fill('111111'); await control('slow=1200'); await sms.click(); await sending.waitFor(); await back();
      fact(`${name}, what stood there before the press goes, and it says where to look now`, await code.inputValue() === '' && await page.getByText(/Apple sent by SMS to .*34\./).count() === 1, [await code.inputValue()]);
      await code.fill('222222'); await control('slow=1200&next=silent'); await sms.click(); await sending.waitFor(); await code.fill('333333'); await back(); const why = page.getByText('SideLink could not reach Apple to send the SMS.');
      fact(`${name}, no new code came: what was typed stays, and it says why`, await code.inputValue() === '333333' && await why.count() === 1 && !(await submit.isDisabled()), [await code.inputValue(), await why.count()]); await shot(`${name}-not-sent`, code);
      await control(`sms=1&${elsewhere}`); await page.getByText(/Apple sent by SMS to .*12\./).waitFor(); await wait(300);
      fact(`${name}, an SMS asked for on another screen: this one says so, and what was typed for the code before goes`, await code.inputValue() === '' && await says(NEWS) === 1 && await why.count() === 0, [await code.inputValue(), await says(NEWS)]); await shot(`${name}-sent-elsewhere`, code); await narrow(name);
    };

    await step('Install', async () => {
      const at = new Date().toISOString(); await control(`reset=1&calm=1&codes=none&end=active&where=page&slow=120&lasts=600000&forget=1`);
      await page.route('**/api/ipas*', (route) => route.fulfill({ json: { ok: true, data: [{ id: 'ipa-1', filename: 'trail.ipa', originalName: 'trail.ipa', filePath: '', fileSize: 4_200_000, bundleId: 'com.example.trail', bundleName: 'Trail Log', bundleVersion: '1', bundleShortVersion: '2.4.1', minOsVersion: null, iconData: null, entitlements: {}, warnings: [], extensions: [], uploadedAt: at }] } }));
      await page.route(/\/api\/devices(\?.*)?$/, (route) => route.fulfill({ json: { ok: true, data: [{ udid: 'TEST-IPHONE-SIMULATED-0001', name: 'My iPhone', model: 'iPhone', productType: 'iPhone16,2', iosVersion: '27.0', connection: 'online', transport: 'usb', wifiAddress: null, paired: true }] } }));
      await page.route(/\/api\/apple\/accounts(\?.*)?$/, async (route) => { const answer = await route.fetch(); const body = await answer.json(); await route.fulfill({ response: answer, json: { ...body, data: body.data.filter((one) => one.appleId === 'robin@example.com') } }); });
      await page.route(/\/api\/install$/, async (route) => { await control('install=1'); const job = await (await page.request.get(`${home}/api/install/jobs/install-job`)).json(); await route.fulfill({ json: job }); });
      await page.goto(`${home}/apps`); await page.getByRole('button', { name: 'Install Trail Log' }).click(); await wait(900); await page.getByRole('button', { name: 'Install app', exact: true }).last().click(); await code.waitFor({ timeout: 15000 }); await again.waitFor();
      await whileSending('Install', page.getByRole('button', { name: 'Submit code' }), `where=page&${ROBIN}`); for (const one of ['**/api/ipas*', /\/api\/devices(\?.*)?$/, /\/api\/apple\/accounts(\?.*)?$/, /\/api\/install$/]) await page.unroute(one);
    });
    await step('Activity', async () => {
      await page.goto(`${home}/install`); await code.first().waitFor({ timeout: 15000 }); await again.waitFor(); await whileSending('Activity', page.getByRole('button', { name: 'Submit code' }), `where=page&${ROBIN}`);
    });
    await step('Card', async () => {
      await page.goto(`${home}/apple`); await page.getByRole('button', { name: 'Enter the code' }).click(); await code.waitFor(); await again.waitFor(); await whileSending('Card', page.getByRole('button', { name: 'Submit code' }), `where=page&${ROBIN}`);
      await page.goto(`${home}/apple`); await page.route('**/api/apple/accounts/*/code-request', async (route) => { await control(`used=1&where=page&${ROBIN}`); await wait(900); await route.continue(); });
      await page.getByRole('button', { name: 'Enter the code' }).click(); await wait(2200); fact('Card, a code somebody entered right before it was opened here: nobody is told to start over', await ended.count() === 0 && await page.getByRole('button', { name: 'Enter the code' }).count() === 0 && await code.count() === 0, await page.locator('main').innerText()); await shot('Card-just-used'); await page.unroute('**/api/apple/accounts/*/code-request');
    });
    await step('Form', async () => {
      await openForm(); await whileSending('Form', page.getByRole('button', { name: 'Submit code' }), 'where=page');
      await openForm(); let codes = await sent('2fa_trigger'); await control('slow=2000&used=1&where=page'); await wait(200); await again.click(); await code.waitFor({ state: 'detached', timeout: 15000 }); await control('slow=120'); await wait(900);
      fact('Form, a new code asked for while the right one is checked elsewhere: none is sent, and the account is there', await sent('2fa_trigger') === codes && await ended.count() === 0 && await page.locator('#apple-pwd').count() === 0 && await page.getByText('new@example.com').count() > 0, [codes, await sent('2fa_trigger'), await page.locator('main').innerText()]);
      await openForm(); codes = await sent('2fa_trigger'); await code.fill('111111'); await control('slow=1500&next=fine&next=code&used=1&where=page'); await wait(200); await again.click(); await sending.waitFor(); await again.waitFor({ timeout: 15000 }); await control('slow=120'); await wait(500);
      fact('Form, when Apple then asks for another code: only that one is sent, and it says so', await sent('2fa_trigger') === codes + 1 && await says(REPLACED) === 1 && await code.inputValue() === '' && await ended.count() === 0 && await code.evaluate((e) => e === document.activeElement), [codes, await sent('2fa_trigger'), await says(REPLACED), await code.inputValue()]); await shot('Form-another-code', code);
      await openForm('&lasts=4000'); await code.fill('111111'); await control('slow=4000&next=wrongcode'); await code.press('Enter'); const late = page.getByText('That code was wrong, and there is no time left for another one. Sign in again to get a new code.'); await wait(3500); const stays = await code.count() === 1; await late.waitFor({ timeout: 9000 }); await wait(300); fact('Form, a wrong code right before the end: the field stays until the answer, and then it says both', stays && await code.count() === 0 && await inView(late), [stays]); await shot('Form-wrong-and-too-late');
      await openForm('&lasts=4000'); await control('slow=2500&used=1&where=page'); await wait(4300); fact('Form, the right code right before the end, in another place: the field stays while Apple looks at it', await code.count() === 1 && await ended.count() === 0, await page.locator('main').innerText()); await code.waitFor({ state: 'detached', timeout: 15000 }); await control('slow=120'); await wait(900); fact('Form, and then the account is there', await ended.count() === 0 && await page.getByText('new@example.com').count() > 0);
    });
    await step('Setup', async () => {
      await first(); await openSetup(); await whileSending('Setup', page.getByRole('button', { name: 'Submit code' }), 'where=setup');
      await openSetup(); let codes = await sent('2fa_trigger'); await control('slow=2000&used=1&where=setup'); await wait(200); await again.click(); await ready.waitFor({ timeout: 20000 }); await control('slow=120'); fact('Setup, a new code asked for while the right one is checked elsewhere: none is sent, and it is signed in', await sent('2fa_trigger') === codes && await ended.count() === 0, [codes, await sent('2fa_trigger')]); await shot('Setup-signed-in-meanwhile');
      await openSetup(); await control('next=fine&next=code&used=1&where=setup'); await page.getByText(REPLACED).waitFor({ timeout: 9000 }); await wait(300); fact('Setup, Apple asks for another code after one entered elsewhere: the field stays and says so', await code.count() === 1 && await ended.count() === 0); await shot('Setup-another-code');
      await openSetup(); await page.route('**/api/apple/code-requests/**', (route) => route.abort()); await control('used=1&where=setup'); await wait(1200); await control('forget=1&where=setup'); await wait(500); await page.unroute('**/api/apple/code-requests/**'); await page.evaluate(() => window.dispatchEvent(new Event('focus'))); await ended.waitFor(); fact('Setup, an account added and removed while this page slept: nobody is told that it is ready', await ready.count() === 0 && await code.count() === 0); await shot('Setup-removed-meanwhile');
    });
  };
  await S4({ page, base, width, control, step, fact, wait, code, shot });
 };
 const RUNS = [[47940, 1280], [47950, 390]]; return Promise.all(RUNS.map((run) => one(...run)));
};
(async () => {
  const browser = await chromium.launch(); const context = await browser.newContext(); const results = await look(await context.newPage()); await browser.close();
  for (const lines of results) console.log(lines.join('\n'));
  const good = results.every((lines) => lines.length === 1 && / 34 ok$/.test(lines[0])); console.log(good ? 'GOOD' : 'BAD'); process.exit(good ? 0 : 1);
})();
