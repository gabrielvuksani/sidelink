import type {
  SourceApp,
  SourceAppPatreon,
  SourceAppPermissions,
  SourceAppVersion,
  SourceManifest,
  SourceNews,
  SourceScreenshot,
  SourceScreenshots,
  UserSource,
  UserSourceWithManifest,
} from '../../shared/types';

const FORBIDDEN_DYNAMIC_KEYS = new Set([
  'certificatepem',
  'cookiesjson',
  'filepath',
  'meta',
  'password',
  'passwordencrypted',
  'privatekeypem',
  'profiledata',
  'sessionid',
  'signedipapath',
]);

function projectSourceScreenshot(screenshot: SourceScreenshot) {
  return {
    imageURL: screenshot.imageURL,
    width: screenshot.width,
    height: screenshot.height,
  };
}

function projectSourceScreenshots(screenshots: SourceScreenshots) {
  return {
    iphone: screenshots.iphone?.map(projectSourceScreenshot),
    ipad: screenshots.ipad?.map(projectSourceScreenshot),
  };
}

function projectSourceVersion(version: SourceAppVersion) {
  return {
    version: version.version,
    buildVersion: version.buildVersion,
    marketingVersion: version.marketingVersion,
    date: version.date,
    localizedDescription: version.localizedDescription,
    downloadURL: version.downloadURL,
    size: version.size,
    minOSVersion: version.minOSVersion,
    maxOSVersion: version.maxOSVersion,
  };
}

function projectSourcePermissions(permissions: SourceAppPermissions) {
  return {
    entitlements: permissions.entitlements?.map((entitlement) => entitlement),
    privacy: permissions.privacy
      ? Object.fromEntries(
        Object.entries(permissions.privacy)
          .filter(([key]) => !FORBIDDEN_DYNAMIC_KEYS.has(key.toLowerCase()))
          .map(([key, value]) => [key, value]),
      )
      : undefined,
  };
}

function projectSourcePatreon(patreon: SourceAppPatreon) {
  return {
    pledge: patreon.pledge,
    currency: patreon.currency,
    benefit: patreon.benefit,
    tiers: patreon.tiers?.map((tier) => tier),
  };
}

function projectSourceApp(app: SourceApp) {
  return {
    name: app.name,
    bundleIdentifier: app.bundleIdentifier,
    developerName: app.developerName,
    subtitle: app.subtitle,
    version: app.version,
    versionDate: app.versionDate,
    versionDescription: app.versionDescription,
    downloadURL: app.downloadURL,
    localizedDescription: app.localizedDescription,
    iconURL: app.iconURL,
    tintColor: app.tintColor,
    category: app.category,
    screenshots: app.screenshots ? projectSourceScreenshots(app.screenshots) : undefined,
    versions: app.versions?.map(projectSourceVersion),
    appPermissions: app.appPermissions
      ? projectSourcePermissions(app.appPermissions)
      : undefined,
    patreon: app.patreon ? projectSourcePatreon(app.patreon) : undefined,
    size: app.size,
  };
}

function projectSourceNews(news: SourceNews) {
  return {
    identifier: news.identifier,
    title: news.title,
    caption: news.caption,
    date: news.date,
    tintColor: news.tintColor,
    imageURL: news.imageURL,
    notify: news.notify,
    url: news.url,
    appID: news.appID,
  };
}

export function projectHelperSourceManifest(manifest: SourceManifest) {
  return {
    name: manifest.name,
    identifier: manifest.identifier,
    subtitle: manifest.subtitle,
    description: manifest.description,
    iconURL: manifest.iconURL,
    headerURL: manifest.headerURL,
    website: manifest.website,
    tintColor: manifest.tintColor,
    sourceURL: manifest.sourceURL,
    patreonURL: manifest.patreonURL,
    featuredApps: manifest.featuredApps?.map((bundleId) => bundleId),
    news: manifest.news?.map(projectSourceNews),
    apps: manifest.apps.map(projectSourceApp),
  };
}

export function projectHelperSource(source: UserSource | UserSourceWithManifest) {
  const cachedManifest = 'cachedManifest' in source ? source.cachedManifest : null;
  return {
    id: source.id,
    name: source.name,
    url: source.url,
    identifier: source.identifier,
    iconURL: source.iconURL,
    enabled: source.enabled,
    isBuiltIn: source.isBuiltIn,
    appCount: source.appCount,
    lastFetchedAt: source.lastFetchedAt,
    createdAt: source.createdAt,
    cachedManifest: cachedManifest ? projectHelperSourceManifest(cachedManifest) : null,
  };
}

export function projectHelperSources(sources: Array<UserSource | UserSourceWithManifest>) {
  return sources.map(projectHelperSource);
}
