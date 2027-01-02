// Empty is not the same as not loaded. Every place on the website that can say "nothing" or draw how many there are
// stands in the list below. A new one that is missing from it turns this red. Behind most of them stands something
// SideLink was asked for, and each of those is tried here with the real request and the real page: it fails at the
// start, it fails after a good answer, and it really is empty.
import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildActivityModel, createInitialActivityAuthorityState, reduceActivityAuthority } from '../src/client/src/features/activity/activity-model';
import { jobLog, lists, logLines } from '../src/client/src/lib/lists';
import { Load, valueOf } from '../src/client/src/lib/loads';
import { api } from '../src/client/src/lib/api';
import { endLogin } from '../src/client/src/lib/login';
import { findAllEmptyTexts, findEmptyTexts } from './support/empty-texts';

/** What the numbers and words count or say when no request stands behind them. */
const FROM_A_PRESS = 'says how something went that somebody just pressed';
const CHOSEN_HERE = 'counts what was chosen or typed on this page';
const SEARCHED = 'says that a search or a filter finds nothing in a list that came';
const OF_ONE_THING = 'is about one thing on a list that came';
const NOT_ABOUT_A_LIST = 'says nothing about a list';
const ONLY_WHEN_ANY = 'is drawn only when there is at least one';

/** A name of a trial below, or why there is none. */
const LIST: Record<string, string> = {
  'App.tsx: No answer': FROM_A_PRESS,
  'components/AppleCodeField.tsx: No code?': NOT_ABOUT_A_LIST,
  'components/CommandPalette.tsx: none of filtered': SEARCHED,
  'components/CommandPalette.tsx: how many found.length': FROM_A_PRESS,
  'components/CommandPalette.tsx: none of found': FROM_A_PRESS,
  'components/CommandPalette.tsx: No results for &ldquo;': SEARCHED,
  'components/HelperControlPanel.tsx: none of pairing': ONLY_WHEN_ANY,
  'components/HelperPairingPanel.tsx: how many pairing.candidateAddresses.length': ONLY_WHEN_ANY,
  'components/HelperPairingPanel.tsx: none of pairing.candidateAddresses': ONLY_WHEN_ANY,
  'components/InstallChoices.tsx: none of choice[group].lost': CHOSEN_HERE,
  'components/InstallChoices.tsx: No app files yet. Upload one in Library.': 'apps in Install',
  'components/InstallChoices.tsx: No devices connected': 'devices in Install',
  'components/InstallChoices.tsx: No Apple Account is signed in. Sign in on the Apple Account page.': 'Apple Accounts in Install',
  'components/InstallChoices.tsx: how many devices.length': 'devices in Install',
  'components/InstallChoices.tsx: none of found': 'devices in Install',
  'components/InstallChoices.tsx: none of signedIn(accounts)': 'Apple Accounts in Install',
  'components/InstallChoices.tsx: how many week.weeklyCreated': OF_ONE_THING,
  'components/InstallChoices.tsx: how many usage.weeklyCreated': OF_ONE_THING,
  'components/InstallLog.tsx: how many now.value.length': 'log in Install',
  'components/InstallLog.tsx: Nothing in the log yet.': 'log in Install',
  'components/InstallModal.tsx: none of deviceUdids': CHOSEN_HERE,
  'components/InstallModal.tsx: none of batchSummary': FROM_A_PRESS,
  'components/InstallModal.tsx: how many batchSummary.targetCount': FROM_A_PRESS,
  'components/InstallModal.tsx: how many batchSummary.completedCount': FROM_A_PRESS,
  'components/InstallModal.tsx: how many batchSummary.pendingCount': FROM_A_PRESS,
  'components/InstallModal.tsx: how many batchSummary.failedCount': FROM_A_PRESS,
  'components/InstallModal.tsx: how many batchSummary.enqueueFailureCount': FROM_A_PRESS,
  'components/InstallModal.tsx: none of installs': FROM_A_PRESS,
  'components/InstallModal.tsx: none of ipas': 'apps in Install',
  'components/InstallModal.tsx: none of devices': 'devices in Install',
  'components/InstallModal.tsx: none of accounts': 'Apple Accounts in Install',
  'components/InstallModal.tsx: how many selectedIpaObj.extensions.length': ONLY_WHEN_ANY,
  'components/InstallModal.tsx: none of selectedIpaObj.extensions': ONLY_WHEN_ANY,
  'components/InstallModal.tsx: 0 instead of selectedIpaObj.extensions?.length': ONLY_WHEN_ANY,
  'components/Layout.tsx: how many devices.length': FROM_A_PRESS,
  'components/Layout.tsx: none of devices': FROM_A_PRESS,
  'components/LoadedList.tsx: none of failed': 'is the gate itself',
  'components/LoadedList.tsx: none of names': 'is the gate itself',
  'components/LoadedList.tsx: none of value': 'is the gate itself',
  'components/RenewalRepairDialog.tsx: none of result.data.artifact?.extensions': OF_ONE_THING,
  'components/RenewalRepairDialog.tsx: none of info.artifact?.extensions': OF_ONE_THING,
  'components/RenewalRepairDialog.tsx: No longer in SideLink': OF_ONE_THING,
  'components/Toast.tsx: none of toasts': NOT_ABOUT_A_LIST,
  'components/UpdateBanner.tsx: 0 instead of updater.percent': NOT_ABOUT_A_LIST,
  'components/shell/types.ts: Not checked yet': NOT_ABOUT_A_LIST,
  'components/shell/types.ts: No answer': NOT_ABOUT_A_LIST,
  'features/activity/ActivityReceipt.tsx: Nothing in the log yet.': 'log in Activity',
  'features/activity/ActivityReceipt.tsx: There is no log for this.': 'log in Activity',
  'features/activity/ActivityReceipt.tsx: how many now.value.length': 'log in Activity',
  'features/activity/ActivityReceipt.tsx: none of now.value': 'log in Activity',
  'features/activity/ActivityReceipt.tsx: none of job.steps': OF_ONE_THING,
  'features/activity/ActivityReceipt.tsx: Not yet': OF_ONE_THING,
  'features/activity/ActivityView.tsx: none of model.activeJobs': 'Activity',
  'features/activity/ActivityView.tsx: Nothing in progress': 'Activity',
  'features/activity/ActivityView.tsx: Nothing at the last check': 'Activity',
  'features/activity/ActivityView.tsx: Nothing is being installed or renewed.': 'Activity',
  'features/activity/ActivityView.tsx: Nothing was in progress at the last check.': 'Activity',
  'features/activity/ActivityView.tsx: none of model.successfulJobs': ONLY_WHEN_ANY,
  'features/activity/ActivityView.tsx: none of model.historyGroups': 'Activity',
  'features/activity/ActivityView.tsx: Nothing else': CHOSEN_HERE,
  'features/activity/ActivityView.tsx: Nothing yet': 'Activity',
  'features/activity/activity-model.ts: This task changed before your request arrived, so nothing was done. The buttons come back when the page has caught up.': FROM_A_PRESS,
  'features/activity/activity-model.ts: how many model.waitingForTwoFactorCount': 'Activity',
  'features/activity/activity-model.ts: how many model.activeJobs.length': 'Activity',
  'features/activity/activity-model.ts: how many model.renderedOutcomeCount': 'Activity',
  'features/today/TodayView.tsx: Not checked yet': 'Today',
  'features/today/TodayView.tsx: none of actions': 'Today',
  'features/today/TodayView.tsx: Nothing needs you': 'Today',
  'features/today/TodayView.tsx: none of model.operations': 'Today',
  'features/today/TodayView.tsx: Nothing is being installed or renewed.': 'Today',
  'features/today/TodayView.tsx: none of model.expiryPressure': 'Today',
  'features/today/TodayView.tsx: No active app needs renewing in the next': 'Today',
  'features/today/TodayView.tsx: SideLink has not checked this yet.': 'Today',
  'features/today/TodayView.tsx: none of model.quotaPressure': 'Today',
  'features/today/TodayView.tsx: No weekly limit is known for your Apple Accounts.': 'Today',
  'features/today/TodayView.tsx: none of pressuredQuotas': 'Today',
  'features/today/TodayView.tsx: how many usage.used': 'Today',
  'features/today/TodayView.tsx: how many model.fleet.accounts.active': 'Today',
  'features/today/TodayView.tsx: how many model.fleet.accounts.total': 'Today',
  'features/today/TodayView.tsx: how many model.fleet.devices.online': 'Today',
  'features/today/TodayView.tsx: how many model.fleet.devices.detected': 'Today',
  'features/today/TodayView.tsx: how many model.fleet.devices.paired': 'Today',
  'features/today/TodayView.tsx: how many model.fleet.apps.active': 'Today',
  'features/today/TodayView.tsx: how many model.fleet.apps.total': 'Today',
  'features/today/TodayView.tsx: how many model.fleet.library.total': 'Today',
  'features/today/TodayView.tsx: SideLink has not checked yet whether an iPhone is paired.': 'Today',
  'features/today/TodayView.tsx: none of model.recentOutcomes': 'Today',
  'features/today/TodayView.tsx: not yet': NOT_ABOUT_A_LIST,
  'hooks/useSSE.tsx: none of subscribers': NOT_ABOUT_A_LIST,
  'lib/delete-file.ts: how many files.length': CHOSEN_HERE,
  'lib/errors.ts: No code was entered in time': FROM_A_PRESS,
  'pages/AppleAccountPage.tsx: No app limit': NOT_ABOUT_A_LIST,
  'lib/delete-file.ts: 0 instead of endTime(left.expiresAt)': NOT_ABOUT_A_LIST,
  'lib/delete-file.ts: 0 instead of endTime(right.expiresAt)': NOT_ABOUT_A_LIST,
  'lib/settings-import.ts: Nothing to import': FROM_A_PRESS,
  'lib/settings-import.ts: There are no sources and no renewal settings in this file.': FROM_A_PRESS,
  'pages/InstalledPage.tsx: 0 instead of endTime(a.expiresAt)': NOT_ABOUT_A_LIST,
  'pages/InstalledPage.tsx: 0 instead of endTime(b.expiresAt)': NOT_ABOUT_A_LIST,
  'pages/DevicesPage.tsx: none of found': 'Devices',
  'pages/setup/DeviceStep.tsx: none of found': 'devices in Setup',
  'pages/setup/DeviceStep.tsx: none of now.value.found': FROM_A_PRESS,
  'pages/setup/DeviceStep.tsx: how many now.value.found.length': FROM_A_PRESS,
  'pages/AppleAccountPage.tsx: none of apps': ONLY_WHEN_ANY,
  'pages/AppleAccountPage.tsx: No App ID limit': NOT_ABOUT_A_LIST,
  'pages/AppleAccountPage.tsx: number Apple Accounts': 'Apple Accounts',
  'pages/AppleAccountPage.tsx: number Signed in': 'Apple Accounts',
  'pages/AppleAccountPage.tsx: number Certificates': 'certificates',
  'pages/AppleAccountPage.tsx: number App IDs': 'App IDs',
  'pages/AppleAccountPage.tsx: No Apple Account added': 'Apple Accounts',
  'pages/AppleAccountPage.tsx: how many weeklyUsage.weeklyCreated': 'App IDs',
  'pages/AppleAccountPage.tsx: how many data.revokedCount': FROM_A_PRESS,
  'pages/AppleAccountPage.tsx: none of data': FROM_A_PRESS,
  'pages/AppleAccountPage.tsx: No App IDs yet.': 'App IDs',
  'pages/AppleAccountPage.tsx: how many entry.weeklyCreated': 'App IDs',
  'pages/AppleAccountPage.tsx: none of ids': 'App IDs',
  'pages/AppleAccountPage.tsx: No certificates yet.': 'certificates',
  'pages/AppsPage.tsx: none of files': CHOSEN_HERE,
  'pages/AppsPage.tsx: number Files': 'Library',
  'pages/AppsPage.tsx: No app files yet': 'Library',
  'pages/AppsPage.tsx: none of matching(ipas)': SEARCHED,
  'pages/AppsPage.tsx: No app files match &ldquo;': SEARCHED,
  'pages/AppsPage.tsx: 0 instead of ipa.extensions?.length': ONLY_WHEN_ANY,
  'pages/AppsPage.tsx: how many ipa.extensions.length': ONLY_WHEN_ANY,
  'pages/AppsPage.tsx: none of ipa.extensions': ONLY_WHEN_ANY,
  'pages/AppsPage.tsx: how many selectedIds.size': CHOSEN_HERE,
  'pages/DevicesPage.tsx: how many nextDevices.length': FROM_A_PRESS,
  'pages/DevicesPage.tsx: none of nextDevices': FROM_A_PRESS,
  'pages/DevicesPage.tsx: number Found': 'Devices',
  'pages/DevicesPage.tsx: number USB': 'Devices',
  'pages/DevicesPage.tsx: number Wi-Fi': 'Devices',
  'pages/DevicesPage.tsx: No devices found': 'Devices',
  'pages/InstallPage.tsx: This task changed before your request arrived, so nothing was done. SideLink is loading where it is now.': FROM_A_PRESS,
  'pages/InstallPage.tsx: 0 instead of jobUpdateSequenceRef.current.get(job.id)': NOT_ABOUT_A_LIST,
  'pages/InstalledPage.tsx: how many refreshableApps.length': ONLY_WHEN_ANY,
  'pages/InstalledPage.tsx: number Active': 'Apps',
  'pages/InstalledPage.tsx: number Deactivated': 'Apps',
  'pages/InstalledPage.tsx: number Expiring soon': 'renewal times in Apps',
  'pages/InstalledPage.tsx: none of expiringApps': 'renewal times in Apps',
  'pages/InstalledPage.tsx: number Updates': 'updates in Apps',
  'pages/InstalledPage.tsx: how many records.length': 'App IDs in Apps',
  'pages/InstalledPage.tsx: none of records': 'App IDs in Apps',
  'pages/InstalledPage.tsx: how many usage.weeklyCreated': 'App IDs in Apps',
  'pages/InstalledPage.tsx: No App IDs yet.': 'App IDs in Apps',
  'pages/InstalledPage.tsx: No app in SideLink uses it.': OF_ONE_THING,
  'pages/InstalledPage.tsx: No installed apps': 'Apps',
  'pages/InstalledPage.tsx: none of trustProfiles': ONLY_WHEN_ANY,
  'pages/InstalledPage.tsx: how many filteredActiveApps.length': SEARCHED,
  'pages/InstalledPage.tsx: how many activeApps.length': SEARCHED,
  'pages/LogsPage.tsx: how many shownLines.length': FROM_A_PRESS,
  'pages/LogsPage.tsx: none of shownLines': FROM_A_PRESS,
  'pages/LogsPage.tsx: number Lines shown': 'Logs',
  'pages/LogsPage.tsx: No logs matching "': SEARCHED,
  'pages/LogsPage.tsx: No lines of this kind': SEARCHED,
  'pages/LogsPage.tsx: No logs yet': 'Logs',
  'pages/LogsPage.tsx: none of matching(logs)': SEARCHED,
  'pages/SelfHostedEditor.tsx: how many saved.source.apps.length': OF_ONE_THING,
  'pages/SelfHostedEditor.tsx: none of saved.source.apps': OF_ONE_THING,
  'pages/SelfHostedEditor.tsx: now. What you typed is still here, and it is not saved yet. Save it in place of the other one, or drop it and go on with what SideLink has.': NOT_ABOUT_A_LIST,
  'pages/SelfHostedEditor.tsx: What you typed in the fields is not in the JSON yet, and only the JSON is saved.': NOT_ABOUT_A_LIST,
  'pages/SettingsPage.tsx: minutes. What you changed here is not saved yet.': NOT_ABOUT_A_LIST,
  'pages/SettingsPage.tsx: Not checked yet': NOT_ABOUT_A_LIST,
  'pages/SettingsPage.tsx: 0 instead of updater.percent': NOT_ABOUT_A_LIST,
  'pages/SetupWizard.tsx: how many STEP_ORDER.length': NOT_ABOUT_A_LIST,
  'pages/SourcesPage.tsx: No apps here': 'apps of the sources',
  'pages/SourcesPage.tsx: Not loaded yet': 'apps of the sources',
  'pages/SourcesPage.tsx: number Sources': 'Sources',
  'pages/SourcesPage.tsx: number Apps': 'Sources',
  'pages/SourcesPage.tsx: number Trusted sources': 'suggested sources',
  'pages/SourcesPage.tsx: There are none yet.': 'suggested sources',
  'pages/SourcesPage.tsx: No sources yet': 'Sources',
  'pages/SourcesPage.tsx: none of trusted': 'suggested sources',
  'pages/SourcesPage.tsx: none of matchingApps(combinedApps)': SEARCHED,
  'pages/SourcesPage.tsx: how many matchingApps(combinedApps).length': ONLY_WHEN_ANY,
  'pages/SourcesPage.tsx: Nothing found': SEARCHED,
  'pages/SourcesPage.tsx: No app matches your search.': SEARCHED,
  'pages/SourcesPage.tsx: none of filteredSources': SEARCHED,
  'pages/SourcesPage.tsx: No sources match &ldquo;': SEARCHED,
  'pages/SourcesPage.tsx: 0 instead of source.appCount': OF_ONE_THING,
  'pages/SourcesPage.tsx: how many source.appCount': OF_ONE_THING,
  'pages/SourcesPage.tsx: Not loaded yet. Press Refresh to see its apps.': OF_ONE_THING,
  'pages/setup/AppleStep.tsx: none of addedAccounts': FROM_A_PRESS,
  'pages/setup/AppleStep.tsx: how many addedAccounts.length': FROM_A_PRESS,
  'pages/setup/DeviceStep.tsx: No devices found': 'devices in Setup',
  'pages/setup/UploadStep.tsx: none of files': CHOSEN_HERE,
};

