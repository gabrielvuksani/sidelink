// A small app file that SideLink can really sign, for the tests that run whole jobs.
import AdmZip from 'adm-zip';
import { buildPlist } from '../../src/server/utils/plist';
import { realProgram } from './programs';

/** `change` adds files to the app or gives them other content. With null one is left out. */
export function writeApp(file: string, name: string, info: Record<string, unknown>, change: Record<string, Buffer | null> = {}): void {
  const zip = new AdmZip();
  const files: Record<string, Buffer | null> = { 'Info.plist': Buffer.from(buildPlist({ CFBundleExecutable: name, CFBundleName: name, ...info })), [name]: realProgram(true), ...change };
  for (const [place, content] of Object.entries(files)) if (content) zip.addFile(`Payload/${name}.app/${place}`, content);
  zip.writeZip(file);
}
