// What the phone really answers, through the server and onto the page.
import { describe, expect, it } from 'vitest';
import { formatJobError } from '../src/client/src/lib/errors';
import { installError } from '../src/server/adapters/install-error';
import { describeError } from '../src/server/utils/errors';

/** As pymobiledevice3 prints it: iOS names the kind of fault, then the path, then a code with a text. */
const fromPhone = (code: string, text: string, kind = 'ApplicationVerificationFailed') =>
  `Traceback (most recent call last):\n  File "installation_proxy.py", line 99\npymobiledevice3.exceptions.AppInstallError: ${kind}: Failed to verify code signature of /private/var/installd/Library/Caches/com.apple.mobile.installd.staging/temp.0xab12/extracted/Payload/Notes.app : ${code} (${text})`;
const shown = (output: string) => { const { title, description } = formatJobError(describeError(installError(output))); return `${title} ${description}`; };

describe('when the phone refuses an app', () => {
  it.each([
    ['0xe8008015', 'A valid provisioning profile for this executable was not found.'], ['0xe8008012', 'This provisioning profile cannot be installed on this device.'],
    ['0xe8008011', 'This provisioning profile has expired.'], ['0xe8008005', 'This provisioning profile is malformed.'], ['0xE8008003', 'This provisioning profile is malformed.'],
  ])('because of the profile (%s), it says so and that SideLink gets a new one', (code, text) => {
    expect(installError(fromPhone(code, text)).code).toBe('PROFILE_REFUSED');
    expect(shown(fromPhone(code, text))).toBe('The device did not accept the Apple profile of this app. Try again. SideLink then asks Apple for a new one.');
  });

  it.each([
    ['0xe8008001', 'An unknown error has occurred.', /refused the signature.*without its extensions/],
    ['0xe8008017', 'A signed resource has been added, modified, or deleted.', /refused the signature/],
    ['0xe800801c', 'No code signature found.', /refused the signature/],
    ['0xe8008016', 'The executable was signed with invalid entitlements.', /wants something Apple does not allow it with this Apple Account/],
    ['0xe8008018', 'The identity used to sign the executable is no longer valid.', /certificate is no longer valid.*checks it with Apple first/],
    ['0xe8008021', 'The maximum number of apps for free development profiles has been reached.', /already has as many apps as a free Apple Account may have.*Deactivate one/],
  ])('%s says what it means and promises no new profile', (code, text, expected) => {
    expect(installError(fromPhone(code, text)).code).toBe('APP_INSTALL_FAILED');
    expect(shown(fromPhone(code, text))).toMatch(expected);
    expect(shown(fromPhone(code, text))).not.toMatch(/new one|registers the (?:phone|device)/);
  });

  it('shows the last line of anything else', () => {
    expect(shown('starting\nThe disk is full')).toMatch(/^The disk is full/);
    expect(shown(fromPhone('', 'x', 'DeviceOSVersionTooLow'))).toMatch(/needs a newer iOS/);
  });
});
