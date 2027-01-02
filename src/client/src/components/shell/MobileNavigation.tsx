import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { NavLink, useLocation } from 'react-router-dom';
import {
  getMoreMobileNavigation,
  getPrimaryMobileNavigation,
} from '../../../../shared/navigation';
import { LogoutIcon } from '../Icons';
import { ModalWindow } from '../ModalWindow';
import { NavigationIcon } from './NavigationIcon';
import type { NavigationBadges } from './types';

export function MobileNavigation({
  badges,
  scanningDevices,
  onInstall,
  onScanDevices,
  onSearch,
  onLogout,
}: {
  badges: NavigationBadges;
  scanningDevices: boolean;
  onInstall: () => void;
  onScanDevices: () => void;
  onSearch: () => void;
  onLogout: () => void;
}) {
  const location = useLocation();
  const [moreOpen, setMoreOpen] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const primary = getPrimaryMobileNavigation();
  const more = getMoreMobileNavigation();
  const moreIsActive = more.some((destination) => destination.path === location.pathname);

  useEffect(() => {
    setMoreOpen(false);
  }, [location.pathname]);

  // A wide screen has the sidebar instead.
  useEffect(() => {
    const desktop = window.matchMedia('(min-width: 1024px)');
    const closeForDesktop = () => { if (desktop.matches) setMoreOpen(false); };
    desktop.addEventListener('change', closeForDesktop);
    return () => desktop.removeEventListener('change', closeForDesktop);
  }, []);

  /** The menu has to be gone first, because the next window opens only over a page. */
  const closeThen = (action: () => void) => {
    flushSync(() => setMoreOpen(false));
    action();
  };

  return (
    <>
      <nav className="sl-mobile-nav" aria-label="Pages">
        {primary.map((destination) => {
          const badge = badges[destination.id];
          return (
            <NavLink
              key={destination.id}
              to={destination.path}
              end={destination.path === '/'}
              aria-label={badge ? `${destination.label}, ${badge.label}` : undefined}
              className={({ isActive }) => `sl-mobile-nav-link ${isActive ? 'sl-mobile-nav-link-active' : ''}`}
            >
              <span className="relative">
                <NavigationIcon icon={destination.icon} className="h-5 w-5" />
                {badge && <span className={`sl-mobile-nav-dot sl-mobile-nav-dot-${badge.tone}`} aria-hidden="true" />}
              </span>
              <span>{destination.label}</span>
            </NavLink>
          );
        })}
        <button
          onClick={() => setMoreOpen(true)}
          className={`sl-mobile-nav-link ${moreIsActive ? 'sl-mobile-nav-link-active' : ''}`}
          aria-haspopup="dialog"
          aria-expanded={moreOpen}
        >
          <MoreIcon />
          <span>More</span>
        </button>
        <button onClick={onInstall} className="sl-mobile-nav-link sl-mobile-install" aria-label="Install app">
          <span className="sl-mobile-install-icon"><PlusIcon /></span>
          <span>Install</span>
        </button>
      </nav>

      {moreOpen && (
        <ModalWindow label="More" placement="bottom" closesOutside initialFocus={closeRef} onClose={() => setMoreOpen(false)} panelClassName="sl-mobile-sheet">
          <div className="sl-mobile-sheet-handle" />
          <div className="mb-5 flex items-start justify-between gap-4">
            <div>
              <p className="sl-kicker">SideLink</p>
              <h2 className="mt-1 text-xl font-semibold tracking-tight text-[var(--sl-text)]">More</h2>
            </div>
            <button ref={closeRef} onClick={() => setMoreOpen(false)} className="sl-icon-button" aria-label="Close">
              <CloseIcon />
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2">
            {more.map((destination) => {
              const badge = badges[destination.id];
              return (
                <NavLink
                  key={destination.id}
                  to={destination.path}
                  aria-label={badge ? `${destination.label}, ${badge.label}` : undefined}
                  className="sl-mobile-sheet-link"
                >
                  <NavigationIcon icon={destination.icon} className="h-5 w-5" />
                  <span className="min-w-0 flex-1 truncate">{destination.label}</span>
                  {badge && <span className={`sl-nav-badge sl-nav-badge-${badge.tone}`} aria-hidden="true">{badge.count}</span>}
                </NavLink>
              );
            })}
          </div>

          <div className="mt-4 grid grid-cols-2 gap-2 border-t border-[var(--sl-border)] pt-4">
            <button onClick={() => closeThen(onSearch)} className="sl-btn-ghost justify-center">Commands</button>
            <button onClick={() => closeThen(onScanDevices)} disabled={scanningDevices} className="sl-btn-ghost justify-center disabled:opacity-50">
              {scanningDevices ? 'Finding…' : 'Find devices'}
            </button>
          </div>
          <button onClick={() => closeThen(onLogout)} className="sl-mobile-signout">
            <LogoutIcon className="h-[17px] w-[17px]" aria-hidden="true" />
            Sign out
          </button>
        </ModalWindow>
      )}
    </>
  );
}

function PlusIcon() {
  return <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}><path strokeLinecap="round" d="M12 5v14M5 12h14" /></svg>;
}

function MoreIcon() {
  return <svg className="h-5 w-5" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="19" cy="12" r="1.5" /></svg>;
}

function CloseIcon() {
  return <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}><path strokeLinecap="round" d="M6 18 18 6M6 6l12 12" /></svg>;
}
