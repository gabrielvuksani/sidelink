import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TodayView } from '../features/today/TodayView';
import { buildTodayModel } from '../features/today/today-model';
import { usePageLoads } from '../hooks/usePageLoads';
import { useSSE } from '../hooks/useSSE';
import { useLoad } from '../lib/loads';
import { lists } from '../lib/lists';

const PAGE_LOADS = [lists.today];

export default function DashboardPage() {
  const today = useLoad(lists.today);
  const [refreshing, setRefreshing] = useState(false);
  const refreshTimerRef = useRef<number | null>(null);
  const reload = usePageLoads(PAGE_LOADS, { minIntervalMs: 12_000 });

  const scheduleReload = useCallback(() => {
    if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      void reload();
    }, 360);
  }, [reload]);

  const sseState = useSSE({
    'device-update': scheduleReload,
    'job-update': scheduleReload,
    'app-update': scheduleReload,
    'account-update': scheduleReload,
    'scheduler-update': scheduleReload,
  });
  const previousSseStateRef = useRef(sseState);
  const hasConnectedRef = useRef(sseState === 'connected');

  useEffect(() => {
    if (sseState === 'connected') {
      if (hasConnectedRef.current && previousSseStateRef.current !== 'connected') {
        void reload();
      }
      hasConnectedRef.current = true;
    }
    previousSseStateRef.current = sseState;
  }, [reload, sseState]);

  useEffect(() => () => {
    if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
  }, []);

  const data = today.state === 'loaded' ? today.value : null;
  const model = useMemo(() => data && buildTodayModel(data), [data]);

  const refreshAll = useCallback(async () => {
    setRefreshing(true);
    await reload();
    setRefreshing(false);
  }, [reload]);

  if (today.state === 'loading') return <TodayLoading />;
  if (today.state === 'failed' || !model) {
    return (
      <section className="sl-panel mx-auto mt-12 max-w-xl text-center" role="alert">
        <p className="sl-kicker">Today</p>
        <h1 className="mt-2 text-xl font-semibold text-[var(--sl-text)]">Today could not be loaded</h1>
        <p className="mt-2 text-sm leading-6 text-[var(--sl-muted)]">{today.problem}</p>
        <button onClick={() => { void reload(); }} className="sl-btn-primary mt-5">Try again</button>
      </section>
    );
  }

  return (
    <TodayView
      model={model}
      sseState={sseState}
      lastUpdatedAt={today.at}
      onRefresh={() => { void refreshAll(); }}
      refreshing={refreshing}
    />
  );
}

function TodayLoading() {
  return (
    <div className="sl-today animate-pulse" aria-label="Loading Today">
      <div className="sl-today-hero min-h-48">
        <div className="sl-today-hero-main">
          <div className="w-full max-w-2xl space-y-3">
            <div className="h-3 w-20 rounded bg-white/[0.06]" />
            <div className="h-10 w-4/5 rounded bg-white/[0.07]" />
            <div className="h-4 w-3/5 rounded bg-white/[0.05]" />
          </div>
        </div>
      </div>
      <div className="sl-today-grid">
        <div className="sl-panel h-64" />
        <div className="sl-panel h-64" />
      </div>
    </div>
  );
}
