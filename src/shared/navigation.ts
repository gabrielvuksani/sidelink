export type NavigationDestinationId =
  | 'today'
  | 'apple'
  | 'devices'
  | 'library'
  | 'activity'
  | 'apps'
  | 'logs'
  | 'sources'
  | 'settings';

export type NavigationPath =
  | '/'
  | '/apple'
  | '/devices'
  | '/apps'
  | '/install'
  | '/installed'
  | '/logs'
  | '/sources'
  | '/settings';

export type NavigationAction =
  | 'dashboard'
  | 'apple'
  | 'devices'
  | 'apps'
  | 'install'
  | 'installed'
  | 'logs'
  | 'sources'
  | 'settings';

export type NavigationShortcut = '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9';

export type NavigationIconKey =
  | 'dashboard'
  | 'apple'
  | 'device'
  | 'apps'
  | 'install'
  | 'installed'
  | 'logs'
  | 'sources'
  | 'settings';

export type DesktopNavigationSectionId = 'home' | 'operations' | 'fleet' | 'library' | 'system';
export type MobileNavigationPlacement = 'primary' | 'more';

export interface NavigationDestination {
  readonly id: NavigationDestinationId;
  readonly path: NavigationPath;
  readonly action: NavigationAction;
  readonly label: string;
  readonly title: string;
  readonly description: string;
  readonly icon: NavigationIconKey;
  readonly desktop: {
    readonly section: DesktopNavigationSectionId;
    readonly order: number;
  };
  readonly shortcut: NavigationShortcut;
  readonly mobile: MobileNavigationPlacement;
  readonly mobileOrder: number;
  readonly command: {
    readonly description: string;
    readonly keywords: readonly string[];
  };
}

export interface DesktopNavigationSection {
  readonly id: DesktopNavigationSectionId;
  readonly label: string | null;
  readonly destinations: readonly NavigationDestination[];
}

const DESKTOP_SECTIONS: readonly {
  readonly id: DesktopNavigationSectionId;
  readonly label: string | null;
  readonly order: number;
}[] = [
  { id: 'home', label: null, order: 0 },
  { id: 'operations', label: 'Your apps', order: 1 },
  { id: 'fleet', label: 'Setup', order: 2 },
  { id: 'library', label: 'Library', order: 3 },
  { id: 'system', label: 'System', order: 4 },
];

/**
 * The single cross-process authority for authenticated destinations.
 *
 * Paths and actions are compatibility identifiers. Labels and other presentation
 * metadata may evolve without changing existing routes or sidelink:// links.
 */
