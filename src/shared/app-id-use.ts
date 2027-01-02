import type { InstalledApp } from './types';

type App = Pick<InstalledApp, 'accountId' | 'bundleId' | 'status' | 'installRecipe'>;
type AppId = { accountId: string; bundleId: string };

/**
 * Whether this App ID was made for this app, for itself or for an extension.
 * The saved settings say which extensions are on the phone. An older version of
 * SideLink saved none, and then every identifier under the one of the app counts.
 */
function belongsTo(appId: AppId, app: App): boolean {
  if (app.accountId !== appId.accountId) return false;
  if (app.bundleId === appId.bundleId) return true;
  const recipe = app.installRecipe?.effectiveBundleId === app.bundleId ? app.installRecipe : null;
  return recipe
    ? recipe.extensions.some((extension) => extension.effectiveBundleId === appId.bundleId)
    : appId.bundleId.startsWith(`${app.bundleId}.`);
}

/** The app this App ID was made for, on a phone or deactivated. */
export function findAppOf<T extends App>(appId: AppId, apps: T[]): T | undefined {
  return apps.find((app) => belongsTo(appId, app));
}

/** The app on a phone that stops working without this App ID. */
export function findAppUsing<T extends App>(appId: AppId, apps: T[]): T | undefined {
  return findAppOf(appId, apps.filter((app) => app.status === 'active'));
}
