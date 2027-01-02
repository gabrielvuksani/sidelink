// ─── Scheduler Settings ─────────────────────────────────────────────
// The one place that says which automatic renewal settings make sense.
// Saved, imported and newly entered settings all pass through here.

import type { SchedulerConfig } from '../../shared/types';
import { DEFAULTS } from '../../shared/constants';

const HOUR_MS = 60 * 60 * 1000;

const LIMITS = {
  checkIntervalMs: { min: 60_000, max: 24 * HOUR_MS },
  // A free profile lasts seven days, so a longer window would renew without end.
  refreshThresholdMs: { min: HOUR_MS, max: 6 * 24 * HOUR_MS },
} as const;

const NORMAL: Required<SchedulerConfig> = {
  enabled: true,
  checkIntervalMs: DEFAULTS.schedulerCheckIntervalMs,
  refreshThresholdMs: DEFAULTS.schedulerRefreshThresholdHours * HOUR_MS,
};

/** Splits settings into the ones that make sense and the names of the ones that do not. */
export function checkSchedulerSettings(input: Record<string, unknown>): { settings: Partial<SchedulerConfig>; invalid: string[] } {
  const settings: Partial<SchedulerConfig> = {};
  const invalid: string[] = [];
  if (input.enabled !== undefined) {
    if (typeof input.enabled === 'boolean') settings.enabled = input.enabled;
    else invalid.push('enabled');
  }
  for (const key of ['checkIntervalMs', 'refreshThresholdMs'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value === 'number' && value >= LIMITS[key].min && value <= LIMITS[key].max) settings[key] = value;
    else invalid.push(key);
  }
  return { settings, invalid };
}

/** Saved settings, with the normal value for whatever is missing or makes no sense. */
export function readSchedulerConfig(db: { getSetting(key: string): string | null }): Required<SchedulerConfig> {
  try {
    const saved: unknown = JSON.parse(db.getSetting('scheduler_config') ?? '{}');
    if (saved && typeof saved === 'object') return { ...NORMAL, ...checkSchedulerSettings(saved as Record<string, unknown>).settings };
  } catch { /* Unreadable settings count as missing. */ }
  return { ...NORMAL };
}
