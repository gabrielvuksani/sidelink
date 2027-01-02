import { describe, expect, it, vi } from 'vitest';
import type { Dispatcher } from 'undici';
import {
  postJsonToPublicUrl,
  resolvePublicHttpTarget,
} from '../src/server/utils/public-http';
import { isPublicInternetAddress } from '../src/server/utils/network';

describe('public-only HTTP delivery', () => {
  it('rejects private, mapped, documentation, and link-local addresses', () => {
    for (const address of [
      '127.0.0.1',
      '10.0.0.4',
      '100.64.0.1',
      '169.254.169.254',
      '192.0.2.1',
      '::1',
      '::ffff:127.0.0.1',
      '0:0:0:0:0:ffff:7f00:1',
      '::7f00:1',
      '64:ff9b::7f00:1',
      '64:ff9b::a9fe:a9fe',
      '64:ff9b:1::c0a8:1',
      '2001:0:4136:e378:8000:63bf:3fff:fdd2',
      '2002:7f00:1::',
      '100:0:0:1::1',
      'fe80::1',
      '2001:db8::1',
      '3fff::1',
      '5f00::1',
    ]) {
      expect(isPublicInternetAddress(address), address).toBe(false);
    }
    expect(isPublicInternetAddress('93.184.216.34')).toBe(true);
    expect(isPublicInternetAddress('2606:2800:220:1:248:1893:25c8:1946')).toBe(true);
  });

  it('judges an IPv4 address behind IPv6 by where it leads', () => {
    for (const [address, isPublic] of [
      ['64:ff9b::5db8:d822', true], ['64:ff9b::93.184.216.34', true], ['64:ff9b:0:0:0:0:5db8:d822', true], ['64:ff9b::808:0', true],
      ['64:ff9b::', false], ['64:ff9b::1', false], ['64:ff9b::7f00:1', false], ['64:ff9b::192.168.1.1', false], ['64:FF9B::A00:1', false], ['64:ff9b::a9fe:a9fe', false],
    ] as const) expect(isPublicInternetAddress(address), address).toBe(isPublic);
  });

  it('rejects a public-looking hostname when any DNS answer is private', async () => {
    await expect(resolvePublicHttpTarget('https://hooks.example.test/event', async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ])).rejects.toThrow(/public Internet addresses/);
  });

  it('pins the validated DNS answer and refuses redirects', async () => {
    const captured: {
      lookup?: (hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => void;
    } = {};
    const close = vi.fn(async () => {});
    const requestFn = vi.fn(async (_url: unknown, options: Record<string, unknown>) => ({
      statusCode: 307,
      body: { dump: vi.fn(async () => {}) },
      headers: {},
      trailers: {},
      opaque: null,
      context: null,
      options,
    }));

    await expect(postJsonToPublicUrl('https://hooks.example.test/event', { ok: true }, {
      resolver: async () => [{ address: '93.184.216.34', family: 4 }],
      requestFn: requestFn as never,
      agentFactory: (lookup) => {
        captured.lookup = lookup;
        return { close } as unknown as Dispatcher;
      },
    })).rejects.toThrow(/to another one, which it does not follow/);

    const callback = vi.fn();
    expect(captured.lookup).toBeTypeOf('function');
    captured.lookup?.('hooks.example.test', {}, callback);
    expect(callback).toHaveBeenCalledWith(null, '93.184.216.34', 4);
    expect(requestFn).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({ maxRedirections: 0 }),
    );
    expect(close).toHaveBeenCalledOnce();
  });
});
