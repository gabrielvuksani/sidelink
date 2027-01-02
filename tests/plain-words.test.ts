// A short name from the program, such as `waiting_2fa`, never goes on a screen as it is. It gets words of its own, and an unknown one too.
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { CERTIFICATE_ENDS_SOON_DAYS, isCertificateOver } from '../src/shared/certificate';
import { certificateStatus, deviceModelText, sourceCategoryText, teamText } from '../src/client/src/lib/plain-words';
import { PIPELINE_STEPS, stepLabel } from '../src/shared/constants';

function filesIn(folder: string, ends: RegExp): string[] {
  return fs.readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((file) => ends.test(file)).map((file) => path.join(folder, file));
}
const places = (files: string[], raw: RegExp) => files.flatMap((file) =>
  fs.readFileSync(file, 'utf8').split('\n').flatMap((line, index) => (raw.test(line) ? [`${file}:${index + 1} ${line.trim()}`] : [])));

it('makes no text out of a raw value in the phone app', () => {
  const files = filesIn('ios-helper/SidelinkHelper/Sources/App', /\.swift$/);
  expect(files.length).toBeGreaterThan(30);
  expect(places(files, /\.capitalized\b|replacingOccurrences\(of: "_"/)).toEqual([]);
});

it('makes no text out of a raw value on the page or in the desktop app', () => {
  const files = [...filesIn('src/client/src', /\.tsx?$/), ...filesIn('src/desktop', /\.ts$/)];
  expect(files.length).toBeGreaterThan(50);
  // Taking a short name apart at its line, or printing a type, a level or a status between tags.
  expect(places(files, /replace(All)?\((\/_\/g?|'_'|"_"), ' '\)|(>\s*|· )\{\w+\.(accountType|status|level|category|kind)\}/)).toEqual([]);
});

it('has words for each short name, and for one it does not know', () => {
  expect(PIPELINE_STEPS.map(({ key }) => stepLabel(key))).toEqual(['Check the app', 'Sign in', 'Set up at Apple', 'Sign the app', 'Install', 'Confirm']);
  expect(stepLabel('notarize_app')).toBe('Another step');
  expect(['photo-video', 'games', 'Emulators', '', undefined].map(sourceCategoryText)).toEqual(['Photo & Video', 'Games', 'Emulators', null, null]);
  expect(['free', 'paid', 'unknown', undefined].map((type) => teamText('Personal Team', type as never))).toEqual(['Personal Team · Free', 'Personal Team · Paid', 'Personal Team', 'Personal Team']);
  expect([deviceModelText('iPhone16,1', 'iPhone 15 Pro'), deviceModelText('iPhone16,1', 'iPhone16,1'), deviceModelText('iPad14,3', ''), deviceModelText('Unknown', 'Unknown')])
    .toEqual(['iPhone 15 Pro', 'iPhone', 'iPad', null]);
});

it('says how a certificate stands, and "Valid" only while Apple shows it', () => {
  const now = Date.parse('2026-07-20T12:00:00.000Z');
  const in300 = '2027-05-16T12:00:00.000Z'; const inTwo = '2026-07-22T11:00:00.000Z'; const before = '2026-07-19T12:00:00.000Z';
  const status = (expiresAt: string, change: object = {}) => certificateStatus({ expiresAt, ...change }, now);
  // No date is not a good one.
  expect(status('no date')).toBe('End date not known');
  expect(status('no date', { notSeenSince: '2026-01-01T00:00:00.000Z' })).toBe('Not seen at Apple');
  expect([status(in300), status(inTwo), status(before)]).toEqual(['Valid', 'Ends soon', 'Expired']);
  expect([status('2026-07-27T12:00:00.000Z'), status('2026-07-27T12:00:01.000Z')]).toEqual(['Ends soon', 'Valid']);
  // The iPhone app cannot read the number, so it has the same one.
  const phone = fs.readFileSync('ios-helper/SidelinkHelper/Sources/App/Models.swift', 'utf8');
  expect(Number(/static let endsSoonDays = (\d+)/.exec(phone)?.[1])).toBe(CERTIFICATE_ENDS_SOON_DAYS);
  expect([status(in300, { notSeenSince: before }), status(inTwo, { notSeenSince: before }), status(before, { notSeenSince: before })]).toEqual(['Not seen at Apple', 'Not seen at Apple', 'Expired']);
  expect(status(in300, { notSeenSince: before, revokedAt: before })).toBe('Ended early');
  // Only these two are over, and then there is nothing to replace.
  for (const expiresAt of [in300, inTwo, before]) for (const change of [{}, { notSeenSince: before }, { revokedAt: before }]) {
    expect(isCertificateOver({ expiresAt, ...change }, now)).toBe(['Expired', 'Ended early'].includes(status(expiresAt, change)));
  }
});