it('finds them by their words and by how they are built', () => {
  const page = `const Page = () => <div>
    {files.length === 0 ? <p>Upload one.</p> : <b>{files.length}</b>}
    {!apps.length && 'x'}<p>Nothing here</p>{\`\${done.length} lines\`}{files.length > 3 && <input />}
    <LoadedList from={lists.apps} loading={null} empty={<p>No apps yet</p>}>{(apps) => <p>{apps.length} and nothing else</p>}</LoadedList>
    {countText(now, (all) => all.length)}
  </div>;`;
  expect(findEmptyTexts(page, 'Page.tsx')).toEqual([
    'Page.tsx: none of files', 'Page.tsx: how many files.length', 'Page.tsx: none of apps', 'Page.tsx: Nothing here', 'Page.tsx: how many done.length',
    'Page.tsx: No apps yet', 'Page.tsx: how many apps.length', 'Page.tsx: and nothing else', 'Page.tsx: number countText(now, (all) => all.length)',
  ]);
});

it('has every one of them on the list, and no other', () => {
  const found = findAllEmptyTexts();
  expect(found.filter((entry) => !(entry in LIST)), 'not on the list').toEqual([]);
  expect(Object.keys(LIST).filter((entry) => !found.includes(entry)), 'on the list and gone').toEqual([]);
});

