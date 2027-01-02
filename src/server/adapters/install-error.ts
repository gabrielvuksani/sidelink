// ─── What a phone says when it refuses an app ───────────────────────
// The numbers and their meaning are Apple's, as ios-deploy lists them.

import { DeviceError } from '../utils/errors';

/** The provisioning profile is malformed, expired, for other phones or not there. */
const PROFILE_CODES = new Set(['03', '04', '05', '06', '07', '08', '10', '11', '12', '13', '15', '1a', '1e']);

const SIGNATURE_REFUSED: [message: string, action: string] = [
  'The device refused the signature.',
  'This happens most with apps that have several extensions, on a free Apple Account. Install the app without its extensions.',
];
const APP_ASKS_TOO_MUCH: [message: string, action: string] = [
  'The device refused what the app asks for.',
  'The app wants something Apple does not allow it with this Apple Account. Some of that needs a paid Apple Developer account.',
];

/** Everything else SideLink can say something useful about. */
const REASONS: Record<string, [message: string, action?: string]> = {
  '0xe8008001': SIGNATURE_REFUSED,
  '0xe8008014': SIGNATURE_REFUSED,
  '0xe8008016': APP_ASKS_TOO_MUCH,
  '0xe8008017': SIGNATURE_REFUSED,
  '0xe8008018': ['The certificate is no longer valid.', 'Try again. SideLink checks it with Apple first.'],
  '0xe8008019': SIGNATURE_REFUSED,
  '0xe800801c': SIGNATURE_REFUSED,
  '0xe8008021': ['This device already has as many apps as a free Apple Account may have on it.', 'Deactivate one in Apps, then try again.'],
  ApplicationVerificationFailed: SIGNATURE_REFUSED,
  MismatchedApplicationIdentifierEntitlement: APP_ASKS_TOO_MUCH,
  PackageInspectionFailed: ['The app file is damaged.', 'Download it again.'],
  DeviceOSVersionTooLow: ['This app needs a newer iOS than the device has.'],
};

/** Reads the output of the phone tool, without its boxes and tracebacks. */
export function installError(output: string): DeviceError {
  const cleaned = output
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/[╭╮╰╯│─┼┤├┬┴]+/g, ' ');
  const reported = cleaned.match(/AppInstallError:\s*(.+)/s)?.[1].replace(/\s+/g, ' ').trim();
  if (!reported) {
    const lastLine = output.trim().split('\n').filter(line => line.trim()).pop()?.trim();
    return new DeviceError('APP_INSTALL_FAILED', lastLine?.slice(0, 200) ?? 'The device did not install the app and gave no reason.');
  }

  const code = reported.match(/0xe8008[0-9a-f]{3}/i)?.[0].toLowerCase();
  if (code && PROFILE_CODES.has(code.slice(-2))) {
    return new DeviceError('PROFILE_REFUSED', 'The device did not accept the Apple profile of this app.', 'Try again. SideLink then asks Apple for a new one.');
  }
  const kind = reported.match(/^(\w+):/)?.[1];
  const [message, action] = REASONS[code ?? ''] ?? REASONS[kind ?? ''] ?? [reported.slice(0, 300)];
  return new DeviceError('APP_INSTALL_FAILED', message, action);
}
