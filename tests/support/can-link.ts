import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Windows lets not everybody make a link. */
export const canLink = (() => {
  const place = path.join(os.tmpdir(), `sidelink-link-${crypto.randomUUID()}`);
  try {
    fs.symlinkSync(os.tmpdir(), place);
    fs.unlinkSync(place);
    return true;
  } catch { return false; }
})();
