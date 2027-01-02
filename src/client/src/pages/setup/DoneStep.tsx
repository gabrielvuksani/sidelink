import { Card } from '../../components/Shared';
import { HelperPairingPanel } from '../../components/HelperPairingPanel';
import { STORAGE_KEYS } from '../../../../shared/constants';

export function DoneStep({ onFinish }: { onFinish: () => void }) {
  const handleFinish = () => {
    localStorage.removeItem(STORAGE_KEYS.wizardStep);
    onFinish();
  };
  return (
    <div>
      <div className="sl-card sl-card-indigo p-8 text-center mb-6">
        <div className="w-16 h-16 mx-auto rounded-full bg-[var(--sl-accent)]/20 flex items-center justify-center mb-4">
          <svg aria-hidden="true" className="w-8 h-8 text-[var(--sl-accent)]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
        </div>
        <p className="text-[var(--sl-text)] text-lg font-semibold mb-2">Setup is done</p>
        <p className="text-[var(--sl-muted)] text-sm">
          If signing in to Apple or finding your device did not work, try again on the pages Apple Account and Devices.
        </p>
      </div>

      <div className="mb-6">
        <HelperPairingPanel
          title="Pair your iPhone"
          subtitle="With SideLink on your iPhone you can look through sources, start installs and renew apps from there."
          compact
        />
      </div>

      <div className="mb-6 grid gap-3 sm:grid-cols-2">
        <Card className="p-3 text-center">
          <p className="text-xs text-[var(--sl-muted)]">What next</p>
          <p className="text-sm text-[var(--sl-text)] mt-0.5">Install an app from Library</p>
        </Card>
        <Card className="p-3 text-center">
          <p className="text-xs text-[var(--sl-muted)]">To change something</p>
          <p className="text-sm text-[var(--sl-text)] mt-0.5">Open Settings</p>
        </Card>
      </div>

      <button
        onClick={handleFinish}
        className="w-full sl-btn-primary py-3"
      >
        Open SideLink &rarr;
      </button>
    </div>
  );
}
