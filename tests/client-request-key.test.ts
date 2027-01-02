import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { keyFor } from '../src/client/src/lib/request-key';
import { readIdempotencyKey } from '../src/server/utils/idempotency';

afterEach(() => vi.unstubAllGlobals());

describe('request keys in the browser', () => {
  it('can be made on a page opened over home Wi-Fi, where randomUUID does not exist', () => {
    vi.stubGlobal('crypto', { getRandomValues: (bytes: Uint8Array) => bytes.map((_, index) => index * 16) });
    const { key } = keyFor(null, 'one');
    expect(readIdempotencyKey({ 'idempotency-key': key })).toBe(key);
  });

  it('stay the same for the same choice, so a lost answer can be asked for again', () => {
    const first = keyFor(null, 'with extensions');
    expect(keyFor(first, 'with extensions')).toBe(first);
    expect(keyFor(first, 'without extensions').key).not.toBe(first.key);
  });

  it('are the only ones the page makes', () => {
    const root = path.join(__dirname, '../src/client/src');
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(file => /\.tsx?$/.test(file));
    expect(files.filter(file => /crypto\.randomUUID\(/.test(readFileSync(path.join(root, file), 'utf8')))).toEqual([]);
  });
});
