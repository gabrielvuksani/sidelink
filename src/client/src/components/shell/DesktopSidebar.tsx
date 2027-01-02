import { NavLink } from 'react-router-dom';
import { getDesktopNavigationSections } from '../../../../shared/navigation';
import { BrandIcon } from '../BrandIcon';
import { LogoutIcon } from '../Icons';
import { NavigationIcon } from './NavigationIcon';
import { READINESS_TEXT, type NavigationBadges, type WorkspaceReadiness } from './types';

export function DesktopSidebar({
  badges,
  readiness,
  macChromeInset,
  scanningDevices,
  onInstall,
  onScanDevices,
  onSearch,
  onLogout,
}: {
  badges: NavigationBadges;
  readiness: WorkspaceReadiness;
  macChromeInset: boolean;
  scanningDevices: boolean;
  onInstall: () => void;
  onScanDevices: () => void;
  onSearch: () => void;
  onLogout: () => void;
}) {
  return (
    <aside className="sl-desktop-sidebar hidden lg:flex" aria-label="Sidebar">
      <div className={`sl-sidebar-header ${macChromeInset ? 'pt-11' : 'pt-5'}`}>
        <div className="flex items-center gap-3 px-5">
          <BrandIcon className="h-7 w-7" />
          <div className="min-w-0">
            <p className="text-[14px] font-semibold tracking-[-0.02em] text-[var(--sl-text)]">SideLink</p>
          </div>
        </div>
        <div className="sl-sidebar-authority" aria-label={`Your computer: ${READINESS_TEXT[readiness]}`}>
          <span className="sl-sidebar-authority-label">Your computer</span>
          <span className={`sl-sidebar-authority-value sl-sidebar-authority-value-${readiness}`}>
            <span className="sl-sidebar-status-mark" aria-hidden="true" />
            {READINESS_TEXT[readiness]}
          </span>
        </div>
      </div>

      <nav className="flex-1 overflow-y-auto px-3 pb-3" aria-label="Main navigation">
        {getDesktopNavigationSections().map((section, sectionIndex) => (
          <div key={section.id} className={sectionIndex === 0 ? '' : 'mt-5'}>
            {section.label && <p className="sl-section-label mb-1.5 px-3">{section.label}</p>}
            <div className="space-y-0.5">
              {section.destinations.map((destination) => {
                const badge = badges[destination.id];
                return (
                  <NavLink
                    key={destination.id}
                    to={destination.path}
                    end={destination.path === '/'}
                    className={({ isActive }) => `sl-nav-link ${isActive ? 'sl-nav-link-active' : ''}`}
                  >
                    <NavigationIcon icon={destination.icon} />
                    <span className="min-w-0 flex-1 truncate">{destination.label}</span>
                    {badge && <Badge count={badge.count} tone={badge.tone} label={badge.label} />}
                    <kbd className="sl-nav-shortcut">{destination.shortcut}</kbd>
                  </NavLink>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      <div className="border-t border-[var(--sl-border)] px-3 py-3">
        <button onClick={onInstall} className="sl-btn-primary mb-2 w-full justify-center">Install app</button>
        <div className="grid grid-cols-2 gap-2">
          <button onClick={onScanDevices} disabled={scanningDevices} className="sl-btn-ghost sl-btn-sm justify-center disabled:opacity-50">
            {scanningDevices ? 'Finding…' : 'Find devices'}
          </button>
          <button onClick={onSearch} className="sl-btn-ghost sl-btn-sm justify-center">Commands</button>
        </div>
        <button onClick={onLogout} className="sl-nav-link mt-2 w-full text-left hover:text-[var(--sl-danger)]">
          <LogoutIcon className="h-[17px] w-[17px]" aria-hidden="true" />
          <span>Sign out</span>
        </button>
      </div>
    </aside>
  );
}

function Badge({ count, tone, label }: { count: number; tone: 'danger' | 'warning' | 'accent'; label: string }) {
  return (
    <span className={`sl-nav-badge sl-nav-badge-${tone}`} aria-label={label}>
      {count > 99 ? '99+' : count}
    </span>
  );
}
