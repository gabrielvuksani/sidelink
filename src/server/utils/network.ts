import os from 'node:os';
import net from 'node:net';
import type { NetworkInterfaceInfo } from 'node:os';
import type { Request } from 'express';

const LOOPBACK_HOSTS = new Set(['localhost', '::1', '[::1]', '0.0.0.0', '::', '[::]']);
const NON_PUBLIC_IPV4_ADDRESSES = new net.BlockList();
const NON_PUBLIC_IPV6_ADDRESSES = new net.BlockList();
const IPV4_BEHIND_IPV6 = new net.BlockList();
IPV4_BEHIND_IPV6.addSubnet('64:ff9b::', 96, 'ipv6');

for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  NON_PUBLIC_IPV4_ADDRESSES.addSubnet(network, prefix, 'ipv4');
}

for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['::', 96],
  ['::ffff:0:0', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['100:0:0:1::', 64],
  ['2001::', 32],
  ['2001:2::', 48],
  ['2001:10::', 28],
  ['2001:20::', 28],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
  ['5f00::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  NON_PUBLIC_IPV6_ADDRESSES.addSubnet(network, prefix, 'ipv6');
}

export interface ResolvedBackendContext {
  protocol: string;
  host: string;
  port: number;
  origin: string;
  apiBasePath: string;
  backendUrl: string;
  candidateAddresses: string[];
}

type NetworkAddress = {
  address: string;
  family: 'IPv4' | 'IPv6';
  isPrivate: boolean;
  isLinkLocal: boolean;
};

export function resolveHelperBackendContext(req: Request, terminalPath: string): ResolvedBackendContext {
  const protocol = getRequestProtocol(req);
  const forwardedHost = (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim();
  const hostHeader = forwardedHost || req.get('host') || req.hostname || '';
  const [rawHost, rawPort] = splitHostPort(hostHeader);

  const candidateAddresses = getReachableAddresses();
  const host = shouldReplaceHost(rawHost)
    ? (candidateAddresses[0] || rawHost || 'localhost')
    : rawHost;

  const port = rawPort ?? req.socket.localPort ?? 4010;
  const origin = buildOrigin(protocol, host, port);
  const apiBasePath = deriveApiBasePath(req.originalUrl, terminalPath);

  return {
    protocol,
    host,
    port,
    origin,
    apiBasePath,
    backendUrl: `${origin}${apiBasePath}`,
    candidateAddresses,
  };
}

export function splitHostPort(hostHeader: string): [string, number | null] {
  const trimmed = hostHeader.trim();
  if (!trimmed) {
    return ['', null];
  }

  if (trimmed.startsWith('[')) {
    const closing = trimmed.indexOf(']');
    if (closing >= 0) {
      const host = trimmed.slice(1, closing);
      const port = Number.parseInt(trimmed.slice(closing + 1).replace(/^:/, ''), 10);
      return [host, Number.isFinite(port) ? port : null];
    }
  }

  const parts = trimmed.split(':');
  const last = parts[parts.length - 1] ?? '';
  if (parts.length > 1 && /^\d+$/.test(last)) {
    const port = Number.parseInt(last, 10);
    return [parts.slice(0, -1).join(':'), Number.isFinite(port) ? port : null];
  }

  return [trimmed, null];
}

export function formatHostForUrl(host: string): string {
  if (!host) return 'localhost';
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

export function buildOrigin(protocol: string, host: string, port: number): string {
  const normalizedProtocol = protocol === 'https' ? 'https' : 'http';
  const formattedHost = formatHostForUrl(host);
  const includePort = !((normalizedProtocol === 'http' && port === 80) || (normalizedProtocol === 'https' && port === 443));
  return `${normalizedProtocol}://${formattedHost}${includePort ? `:${port}` : ''}`;
}

/**
 * True for a request made on this computer. The address alone is not enough:
 * a web page can point its own name here, and a proxy on this computer passes
 * on requests from others.
 */
export function isFromThisComputer(req: Pick<Request, 'socket' | 'headers'>): boolean {
  const [name] = splitHostPort(req.headers.host ?? '');
  const passedOn = ['forwarded', 'x-forwarded-for', 'x-real-ip', 'via'].some((header) => req.headers[header] !== undefined);
  return !passedOn && isLoopback(req.socket.remoteAddress ?? '') && (name.toLowerCase() === 'localhost' || isLoopback(name));
}

function isLoopback(address: string): boolean {
  const plain = address.toLowerCase().replace(/^::ffff:/, '');
  return plain === '::1' || (net.isIPv4(plain) && plain.startsWith('127.'));
}

/** Whether an address itself says that it is at home. Every other name can lead anywhere. */
export function isLocalNetworkHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  if (net.isIP(normalized)) return !isPublicInternetAddress(normalized);
  return normalized === 'localhost' || normalized.endsWith('.local');
}

export function isPublicInternetAddress(address: string): boolean {
  const normalized = address.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1').split('%')[0] ?? '';
  if (normalized.startsWith('::ffff:')) return false;
  const family = net.isIP(normalized);
  // A network with only IPv6 reaches IPv4 addresses through 64:ff9b::/96. What counts is where that leads.
  if (family === 6 && IPV4_BEHIND_IPV6.check(normalized, 'ipv6')) return isPublicInternetAddress(ipv4Behind(normalized));
  if (family === 4) return !NON_PUBLIC_IPV4_ADDRESSES.check(normalized, 'ipv4');
  if (family === 6) return !NON_PUBLIC_IPV6_ADDRESSES.check(normalized, 'ipv6');
  return false;
}

/** 64:ff9b::7f00:1 leads to 127.0.0.1. */
function ipv4Behind(address: string): string {
  const groups = new URL(`http://[${address}]`).hostname.slice(1, -1).split('::')[1].split(':').filter(Boolean);
  const [high, low] = [groups.at(-2) ?? '0', groups.at(-1) ?? '0'].map((group) => Number.parseInt(group, 16));
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

export function deriveApiBasePath(originalUrl: string, terminalPath: string): string {
  const cleanOriginal = originalUrl.split('?')[0] ?? '';
  const cleanTerminal = terminalPath.startsWith('/') ? terminalPath : `/${terminalPath}`;
  const idx = cleanOriginal.lastIndexOf(cleanTerminal);
  const rawBase = idx >= 0 ? cleanOriginal.slice(0, idx) : '';
  if (!rawBase || rawBase === '/') {
    return '';
  }
  const normalized = rawBase.endsWith('/') ? rawBase.slice(0, -1) : rawBase;
  return normalized.startsWith('/') ? normalized : `/${normalized}`;
}

export function getRequestProtocol(req: Request): string {
  const forwardedProto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim().toLowerCase();
  if (forwardedProto === 'https' || forwardedProto === 'http') {
    return forwardedProto;
  }
  return req.protocol === 'https' ? 'https' : 'http';
}

function shouldReplaceHost(host: string): boolean {
  const lower = host.trim().toLowerCase();
  if (!lower) return true;
  return LOOPBACK_HOSTS.has(lower) || isLoopback(lower);
}

function getReachableAddresses(): string[] {
  const all = Object.values(os.networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter((entry): entry is NetworkInterfaceInfo => !!entry)
    .filter((entry) => !entry.internal && (entry.family === 'IPv4' || entry.family === 'IPv6'))
    .map<NetworkAddress>((entry) => ({
      address: entry.address,
      family: entry.family,
      isPrivate: entry.family === 'IPv4' ? isPrivateIPv4(entry.address) : isPrivateIPv6(entry.address),
      isLinkLocal: entry.family === 'IPv4' ? entry.address.startsWith('169.254.') : entry.address.toLowerCase().startsWith('fe80:'),
    }));

  all.sort((left, right) => scoreAddress(right) - scoreAddress(left));
  return [...new Set(all.map((entry) => entry.address))];
}

function scoreAddress(address: NetworkAddress): number {
  let score = 0;
  if (address.family === 'IPv4') score += 4;
  if (address.isPrivate) score += 3;
  if (!address.isLinkLocal) score += 2;
  return score;
}

function isPrivateIPv4(address: string): boolean {
  const parts = address.split('.').map((part) => Number.parseInt(part, 10));
  if (parts.length !== 4 || parts.some((part) => Number.isNaN(part))) return false;
  const [a, b] = parts;
  if (a === 10 || a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return a === 169 && b === 254;
}

function isPrivateIPv6(address: string): boolean {
  const lower = address.toLowerCase();
  return lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:');
}
