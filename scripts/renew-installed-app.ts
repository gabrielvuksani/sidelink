// Renew one explicitly selected installation using SideLink's normal pipeline.
// Offline maintenance only: stop the desktop, web host, and scheduler first.
// This command's file lock does not coordinate with another SideLink process.
// Apple credentials stay encrypted; fresh 2FA codes are read from stdin.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createAppContextAsync } from '../src/server/context';
import { startInstallPipeline, submitJobTwoFA } from '../src/server/pipeline';
import { renewalBlockedError } from '../src/server/services/install-recipe';
import { readSchedulerConfig } from '../src/server/services/scheduler-config';
import { isRenewalDue } from '../src/shared/renewal-due';
import { assertRenewed } from './renewal-result';
const OFFLINE_GUIDANCE = 'Quit SideLink first, also one that runs without a window. This command does not notice a SideLink that uses the same data.';
const USAGE = 'Required: --app-id ID --udid UDID --device-name NAME --ipa-sha256 SHA256. Add --force to renew before the app is due.';

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    'app-id': { type: 'string' }, udid: { type: 'string' },
    'device-name': { type: 'string' }, 'ipa-sha256': { type: 'string' },
    force: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log(`${USAGE}\n\n${OFFLINE_GUIDANCE}`);
    return;
  }
  const appId = values['app-id'];
  const udid = values.udid;
  const deviceName = values['device-name'];
  const expectedHash = values['ipa-sha256'];
  if (!appId || !udid || !deviceName || !expectedHash?.match(/^[a-f0-9]{64}$/)) {
    throw new Error(`${USAGE}\n${OFFLINE_GUIDANCE}`);
  }

  console.warn(OFFLINE_GUIDANCE);
  const ctx = await createAppContextAsync();
  const lockPath = path.join(ctx.dataDir, 'renew-installed-app.lock');
  let ownsLock = false;
  let input: ReturnType<typeof createInterface> | undefined;
  try {
    // Coordinates this maintenance command only, not the desktop/web runtime.
    let lock: number;
    try {
      lock = fs.openSync(lockPath, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error(`This command is already running, or it was stopped in the middle. Look for the process with the number in the lock file. Delete the file only when that process is gone. ${OFFLINE_GUIDANCE}`);
      }
      throw error;
    }
    ownsLock = true;
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, appId, udid }));
    fs.closeSync(lock);
    const app = ctx.db.getInstalledApp(appId);
    if (!app || app.deviceUdid !== udid || app.status !== 'active') {
      throw new Error('There is no active app with this number on this device');
    }
    if (!values.force && !isRenewalDue(app, readSchedulerConfig(ctx.db).refreshThresholdMs)) {
      console.log(JSON.stringify({ status: 'not_due', appId, expiresAt: app.expiresAt }));
      return;
    }
    const activeJobs = ctx.db.listJobs({ deviceUdid: udid }).filter(job =>
      ['queued', 'running', 'waiting_2fa'].includes(job.status));
    if (activeJobs.length) throw new Error('SideLink has something unfinished for this device. Look at it in Activity first');
    const ipa = app.ipaId ? ctx.ipas.get(app.ipaId) : null;
    // Signing in can bring the old team back, so the task below decides about that one.
    if (!ipa || (app.renewalRepairRequired && app.mustInstallAgain !== 'other-team')) throw renewalBlockedError(app);
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(ipa.filePath)) hash.update(chunk);
    if (hash.digest('hex') !== expectedHash) throw new Error('The app file does not have the SHA-256 you gave');

    await ctx.devices.refresh();
    const device = ctx.devices.get(udid);
    if (!device || !device.paired || device.name !== deviceName || device.connection !== 'online') {
      throw new Error('The device with this name and number is not paired or not in reach');
    }
    console.log(JSON.stringify({ status: 'verified_target', udid, name: device.name, transport: device.transport }));
    const job = await startInstallPipeline(ctx.pipelineDeps, {
      accountId: app.accountId, ipaId: ipa.id, deviceUdid: udid,
      operation: 'refresh', installedAppId: app.id, renewEarly: values.force,
    });
    let previousStatus = '';
    let submittedAtRevision: number | null = null;
    while (true) {
      const current = ctx.db.getJob(job.id);
      if (!current) throw new Error('SideLink lost track of this renewal');
      const status = `${current.status}:${current.currentStep}:${current.error}`;
      if (status !== previousStatus) {
        console.log(JSON.stringify({ jobId: job.id, status: current.status, step: current.currentStep, error: current.error }));
        previousStatus = status;
      }
      if (current.status !== 'waiting_2fa') submittedAtRevision = null;
      // The job changes when a code did not work. Then it waits for the next one.
      if (current.status === 'waiting_2fa' && !input && (submittedAtRevision === null || current.revision > submittedAtRevision)) {
        console.log('Apple wants a code. Enter the newest one.');
        const mutedOutput = new Writable({ write(_chunk, _encoding, done) { done(); } });
        input = createInterface({ input: process.stdin, output: mutedOutput, terminal: !!process.stdin.isTTY });
        input.on('line', line => {
          const { revision } = ctx.db.getJob(job.id) ?? current;
          if (!/^\d{6}$/.test(line.trim())) {
            console.log('The code has 6 digits.');
          } else if (submitJobTwoFA(job.id, line.trim())) {
            submittedAtRevision = revision;
            input?.close();
            input = undefined;
            console.log('The code is on its way to Apple.');
          } else {
            console.log('This renewal no longer waits for a code.');
          }
        });
      }
      if (current.status === 'failed') throw new Error(current.error ?? 'The renewal failed');
      if (current.status === 'completed') {
        if (current.outcome === 'not_needed') {
          console.log(JSON.stringify({ status: 'not_needed', reason: current.outcomeReason, jobId: job.id, appId }));
          break;
        }
        const renewed = ctx.db.getInstalledApp(appId);
        assertRenewed(app, renewed, current);
        console.log(JSON.stringify({ status: 'renewed', verifiedOnDevice: true,
          jobId: job.id, appId, udid, expiresAt: renewed!.expiresAt }));
        break;
      }
      await delay(500);
    }
  } finally {
    input?.close();
    ctx.shutdown();
    if (ownsLock) fs.unlinkSync(lockPath);
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
