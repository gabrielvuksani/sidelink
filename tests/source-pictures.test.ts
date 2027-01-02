// A source writes the addresses of its pictures, so the iPhone app loads each one only
// after the same check. Its own tests cover the check. Here nothing goes past it.
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

const APP = 'ios-helper/SidelinkHelper/Sources/App';

it('loads no picture of a source without the check for https', () => {
  const files = fs.readdirSync(APP, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.swift'));
  expect(files.length).toBeGreaterThan(30);
  const loads = files.flatMap(file => fs.readFileSync(path.join(APP, file), 'utf8').split('\n')
    .flatMap((line, index, lines) => /(?<!\w)AsyncImage\(/.test(line) ? [`${path.basename(file)}: ${lines[index - 1].trim()}`] : []));
  expect(loads).toEqual(Array(2).fill('DesignSystem.swift: if let url = SourceImageURL.checked(url) {'));
});
