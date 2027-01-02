// ─── Connections for the machine identity ──────────────────────────
// The only two addresses: Apple's servers for identities, and one file on
// Apple's download server. Nobody but Apple learns anything.

import tls from 'node:tls';
import plist from 'plist';
import { Agent, buildConnector, request } from 'undici';
import { APPLE_CLIENT } from './apple-client';

const APPLE = 'https://gsa.apple.com';
const WAIT_MS = 10_000;
const DOWNLOAD_WAIT_MS = 60_000;

/** One piece of a file on Apple's download server. */
export interface ApplePiece {
  url: string;
  start: number;
  length: number;
}

/**
 * Apple's own root, which signs the certificate of gsa.apple.com and is not in
 * every system. The anisette package brings the same one, "Apple Root CA", ends
 * 2035-02-09, https://www.apple.com/appleca/AppleIncRootCertificate.cer
 */
export const APPLE_ROOT_PEM = `-----BEGIN CERTIFICATE-----
MIIEuzCCA6OgAwIBAgIBAjANBgkqhkiG9w0BAQUFADBiMQswCQYDVQQGEwJVUzET
MBEGA1UEChMKQXBwbGUgSW5jLjEmMCQGA1UECxMdQXBwbGUgQ2VydGlmaWNhdGlv
biBBdXRob3JpdHkxFjAUBgNVBAMTDUFwcGxlIFJvb3QgQ0EwHhcNMDYwNDI1MjE0
MDM2WhcNMzUwMjA5MjE0MDM2WjBiMQswCQYDVQQGEwJVUzETMBEGA1UEChMKQXBw
bGUgSW5jLjEmMCQGA1UECxMdQXBwbGUgQ2VydGlmaWNhdGlvbiBBdXRob3JpdHkx
FjAUBgNVBAMTDUFwcGxlIFJvb3QgQ0EwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAw
ggEKAoIBAQDkkakJH5HbHkdQ6wXtXnmELes2oldMVeyLGYne+Uts9QerIjAC6Bg+
+FAJ039BqJj50cpmnCRrEdCju+QbKsMflZ56DKRHi1vUFjczy8QPTc4UadHJGXL1
XQ7Vf1+b8iUDulWPTV0N8WQ1IxVLFVkds5T39pyez1C6wVhQZ48ItCD3y6wsIG9w
tj8BMIy3Q88PnT3zK0koGsj+zrW5DtleHNbLPbU6rfQPDgCSC7EhFi501TwN22IW
q6NxkkdTVcGvL0Gz+PvjcM3mo0xFfh9Ma1CWQYnEdGILEINBhzOKgbEwWOxaBDKM
aLOPHd5lc/9nXmW8Sdh2nzMUZaF3lMktAgMBAAGjggF6MIIBdjAOBgNVHQ8BAf8E
BAMCAQYwDwYDVR0TAQH/BAUwAwEB/zAdBgNVHQ4EFgQUK9BpR5R2Cf70a40uQKb3
R01/CF4wHwYDVR0jBBgwFoAUK9BpR5R2Cf70a40uQKb3R01/CF4wggERBgNVHSAE
ggEIMIIBBDCCAQAGCSqGSIb3Y2QFATCB8jAqBggrBgEFBQcCARYeaHR0cHM6Ly93
d3cuYXBwbGUuY29tL2FwcGxlY2EvMIHDBggrBgEFBQcCAjCBthqBs1JlbGlhbmNl
IG9uIHRoaXMgY2VydGlmaWNhdGUgYnkgYW55IHBhcnR5IGFzc3VtZXMgYWNjZXB0
YW5jZSBvZiB0aGUgdGhlbiBhcHBsaWNhYmxlIHN0YW5kYXJkIHRlcm1zIGFuZCBj
b25kaXRpb25zIG9mIHVzZSwgY2VydGlmaWNhdGUgcG9saWN5IGFuZCBjZXJ0aWZp
Y2F0aW9uIHByYWN0aWNlIHN0YXRlbWVudHMuMA0GCSqGSIb3DQEBBQUAA4IBAQBc
NplMLXi37Yyb3PN3m/J20ncwT8EfhYOFG5k9RzfyqZtAjizUsZAS2L70c5vu0mQP
y3lPNNiiPvl4/2vIB+x9OYOLUyDTOMSxv5pPCmv/K/xZpwUJfBdAVhEedNO3iyM7
R6PVbyTi69G3cN8PReEnyvFteO3ntRcXqNx+IjXKJdXZD9Zr1KIkIxH3oayPc4Fg
xhtbCS+SsvhESPBgOJ4V9T0mZyCKM2r3DYLP3uujL/lTaltkwGMzd/c6ByxW69oP
IQ7aunMZT7XZNn/Bh1XZp5m5MkL72NVxnn6hUrcbvZNCJBIqxw8dtk2cXmPIS4AX
UKqK1drk/NAJBzewdXUh
-----END CERTIFICATE-----
`;

