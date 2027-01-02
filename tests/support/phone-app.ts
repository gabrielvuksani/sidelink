import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(path.join(process.cwd(), 'tests', 'support', 'phone-app.ts'));
const AdmZip = require('adm-zip') as typeof import('adm-zip');
const { HELPER_SOURCE_INPUTS } = require('../../scripts/write-build-manifest.cjs') as { HELPER_SOURCE_INPUTS: string[] };

async function write(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

/** The files the iPhone app is made from, with made-up contents. */
export async function seedHelperSources(root: string): Promise<void> {
  for (const input of HELPER_SOURCE_INPUTS) {
    if (input.endsWith('/Sources/App')) {
      await write(path.join(root, input, 'Fixture.swift'), 'struct Fixture {}');
    } else {
      await write(path.join(root, input), input);
    }
  }
}

/** An app file with the few things its receipt is about. */
export function writeTestIpa(
  ipaPath: string,
  bundleIdentifier: string,
  marker: string,
  marketingVersion = '1.0.0',
  buildVersion = '1',
): void {
  const archive = new AdmZip();
  archive.addFile('Payload/SidelinkHelper.app/Info.plist', Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    `<plist version="1.0"><dict>` +
    `<key>CFBundleIdentifier</key><string>${bundleIdentifier}</string>` +
    `<key>CFBundleShortVersionString</key><string>${marketingVersion}</string>` +
    `<key>CFBundleVersion</key><string>${buildVersion}</string>` +
    '</dict></plist>',
  ));
  archive.addFile('Payload/SidelinkHelper.app/marker', Buffer.from(marker));
  archive.writeZip(ipaPath);
}
