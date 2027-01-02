import { Fragment, useState } from 'react';
import { api } from '../lib/api';
import { getErrorMessage } from '../lib/errors';
import { useSSE } from '../hooks/useSSE';
import { usePageLoads } from '../hooks/usePageLoads';
import { useSharedTick } from '../hooks/useSharedTick';
import { useToast } from '../components/Toast';
import { PageHeader, EmptyState, SectionHeading, Collapsible } from '../components/Shared';
import { DevicesNote } from '../components/DevicesNote';
import { LoadedList } from '../components/LoadedList';
import { countText, useLoad } from '../lib/loads';
import { findDevices, lists } from '../lib/lists';
import { deviceModelText, notSeenText } from '../lib/plain-words';
import type { DeviceInfo } from '../../../shared/types';

// Map common Apple product type codes to friendly device names
function getDeviceModelIcon(productType: string): 'iphone' | 'ipad' | 'unknown' {
  if (!productType) return 'unknown';
  const lower = productType.toLowerCase();
  if (lower.startsWith('iphone')) return 'iphone';
  if (lower.startsWith('ipad')) return 'ipad';
  return 'unknown';
}

const PAGE_LOADS = [lists.devices];
/** The others are only known from before, because SideLink could not look just now. */
const seen = (devices: DeviceInfo[]) => devices.filter((device) => !device.isUncertain);
const onUsb = (devices: DeviceInfo[]) => devices.filter((device) => device.transport === 'usb').length;

