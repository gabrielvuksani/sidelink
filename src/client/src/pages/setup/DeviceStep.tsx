import { useState, useCallback, useEffect } from 'react';
import { api } from '../../lib/api';
import { useToast } from '../../components/Toast';
import { Card } from '../../components/Shared';
import { DevicesNote } from '../../components/DevicesNote';
import { LoadedList } from '../../components/LoadedList';
import { useLoad, valueOf } from '../../lib/loads';
import { devicesIn, lists } from '../../lib/lists';
import { deviceModelText, notSeenText } from '../../lib/plain-words';
import { InlineNotice, StepActions } from './shared';

export function DeviceStep({ onNext, onBack }: { onNext: () => void; onBack: () => void }) {
  const devices = useLoad(lists.devices);
  const [scanning, setScanning] = useState(false);
  const { toast } = useToast();

  const scan = useCallback(async (isFirst = false) => {
    setScanning(true);
    const now = await lists.devices.take(() => api.refreshDevices().then(devicesIn));
    setScanning(false);
    if (isFirst || now.state !== 'loaded' || now.problem !== null || now.value.found.length === 0) return;
    toast('success', `Found ${now.value.found.length} device${now.value.found.length === 1 ? '' : 's'}`);
  }, [toast]);

  useEffect(() => { void scan(true); }, [scan]);

  const hasDevices = (valueOf(devices, null)?.found ?? []).length > 0;
  const looking = (
    <div className="sl-card p-8 text-center">
      <div className="flex flex-col items-center gap-3">
        <div className="w-8 h-8 border-2 border-[var(--sl-accent)] border-t-transparent rounded-full animate-spin" />
        <p className="text-[var(--sl-muted)] text-sm">Looking for devices...</p>
      </div>
    </div>
  );

  return (
    <div>
      <InlineNotice title="If you see no device here" tone="warning">
        Connect it with a cable, unlock it and tap Trust when it asks. SideLink cannot install anything before that works.
      </InlineNotice>

      <div className="mt-5 mb-4">
      <LoadedList from={lists.devices} isEmpty={({ found }) => found.length === 0} onRetry={() => scan()} loading={looking} empty={scanning ? looking : (
        <div className="sl-card p-8 text-center">
          <svg aria-hidden="true" className="w-10 h-10 text-[var(--sl-muted)] mx-auto mb-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M10.5 1.5H8.25A2.25 2.25 0 006 3.75v16.5a2.25 2.25 0 002.25 2.25h7.5A2.25 2.25 0 0018 20.25V3.75a2.25 2.25 0 00-2.25-2.25H13.5m-3 0V3h3V1.5m-3 0h3m-3 18.75h3" />
          </svg>
          <p className="text-[var(--sl-text)] text-sm mb-1">No devices found</p>
          <p className="text-[var(--sl-muted)] text-xs">Connect your iPhone or iPad with a cable or over Wi-Fi, then look again.</p>
        </div>
      )}>
        {({ found, problem }) => <div className="space-y-3">
          <DevicesNote problem={problem} />
          {found.map(d => (
            <Card key={d.udid} className="p-3 flex items-center gap-3">
              <div className={`w-8 h-8 rounded-lg flex items-center justify-center ${
                d.transport === 'usb' ? 'bg-emerald-950/50 text-emerald-400' : 'bg-cyan-950/50 text-cyan-400'
              }`}>
                <svg aria-hidden="true" className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M10.5 1.5H8.25A2.25 2.25 0 006 3.75v16.5a2.25 2.25 0 002.25 2.25h7.5A2.25 2.25 0 0018 20.25V3.75a2.25 2.25 0 00-2.25-2.25H13.5m-3 0V3h3V1.5m-3 0h3m-3 18.75h3" />
                </svg>
              </div>
              <div>
                <p className="text-[var(--sl-text)] text-sm font-medium">{d.name || 'Unnamed device'}</p>
                <p className="text-[var(--sl-muted)] text-xs">
                  {deviceModelText(d.productType, d.model) ?? 'Unknown model'} · {d.isUncertain ? notSeenText(problem) : d.transport === 'usb' ? 'USB' : 'Wi-Fi'}
                  {d.iosVersion ? ` · iOS ${d.iosVersion}` : ''}
                </p>
              </div>
            </Card>
          ))}
        </div>}
      </LoadedList>
      </div>

      {!scanning && devices.state === 'loaded' && devices.problem === null && (
        <button
          onClick={() => { void scan(); }}
          className="w-full text-sm sl-btn-ghost mb-2 flex items-center justify-center gap-2"
        >
          <svg aria-hidden="true" className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182" />
          </svg>
          Look again
        </button>
      )}

      <StepActions
        onBack={onBack}
        onNext={onNext}
        nextLabel={hasDevices ? 'Continue' : 'Skip for now'}
        showSkip={hasDevices}
        onSkip={onNext}
      />
    </div>
  );
}
