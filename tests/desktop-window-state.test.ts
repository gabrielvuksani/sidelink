// The size of the window also shows that the folder of the desktop app is SideLink's. So there is never half of it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { saveWindowState } from '../src/desktop/window-state';

const { hasWindow } = require('../npx/lib/folder.js');
let folder: string;
vi.mock('electron', () => ({ app: { getPath: () => folder }, screen: {} }));
beforeEach(() => { folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-window-')); });
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(folder, { recursive: true, force: true });
});
const windowOf = (width: number) => ({ isMaximized: () => false, getBounds: () => ({ x: 1, y: 2, width, height: 700 }) }) as never;

it('is saved whole, or stays as it was when the disk is full', () => {
  saveWindowState(windowOf(900));
  expect(hasWindow(folder)).toBe(true);
  const write = fs.writeFileSync;
  vi.spyOn(fs, 'writeFileSync').mockImplementation((file, text, options) => {
    write(file, String(text).slice(0, 10), options);
    throw Object.assign(new Error('full'), { code: 'ENOSPC' });
  });
  saveWindowState(windowOf(1000));
  expect([hasWindow(folder), fs.readdirSync(folder), JSON.parse(fs.readFileSync(path.join(folder, 'window-state.json'), 'utf8')).width]).toEqual([true, ['window-state.json'], 900]);
});
