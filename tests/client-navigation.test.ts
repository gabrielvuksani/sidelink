import { describe, expect, it } from 'vitest';
import {
  NAVIGATION_DESTINATIONS,
  getDesktopNavigationSections,
  getMoreMobileNavigation,
  getNavigationByAction,
  getNavigationById,
  getNavigationByPath,
  getPrimaryMobileNavigation,
  getShortcutNavigation,
} from '../src/shared/navigation';

const STABLE_DESTINATIONS = [
  { id: 'today', path: '/', action: 'dashboard', label: 'Today' },
  { id: 'apple', path: '/apple', action: 'apple', label: 'Apple Account' },
  { id: 'devices', path: '/devices', action: 'devices', label: 'Devices' },
  { id: 'library', path: '/apps', action: 'apps', label: 'Library' },
  { id: 'activity', path: '/install', action: 'install', label: 'Activity' },
  { id: 'apps', path: '/installed', action: 'installed', label: 'Apps' },
  { id: 'logs', path: '/logs', action: 'logs', label: 'Logs' },
  { id: 'sources', path: '/sources', action: 'sources', label: 'Sources' },
  { id: 'settings', path: '/settings', action: 'settings', label: 'Settings' },
] as const;

describe('authenticated navigation registry', () => {
  it('preserves every public route and deep-link action as a unique round trip', () => {
    expect(NAVIGATION_DESTINATIONS.map(({ id, path, action, label }) => ({ id, path, action, label })))
      .toEqual(STABLE_DESTINATIONS);

    for (const key of ['id', 'path', 'action'] as const) {
      expect(new Set(NAVIGATION_DESTINATIONS.map((destination) => destination[key])).size)
        .toBe(NAVIGATION_DESTINATIONS.length);
    }

    for (const destination of NAVIGATION_DESTINATIONS) {
      expect(getNavigationById(destination.id)).toBe(destination);
      expect(getNavigationByPath(destination.path)).toBe(destination);
      expect(getNavigationByPath(`${destination.path}?from=test#result`)).toBe(destination);
      expect(getNavigationByAction(destination.action)).toBe(destination);
    }

    expect(getNavigationByPath('/missing')).toBeUndefined();
    expect(getNavigationByAction('missing')).toBeUndefined();
  });

  it('retains the complete existing 1-9 shortcut contract', () => {
    expect(getShortcutNavigation().map(({ shortcut, id }) => [shortcut, id])).toEqual([
      ['1', 'today'],
      ['2', 'apple'],
      ['3', 'devices'],
      ['4', 'library'],
      ['5', 'activity'],
      ['6', 'apps'],
      ['7', 'logs'],
      ['8', 'settings'],
      ['9', 'sources'],
    ]);
    expect(new Set(NAVIGATION_DESTINATIONS.map(({ shortcut }) => shortcut)).size).toBe(9);
  });

  it('describes Today without claiming unqualified live authority', () => {
    expect(getNavigationById('today')?.command.description).toBe('What needs you now');
  });

  it('places each destination exactly once across mobile and desktop navigation', () => {
    const primary = getPrimaryMobileNavigation();
    const more = getMoreMobileNavigation();
    expect(primary.map(({ id }) => id)).toEqual(['today', 'activity', 'apps', 'devices']);
    expect(more.map(({ id }) => id)).toEqual(['library', 'sources', 'apple', 'logs', 'settings']);

    const mobileIds = [...primary, ...more].map(({ id }) => id);
    expect(new Set(mobileIds).size).toBe(NAVIGATION_DESTINATIONS.length);
    expect(new Set(mobileIds)).toEqual(new Set(NAVIGATION_DESTINATIONS.map(({ id }) => id)));

    const sections = getDesktopNavigationSections();
    expect(sections.map(({ id, destinations }) => [id, destinations.map(({ id: destinationId }) => destinationId)]))
      .toEqual([
        ['home', ['today']],
        ['operations', ['activity', 'apps']],
        ['fleet', ['devices', 'apple']],
        ['library', ['library', 'sources']],
        ['system', ['logs', 'settings']],
      ]);
    const desktopIds = sections.flatMap(({ destinations }) => destinations.map(({ id }) => id));
    expect(sections.every(({ destinations }) => destinations.length > 0)).toBe(true);
    expect(new Set(desktopIds).size).toBe(NAVIGATION_DESTINATIONS.length);
    expect(new Set(desktopIds)).toEqual(new Set(NAVIGATION_DESTINATIONS.map(({ id }) => id)));
  });
});
