import type { NavigationDestinationId } from '../../../../shared/navigation';

export type NavigationBadge = {
  count: number;
  tone: 'danger' | 'warning' | 'accent';
  label: string;
};

export type NavigationBadges = Partial<Record<NavigationDestinationId, NavigationBadge>>;
export type WorkspaceReadiness = 'checking' | 'unknown' | 'ready' | 'attention';

export const READINESS_TEXT: Record<WorkspaceReadiness, string> = {
  checking: 'Not checked yet',
  unknown: 'No answer',
  ready: 'Ready',
  attention: 'Setup needs attention',
};
