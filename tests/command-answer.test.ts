// A program that asks while it runs gets its answers on its input.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { runCommand } from '../src/server/utils/command';

async function run(program: string, answer: (line: string) => Promise<string> | null, input?: string) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-asks-'));
  try {
    fs.writeFileSync(path.join(folder, 'asks.cjs'), `const lines = require('node:readline').createInterface({ input: process.stdin })[Symbol.asyncIterator]();\n(async () => {${program}})();`);
    return await runCommand(process.execPath, { args: [path.join(folder, 'asks.cjs')], timeoutMs: 20_000, answer, input });
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

it('answers a program while it runs, and keeps the questions out of what it printed', async () => {
  const result = await run(`
    const first = (await lines.next()).value;
    console.log('a warning'); console.log('ask one'); const one = (await lines.next()).value;
    console.log('ask two'); const two = (await lines.next()).value;
    process.stdout.write(JSON.stringify([first, one, two.length])); process.exit(0);
  `, (line) => (line.startsWith('ask') ? Promise.resolve(line === 'ask one' ? 'é 你' : 'x'.repeat(4_000_000)) : null), 'begin\n');
  expect(result).toMatchObject({ exitCode: 0, stdout: 'a warning\n["begin","é 你",4000000]\n', stderr: '', timedOut: false });
});

it('closes the input of a program it cannot answer', async () => {
  const result = await run(`console.log('ask'); console.log((await lines.next()).done ? 'nobody answered' : 'answered');`,
    (line) => (line === 'ask' ? Promise.reject(new Error('no')) : null));
  expect(result).toMatchObject({ exitCode: 0, stdout: 'nobody answered\n' });
});
