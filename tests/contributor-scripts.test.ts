// The scripts for contributors work beside the SideLink they use themselves, so they may touch only what they say.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getDefaultDataDir, getDefaultUploadDir, phoneRecordsEnv } from '../src/server/utils/paths';

const { settingsFor } = require('../scripts/npx/check-download.cjs');
let root: string;
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-scripts-'))); });
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

it('the check of a download has every folder of SideLink in its own, whatever its caller has set', () => {
  const [mine, work] = ['mine', 'work'].map((name) => path.join(root, name));
  for (const name of ['SIDELINK_UPLOAD_DIR', 'UPLOAD_DIR', 'DATA_DIR', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'LOCALAPPDATA', 'SIDELINK_HELPER_IPA_PATH', 'SIDELINK_ENCRYPTION_KEY', 'NODE_OPTIONS']) vi.stubEnv(name, mine);
  const settings: Record<string, string> = settingsFor(work, 4010);
  expect(Object.entries(settings).filter(([, value]) => value.includes(mine!))).toEqual([]);
  expect(settings.SIDELINK_HELPER_IPA_PATH).toBeUndefined();
  // The same functions as in the SideLink that it starts.
  for (const name of Object.keys(process.env)) if (name !== 'VITEST') vi.stubEnv(name, undefined);
  for (const [name, value] of Object.entries(settings)) vi.stubEnv(name, value);
  fs.mkdirSync(path.join(work!, '.pymobiledevice3'), { recursive: true });
  for (const folder of [getDefaultDataDir(), getDefaultUploadDir(), ...Object.values(phoneRecordsEnv())]) expect(path.relative(work!, folder)).not.toMatch(/^\.\./);
});
