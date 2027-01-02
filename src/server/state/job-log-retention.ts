export const JOB_LOG_RETENTION = {
  messageBytes: 4 * 1_024,
  metaBytes: 8 * 1_024,
  terminalRows: 10_000,
  terminalAgeDays: 30,
} as const;

export function truncateUtf8(input: string, maxBytes: number): string {
  const encoded = Buffer.from(input, 'utf8');
  if (encoded.byteLength <= maxBytes) return input;
  return encoded.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD$/u, '');
}

export function serializeJobLogMeta(meta: Record<string, unknown> | null): string | null {
  if (!meta) return null;
  const serialized = JSON.stringify(meta);
  return Buffer.byteLength(serialized, 'utf8') <= JOB_LOG_RETENTION.metaBytes
    ? serialized
    : JSON.stringify({ truncated: true });
}

export function terminalJobLogCutoff(now = new Date()): string {
  return new Date(
    now.getTime() - JOB_LOG_RETENTION.terminalAgeDays * 24 * 60 * 60 * 1_000,
  ).toISOString();
}
