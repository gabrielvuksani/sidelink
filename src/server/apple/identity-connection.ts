// ─── Connections for the machine identity ──────────────────────────
// The only two addresses: Apple's servers for identities, and one file on
// Apple's download server. Nobody but Apple learns anything.

import tls from 'node:tls';
import plist from 'plist';
import { Agent, buildConnector, request } from 'undici';
import { APPLE_CLIENT } from './apple-client';
import { asNumber, isDictionary } from './apple-reading';

const APPLE = 'https://gsa.apple.com';
/** `silence` is how long nothing may come, `whole` how long all of it may take. */
interface Patience { silence: number; whole: number }
/** Everybody who signs in waits for an identity, so all the questions for one have this long together. */
export const IDENTITY_MS = 60_000;
/** 3.5 MB. With less time a slow line would never get them. */
const FOR_A_PIECE: Patience = { silence: 60_000, whole: 5 * 60_000 };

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

/** Asks Apple's servers for identities, and gives back what is in the answer. `left` is what is left of the time for all of them. */
export async function askForIdentity(url: string, headers: Record<string, string>, body?: string, left = IDENTITY_MS): Promise<Record<string, any>> {
  if (!URL.canParse(url) || new URL(url).origin !== APPLE) throw new Error(`SideLink does not ask ${url} for a machine identity`);
  const { status, contents } = await send(url, {
    method: body === undefined ? 'GET' : 'POST', body, certificates: [APPLE_ROOT_PEM], patience: { silence: 10_000, whole: left }, largest: 1024 * 1024,
    headers: { ...headers, ...APPLE_CLIENT, 'Content-Type': 'text/x-xml-plist', Accept: '*/*' },
  });
  const answer = readPlist(contents);
  const said: unknown = answer?.Response?.Status ?? {};
  const { ec, em } = isDictionary(said) ? said : {};
  const code = asNumber(ec);
  // Apple's own number says more than the HTTP status, which can even be 200.
  if (code) throw new AppleRefusal(code, `Apple said: ${em} (${code})`, status);
  // Something that looks like a no and cannot be read is no yes either. Without any of it all is well.
  const isUnclear = !isDictionary(said) || (code === null && (ec !== undefined || em));
  if (status === 200 && isUnclear) throw new AppleRefusal(status, 'Apple gave an answer that cannot be read');
  if (status !== 200 || !answer) throw new AppleRefusal(status, `Apple answered with an error (HTTP ${status})`);
  return answer;
}

/** Fetches exactly this piece. A server that sends the whole file is stopped. */
export async function fetchPiece({ url, start, length }: ApplePiece): Promise<Buffer> {
  const { status, contents } = await send(url, {
    method: 'GET', certificates: tls.rootCertificates, patience: FOR_A_PIECE, largest: length,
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
  patience: Patience;
  largest: number;
}

/** Each request has a connection of its own. Apple answers only a few on one, and then refuses. */
async function send(url: string, { method, headers, body, certificates, patience: { silence, whole }, largest }: Sending): Promise<{ status: number; contents: Buffer }> {
  const tooSlow = () => Object.assign(new Error('It took too long'), { code: 'TOO_SLOW' });
  // What came before it has taken all the time. A timer would still open a connection.
  if (whole <= 0) throw new NoAnswerError(new URL(url).hostname, false, tooSlow());
  // A company that looks into connections has put its own root on this computer.
  // Node 22.12 to 22.14 cannot read what the system trusts.
  const ca = [...certificates, ...(tls.getCACertificates?.('system') ?? [])];
  const connect = buildConnector({ ca, rejectUnauthorized: true, timeout: silence });
  let isConnected = false;
  const agent = new Agent({
    maxResponseSize: largest, headersTimeout: silence, bodyTimeout: silence,
    connect: (target, done) => connect(target, (...result) => { isConnected ||= result[0] === null; done(...result); }),
  });
  // Silence is counted anew with every byte.
  const cut = new AbortController();
  const timer = setTimeout(() => cut.abort(tooSlow()), whole);
  try {
    const { statusCode: status, body: rest } = await request(url, { method, body, signal: cut.signal, dispatcher: agent, reset: true, headers: { ...headers, 'Accept-Encoding': 'identity' } });
    const contents = await rest.arrayBuffer().catch((error: unknown) => {
      // The status of a refusal came before the rest broke off, and it counts.
      if (status < 400) throw error;
      return new ArrayBuffer(0);
    });
    return { status, contents: Buffer.from(contents) };
  } catch (error) {
    throw new NoAnswerError(new URL(url).hostname, isConnected, error);
  } finally {
    clearTimeout(timer);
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
