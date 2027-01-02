// Activity shows what the server says. Every message the server can end a job
// with is read from its source and sent through the same function as on the page.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatJobError, getErrorMessage, summarizeJobError } from '../src/client/src/lib/errors';
import { AppleAuthError, describeError, WeeklyAppIdLimitError } from '../src/server/utils/errors';

const SERVER = path.resolve(__dirname, '../src/server');
const shown = (text: string) => { const { title, description } = formatJobError(text); return `${title} ${description}`.trim(); };

/** The first text in each `new SomethingError(...)`, with X for what is filled in. */
function serverMessages(): Array<[string, string]> {
  const found: Array<[string, string]> = [];
  for (const file of fs.readdirSync(SERVER, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts') && !name.startsWith('routes'))) {
    const source = fs.readFileSync(path.join(SERVER, file), 'utf8');
    for (const match of source.matchAll(/(?:new \w*Error|super)\(\s*(?:'[A-Z0-9_]+',\s*|[A-Z_]+,\s*)?(?:\/\/[^\n]*\n\s*)?((?:(?:'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)\s*\+?\s*)+)/g)) {
      const text = [...match[1].matchAll(/'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g)]
        .map((part) => (part[1] ?? part[2]).replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, 'X').replace(/\\(.)/g, '$1')).join('');
      if (/ /.test(text)) found.push([file, text]);
    }
  }
  return found;
}

/** Jobs saved by older versions still hold these. They say nothing to a person. */
const SAVED_BEFORE = [
  ['2FA code was not submitted within 10 minutes', 'No code was entered in time. Start again and enter the code from Apple within ten minutes.'],
  ['Device not connected', 'The device is not connected. Connect it with a cable, or bring it to the same Wi-Fi, and try again.'],
  ['The selected device is no longer connected', 'The device is not connected. Connect it with a cable, or bring it to the same Wi-Fi, and try again.'],
  ['IPA not found', 'The app file is gone. Upload it again, then start again.'],
  ['IPA source is no longer available', 'The app file is gone. Upload it again, then start again.'],
  ['Server restarted during pipeline execution', 'SideLink was restarted in the middle of this. Start it again.'],
];

describe('what Activity says about a failed job', () => {
  const messages = serverMessages();

  it('was read from the server', () => {
    expect(messages.length).toBeGreaterThan(80);
    const all = messages.map(([, text]) => text).join('\n');
    for (const known of ['no room for another certificate', 'replace the certificate there', 'could not sign X', 'Nothing was installed']) expect(all).toContain(known);
  });

  it('is what the server said, word for word', () => {
    for (const [file, text] of messages) expect(shown(text), file).toBe(text.replace(/\s+/g, ' ').trim());
  });

  it.each(SAVED_BEFORE)('says a text saved by an older version in other words: %s', (saved, words) => expect(summarizeJobError(saved)).toBe(words));

  it('never tells anybody to remove an app when Apple refuses a new App ID', () => {
    expect(shown(new WeeklyAppIdLimitError().message)).toMatch(/weekly App ID limit.*Try again in a few days/);
    expect(shown(new WeeklyAppIdLimitError().message)).not.toMatch(/remove/i);
  });

  it('includes what to do, when the server knows', () => {
    expect(shown(describeError(new AppleAuthError('X', 'Apple has locked this Apple Account', 'Unlock it at iforgot.apple.com, then sign in again.'))))
      .toBe('Apple has locked this Apple Account. Unlock it at iforgot.apple.com, then sign in again.');
  });

  it.each([
    ['Traceback (most recent call last):\n  File "x.py", line 1\npymobiledevice3.exceptions.AppInstallError: 0xe8008001 failed', /refused the signature/],
    ['0xe800801c (No code signature found.)', /refused the signature/],
    ['Traceback (most recent call last):\n  File "x.py", line 1\nValueError: the disk is full', /^the disk is full$/],
    ['', /without a reason/],
  ])('translates what only a program would say: %s', (text, expected) => expect(shown(text)).toMatch(expected));
});

describe('one line about a failed job', () => {
  it('says what went wrong and what to do', () => {
    const locked = describeError(new AppleAuthError('APPLE_AUTH_ACCOUNT_LOCKED', 'Apple has locked this Apple Account', 'Unlock it at iforgot.apple.com, then sign in again.'));
    expect(summarizeJobError(locked)).toBe('Apple has locked this Apple Account. Unlock it at iforgot.apple.com, then sign in again.');
    expect(summarizeJobError('Device not connected')).toBe('The device is not connected. Connect it with a cable, or bring it to the same Wi-Fi, and try again.');
    expect(summarizeJobError('Apple did not answer')).toBe('Apple did not answer');
  });
});

it('says in its own words that the connection was lost', () => {
  for (const browser of ['Failed to fetch', 'Load failed', 'NetworkError when attempting to fetch resource.']) expect(getErrorMessage(new TypeError(browser))).toMatch(/^SideLink did not answer/);
  expect(getErrorMessage(new TypeError('x is not a function'))).toBe('x is not a function');
});