// ── The trials ──────────────────────────────────────────────────────

const part = async (file: string, name = 'default') => (await import(`../src/client/src/${file}`))[name] as FunctionComponent<any>;
/** A part inside everything App.tsx puts around it. */
const draw = async (file: string, name?: string, props: object = {}) => {
  const around = await Promise.all([part('components/Toast', 'ToastProvider'), part('components/ConfirmModal', 'ConfirmProvider'), part('components/InstallModal', 'InstallModalProvider')]);
  const inside = createElement(await part(file, name), props);
  return renderToStaticMarkup(createElement(MemoryRouter, null, around.reduceRight((drawn, Around) => createElement(Around, null, drawn), inside as any)));
};

const AT = '2026-07-20T12:00:00.000Z';
const app = { id: 'a', appName: 'Field Notes', originalBundleId: 'com.example.notes', bundleId: 'com.example.notes', accountId: 'me', deviceUdid: 'phone', status: 'active', expiresAt: '2099-01-01T00:00:00.000Z', installedAt: AT };
const file = { id: 'f', originalName: 'a.ipa', bundleName: 'Harbor Maps', bundleId: 'com.example.maps', bundleShortVersion: '1.4', bundleVersion: '14', fileSize: 1, extensions: [], entitlements: {}, warnings: [] };
const device = { udid: 'phone', name: 'Alex’s iPhone', productType: 'iPhone17,1', connection: 'online', transport: 'usb', paired: true };
const account = { id: 'me', appleId: 'alex@example.com', teamId: 'TEAM', teamName: 'Personal Team', accountType: 'free', status: 'active' };
const appId = { id: 'x', accountId: 'me', name: 'Trail Log', bundleId: 'com.example.trail', originalBundleId: 'com.example.trail', createdAt: AT, usedBy: null };
const usage = { accountId: 'me', appleId: 'alex@example.com', teamId: 'TEAM', active: 1, weeklyCreated: 3, weeklyLimit: 10 };
const job = { id: 'job-1', accountId: 'me', ipaId: 'f', deviceUdid: 'phone', receiptAppName: 'Bird Log', operation: 'install', status: 'running', currentStep: 'install', steps: [], error: null, revision: 1, createdAt: AT, updatedAt: AT };
const line = (id: string) => ({ id, jobId: 'job-1', sequence: 1, at: AT, level: 'info', code: 'X', message: `Signing ${id}` });
const source = { id: 's', name: 'Feed', url: 'https://example.com/a.json', enabled: true, isBuiltIn: false, appCount: 4, lastFetchedAt: AT };
const suggestion = { id: 't', name: 'Garden', url: 'https://example.com/garden.json' };
const today = {
  generatedAt: AT, headline: 'All apps are up to date', summary: 'x', expiryHorizonDays: 2, renewalWindowMs: 172_800_000, dueNextSteps: [], quotaAvailability: 'available',
  actions: [{ id: 'sign-in', tone: 'warning', title: 'Sign in to Apple again', detail: 'x', action: 'Sign in', target: { kind: 'accounts' } }],
  operations: [{ jobId: 'job-1', operation: 'install', status: 'running', title: 'Bird Log', detail: 'x', deviceName: 'Phone', target: { kind: 'job', jobId: 'job-1' } }],
  expiryPressure: [{ installedAppId: 'a', appName: 'Field Notes', expiresAt: '2099-01-01T00:00:00.000Z', expired: false, certificateEnded: false, recoveryInFlight: false }],
  quotaPressure: [{ accountId: 'me', used: 9, limit: 10, ratio: 0.9, tone: 'warning', target: { kind: 'accounts' } }],
  recentOutcomes: [{ jobId: 'job-2', operation: 'install', status: 'completed', title: 'Tide Table', detail: 'x', deviceName: 'Phone', target: { kind: 'job', jobId: 'job-2' } }],
  fleet: { accounts: { active: 1, total: 2 }, devices: { online: 1, detected: 2, paired: 1, managed: 1 }, apps: { active: 3, total: 4 }, library: { total: 5 } },
  readiness: { status: 'attention', issues: [], helperPairing: 'paired' },
};
const emptyToday = {
  ...today, actions: [], operations: [], expiryPressure: [], quotaPressure: [], recentOutcomes: [],
  fleet: { accounts: { active: 0, total: 0 }, devices: { online: 0, detected: 0, paired: 0, managed: 0 }, apps: { active: 0, total: 0 }, library: { total: 0 } },
};

