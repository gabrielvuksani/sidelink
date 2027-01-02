// What a source may look like. Everything that reads one, here, on the website
// and in the iPhone app, relies on the types below.

import type { SourceManifest } from '../../shared/types';
import { AppError } from '../utils/errors';

type Fields = Record<string, (value: unknown) => boolean>;

const isText = (value: unknown): value is string => typeof value === 'string';
const isFilled = (value: unknown): value is string => isText(value) && value.trim().length > 0;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const listOf = (fits: (value: unknown) => boolean) => (value: unknown) => Array.isArray(value) && value.every(fits);
const texts = (...names: string[]): Fields => Object.fromEntries(names.map((name) => [name, isText]));

// Nothing here is needed to install an app. A field with another type is left out.
const SOURCE_EXTRAS: Fields = {
  ...texts('identifier', 'subtitle', 'description', 'iconURL', 'headerURL', 'website', 'tintColor', 'sourceURL', 'patreonURL'),
  featuredApps: listOf(isText),
  news: listOf((item) => isRecord(item) && isText(item.title)),
};
const NEWS_EXTRAS: Fields = {
  ...texts('identifier', 'caption', 'date', 'tintColor', 'imageURL', 'url', 'appID'),
  notify: (value) => typeof value === 'boolean',
};
const APP_EXTRAS: Fields = {
  ...texts('developerName', 'subtitle', 'localizedDescription', 'iconURL', 'tintColor', 'category', 'versionDate', 'versionDescription', 'downloadURL'),
  size: Number.isFinite,
  screenshotURLs: listOf(isText),
  // Also a plain list, as AltStore writes it.
  screenshots: (value) => Array.isArray(value)
    || (isRecord(value) && [value.iphone, value.ipad].every((list) => list === undefined || listOf((item) => isText(item) || isRecord(item))(list))),
  // Each one is a name, or has one beside its description.
  appPermissions: (value) => isRecord(value) && (value.entitlements === undefined || Array.isArray(value.entitlements)),
  patreon: (value) => isRecord(value) && (value.tiers === undefined || listOf(isText)(value.tiers))
    && (value.pledge === undefined || Number.isInteger(value.pledge)) && [value.currency, value.benefit].every((text) => text === undefined || isText(text)),
};
const VERSION_EXTRAS: Fields = {
  ...texts('buildVersion', 'marketingVersion', 'date', 'localizedDescription', 'minOSVersion', 'maxOSVersion'),
  size: Number.isFinite,
};

function withoutMisfits(item: Record<string, unknown>, extras: Fields): Record<string, unknown> {
  return Object.fromEntries(Object.entries(item).filter(([name, value]) => !(name in extras) || extras[name](value)));
}

const refuse = (code: string, message: string) => new AppError(code, message, 400);

/** Checks a source that was just fetched, typed in or read from the database. */
export function readSourceManifest(payload: unknown): SourceManifest {
  if (!isRecord(payload)) throw refuse('SOURCE_INVALID_MANIFEST', 'There is no source at this address');
  if (!isFilled(payload.name)) throw refuse('SOURCE_INVALID_MANIFEST', 'This source has no name');
  if (!Array.isArray(payload.apps)) throw refuse('SOURCE_INVALID_MANIFEST', 'This source has no list of apps');

  const source = withoutMisfits(payload, SOURCE_EXTRAS);
  return {
    ...source,
    ...(source.news ? { news: (source.news as Record<string, unknown>[]).map((item) => withoutMisfits(item, NEWS_EXTRAS)) } : {}),
    apps: payload.apps.map(readApp),
  } as unknown as SourceManifest;
}

function readApp(item: unknown): Record<string, unknown> {
  if (!isRecord(item)) throw refuse('SOURCE_INVALID_APP', 'An app in this source is not written correctly');
  if (!isFilled(item.name)) throw refuse('SOURCE_INVALID_APP', 'An app in this source has no name');
  if (!isFilled(item.bundleIdentifier)) throw refuse('SOURCE_INVALID_APP', 'An app in this source has no bundleIdentifier');

  if (!isText(item.version ?? '')) {
    throw refuse('SOURCE_INVALID_APP', `The version of ${item.name} in this source is not written as text, like "1.0"`);
  }
  const versions = item.versions ?? [];
  if (!listOf((entry) => isRecord(entry) && isText(entry.version) && isText(entry.downloadURL))(versions)) {
    throw refuse('SOURCE_INVALID_APP', `The versions of ${item.name} in this source are not written correctly`);
  }
  if ((versions as unknown[]).length === 0 && !isFilled(item.downloadURL)) {
    throw refuse('SOURCE_INVALID_APP', 'An app in this source has no versions and no downloadURL');
  }

  const app = withoutMisfits(item, APP_EXTRAS);
  if (item.versions) app.versions = (versions as Record<string, unknown>[]).map((entry) => withoutMisfits(entry, VERSION_EXTRAS));
  const permissions = app.appPermissions as { entitlements?: unknown[] } | undefined;
  if (permissions?.entitlements) {
    app.appPermissions = { ...permissions, entitlements: permissions.entitlements.map((entry) => isRecord(entry) ? entry.name : entry).filter(isText) };
  }
  return app;
}
