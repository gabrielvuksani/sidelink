import net from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
import { Agent, request, type Dispatcher } from 'undici';
import { isLocalNetworkHost, isPublicInternetAddress } from './network';

export type AddressRecord = { address: string; family: 4 | 6 };
export type AddressResolver = (hostname: string) => Promise<AddressRecord[]>;
type PinnedLookup = (
  hostname: string,
  options: { all?: boolean },
  callback: (...args: unknown[]) => void,
) => void;

interface PublicJsonPostOptions {
  timeoutMs?: number;
  resolver?: AddressResolver;
  requestFn?: typeof request;
  agentFactory?: (lookup: PinnedLookup) => Dispatcher;
}

/** An address that was looked up once, and is then used as it is. */
export interface HttpTarget {
  url: URL;
  addresses: AddressRecord[];
}

/** The address leads to this computer, the home network or another place that is not the public Internet. */
export class PrivateAddressError extends Error {}

const defaultResolver: AddressResolver = async (hostname) => {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records
    .filter((record): record is AddressRecord => record.family === 4 || record.family === 6)
    .map((record) => ({ address: record.address, family: record.family }));
};

/** Looks an address up without judging where it leads. */
export async function resolveHttpTarget(
  rawUrl: string | URL,
  resolver: AddressResolver = defaultResolver,
): Promise<HttpTarget> {
  const url = new URL(rawUrl);
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
    throw new Error('The address has to begin with http:// or https://, without a name or password in it');
  }

  const hostname = url.hostname.replace(/^\[(.*)\]$/, '$1');
  const literalFamily = net.isIP(hostname);
  const addresses = literalFamily ? [{ address: hostname, family: literalFamily as 4 | 6 }] : await resolver(hostname);
  if (addresses.length === 0) throw new Error(`There is nothing at ${hostname}`);
  return { url, addresses };
}

export async function resolvePublicHttpTarget(
  rawUrl: string | URL,
  resolver: AddressResolver = defaultResolver,
): Promise<HttpTarget> {
  if (isLocalNetworkHost(new URL(rawUrl).hostname)) {
    throw new PrivateAddressError('The address does not lead to the public Internet');
  }
  const target = await resolveHttpTarget(rawUrl, resolver);
  if (target.addresses.some((record) => !isPublicInternetAddress(record.address))) {
    throw new PrivateAddressError('The address does not lead only to public Internet addresses');
  }
  return target;
}

/** Makes a connection use the addresses that were checked, whatever the name says a moment later. */
export function createPinnedLookup(addresses: AddressRecord[]): PinnedLookup {
  return (_hostname, options, callback) => {
    if (options?.all) {
      callback(null, addresses);
      return;
    }
    callback(null, addresses[0].address, addresses[0].family);
  };
}

export async function postJsonToPublicUrl(
  rawUrl: string,
  payload: Record<string, unknown>,
  options: PublicJsonPostOptions = {},
): Promise<void> {
  const target = await resolvePublicHttpTarget(rawUrl, options.resolver);
  const pinnedLookup = createPinnedLookup(target.addresses);
  const dispatcher = options.agentFactory?.(pinnedLookup) ?? new Agent({
    connect: { lookup: pinnedLookup as never },
    maxRedirections: 0,
  });
  const timeoutMs = options.timeoutMs ?? 5_000;

  try {
    const response = await (options.requestFn ?? request)(target.url, {
      dispatcher,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
      maxRedirections: 0,
    });
    await response.body.dump({ limit: 64 * 1024 });
    if (response.statusCode >= 300 && response.statusCode < 400) {
      throw new Error('The webhook address sends SideLink on to another one, which it does not follow');
    }
  } finally {
    await dispatcher.close();
  }
}