/** What SideLink answers when nothing is wrong. */
const ANSWERS: Record<string, unknown> = {
  '/system/today': today, '/ipas': [file], '/devices': [device], '/apple/accounts': [account], '/apple/app-ids': [appId], '/apple/app-ids/usage': [usage],
  '/apple/certificates': [{ id: 'c', accountId: 'me', teamId: 'TEAM', serialNumber: '7F', commonName: 'Development 7F', expiresAt: '2099-01-01T00:00:00.000Z', createdAt: AT }],
  '/install/apps': [app, { ...app, id: 'b', appName: 'Old Maps', status: 'deactivated' }], '/install/apps/updates': [{ installedAppId: 'a', appName: 'Field Notes', bundleId: 'com.example.notes', installedVersion: '1.0', installedBuild: '1', availableVersion: '8.1' }],
  '/system/scheduler/states': [{ installedAppId: 'a', isDue: true, needsRefresh: true, isExpired: false }],
  '/install/jobs': [job, { ...job, id: 'job-2', status: 'completed', receiptAppName: 'Tide Table' }], '/install/jobs/job-1/logs': [line('one'), line('two')], '/install/new-app-ids': { newAppIds: 2 },
  '/sources': [source], '/sources/combined': { apps: [{ name: 'Kite', bundleIdentifier: 'com.example.kite', downloadURL: 'https://example.com/k.ipa' }] },
  '/sources/trusted-sources': [suggestion], '/sources/community': [],
  '/sources/self-hosted': { name: 'My source', apps: [] }, '/system/logs': [line('three')],
};