export default function DevicesPage() {
  const devices = useLoad(lists.devices);
  const [refreshing, setRefreshing] = useState(false);
  const { toast } = useToast();

  usePageLoads(PAGE_LOADS, { minIntervalMs: 12_000 });

  // Asks again, because only an answer says if SideLink could look everywhere.
  useSSE({ 'device-update': () => { void lists.devices.read(); } });

  const refresh = async () => {
    setRefreshing(true);
    try {
      const nextDevices = await findDevices();
      toast('success', `Found ${nextDevices.length} device${nextDevices.length === 1 ? '' : 's'}`);
    } catch (e: unknown) {
      toast('error', getErrorMessage(e, 'Could not look for devices'));
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className="sl-page animate-fadeIn">
      <PageHeader
        eyebrow="Devices"
        title="Your devices"
        description="Every iPhone and iPad SideLink can reach on a cable or over Wi-Fi."
        actions={(
          <button onClick={refresh} disabled={refreshing} className="sl-btn-ghost flex items-center gap-2 disabled:opacity-50" aria-label="Find devices">
            {refreshing && <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-[var(--sl-muted)]/30 border-t-[var(--sl-muted)]" />}
            {refreshing ? 'Finding...' : 'Find devices'}
          </button>
        )}
        stats={[
          { label: 'Found', value: countText(devices, ({ found }) => seen(found).length), tone: 'teal' },
          { label: 'USB', value: countText(devices, ({ found }) => onUsb(seen(found))), tone: 'lime' },
          { label: 'Wi-Fi', value: countText(devices, ({ found }) => seen(found).length - onUsb(seen(found))), tone: 'sky' },
        ]}
      />

      <LoadedList from={lists.devices} isEmpty={({ found }) => found.length === 0} loading={
        <div className="animate-fadeIn space-y-3">
          <SectionHeading title="Found now" />
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {[1, 2, 3].map((i) => (
              <div key={i} className="sl-card p-4">
                <div className="flex items-start gap-3">
                  <div className="sl-skeleton h-11 w-11 rounded-xl shrink-0" />
                  <div className="flex-1 space-y-2">
                    <div className="sl-skeleton h-4 w-32" />
                    <div className="flex gap-2">
                      <div className="sl-skeleton h-3 w-14 rounded-md" />
                      <div className="sl-skeleton h-3 w-20" />
                      <div className="sl-skeleton h-3 w-16" />
                    </div>
                    <div className="sl-skeleton h-2.5 w-40" />
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      } empty={
        <EmptyState
          title="No devices found"
          description="Connect your iPhone or iPad to install apps on it."
          icon={<svg className="w-10 h-10" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1}><path strokeLinecap="round" strokeLinejoin="round" d="M10.5 1.5H8.25A2.25 2.25 0 006 3.75v16.5a2.25 2.25 0 002.25 2.25h7.5A2.25 2.25 0 0018 20.25V3.75a2.25 2.25 0 00-2.25-2.25H13.5m-3 0V3h3V1.5m-3 0h3m-3 18.75h3" /></svg>}
          action={
            <div className="text-left max-w-md mx-auto mt-2">
              <div className="sl-card p-4 space-y-3">
                <p className="text-[13px] font-semibold text-[var(--sl-text)]">How to connect a device</p>
                <div className="space-y-2.5">
                  <div className="flex items-start gap-3">
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--sl-accent)]/10 text-[var(--sl-accent)] text-[11px] font-bold">1</span>
                    <p className="text-[12px] text-[var(--sl-muted)]">Connect your iPhone or iPad to the computer SideLink runs on with a cable</p>
                  </div>
                  <div className="flex items-start gap-3">
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--sl-accent)]/10 text-[var(--sl-accent)] text-[11px] font-bold">2</span>
                    <p className="text-[12px] text-[var(--sl-muted)]">Unlock it and tap Trust when it asks</p>
                  </div>
                  <div className="flex items-start gap-3">
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--sl-accent)]/10 text-[var(--sl-accent)] text-[11px] font-bold">3</span>
                    <p className="text-[12px] text-[var(--sl-muted)]">Choose Find devices above, or wait a moment</p>
                  </div>
                  <div className="flex items-start gap-3">
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--sl-accent)]/10 text-[var(--sl-accent)] text-[11px] font-bold">4</span>
                    <p className="text-[12px] text-[var(--sl-muted)]">For Wi-Fi, both have to be on the same network</p>
                  </div>
                </div>
              </div>
            </div>
          }
        />
      }>
        {({ found, problem }) => (
          <>
            <DevicesNote problem={problem} />
            {[{ title: 'Found now', group: seen(found) }, { title: 'Not seen now', group: found.filter((device) => device.isUncertain) }].map(({ title, group }) => group.length > 0 && (
              <Fragment key={title}>
                <SectionHeading title={title} />
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 stagger-children">
                  {group.map(d => d.isUncertain
                    ? <UnseenDeviceCard key={d.udid} device={d} words={notSeenText(problem)} />
                    : <DeviceCard key={d.udid} device={d} onRefresh={() => { void lists.devices.read(); }} lastRefreshedAt={devices.state === 'loaded' ? devices.at : 0} />)}
                </div>
              </Fragment>
            ))}
          </>
        )}
      </LoadedList>

      {/* Troubleshooting section */}
      <div className="sl-card p-4 mt-2">
        <Collapsible title="If a device is missing">
          <div className="space-y-3 pt-2 pb-1">
            <TroubleshootTip
              title="It does not show up on a cable"
              detail="Try another cable or port. On Windows, install the latest iTunes or Apple Devices. On a Mac or Linux, restart the service usbmuxd."
            />
            <TroubleshootTip
              title="It does not ask you to trust the computer"
              detail="Unlock it, unplug the cable and plug it in again. If that does not help, go to Settings > General > Transfer or Reset > Reset Location & Privacy on the device. It then asks again."
            />
            <TroubleshootTip
              title="It does not show up over Wi-Fi"
              detail="The device and the computer have to be on the same network. Connect the cable once, turn on Wi-Fi sync in Finder or iTunes, and connect again."
            />
            <TroubleshootTip
              title="Pairing keeps failing"
              detail="Another program may be using the device, such as Xcode, Apple Configurator or 3uTools. Close it and try again."
            />
          </div>
        </Collapsible>
      </div>
    </div>
  );
}

function TroubleshootTip({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="rounded-xl border border-[var(--sl-border)] bg-[var(--sl-surface-soft)] p-3">
      <p className="text-[12px] font-semibold text-[var(--sl-text)]">{title}</p>
      <p className="mt-1 text-[11px] text-[var(--sl-muted)] leading-5">{detail}</p>
    </div>
  );
}

function useTimeSince(timestampMs: number): string {
  // Use the shared ticker so every devices row doesn't spawn its own
  // setInterval. 5s granularity matches the previous cadence.
  useSharedTick(5_000);
  const seconds = Math.floor((Date.now() - timestampMs) / 1000);
  if (seconds < 5) return 'Just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ago`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(1)} GB`;
}