/** Apple said no. `code` is Apple's own number when it gave one, else the HTTP status. */
export class AppleRefusal extends Error {
  constructor(readonly code: number, text: string, readonly httpStatus = code) {
    super(text);
    this.name = 'AppleRefusal';
  }
}

/** No answer. Without a connection nothing has left this computer. */
export class NoAnswerError extends Error {
  readonly reason: string;

  constructor(server: string, readonly wasSent: boolean, cause: unknown) {
    const reason = (cause as NodeJS.ErrnoException).code ?? 'no reason given';
    super(`${server} ${wasSent ? 'gave no whole answer' : 'could not be reached'} (${reason})`);
    this.name = 'NoAnswerError';
    this.reason = reason;
  }
}

/** Asks Apple's servers for identities, and gives back what is in the answer. */
export async function askForIdentity(url: string, headers: Record<string, string>, body?: string): Promise<Record<string, any>> {
  if (!URL.canParse(url) || new URL(url).origin !== APPLE) throw new Error(`SideLink does not ask ${url} for a machine identity`);
  const { status, contents } = await send(url, {
    method: body === undefined ? 'GET' : 'POST', body, certificates: [APPLE_ROOT_PEM], waitMs: WAIT_MS, largest: 1024 * 1024,
    headers: { ...headers, ...APPLE_CLIENT, 'Content-Type': 'text/x-xml-plist', Accept: '*/*' },
  });
  const answer = readPlist(contents);
  const { ec, em } = answer?.Response?.Status ?? {};
  // Apple's own number says more than the HTTP status, which can even be 200.
  if (Number(ec)) throw new AppleRefusal(Number(ec), `Apple said: ${em} (${ec})`, status);
  if (status !== 200 || !answer) throw new AppleRefusal(status, `Apple answered with an error (HTTP ${status})`);
  return answer;
}

/** Fetches exactly this piece. A server that sends the whole file is stopped. */
export async function fetchPiece({ url, start, length }: ApplePiece): Promise<Buffer> {
  const { status, contents } = await send(url, {
    method: 'GET', certificates: tls.rootCertificates, waitMs: DOWNLOAD_WAIT_MS, largest: length,
    headers: { Range: `bytes=${start}-${start + length - 1}` },
  });
  if (status !== 206) throw new Error(`Apple's download server answered with an error (HTTP ${status})`);
  return contents;
}

interface Sending {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  certificates: readonly string[];
  waitMs: number;
  largest: number;
}

/** Each request has a connection of its own. Apple answers only a few on one, and then refuses. */
async function send(url: string, { method, headers, body, certificates, waitMs, largest }: Sending): Promise<{ status: number; contents: Buffer }> {
  // A company that looks into connections has put its own root on this computer.
  // Node 22.12 to 22.14 cannot read what the system trusts.
  const ca = [...certificates, ...(tls.getCACertificates?.('system') ?? [])];
  const connect = buildConnector({ ca, rejectUnauthorized: true, timeout: waitMs });
  let isConnected = false;
  const agent = new Agent({
    maxResponseSize: largest, headersTimeout: waitMs, bodyTimeout: waitMs,
    connect: (target, done) => connect(target, (...result) => { isConnected ||= result[0] === null; done(...result); }),
  });
  try {
    const { statusCode: status, body: rest } = await request(url, { method, body, dispatcher: agent, reset: true, headers: { ...headers, 'Accept-Encoding': 'identity' } });
    const contents = await rest.arrayBuffer().catch((error: unknown) => {
      // The status of a refusal came before the rest broke off, and it counts.
      if (status < 400) throw error;
      return new ArrayBuffer(0);
    });
    return { status, contents: Buffer.from(contents) };
  } catch (error) {
    throw new NoAnswerError(new URL(url).hostname, isConnected, error);
  } finally {
    await agent.destroy();
  }
}

function readPlist(contents: Buffer): Record<string, any> | null {
  const text = contents.toString('utf8');
  // Apple's front door answers with a page.
  if (!text.includes('<plist')) return null;
  try {
    return plist.parse(text) as Record<string, any>;
  } catch {
    return null;
  }
}
