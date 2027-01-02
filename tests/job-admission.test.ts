import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import BetterSqlite3 from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { JOB_ADMISSION_LIMITS } from '../src/server/pipeline/job-admission';
import { Database } from '../src/server/state/database';
import { askedToRenewEarly, bindInstallJobIdempotencyKey, findIdempotentOperationJob, getInstallPipelineCommandFingerprint } from '../src/server/utils/idempotency';
import type { InstallJob } from '../src/shared/types';
import type { EncryptionProvider } from '../src/server/types';

const roots: string[] = [];
const encryption: EncryptionProvider = {
  encrypt: (value) => value,
  decrypt: (value) => value,
};

async function makeDatabases(): Promise<{
  first: Database;
  second: Database;
  accountId: string;
  dbPath: string;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelink-admission-'));
  roots.push(root);
  const dbPath = path.join(root, 'sidelink.sqlite');
  const first = new Database(dbPath, encryption);
  const accountId = first.upsertAppleAccount({
    appleId: 'admission@example.com',
    teamId: 'TEAM-ADMISSION',
    teamName: 'Admission',
    accountType: 'free',
    passwordEncrypted: '',
    cookiesJson: '{}',
    status: 'active',
  });
  return { first, second: new Database(dbPath, encryption), accountId, dbPath };
}

const contenderSource = `
  import databaseModule from './src/server/state/database.ts';
  import admissionModule from './src/server/pipeline/job-admission.ts';
  const { Database } = databaseModule;
  const { JOB_ADMISSION_LIMITS } = admissionModule;
  const [dbPath, id, accountId, deviceUdid] = process.argv.slice(1);
  const db = new Database(dbPath, { encrypt: value => value, decrypt: value => value });
  const now = '2026-07-20T12:00:00.000Z';
  const job = {
    id, accountId, ipaId: null, deviceUdid, includeExtensions: false,
    bundleIdStrategy: 'randomized', customDisplayName: null, receiptAppName: 'App', operation: 'install',
    installedAppId: null, outcomeReconciledAt: null, status: 'queued', currentStep: null,
    steps: [], error: null, revision: 0, createdAt: now, updatedAt: now,
  };
  process.stdout.write('READY\\n');
  process.stdin.once('data', () => {
    process.stdout.write('GOING\\n');
    const result = db.admitJob(job, JOB_ADMISSION_LIMITS);
    process.stdout.write('RESULT ' + JSON.stringify(result) + '\\n');
    db.close();
  });
`;

const logAppenderSource = `
  import databaseModule from './src/server/state/database.ts';
  const { Database } = databaseModule;
  const [dbPath, id, jobId] = process.argv.slice(1);
  const db = new Database(dbPath, { encrypt: value => value, decrypt: value => value });
  process.stdout.write('READY\\n');
  process.stdin.once('data', () => {
    process.stdout.write('GOING\\n');
    const result = db.appendJobLog({
      id, jobId, step: null, level: 'info', message: id, meta: null,
      at: '2026-07-20T12:00:00.000Z',
    });
    process.stdout.write('RESULT ' + JSON.stringify(result) + '\\n');
    db.close();
  });
`;

function spawnControlled(source: string, args: string[]) {
  const child = spawn(process.execPath, [
    '--import', 'tsx', '--input-type=module', '--eval', source, ...args,
  ], {
    cwd: process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
  }) as ChildProcessWithoutNullStreams;
  const lines = readline.createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });

  const line = (expected: string) => {
    const promise = new Promise<string>((resolve, reject) => {
    const onLine = (value: string) => {
      if (!value.startsWith(expected)) return;
      cleanup();
      resolve(value);
    };
    const onExit = (code: number | null) => {
      cleanup();
      reject(new Error(`Admission contender exited ${code}: ${stderr}`));
    };
    const cleanup = () => {
      lines.off('line', onLine);
      child.off('exit', onExit);
    };
    lines.on('line', onLine);
    child.on('exit', onExit);
    });
    void promise.catch(() => {});
    return promise;
  };

  return { child, ready: line('READY'), going: line('GOING'), result: line('RESULT ') };
}

