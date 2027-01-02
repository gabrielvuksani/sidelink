import type { NavigationIconKey } from '../../../../shared/navigation';
import {
  ArchiveIcon,
  CheckCircleIcon,
  CogIcon,
  DashboardIcon,
  DocumentIcon,
  DownloadIcon,
  KeyIcon,
  PhoneIcon,
  SourcesIcon,
} from '../Icons';

export function NavigationIcon({ icon, className = 'h-[17px] w-[17px]' }: { icon: NavigationIconKey; className?: string }) {
  const props = { className, 'aria-hidden': true } as const;
  if (icon === 'dashboard') return <DashboardIcon {...props} />;
  if (icon === 'apple') return <KeyIcon {...props} />;
  if (icon === 'device') return <PhoneIcon {...props} />;
  if (icon === 'apps') return <ArchiveIcon {...props} />;
  if (icon === 'install') return <DownloadIcon {...props} />;
  if (icon === 'installed') return <CheckCircleIcon {...props} />;
  if (icon === 'logs') return <DocumentIcon {...props} />;
  if (icon === 'sources') return <SourcesIcon {...props} />;
  return <CogIcon {...props} />;
}