export const NAVIGATION_DESTINATIONS = [
  {
    id: 'today',
    path: '/',
    action: 'dashboard',
    label: 'Today',
    title: 'Today',
    description: 'What needs you now',
    icon: 'dashboard',
    desktop: { section: 'home', order: 0 },
    shortcut: '1',
    mobile: 'primary',
    mobileOrder: 0,
    command: {
      description: 'What needs you now',
      keywords: ['dashboard', 'home', 'overview', 'status', 'attention'],
    },
  },
  {
    id: 'apple',
    path: '/apple',
    action: 'apple',
    label: 'Apple Account',
    title: 'Apple Account',
    description: 'Your Apple Accounts',
    icon: 'apple',
    desktop: { section: 'fleet', order: 1 },
    shortcut: '2',
    mobile: 'more',
    mobileOrder: 3,
    command: {
      description: 'Sign in, and see certificates and App IDs',
      keywords: ['account', 'certificate', 'signing', 'team', 'identity'],
    },
  },
  {
    id: 'devices',
    path: '/devices',
    action: 'devices',
    label: 'Devices',
    title: 'Devices',
    description: 'Your iPhones and iPads',
    icon: 'device',
    desktop: { section: 'fleet', order: 0 },
    shortcut: '3',
    mobile: 'primary',
    mobileOrder: 3,
    command: {
      description: 'See your iPhones and iPads',
      keywords: ['iphone', 'ipad', 'usb', 'wifi', 'pairing', 'hardware'],
    },
  },
  {
    id: 'library',
    path: '/apps',
    action: 'apps',
    label: 'Library',
    title: 'Library',
    description: 'Your app files',
    icon: 'apps',
    desktop: { section: 'library', order: 0 },
    shortcut: '4',
    mobile: 'more',
    mobileOrder: 0,
    command: {
      description: 'Upload and install app files',
      keywords: ['ipa', 'upload', 'import', 'catalog', 'file'],
    },
  },
  {
    id: 'activity',
    path: '/install',
    action: 'install',
    label: 'Activity',
    title: 'Activity',
    description: 'Installs and renewals',
    icon: 'install',
    desktop: { section: 'operations', order: 0 },
    shortcut: '5',
    mobile: 'primary',
    mobileOrder: 1,
    command: {
      description: 'Follow installs and renewals',
      keywords: ['install', 'pipeline', 'operation', 'job', 'history', 'signing'],
    },
  },
  {
    id: 'apps',
    path: '/installed',
    action: 'installed',
    label: 'Apps',
    title: 'Apps',
    description: 'Your installed apps',
    icon: 'installed',
    desktop: { section: 'operations', order: 1 },
    shortcut: '6',
    mobile: 'primary',
    mobileOrder: 2,
    command: {
      description: 'See when your apps expire',
      keywords: ['installed', 'active', 'expiry', 'refresh', 'renew'],
    },
  },
  {
    id: 'logs',
    path: '/logs',
    action: 'logs',
    label: 'Logs',
    title: 'Logs',
    description: 'What SideLink did',
    icon: 'logs',
    desktop: { section: 'system', order: 0 },
    shortcut: '7',
    mobile: 'more',
    mobileOrder: 4,
    command: {
      description: 'Find out why something failed',
      keywords: ['debug', 'error', 'history', 'diagnostic', 'console'],
    },
  },
  {
    id: 'sources',
    path: '/sources',
    action: 'sources',
    label: 'Sources',
    title: 'Sources',
    description: 'Where apps come from',
    icon: 'sources',
    desktop: { section: 'library', order: 1 },
    shortcut: '9',
    mobile: 'more',
    mobileOrder: 1,
    command: {
      description: 'Look through lists of apps',
      keywords: ['feed', 'catalog', 'altstore', 'sidestore', 'repository'],
    },
  },
  {
    id: 'settings',
    path: '/settings',
    action: 'settings',
    label: 'Settings',
    title: 'Settings',
    description: 'How SideLink works',
    icon: 'settings',
    desktop: { section: 'system', order: 1 },
    shortcut: '8',
    mobile: 'more',
    mobileOrder: 5,
    command: {
      description: 'Change renewals, your password and updates',
      keywords: ['config', 'scheduler', 'update', 'password', 'security'],
    },
  },
] as const satisfies readonly NavigationDestination[];

const byId = new Map<NavigationDestinationId, NavigationDestination>(
  NAVIGATION_DESTINATIONS.map((destination) => [destination.id, destination]),
);
const byPath = new Map<string, NavigationDestination>(
  NAVIGATION_DESTINATIONS.map((destination) => [destination.path, destination]),
);
const byAction = new Map<string, NavigationDestination>(
  NAVIGATION_DESTINATIONS.map((destination) => [destination.action, destination]),
);

export function getNavigationById(id: NavigationDestinationId): NavigationDestination {
  const destination = byId.get(id);
  if (!destination) throw new Error(`Unknown navigation destination: ${id}`);
  return destination;
}

export function getNavigationByPath(path: string): NavigationDestination | undefined {
  const pathname = path.split(/[?#]/, 1)[0] || '/';
  return byPath.get(pathname);
}

export function getNavigationByAction(action: string): NavigationDestination | undefined {
  return byAction.get(action);
}

export function getShortcutNavigation(): readonly NavigationDestination[] {
  return [...NAVIGATION_DESTINATIONS].sort((left, right) => Number(left.shortcut) - Number(right.shortcut));
}

export function getDesktopNavigationSections(): readonly DesktopNavigationSection[] {
  return [...DESKTOP_SECTIONS]
    .sort((left, right) => left.order - right.order)
    .map((section) => ({
      id: section.id,
      label: section.label,
      destinations: NAVIGATION_DESTINATIONS
        .filter((destination) => destination.desktop.section === section.id)
        .sort((left, right) => left.desktop.order - right.desktop.order),
    }));
}

export function getPrimaryMobileNavigation(): readonly NavigationDestination[] {
  return NAVIGATION_DESTINATIONS
    .filter((destination) => destination.mobile === 'primary')
    .sort((left, right) => left.mobileOrder - right.mobileOrder);
}

export function getMoreMobileNavigation(): readonly NavigationDestination[] {
  return NAVIGATION_DESTINATIONS
    .filter((destination) => destination.mobile === 'more')
    .sort((left, right) => left.mobileOrder - right.mobileOrder);
}