interface Trial {
  load: () => Load<any>;
  /** The request that fails or comes back empty. */
  request: string;
  draw: () => Promise<string>;
  /** In the good answer. */
  shows: string;
  /** Every answer that has nothing in it, with the other answers it needs. Each of the words on the list is in one of them. */
  none: Record<string, unknown>[];
  drawNone?: () => Promise<string>;
  drawLoading?: () => Promise<string>;
}

const INSTALL = ['components/InstallModal', 'InstallModal', { preselect: {}, onClose: () => {} }] as const;
const activity = (snapshot: 'current' | 'last-known') => {
  const jobs = valueOf(lists.jobs.get(), []);
  const started = reduceActivityAuthority(createInitialActivityAuthorityState(), { type: 'list-request-started', requestId: 1 });
  return draw('features/activity/ActivityView', 'ActivityView', {
    model: buildActivityModel(jobs, new Set()), isUnknown: lists.jobs.get().state === 'failed', sseState: 'connected', retryingJobIds: new Set(),
    authority: reduceActivityAuthority(started, snapshot === 'current' ? { type: 'list-request-succeeded', requestId: 1, jobs } : { type: 'list-request-failed', requestId: 1 }),
  });
};

const TRIALS: Record<string, Trial> = {
  Today: { load: () => lists.today, request: '/system/today', draw: () => draw('pages/DashboardPage'), shows: 'Tide Table', none: [{ '/system/today': emptyToday }, { '/system/today': { ...emptyToday, quotaAvailability: 'unknown', readiness: { status: 'checking', issues: [], helperPairing: 'unknown' } } }] },
  Library: { load: () => lists.appFiles, request: '/ipas', draw: () => draw('pages/AppsPage'), shows: 'Harbor Maps', none: [{ '/ipas': [] }] },
  Devices: { load: () => lists.devices, request: '/devices', draw: () => draw('pages/DevicesPage'), shows: 'Alex’s iPhone', none: [{ '/devices': [] }] },
  'devices in Setup': { load: () => lists.devices, request: '/devices', draw: () => draw('pages/setup/DeviceStep', 'DeviceStep', { onNext() {}, onBack() {} }), shows: 'Alex’s iPhone', none: [{ '/devices': [] }] },
  'Apple Accounts': { load: () => lists.accounts, request: '/apple/accounts', draw: () => draw('pages/AppleAccountPage'), shows: 'Personal Team', none: [{ '/apple/accounts': [] }] },
  'App IDs': { load: () => lists.appIds, request: '/apple/app-ids', draw: () => draw('pages/AppleAccountPage'), shows: 'Trail Log', none: [{ '/apple/app-ids': [] }] },
  certificates: { load: () => lists.certificates, request: '/apple/certificates', draw: () => draw('pages/AppleAccountPage'), shows: 'Development 7F', none: [{ '/apple/certificates': [] }] },
  Apps: { load: () => lists.apps, request: '/install/apps', draw: () => draw('pages/InstalledPage'), shows: 'Stop tracking', none: [{ '/install/apps': [] }] },
  'renewal times in Apps': { load: () => lists.renewals, request: '/system/scheduler/states', draw: () => draw('pages/InstalledPage'), shows: 'Renew 1 expiring', none: [{ '/system/scheduler/states': [] }] },
  'updates in Apps': { load: () => lists.updates, request: '/install/apps/updates', draw: () => draw('pages/InstalledPage'), shows: 'Update v8.1', none: [{ '/install/apps/updates': [] }] },
  'App IDs in Apps': { load: () => lists.appIds, request: '/apple/app-ids', draw: () => draw('pages/InstalledPage'), shows: 'Trail Log', none: [{ '/apple/app-ids': [] }] },
  Sources: { load: () => lists.sources, request: '/sources', draw: async () => await draw('pages/SourcesPage') + await draw('pages/SourcesPage', 'YourSources', { busy: null, onRefresh() {}, onRemove() {}, onAddUrl() {} }), shows: 'Remove Feed', none: [{ '/sources': [] }] },
  'apps of the sources': { load: () => lists.sourceApps, request: '/sources/combined', draw: () => draw('pages/SourcesPage'), shows: 'Import Kite', none: [{ '/sources/combined': { apps: [] } }, { '/sources/combined': { apps: [] }, '/sources': [{ ...source, lastFetchedAt: null }] }] },
  'suggested sources': { load: () => lists.suggestedSources, request: '/sources/trusted-sources', draw: () => draw('pages/SourcesPage'), shows: 'Garden', none: [{ '/sources/trusted-sources': [] }] },
  Logs: { load: () => logLines[''], request: '/system/logs', draw: () => draw('pages/LogsPage'), shows: 'Signing three', none: [{ '/system/logs': [] }] },
  Activity: { load: () => lists.jobs, request: '/install/jobs', draw: () => activity('last-known'), shows: 'Bird Log', none: [{ '/install/jobs': [] }], drawNone: async () => await activity('current') + await activity('last-known'), drawLoading: () => draw('pages/InstallPage') },
  'log in Activity': { load: () => jobLog('job-1').load, request: '/install/jobs/job-1/logs', draw: () => draw('features/activity/ActivityReceipt', 'ActivityLogDisclosure', { jobId: 'job-1' }), shows: 'Signing two', none: [{ '/install/jobs/job-1/logs': [] }],
    drawNone: async () => await draw('features/activity/ActivityReceipt', 'ActivityLogDisclosure', { jobId: 'job-1' }) + await draw('features/activity/ActivityReceipt', 'ActivityReceipt', { job, index: 0, isPriority: true, authority: 'current', disabledReason: null }) },
  'apps in Install': { load: () => lists.appFiles, request: '/ipas', draw: () => draw(...INSTALL), shows: 'Harbor Maps', none: [{ '/ipas': [] }] },
  'devices in Install': { load: () => lists.devices, request: '/devices', draw: () => draw(...INSTALL), shows: 'Alex’s iPhone', none: [{ '/devices': [] }] },
  'Apple Accounts in Install': { load: () => lists.accounts, request: '/apple/accounts', draw: () => draw(...INSTALL), shows: 'Personal Team', none: [{ '/apple/accounts': [] }] },
  'log in Install': { load: () => jobLog('job-1').load, request: '/install/jobs/job-1/logs', draw: () => draw('components/InstallLog', 'InstallLog', { jobId: 'job-1' }), shows: 'Signing two', none: [{ '/install/jobs/job-1/logs': [] }] },
};