function BatteryIcon({ level }: { level: number }) {
  const color = level <= 20 ? 'text-rose-400' : level <= 50 ? 'text-amber-400' : 'text-emerald-400';
  return (
    <svg className={`h-3 w-3 ${color}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M21 10h-1V8a1 1 0 00-1-1H4a1 1 0 00-1 1v8a1 1 0 001 1h15a1 1 0 001-1v-2h1a1 1 0 001-1v-2a1 1 0 00-1-1z" />
      <rect x="4.5" y="8.5" width={Math.max(1, (level / 100) * 13.5)} height="7" rx="0.5" fill="currentColor" opacity={0.6} />
    </svg>
  );
}

/** Whether it is there, on a cable or charged, nobody knows now. So only what stays true is said, and nothing can be started. */
function UnseenDeviceCard({ device, words }: { device: DeviceInfo; words: string }) {
  const model = deviceModelText(device.productType, device.model);
  return (
    <div className="sl-card p-4 animate-fadeInUp [overflow-wrap:anywhere]">
      <p className="text-[13px] font-semibold text-[var(--sl-text)]">{device.name || 'Unnamed device'}</p>
      <p className="mt-1 text-[12px] leading-5 text-amber-300">{words}</p>
      <p className="mt-1 text-[11px] text-[var(--sl-muted)]">{[model, device.iosVersion && `iOS ${device.iosVersion}`].filter(Boolean).join(' · ')}</p>
      <p className="mt-1 font-mono text-[10px] text-[var(--sl-muted)] opacity-60">{device.udid.slice(0, 16)}...</p>
    </div>
  );
}

function DeviceCard({ device, onRefresh, lastRefreshedAt }: { device: DeviceInfo; onRefresh: () => void; lastRefreshedAt: number }) {
  const [pairing, setPairing] = useState(false);
  const { toast } = useToast();

  const pair = async () => {
    setPairing(true);
    try {
      await api.pairDevice(device.udid);
      toast('success', `Paired with ${device.name || 'device'}`);
      onRefresh();
    } catch (e: unknown) {
      toast('error', getErrorMessage(e, 'The device was not paired'));
    } finally {
      setPairing(false);
    }
  };

  const isUSB = device.transport === 'usb';
  const isOnline = device.connection === 'online';
  const isPaired = device.paired;
  const deviceType = getDeviceModelIcon(device.productType);
  const displayModel = deviceModelText(device.productType, device.model);

  const hasBattery = device.batteryLevel != null;
  const hasStorage = device.diskTotalBytes != null && device.diskAvailableBytes != null;
  const storageUsedPct = hasStorage
    ? Math.round(((device.diskTotalBytes! - device.diskAvailableBytes!) / device.diskTotalBytes!) * 100)
    : null;

  const dataRefreshedText = useTimeSince(lastRefreshedAt);

  return (
    <div
      className="sl-card sl-card-interactive p-4 animate-fadeInUp"
      aria-label={`${device.name || 'Unnamed device'}, on ${isUSB ? 'USB' : 'Wi-Fi'}, ${isPaired ? 'paired' : 'not paired'}, ${isOnline ? 'online' : 'offline'}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <div className="relative flex h-11 w-11 items-center justify-center rounded-xl bg-[var(--sl-surface-soft)] shrink-0 mt-0.5">
            {deviceType === 'ipad' ? (
              <svg className="w-5 h-5 text-[var(--sl-muted)]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}><path strokeLinecap="round" strokeLinejoin="round" d="M10.5 19.5h3m-6.75 2.25h10.5a2.25 2.25 0 002.25-2.25v-15a2.25 2.25 0 00-2.25-2.25H6.75A2.25 2.25 0 004.5 4.5v15a2.25 2.25 0 002.25 2.25z" /></svg>
            ) : (
              <svg className="w-5 h-5 text-[var(--sl-muted)]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}><path strokeLinecap="round" strokeLinejoin="round" d="M10.5 1.5H8.25A2.25 2.25 0 006 3.75v16.5a2.25 2.25 0 002.25 2.25h7.5A2.25 2.25 0 0018 20.25V3.75a2.25 2.25 0 00-2.25-2.25H13.5m-3 0V3h3V1.5m-3 0h3m-3 18.75h3" /></svg>
            )}
            <span className={`absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full border-2 border-[var(--sl-bg-soft)] ${isOnline ? 'bg-emerald-400' : 'bg-[var(--sl-muted)]/40'}`} title={isOnline ? 'Online' : 'Offline'} />
          </div>
          {/* A name without spaces breaks anywhere, so at any length it leaves room for Pair. */}
          <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <p className="min-w-0 text-[13px] font-semibold text-[var(--sl-text)]">{device.name || 'Unnamed device'}</p>
              {isPaired && (
                <span className="inline-flex items-center gap-1 rounded-md bg-emerald-500/10 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-emerald-400">
                  <svg className="h-2.5 w-2.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M13.19 8.688a4.5 4.5 0 011.242 7.244l-4.5 4.5a4.5 4.5 0 01-6.364-6.364l1.757-1.757m9.86-2.556a4.5 4.5 0 00-1.242-7.244l-4.5-4.5a4.5 4.5 0 00-6.364 6.364L4.343 8.06" /></svg>
                  Paired
                </span>
              )}
              {!isPaired && (
                <span className="inline-flex items-center gap-1 rounded-md bg-amber-500/10 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-amber-400">
                  Not paired
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 mt-1 flex-wrap">
              <span className={`inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-md ${
                isUSB ? 'bg-emerald-500/10 text-emerald-400' : 'bg-cyan-500/10 text-cyan-400'
              }`}>
                {isUSB ? (
                  <svg className="h-2.5 w-2.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M12 3v12m0 0l-3-3m3 3l3-3M5.25 21h13.5" /></svg>
                ) : (
                  <svg className="h-2.5 w-2.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M8.288 15.038a5.25 5.25 0 017.424 0M5.106 11.856c3.807-3.808 9.98-3.808 13.788 0M1.924 8.674c5.565-5.565 14.587-5.565 20.152 0M12.53 18.22l-.53.53-.53-.53a.75.75 0 011.06 0z" /></svg>
                )}
                {isUSB ? 'USB' : 'Wi-Fi'}
              </span>
              {displayModel && <span className="text-[11px] text-[var(--sl-muted)]">{displayModel}</span>}
              {device.iosVersion && <span className="text-[11px] text-[var(--sl-muted)]">iOS {device.iosVersion}</span>}
            </div>

            {/* Battery & Storage metrics */}
            {(hasBattery || hasStorage) && (
              <div className="flex items-center gap-3 mt-1.5 flex-wrap">
                {hasBattery && (
                  <span className="inline-flex items-center gap-1 text-[10px] text-[var(--sl-muted)]">
                    <BatteryIcon level={device.batteryLevel!} />
                    {device.batteryLevel}%
                  </span>
                )}
                {hasStorage && (
                  <span className="inline-flex items-center gap-1.5 text-[10px] text-[var(--sl-muted)]">
                    <svg className="h-3 w-3 text-[var(--sl-accent)]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M20.25 6.375c0 2.278-3.694 4.125-8.25 4.125S3.75 8.653 3.75 6.375m16.5 0c0-2.278-3.694-4.125-8.25-4.125S3.75 4.097 3.75 6.375m16.5 0v11.25c0 2.278-3.694 4.125-8.25 4.125s-8.25-1.847-8.25-4.125V6.375m16.5 0v3.75c0 2.278-3.694 4.125-8.25 4.125s-8.25-1.847-8.25-4.125v-3.75" /></svg>
                    {formatBytes(device.diskAvailableBytes!)} free / {formatBytes(device.diskTotalBytes!)}
                    <span className="ml-0.5 inline-block h-1.5 w-12 rounded-full bg-[var(--sl-surface-soft)] overflow-hidden">
                      <span
                        className={`block h-full rounded-full ${storageUsedPct! > 90 ? 'bg-rose-400' : storageUsedPct! > 70 ? 'bg-amber-400' : 'bg-[var(--sl-accent)]'}`}
                        style={{ width: `${storageUsedPct}%` }}
                      />
                    </span>
                  </span>
                )}
              </div>
            )}

            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
              <p className="min-w-0 text-[10px] font-mono text-[var(--sl-muted)] opacity-60">{device.udid?.slice(0, 16)}...{device.productType && ` · ${device.productType}`}</p>
              <span className="text-[10px] text-[var(--sl-muted)] opacity-60">Checked: {dataRefreshedText}</span>
            </div>
          </div>
        </div>
        <button
          onClick={pair}
          disabled={pairing}
          className="sl-btn-ghost sl-btn-sm flex shrink-0 items-center gap-1.5 disabled:opacity-50"
          aria-label={`Pair with ${device.name || 'device'}`}
        >
          {pairing && <span className="h-3 w-3 animate-spin rounded-full border-2 border-[var(--sl-muted)]/30 border-t-[var(--sl-muted)]" />}
          {pairing ? 'Pairing...' : 'Pair'}
        </button>
      </div>
    </div>
  );
}
