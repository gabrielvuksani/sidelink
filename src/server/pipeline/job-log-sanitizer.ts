import type { InstallJob } from '../../shared/types';
import { redact } from '../utils/redaction';

const SAFE_META_KEYS = new Set(['timeoutMs']);
const PATH_FILE_SUFFIXES = [
  'app',
  'cer',
  'der',
  'ipa',
  'json',
  'key',
  'mobileprovision',
  'p12',
  'pem',
  'plist',
  'tmp',
  'zip',
].join('|');

function redactQuotedAbsolutePaths(input: string): string {
  return input
    .replace(
      /"(?:(?:file:\/\/)?\/|[A-Z]:[\\/]+|\\\\)[^"\r\n]*"/gi,
      '[REDACTED-PATH]',
    )
    .replace(
      /'(?:(?:file:\/\/)?\/|[A-Z]:[\\/]+|\\\\)[^'\r\n]*'/gi,
      '[REDACTED-PATH]',
    );
}

function redactUnquotedPathsWithSpaces(input: string): string {
  const fileUrlPath = new RegExp(
    `\\bfile:\\/\\/(?:\\/)?(?:[^/\\r\\n]+\\/)+[^/\\r\\n,;)"']+\\.(?:${PATH_FILE_SUFFIXES})\\b`,
    'gi',
  );
  const posixPath = new RegExp(
    `(^|[\\s("'=:])\\/(?:[^/\\r\\n]+\\/)+[^/\\r\\n,;)"']+\\.(?:${PATH_FILE_SUFFIXES})\\b`,
    'gi',
  );
  const windowsPath = new RegExp(
    `(^|[\\s("'=:])[A-Z]:[\\\\/]+(?:[^\\\\/\\r\\n]+[\\\\/]+)+[^\\\\/\\r\\n,;)"']+\\.(?:${PATH_FILE_SUFFIXES})\\b`,
    'gi',
  );
  const uncPath = new RegExp(
    `(^|[\\s("'=:])(?:\\\\\\\\|//)(?:[^\\\\/\\r\\n]+[\\\\/]+)+[^\\\\/\\r\\n,;)"']+\\.(?:${PATH_FILE_SUFFIXES})\\b`,
    'gi',
  );

  return [posixPath, windowsPath, uncPath].reduce(
    (result, pattern) => result.replace(
      pattern,
      (_match, prefix: string) => `${prefix}[REDACTED-PATH]`,
    ),
    input.replace(fileUrlPath, '[REDACTED-PATH]'),
  );
}

function redactUrls(input: string): string {
  return redactUnquotedPathsWithSpaces(redactQuotedAbsolutePaths(input))
    .replace(/\bhttps?:\/\/[^\s<>"']+/gi, '[REDACTED-URL]')
    .replace(/\bfile:\/\/[^\s<>"']+/gi, '[REDACTED-PATH]');
}

function redactEmails(input: string): string {
  return input.replace(
    /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+(?:\.[A-Z]{2,})?\b/gi,
    '[REDACTED-EMAIL]',
  );
}

function redactAbsolutePaths(input: string): string {
  return redactUnquotedPathsWithSpaces(redactQuotedAbsolutePaths(input))
    .replace(
      /(^|[\s("'=:])(?:\\\\|\/\/)[^\\/\s,;)"']+(?:[\\/]+[^\\/\s,;)"']+)+/g,
      (_match, prefix: string) => `${prefix}[REDACTED-PATH]`,
    )
    .replace(/\b[A-Z]:[\\/]+[^\s,;)"']+/gi, '[REDACTED-PATH]')
    .replace(
      /(^|[\s("'=:])\/(?:[^/\s,;)"']+\/)*[^/\s,;)"']+/g,
      (_match, prefix: string) => `${prefix}[REDACTED-PATH]`,
    );
}

function redactVerificationCodes(input: string): string {
  return input
    .replace(
      /\b(?:verification\s+code|one[-\s]?time(?:\s+(?:password|code))?|otp(?:\s+code)?|2fa(?:\s+code)?|two-factor\s+code)\b\s*(?:(?:is\s*)?[:=]\s*|is\s+)?["']?\d(?:[ \t-]?\d){3,7}(?!\d)["']?/gi,
      'verification code=[REDACTED]',
    )
    .replace(
      /\bcode\b\s*(?:(?:is\s*)?[:=]\s*|is\s+)["']?\d(?:[ \t-]?\d){5}(?!\d)["']?/gi,
      'verification code=[REDACTED]',
    )
    .replace(
      /\bpassword\b\s*(?:is|[:=])\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      'password=[REDACTED]',
    );
}

function removeJobIdentifiers(job: InstallJob, input: string): string {
  const identifiers = [job.accountId, job.deviceUdid, job.ipaId, job.installedAppId]
    .filter((value): value is string => typeof value === 'string' && value.length > 0);

  return identifiers.reduce(
    (result, identifier) => result.split(identifier).join('[REDACTED-ID]'),
    input,
  );
}

function sanitizeMeta(meta?: Record<string, unknown>): Record<string, unknown> | null {
  if (!meta) return null;

  const safeEntries = Object.entries(meta).filter(([key, value]) => (
    SAFE_META_KEYS.has(key) && typeof value === 'number' && Number.isFinite(value)
  ));
  return safeEntries.length > 0 ? Object.fromEntries(safeEntries) : null;
}

export function sanitizeJobLogLine(
  job: InstallJob,
  message: string,
  meta?: Record<string, unknown>,
): { message: string; meta: Record<string, unknown> | null } {
  const redactedMessage = removeJobIdentifiers(
    job,
    redactVerificationCodes(redact(redactAbsolutePaths(redactEmails(redactUrls(message))))),
  );

  return {
    message: redactedMessage.slice(0, 2_000),
    meta: sanitizeMeta(meta),
  };
}
