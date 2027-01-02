// The question before an Apple Account goes, for an account that is locked, has to wait, waits for a code, or is fine.
const { chromium } = require(process.env.PLAYWRIGHT);
(async () => {
  const browser = await chromium.launch(); const out = []; const DIR = process.env.RUNNER_TEMP + '/pictures'; require('node:fs').mkdirSync(DIR, { recursive: true });
  for (const [base, width] of [[47900, 1280], [47910, 390]]) {
    for (const [port, who, name, says, code] of [
      [3, 'locked.account@example.com', 'locked', 'It stays locked at Apple, also when you add it again.', 0],
      [3, 'signed.in.too.often@example.com', 'paused', 'When you add it again, you can still sign in only after', 0],
      [4, 'robin@example.com', 'waits', 'signing in again does not bring it back.', 1],
    ]) {
      const page = await (await browser.newContext()).newPage(); page.setDefaultTimeout(8000); await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
      try {
        await page.goto(`http://127.0.0.1:${base + port}/`); await page.waitForTimeout(700); await page.locator('input').nth(0).fill('owner'); await page.locator('input[type=password]').first().fill('made-up password'); await page.keyboard.press('Enter'); await page.waitForTimeout(1200);
        await page.goto(`http://127.0.0.1:${base + port}/apple`); await page.getByText(who).first().waitFor();
        const index = await page.evaluate((mail) => { const all = [...document.querySelectorAll('button')].filter((b) => b.textContent.trim() === 'Remove'); return all.findIndex((b) => { let e = b; while ((e = e.parentElement)) if (e.textContent.includes(mail)) return e.querySelectorAll('button').length < 8 && [...e.querySelectorAll('button')].filter((x) => x.textContent.trim() === 'Remove').length === 1; return false; }); }, who);
        await page.getByRole('button', { name: 'Remove', exact: true }).nth(index).click(); const dialog = page.getByRole('dialog'); await dialog.waitFor(); await page.waitForTimeout(400); await page.screenshot({ path: `${DIR}/${width}-remove-${name}.png` });
        const text = await dialog.innerText(); const wide = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
        const ok = text.includes(who) && text.includes(says) && wide && (text.includes('The sign-in that is waiting for a code from Apple') ? 1 : 0) === code; out.push(`${ok ? 'ok  ' : 'FAIL'} ${width} ${name}${ok ? '' : ' | ' + text}`);
      } catch (error) { await page.screenshot({ path: `${process.env.RUNNER_TEMP}/stopped-${width}-remove-${name}.png` }); out.push(`FAIL ${width} ${name} ${String(error).slice(0, 300)}`); }
      await page.context().close();
    }
  }
  await browser.close(); console.log(out.join('\n')); const good = out.length === 6 && out.every((line) => line.startsWith('ok')); console.log(good ? 'GOOD' : 'BAD'); process.exit(good ? 0 : 1);
})();
