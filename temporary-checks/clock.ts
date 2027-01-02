// Sets the clock of this throwaway computer while the real gate runs, and puts it back. Never run it anywhere else.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SignInGuard } from '../src/server/apple/sign-in-guard';
import { SignInNotes } from '../src/server/apple/sign-in-notes';
import { Database } from '../src/server/state/database';
import { createEncryptionProvider } from '../tests/support/encryption';

if (!process.env.GITHUB_ACTIONS) throw new Error('Only on a throwaway computer');
const run = (command: string, ...args: string[]) => execFileSync(command, args, { stdio: 'pipe' }).toString();
const quiet = (command: string, ...args: string[]) => { try { run(command, ...args); } catch (error) { console.log(`     (${command} ${args.join(' ')}: ${String(error).split('\n')[0]})`); } };
if (process.platform === 'darwin') quiet('sudo', 'systemsetup', '-setusingnetworktime', 'off');
if (process.platform === 'linux') quiet('sudo', 'timedatectl', 'set-ntp', 'false');
if (process.platform === 'win32') quiet('powershell', '-NoProfile', '-Command', 'Stop-Service w32time -Force -ErrorAction SilentlyContinue; Set-Service w32time -StartupType Disabled; Stop-Service vmictimesync -Force -ErrorAction SilentlyContinue; Set-Service vmictimesync -StartupType Disabled');

const setClock = (to: number) => {
  const date = new Date(to); const two = (value: number) => String(value).padStart(2, '0');
  if (process.platform === 'win32') run('powershell', '-NoProfile', '-Command', `Set-Date -Date ([DateTimeOffset]::FromUnixTimeMilliseconds(${to}).LocalDateTime)`);
  else if (process.platform === 'darwin') run('sudo', 'date', '-u', `${two(date.getUTCMonth() + 1)}${two(date.getUTCDate())}${two(date.getUTCHours())}${two(date.getUTCMinutes())}${date.getUTCFullYear()}.${two(date.getUTCSeconds())}`);
  else run('sudo', 'date', '-u', '-s', `@${Math.round(to / 1000)}`);
};

let bad = 0;
const fact = (what: string, ok: boolean, got: unknown) => { if (!ok) bad += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${process.platform} ${what}: ${JSON.stringify(got)}`); };
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-clock-'));
const encryption = createEncryptionProvider('a made-up secret');
const db = new Database(path.join(folder, 'clock.sqlite'), encryption);
const guard = new SignInGuard(new SignInNotes(db), encryption);
const errand = { kind: 'password' as const, appleId: 'nobody@example.com', password: 'a wrong one', isWanted: () => true };
const says = () => { try { guard.check(errand); return 'free'; } catch (error) { return (error as { code: string }).code; } };
const began = () => Date.parse((db as any).db.prepare('SELECT MIN(sent_at) AS at FROM apple_sign_ins').get().at);

(async () => {
  const { sent } = await guard.pass(errand, async () => ({ error: true, error_code: -22406, error_message: 'No.' }) as never);
  guard.end(sent, 'wrong-password', errand);
  fact('a wrong password is held back', says() === 'APPLE_AUTH_SAME_PASSWORD', says());
  const DAY = 86_400_000;
  for (const [name, by] of [['25 hours ahead', DAY + 3_600_000], ['back again', -(DAY + 3_600_000)], ['25 hours back', -(DAY + 3_600_000)], ['and right again', DAY + 3_600_000]] as const) {
    const before = { now: Date.now(), on: os.uptime() * 1000, age: Date.now() - began() };
    setClock(Date.now() + by);
    // Node on Windows looks at the clock of the system only once a minute, unless it went back.
    const setAt = os.uptime(); while (Math.abs(Date.now() - before.now - by) > 90_000 && os.uptime() - setAt < 90) await new Promise((resolve) => setTimeout(resolve, 500));
    console.log(`     noticed after ${Math.round(os.uptime() - setAt)} s`);
    const moved = Date.now() - before.now, on = os.uptime() * 1000 - before.on;
    fact(`${name}: the clock moved, and how long it is on did not`, Math.abs(moved - by - on) < 5_000 && on > -2_000 && on < 95_000, { movedSeconds: Math.round(moved / 1000), onSeconds: Math.round(on / 1000) });
    const held = says(); const age = Date.now() - began();
    fact(`${name}: the password is still held back, and not longer`, held === 'APPLE_AUTH_SAME_PASSWORD' && Math.abs(age - before.age - (os.uptime() * 1000 - before.on)) < 5_000, { held, ageSeconds: Math.round(age / 1000), before: Math.round(before.age / 1000) });
  }
  db.close(); fs.rmSync(folder, { recursive: true, force: true });
  console.log(`\nFACTS: ${bad} FAIL`); process.exitCode = bad ? 1 : 0;
})();
