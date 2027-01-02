import crypto from 'node:crypto';

/** When a certificate really ends, read from itself. Null when it cannot be read. */
export function certificateEnd(pem: string): string | null {
  try {
    return new Date(new crypto.X509Certificate(pem).validTo).toISOString();
  } catch {
    return null;
  }
}