let answers: Record<string, unknown>;
const FAILS = Symbol('fails');
beforeEach(() => {
  endLogin();
  answers = { ...ANSWERS };
  vi.stubGlobal('window', { location: { hostname: 'localhost', origin: 'http://localhost:4010', search: '' } });
  vi.stubGlobal('fetch', async (url: string) => {
    const path = new URL(url, 'http://localhost').pathname.replace(/^\/api/, '');
    const answer = answers[path];
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (answer === undefined) throw new Error(`Nobody answers ${path}`);
    if (answer === FAILS) return reply(503, { ok: false, error: 'SideLink is busy' });
    return reply(200, path === '/sources/self-hosted' ? answer : { ok: true, data: answer });
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

const readAll = async () => {
  await Promise.all([...Object.values(lists), ...Object.values(logLines)].map((load) => load.read()));
  await jobLog('job-1').read();
};
/** What somebody reads, without what only the browser sees. */
const textsOf = (html: string) => html.replace(/<(svg|style)[\s\S]*?<\/\1>/g, '').split(/<[^>]*>/).map((text) => text.trim()).filter(Boolean);
const numberAt = (html: string, label: string) => textsOf(html.split('sl-hero-metrics')[1] ?? '').flatMap((text, index, all) => text === label ? all[index + 1] : [])[0];
const ZERO = /(^|[\s(])0($|[\s)/])/;
const wordsOf = (trial: string) => Object.entries(LIST).filter(([, name]) => name === trial).map(([entry]) => entry.slice(entry.indexOf(': ') + 2));
const isWords = (what: string) => !/^(none of|how many|number|0 instead of) /.test(what);

it('has a trial for everything a request stands behind, and a reason for the rest', () => {
  const reasons = Object.values(LIST).filter((why) => !(why in TRIALS));
  expect([...new Set(reasons)].every((why) => /^(says|counts|is) /.test(why))).toBe(true);
  expect(Object.keys(TRIALS).filter((trial) => wordsOf(trial).length === 0)).toEqual([]);
});

describe.each(Object.entries(TRIALS))('%s', (name, trial) => {
  const words = wordsOf(name).filter(isWords);
  const numbers = wordsOf(name).filter((what) => what.startsWith('number ')).map((what) => what.slice(7));
  const tryAgain = /did not load[^<]*SideLink is busy\.[^]*Try again|could not be loaded[^]*SideLink is busy[^]*Try again/;

  it('says that it did not load when it fails at the start, and nothing else', async () => {
    answers[trial.request] = FAILS;
    await readAll();
    const html = await trial.draw();
    expect(trial.load().get().state).toBe('failed');
    expect(words.filter((text) => html.includes(text))).toEqual([]);
    expect(numbers.map((label) => [label, numberAt(html, label)])).toEqual(numbers.map((label) => [label, 'Not known']));
    expect(textsOf(html).filter((text) => ZERO.test(text))).toEqual([]);
    expect(html).toMatch(tryAgain);
    expect(html).not.toMatch(/from before|may not be all/);
  });

  it('keeps the last good answer when a later try fails, and says that it is old', async () => {
    await readAll();
    const before = await trial.draw();
    answers[trial.request] = FAILS;
    await readAll();
    const html = await trial.draw();
    expect(before).toContain(trial.shows);
    expect(before).not.toContain('did not load');
    expect(html).toContain(trial.shows);
    expect(words.filter((text) => html.includes(text))).toEqual([]);
    expect(numbers.map((label) => numberAt(html, label))).toEqual(numbers.map((label) => numberAt(before, label)));
    expect(html).toMatch(tryAgain);
    expect(html).toMatch(/is from before\.|may not be all of it\./);
  });

  it('says so when there really is nothing', async () => {
    let drawn = '';
    for (const nothing of trial.none) {
      answers = { ...ANSWERS, ...nothing };
      await readAll();
      drawn += await (trial.drawNone ?? trial.draw)();
    }
    expect(words.filter((text) => !drawn.includes(text))).toEqual([]);
    expect(numbers.filter((label) => numberAt(drawn, label) !== '0')).toEqual([]);
    expect(drawn).not.toContain('did not load');
  });

  it('counts nothing and says nothing while it loads', async () => {
    const html = await (trial.drawLoading ?? trial.draw)();
    expect(words.filter((text) => html.includes(text))).toEqual([]);
    expect(textsOf(html).filter((text) => ZERO.test(text))).toEqual([]);
  });
});

describe('what hangs on two answers', () => {
  it('calls an App ID unused only when the apps are known', async () => {
    answers['/install/apps'] = FAILS;
    await readAll();
    expect(await draw('pages/InstalledPage')).not.toMatch(/No app in SideLink uses it|>Unused<|>Delete</);
    answers['/install/apps'] = ANSWERS['/install/apps'];
    await readAll();
    expect(await draw('pages/InstalledPage')).toMatch(/>Unused<.*>Delete<.*No app in SideLink uses it/s);
  });

  it.each([
    ['none are needed', { newAppIds: 0 }, 'App IDs This install can use App IDs you already have.'],
    ['two are needed', { newAppIds: 2 }, 'App IDs This install needs 2 new App IDs.'],
    ['nobody knows', { newAppIds: null }, ''],
    ['the answer does not come', FAILS, 'The number of new App IDs did not load. SideLink is busy.'],
  ])('says about new App IDs what is right when %s', async (_, answer, words) => {
    answers['/install/new-app-ids'] = answer;
    const count = new Load('The number of new App IDs', () => api.countNewAppIds({ accountId: 'me', ipaId: 'f', deviceUdids: ['phone'], includeExtensions: false }).then(({ data }) => data!.newAppIds));
    const drawn = () => draw('components/InstallChoices', 'NewAppIdsText', { count, hasEachItsOwn: false });
    expect(textsOf(await drawn())).toEqual(['App IDs', 'Loading App IDs…']);
    await count.read();
    expect(textsOf(await drawn()).join(' ').replace(/ Try again$/, '')).toBe(words);
  });
});
