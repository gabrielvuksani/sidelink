#!/usr/bin/env node
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { confirmDeletion } = require('./confirm-deletion.cjs');

function unique(values) {
  return [...new Set(values.filter(Boolean).map((value) => path.resolve(value)))];
}

function getCandidatePaths() {
  const cwd = process.cwd();
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const xdgConfigHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config');

  return unique([
    path.join(cwd, 'tmp', 'desktop'),
    path.join(home, 'Library', 'Application Support', 'Sidelink'),
    path.join(home, 'Library', 'Application Support', 'SideLink'),
    path.join(appData, 'Sidelink'),
    path.join(appData, 'SideLink'),
    path.join(xdgConfigHome, 'sidelink'),
  ]);
}

async function main() {
  const targets = await confirmDeletion('[reset:fresh]', getCandidatePaths(),
    'That is the saved data of SideLink on this computer, with its accounts, apps, app files and sign-ins. '
    + 'The key in the keychain stays, because a data folder in another place may need it.');

  for (const target of targets) {
    fs.rmSync(target, { recursive: true, force: true });
    console.log(`[reset:fresh] removed ${path.relative(process.cwd(), target) || target}`);
  }

  const devUploadsDir = path.join(process.cwd(), 'tmp', 'desktop', 'uploads');
  fs.mkdirSync(devUploadsDir, { recursive: true });
  console.log('[reset:fresh] recreated tmp/desktop/uploads');
}

main().catch((error) => {
  console.error('[reset:fresh] failed:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});
