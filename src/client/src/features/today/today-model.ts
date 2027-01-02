import type {
  DailyOperationsAction,
  DailyOperationsSnapshot,
  DailyOperationsTarget,
} from '../../../../shared/daily-operations';

/** `to` is null when no page can help. */
export type TodayAction = DailyOperationsAction & { to: string | null };
export type TodayModel = Omit<DailyOperationsSnapshot, 'actions'> & { actions: TodayAction[] };

/** Native clients own route mapping; the server owns action policy. */
export function dailyOperationsTargetPath(target: DailyOperationsTarget): string {
  if (target.kind === 'job') return '/install';
  if (target.kind === 'accounts') return '/apple';
  if (target.kind === 'devices') return '/devices';
  if (target.kind === 'library') return '/apps';
  if (target.kind === 'installed_app' || target.kind === 'installed_apps') return '/installed';
  return '/settings';
}

/** The page with the app list, with the review of one app open. */
export function renewalReviewPath(installedAppId: string): string {
  return `/installed?review=${encodeURIComponent(installedAppId)}`;
}

function actionPath(action: DailyOperationsAction): string | null {
  if (action.id === 'port-taken') return null;
  return action.id === 'renewal-repair' && action.target.kind === 'installed_app'
    ? renewalReviewPath(action.target.installedAppId)
    : dailyOperationsTargetPath(action.target);
}

export function buildTodayModel(snapshot: DailyOperationsSnapshot): TodayModel {
  return {
    ...snapshot,
    actions: snapshot.actions.map((action) => ({
      ...action,
      to: actionPath(action),
    })),
  };
}