function spawnContender(dbPath: string, id: string, accountId: string, deviceUdid: string) {
  return spawnControlled(contenderSource, [dbPath, id, accountId, deviceUdid]);
}

function spawnLogAppender(dbPath: string, id: string, jobId: string) {
  return spawnControlled(logAppenderSource, [dbPath, id, jobId]);
}

function makeJob(id: string, accountId: string, deviceUdid: string): InstallJob {
  const now = '2026-07-20T12:00:00.000Z';
  return {
    id,
    accountId,
    ipaId: null,
    deviceUdid,
    includeExtensions: false,
    bundleIdStrategy: 'randomized',
    customDisplayName: null,
    receiptAppName: 'App',
    operation: 'install',
    installedAppId: null,
    outcomeReconciledAt: null,
    status: 'queued',
    currentStep: null,
    steps: [],
    error: null,
    revision: 0,
    createdAt: now,
    updatedAt: now,
  };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('job admission', () => {
  it('admits only one global contender across two SQLite writers', async () => {
    const { first, second, accountId, dbPath } = await makeDatabases();
    for (let index = 0; index < JOB_ADMISSION_LIMITS.global - 1; index += 1) {
      first.createJob(makeJob(`seed-${index}`, accountId, `seed-device-${index}`));
    }

    const left = spawnContender(dbPath, 'contender-left', accountId, 'left-device');
    const right = spawnContender(dbPath, 'contender-right', accountId, 'right-device');
    await Promise.all([left.ready, right.ready]);

    const lock = new BetterSqlite3(dbPath);
    lock.exec('BEGIN IMMEDIATE');
    left.child.stdin.write('go\n');
    right.child.stdin.write('go\n');
    await Promise.all([left.going, right.going]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    lock.exec('COMMIT');
    lock.close();

    const results = await Promise.all([left.result, right.result]);
    const [leftResult, rightResult] = results.map((line) => JSON.parse(line.slice('RESULT '.length)));

    expect([leftResult.disposition, rightResult.disposition].sort()).toEqual(['created', 'rejected']);
    expect([leftResult, rightResult].find((result) => result.disposition === 'rejected')).toEqual({
      disposition: 'rejected',
      scope: 'global',
    });
    expect(first.listJobs({ status: 'queued' }, -1)).toHaveLength(JOB_ADMISSION_LIMITS.global);
    first.close();
    second.close();
  });

  it('lets an ordinary request share an early renewal, and remembers what each key asked for', async () => {
    const { first, second, accountId } = await makeDatabases();
    first.saveIpa({ id: 'ipa', filename: 'a.ipa', originalName: 'a.ipa', filePath: 'a.ipa', fileSize: 1, bundleId: 'com.a', bundleName: 'A', bundleVersion: '1', bundleShortVersion: '1', minOsVersion: null, iconData: null, entitlements: {}, warnings: [], extensions: [], uploadedAt: '2026-07-20T12:00:00.000Z' });
    const params = { accountId, ipaId: 'ipa', deviceUdid: 'phone', operation: 'refresh' as const, installedAppId: 'app' };
    const job: InstallJob = { ...makeJob('early', accountId, 'phone'), ipaId: 'ipa', operation: 'refresh', installedAppId: 'app', renewEarly: true };
    first.admitJob(job, JOB_ADMISSION_LIMITS, { key: 'early-key', commandFingerprint: getInstallPipelineCommandFingerprint({ ...params, renewEarly: true }) });
    bindInstallJobIdempotencyKey(first, job, params, 'ordinary-key');
    expect(findIdempotentOperationJob(second, 'ordinary-key', 'refresh', 'app')?.id).toBe('early');
    expect(['early-key', 'ordinary-key', 'unknown'].map((key) => askedToRenewEarly(second, key))).toEqual([true, false, false]);
    expect(() => bindInstallJobIdempotencyKey(first, job, { ...params, installedAppId: 'other' }, 'third-key')).toThrow(/already used/);
    first.close();
    second.close();
  });

  it('replays or conflicts on an idempotency receipt before applying the ceiling', async () => {
    const { first, second, accountId } = await makeDatabases();
    for (let index = 0; index < JOB_ADMISSION_LIMITS.global - 1; index += 1) {
      first.createJob(makeJob(`seed-${index}`, accountId, `seed-device-${index}`));
    }
    const idempotency = { key: 'admission-key', commandFingerprint: 'install-fingerprint' };
    expect(first.admitJob(
      makeJob('keyed-winner', accountId, 'winner-device'),
      JOB_ADMISSION_LIMITS,
      idempotency,
    )).toMatchObject({ disposition: 'created', job: { id: 'keyed-winner' } });

    expect(second.admitJob(
      makeJob('keyed-replay', accountId, 'winner-device'),
      JOB_ADMISSION_LIMITS,
      idempotency,
    )).toMatchObject({ disposition: 'replayed', job: { id: 'keyed-winner' } });
    expect(second.admitJob(
      makeJob('keyed-conflict', accountId, 'winner-device'),
      JOB_ADMISSION_LIMITS,
      { ...idempotency, commandFingerprint: 'different-fingerprint' },
    )).toEqual({ disposition: 'conflict' });
    expect(second.admitJob(
      makeJob('new-work', accountId, 'new-device'),
      JOB_ADMISSION_LIMITS,
    )).toEqual({ disposition: 'rejected', scope: 'global' });
    second.createJob(makeJob('fixture-bypass', accountId, 'fixture-device'));
    expect(first.listJobs({ status: 'queued' }, -1)).toHaveLength(JOB_ADMISSION_LIMITS.global + 1);
    first.close();
    second.close();
  });

  it('enforces the per-device ceiling without counting terminal jobs', async () => {
    const { first, second, accountId } = await makeDatabases();
    for (let index = 0; index < JOB_ADMISSION_LIMITS.perDevice; index += 1) {
      first.createJob(makeJob(`busy-${index}`, accountId, 'busy-device'));
    }
    const terminal = makeJob('terminal', accountId, 'busy-device');
    terminal.status = 'completed';
    first.createJob(terminal);

    expect(second.admitJob(
      makeJob('same-device', accountId, 'busy-device'),
      JOB_ADMISSION_LIMITS,
    )).toEqual({ disposition: 'rejected', scope: 'device' });
    expect(second.admitJob(
      makeJob('free-device', accountId, 'free-device'),
      JOB_ADMISSION_LIMITS,
    )).toMatchObject({ disposition: 'created', job: { id: 'free-device' } });
    first.close();
    second.close();
  });

  it('allocates unique causal log sequences across concurrent SQLite writers', async () => {
    const { first, second, accountId, dbPath } = await makeDatabases();
    first.createJob(makeJob('log-job', accountId, 'log-device'));
    const left = spawnLogAppender(dbPath, 'z-left', 'log-job');
    const right = spawnLogAppender(dbPath, 'a-right', 'log-job');
    await Promise.all([left.ready, right.ready]);

    const lock = new BetterSqlite3(dbPath);
    lock.exec('BEGIN IMMEDIATE');
    left.child.stdin.write('go\n');
    right.child.stdin.write('go\n');
    await Promise.all([left.going, right.going]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    lock.exec('COMMIT');
    lock.close();

    const results = await Promise.all([left.result, right.result]);
    const entries = results
      .map((line) => JSON.parse(line.slice('RESULT '.length)))
      .sort((left, right) => left.sequence - right.sequence);
    expect(entries.map((entry) => entry.sequence)).toEqual([1, 2]);
    expect(first.listJobLogs('log-job').map((entry) => entry.id)).toEqual(
      entries.map((entry) => entry.id),
    );
    first.close();
    second.close();
  });
});
