// Presses the keys a person would press on the real page. Only Apple is made up.
const { chromium } = require(process.env.PLAYWRIGHT);
const press = async main => {
 const one = async (base, width, name) => { const context = await main.context().browser().newContext(); const page = await context.newPage(); try { return await facts(page, base, width, name); } catch (error) { return [name, width, 'STOPPED', String(error).slice(0, 300)]; } finally { await context.close(); } };
 const facts = async (page, base, width, name) => {
  const out = []; let bad = 0; const LONG = 'unknown.with.a.very.long.address.that.goes.on.and.on@mail.example.com';
  page.setDefaultTimeout(4000); let size = '';
  const fact = (what, ok, got) => { if (!ok) bad += 1; out.push(`${ok ? 'ok  ' : 'FAIL'} ${size} ${what}${ok ? '' : ` | got ${JSON.stringify(got)}`}`); };
  const step = async (what, run) => { try { await run(); } catch (error) { fact(what, false, String(error).split('\n')[0].slice(0, 160)); } };
  const control = async (query) => JSON.parse(await (await page.request.get(`http://127.0.0.1:${base + 9}/?` + query)).text());
  const wait = (ms = 700) => page.waitForTimeout(ms);
  const at = () => page.evaluate(() => { const e = document.activeElement; return e === document.body ? 'nothing' : (e.id || e.getAttribute('aria-label') || e.textContent).trim().slice(0, 60); });
  const listen = () => page.evaluate(() => { window.heard = []; window.ear?.disconnect(); window.ear = new MutationObserver((all) => { for (const m of all) for (const n of m.addedNodes) if (n.nodeType === 1) for (const e of [n, ...n.querySelectorAll('[role=alert]')]) if (e.getAttribute('role') === 'alert' && e.textContent) window.heard.push(e.textContent.trim()); }); window.ear.observe(document.body, { childList: true, subtree: true }); });
  const heard = (words) => page.evaluate((w) => window.heard.filter((t) => new RegExp(w).test(t)), words);
  const once = async (what, words) => { const all = await heard(words); fact(`${what}: it is said once`, all.length === 1, await page.evaluate(() => window.heard)); };
  const focus = async (what, want) => { const now = await at(); fact(`${what}: the focus is on ${want}`, want instanceof RegExp ? want.test(now) : now === want, now); };
  const login = async () => { if (await page.locator('input[type=password]').count()) { await page.locator('input').nth(0).fill('owner'); await page.locator('input[type=password]').first().fill('made-up password'); await page.keyboard.press('Enter'); await wait(1000); } };
  const code = page.locator('input[autocomplete=one-time-code]');
  const card = () => page.locator('.sl-card').filter({ hasText: LONG }).first();
  const open = async (end) => { await control(`reset=1&calm=1&end=${end}`); await page.goto(`http://127.0.0.1:${base + 1}/apple`); await card().waitFor(); await wait(500); await listen(); };
  const press = async (name, key = 'Enter') => { const button = card().getByRole('button', { name }); await button.focus(); await page.keyboard.press(key); };
  await page.route('**/api/system/helper/doctor*', async (route) => { const answer = await route.fetch(); const body = await answer.json(); await route.fulfill({ response: answer, json: { ...body, data: { ...body.data, appleAuthReady: true } } }); });
  await page.goto(`http://127.0.0.1:${base + 1}/`); await page.context().clearCookies(); await page.reload(); await wait(); await login();
  {
    size = String(width); await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
    await step('The card signs in without a code', async () => {
      await open(''); await control('slow=600'); await press('Sign in again'); await wait(250); fact('Card: it says that it signs in', await card().getByText('Signing in...').count() === 1); await focus('Card, while it signs in', /Signing in|^sign-in-/);
      await page.getByText(`Signed in as ${LONG}`).waitFor(); await control('slow=120'); await wait(1200);
      fact('Card: "Signing in..." ends with the answer', await card().getByText('Signing in...').count() === 0 && await card().getByRole('button', { name: 'Remove' }).isEnabled(), await card().innerText());
      await once('Card, signed in', 'Signed in as'); await focus('Card, signed in', /^account-|^unknown\.with/);
      const wide = await page.evaluate(() => [...document.querySelectorAll('.sl-toast-stack p')].map((e) => [e.scrollWidth, e.clientWidth, Math.round(e.getBoundingClientRect().right), innerWidth]));
      fact('Card: the whole address fits in the message', wide.length > 0 && wide.every(([need, has, right, page]) => need <= has + 1 && right <= page), wide);
    });
    await step('The card fails', async () => {
      await open(''); await control('next=silent'); await press('Sign in again'); await wait(1300); await once('Card, no answer', 'did not|answer'); await focus('Card, no answer', /^sign-in-|Sign in again/);
    });
    await step('The card asks for a code', async () => {
      await open(''); await control('next=code&next='); await press('Sign in again'); await code.waitFor(); await wait(300); await focus('Card, a code is open', /-code$/);
      await control('next=wrongcode'); await code.fill('123456'); await listen(); await press('Submit code', 'Space'); await wait(900); await once('Card, a wrong code', 'wrong|code'); await focus('Card, a wrong code', /-code$/);
      await press(/SMS to .*34/); await page.getByText('Apple sent a new code.').waitFor(); await wait(200); await focus('Card, after the SMS', /-code$/);
      await press('Send a new code'); await wait(900); await focus('Card, after another code', /-code$/);
      await control('next=silent'); await listen(); await press('Send a new code'); await wait(900); await once('Card, no new code', 'code|answer|reach'); await focus('Card, no new code', /Send a new code/);
      await control('next=&next=silent'); await code.fill('123456'); await listen(); await code.press('Enter'); await wait(1200); await once('Card, Apple took the code and then said nothing', 'code|answer'); await focus('Card, Apple took the code and then said nothing', /^sign-in-|Sign in again/);
      await open(''); await control('next=code&next='); await press('Sign in again'); await code.waitFor(); await control('next='); await code.fill('123456'); await listen(); await code.press('Enter'); await page.getByText(`Signed in as ${LONG}`).waitFor(); await wait(1000); await once('Card, signed in with a code', 'Signed in as'); await focus('Card, signed in with a code', /^account-|^unknown\.with/);
    });
    await step('A pause while a code is open', async () => {
      await open(''); await control('next=code&next=pause'); await press('Sign in again'); await wait(1300); const words = await card().innerText(); const said = (words.match(/wants SideLink to wait/gi) ?? []).length; fact('Card, a pause: it is said once on the card', said === 1, words);
    });
    await step('The form of an account', async () => {
      const fill = async (next) => { await page.locator('#apple-pwd').fill('another password'); await control(next); await listen(); await page.getByRole('button', { name: 'Sign in', exact: true }).focus(); await page.keyboard.press('Space'); };
      await open('password'); await press(/Enter the password|Check the address/); await wait(300); await focus('Form, opened', 'apple-pwd');
      await fill('next=silent'); await wait(900); await once('Form, no answer', 'did not|answer'); await focus('Form, no answer', 'apple-pwd');
      await fill('next=code&next='); await code.waitFor(); await control('next=&next=silent'); await code.fill('123456'); await listen(); await code.press('Enter'); await wait(1300); await once('Form, Apple took the code and then said nothing', 'code|answer'); await focus('Form, Apple took the code and then said nothing', 'apple-pwd');
      await control('calm=1'); await fill('next=code&next='); await code.waitFor(); await control('next=locked'); await code.fill('123456'); await code.press('Enter'); await page.getByRole('checkbox').waitFor(); await wait(300); fact('Form, a lock at the code: the focus is on the box', await page.evaluate(() => document.activeElement.type === 'checkbox'), await at()); await page.locator('#apple-pwd').fill('a new password'); const send = page.getByRole('button', { name: 'Sign in', exact: true }); const before = await send.isDisabled(); await page.getByRole('checkbox').check(); fact('Form, locked: nothing is sent before the tick, and after it that works', before && await send.isEnabled(), before); await page.goto(`http://127.0.0.1:${base + 1}/apple`); await card().waitFor(); await wait(500); await press('Sign in after unlocking'); await wait(400); fact('Form, opened for a locked account: it asks for the tick at once', await page.getByRole('checkbox').count() === 1);
      await open('password'); await press(/Enter the password|Check the address/); await wait(300); await fill('next='); await page.locator('#apple-pwd').waitFor({ state: 'detached' }); await wait(900); await once('Form, signed in', 'Signed in'); await focus('Form, signed in', /^account-|^unknown\.with/);
      await page.getByRole('button', { name: 'Add Apple Account' }).first().focus(); await page.keyboard.press('Enter'); await wait(300); await page.getByRole('button', { name: 'Cancel' }).focus(); await page.keyboard.press('Enter'); await wait(300); await focus('Form, cancelled', /add-apple-account|Add Apple Account/);
    });
    await step('A code that is over', async () => {
      const waits = async () => { await open(''); await control('next=code&next='); await press('Sign in again'); await code.waitFor(); await card().getByRole('button', { name: 'Cancel' }).click(); await card().getByRole('button', { name: 'Enter the code' }).waitFor(); return (await control('')).sent.length; };
      let before = await waits(); await press('Enter the code'); await code.waitFor(); fact('Code, opened again: nothing was sent', (await control('')).sent.length === before, before); await card().getByRole('button', { name: 'Cancel' }).click();
      await control('codes=none'); await listen(); await press('Enter the code'); await page.getByText('That code is no longer valid.').waitFor(); await wait(300);
      fact('Code, over when it is opened: nothing was sent', (await control('')).sent.length === before, (await control('')).sent); await once('Code, over when it is opened', 'no longer valid'); await focus('Code, over when it is opened', /^sign-in-|Sign in again/); fact('Code, over when it is opened: signing in again is a press of its own', await card().getByRole('button', { name: 'Sign in again' }).count() === 1, await card().innerText());
      before = await waits(); await press('Enter the code'); await code.waitFor(); await control('codes=none&over=1'); await code.waitFor({ state: 'detached' }); await wait(300);
      fact('Code, over while its field is open: the field goes, and the card says why', /Nobody entered the code/.test(await card().innerText()) && (await control('')).sent.length === before, await card().innerText()); await focus('Code, over while its field is open', /^sign-in-|Sign in again/);
    });
    await step('A sign-in that was cut off', async () => {
      await control('codes=none&reset=1&calm=1&end=active&unknown=61'); await page.goto(`http://127.0.0.1:${base + 1}/apple`); await card().waitFor(); await wait(500);
      fact('Cut off: the card says what SideLink does not know, and not that Apple has locked it', /does not know what Apple said/.test(await card().innerText()) && !/Apple has locked/.test(await card().innerText()), await card().innerText());
      await press('Sign in again'); await wait(400); const box = page.getByRole('checkbox', { name: /I could sign in at account.apple.com/ }), send = page.getByRole('button', { name: 'Sign in', exact: true }); await page.locator('#apple-pwd').fill('a password'); const isHeld = await send.isDisabled(); await box.check();
      fact('Cut off: the form asks for a word first, and then goes on', isHeld && await send.isEnabled() && (await control('')).sent.length === 0, isHeld); await send.click(); await page.locator('#apple-pwd').waitFor({ state: 'detached' }); await wait(900); fact('Cut off: with that word it signs in', /Signed in/.test(await card().innerText()) && !/cut off/.test(await card().innerText()), await card().innerText());
    });
  }
  await step('Setup', async () => {
    size = String(width); await page.setViewportSize({ width, height: width === 390 ? 844 : 800 }); await control('reset=1&calm=1'); await page.goto(`http://127.0.0.1:${base + 2}/`); await page.context().clearCookies(); await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); }); await page.reload(); await wait();
    for (let i = 0; i < 6 && !(await page.locator('#wiz-apple-id').count()); i += 1) { if (await page.locator('input[type=password]').count()) { const all = page.locator('input'); for (let n = 0; n < await all.count(); n += 1) await all.nth(n).fill((await all.nth(n).getAttribute('type')) === 'password' ? 'made-up password' : 'owner'); } await page.getByRole('button', { name: /Get started|Start|Continue|Create|Next|Sign in/i }).last().click(); await page.locator('#wiz-apple-id').waitFor({ timeout: 2500 }).catch(() => {}); }
    await page.locator('#wiz-apple-id').fill(`setup${width}@example.com`); await page.locator('#wiz-apple-pwd').fill('a password'); await control('next=code&next='); await page.locator('#wiz-apple-pwd').press('Enter'); await code.waitFor();
    await page.getByRole('button', { name: /SMS to .*12/ }).focus(); await page.keyboard.press('Enter'); await page.getByText('Apple sent a new code.').waitFor(); await wait(200); await focus('Setup, after the SMS', /-code$/);
    await control('next=&next=silent'); await code.fill('123456'); await code.press('Enter'); await wait(1300); await focus('Setup, Apple took the code and then said nothing', 'wiz-apple-pwd');
    await control('reset=1&calm=1'); await listen(); await page.locator('#wiz-apple-pwd').fill('a password'); await page.locator('#wiz-apple-pwd').press('Enter'); await page.getByText('You can add more now or later.').waitFor(); await wait(500); await focus('Setup, signed in', /wiz-apple-done|^Signed in/); fact('Setup, signed in: nothing says it a second time', (await heard('Signed in')).length === 0, await heard('Signed in'));
    await page.getByRole('button', { name: 'Add another Apple Account' }).focus(); await page.keyboard.press('Enter'); await wait(300); await focus('Setup, one more', 'wiz-apple-id');
  });
  return [`${name} ${width}: `+`FACTS: ${out.length - bad} ok, ${bad} FAIL`, ...out.filter((line) => line.startsWith('FAIL'))];
}
 return Promise.all([[47900, 1280, 'page'], [47910, 390, 'page']].map((run) => one(...run)));
};
(async () => {
  const browser = await chromium.launch(); const context = await browser.newContext();
  const results = await press(await context.newPage()); await browser.close();
  for (const lines of results) console.log(lines.join('\n'));
  const good = results.every(([first]) => / 0 FAIL$/.test(first) && !/: 0 ok/.test(first)); console.log(good ? 'GOOD' : 'BAD'); process.exit(good ? 0 : 1);
})();
