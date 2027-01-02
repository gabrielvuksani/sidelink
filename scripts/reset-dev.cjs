#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { confirmDeletion } = require('./confirm-deletion.cjs');

const targets = [
  'tmp/desktop/sidelink.sqlite',
  'tmp/desktop/sidelink.sqlite-shm',
  'tmp/desktop/sidelink.sqlite-wal',
  'tmp/desktop/uploads',
];

async function main() {
  const found = await confirmDeletion('[reset]', targets.map((target) => path.resolve(process.cwd(), target)),
    'That is the database and the app files of this source folder. The installed app keeps its own.');

  for (const target of found) {
    fs.rmSync(target, { recursive: true, force: true });
    console.log(`[reset] removed ${path.relative(process.cwd(), target)}`);
  }

  fs.mkdirSync(path.resolve(process.cwd(), 'tmp/desktop/uploads'), { recursive: true });
  console.log('[reset] recreated tmp/desktop/uploads');
}

main().catch((error) => {
  console.error('[reset] failed:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});
