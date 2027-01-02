// ─── Error Utilities ─────────────────────────────────────────────────
// Centralized error message extraction for API + unknown errors.

/**
 * Extract a human-readable error message from any thrown value.
 * Works with API errors (have `.data.error`), regular Errors, and unknown.
 */
export function getErrorMessage(error: unknown, fallback = 'Something went wrong'): string {
  if (typeof error === 'object' && error !== null) {
    // API error shape: { data: { error: string } }
    if ('data' in error) {
      const apiErr = error as { data?: { error?: string } };
      if (apiErr.data?.error) return apiErr.data.error;
    }
    // The browser's own words when the connection is lost, such as "Failed to fetch"
    if (error instanceof TypeError && /fetch|network|load failed/i.test(error.message)) return 'SideLink did not answer. Check that it is still running';
    // Standard Error
    if (error instanceof Error && error.message) return error.message;
    // Object with message property
    if ('message' in error && typeof (error as { message: unknown }).message === 'string') {
      return (error as { message: string }).message;
    }
  }
  if (typeof error === 'string') return error;
  return fallback;
}

// ─── Pipeline / Job Error Formatting ─────────────────────────────────

export interface FormattedError {
  title: string;
  description: string;
}

/**
 * Only for texts that come from iOS, Apple's tools or a program, and that say
 * nothing to a person. What SideLink says itself is shown as it is, so new
 * messages belong on the server. tests/client-errors.test.ts goes through all.
 */
const TRANSLATIONS: Array<{ test: RegExp } & FormattedError> = [
  {
    test: /ApplicationVerificationFailed|0xe80080(?:01|14|17|19|1c)|^Code signature verification failed|could not verify the app's code signature/i,
    title: 'The device refused the signature',
    description: 'This happens most with apps that have several extensions, on a free Apple Account. Install the app without its extensions.',
  },
  {
    test: /MismatchedApplicationIdentifier|0xe8008016|^The app's (?:entitlements|bundle identifier)/i,
    title: 'The device refused what the app asks for',
    description: 'The app wants something Apple does not allow it with this Apple Account. Some of that needs a paid Apple Developer account.',
  },
  {
    test: /^2FA code was not submitted within/i,
    title: 'No code was entered in time',
    description: 'Start again and enter the code from Apple within ten minutes.',
  },
  {
    test: /^(?:Device not connected|The selected device is no longer connected)$/i,
    title: 'The device is not connected',
    description: 'Connect it with a cable, or bring it to the same Wi-Fi, and try again.',
  },
  {
    test: /^IPA (?:not found|source is no longer available)$/i,
    title: 'The app file is gone',
    description: 'Upload it again, then start again.',
  },
  {
    test: /^Server restarted during pipeline execution$/i,
    title: 'SideLink was restarted in the middle of this',
    description: 'Start it again.',
  },
];

/** What went wrong, for a person. The full text stays available next to it. */
export function formatJobError(error: string): FormattedError {
  const translation = TRANSLATIONS.find(({ test }) => test.test(error));
  if (translation) return { title: translation.title, description: translation.description };

  // The last line of a Python error holds the reason.
  const [, reason] = /Traceback \(most recent call last\)[\s\S]*\n\w*(?:Error|Exception):\s*([^\n]+)\s*$/.exec(error) ?? [];
  const text = (reason ?? error).trim() || 'It stopped without a reason.';
  const [title, ...rest] = text.split(/(?<=[.!?])\s+(?=[A-Z0-9])/);
  return { title, description: rest.join(' ') };
}

/** The same in one line, for a list. */
export function summarizeJobError(error: string): string {
  const { title, description } = formatJobError(error);
  return description ? `${title}${/[.!?]$/.test(title) ? '' : '.'} ${description}` : title;
}
