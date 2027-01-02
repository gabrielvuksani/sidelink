import type { HelperJobLogEntry, HelperJobUpdateSignal } from '../../shared/types';

export interface HelperReadySignal {
  connectedAt: string;
}

export interface HelperInvalidationSignal {
  changedAt: string;
}

export interface HelperCloseSignal {
  reason: 'server_shutdown';
}

export interface HelperAuthorityRevokedSignal {
  reason: 'token_rotated';
}

export const HELPER_SSE_CHANNEL = 'helper' as const;

/**
 * Helper SSE is an invalidation channel, not another snapshot API. Keeping an
 * explicit payload map prevents future service objects from being written to
 * the phone stream by accident. The helper refetches the corresponding safe
 * REST projection when it receives one of these signals.
 */
export interface HelperSSEPayloadMap {
  ready: HelperReadySignal;
  close: HelperCloseSignal;
  'authority-revoked': HelperAuthorityRevokedSignal;
  'job-update': HelperJobUpdateSignal;
  'job-log': HelperJobLogEntry;
  'device-update': HelperInvalidationSignal;
  'scheduler-update': HelperInvalidationSignal;
  'app-update': HelperInvalidationSignal;
  'account-update': HelperInvalidationSignal;
}

export type HelperSSEEventType = keyof HelperSSEPayloadMap;

function safeNow(): string {
  return new Date().toISOString();
}

export function projectHelperReadySignal(): HelperReadySignal {
  return { connectedAt: safeNow() };
}

export function projectHelperInvalidationSignal(): HelperInvalidationSignal {
  return { changedAt: safeNow() };
}

export function projectHelperCloseSignal(): HelperCloseSignal {
  return { reason: 'server_shutdown' };
}

export function projectHelperAuthorityRevokedSignal(): HelperAuthorityRevokedSignal {
  return { reason: 'token_rotated' };
}
