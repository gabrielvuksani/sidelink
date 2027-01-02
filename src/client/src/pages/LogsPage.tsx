import { useState, useEffect, useRef } from 'react';
import { api } from '../lib/api';
import { useSSE } from '../hooks/useSSE';
import { useCopy } from '../hooks/useCopy';
import { useToast } from '../components/Toast';
import { useConfirm } from '../components/ConfirmModal';
import { PageHeader, SearchInput, relativeTime } from '../components/Shared';
import { LoadedList } from '../components/LoadedList';
import { countText, useLoad, type Loaded } from '../lib/loads';
import { addLogLine, logLines } from '../lib/lists';
import { CopyIcon, DownloadIcon } from '../components/Icons';
import type { LogEntry } from '../../../shared/types';

const LEVELS = { info: 'Info', warn: 'Warnings', error: 'Errors', debug: 'Details' };
const ONE_LINE = { info: 'Info', warn: 'Warning', error: 'Error', debug: 'Detail' };

/* ── level-based styling ────────────────────────────────── */
const levelStyle: Record<string, { text: string; bg: string; badge: string }> = {
  error: {
    text: 'text-red-400',
    bg: 'bg-red-500/5',
    badge: 'bg-red-500/15 text-red-400',
  },
  warn: {
    text: 'text-amber-400',
    bg: 'bg-amber-500/5',
    badge: 'bg-amber-500/15 text-amber-400',
  },
  info: {
    text: 'text-[var(--sl-text)] opacity-80',
    bg: '',
    badge: 'bg-sky-500/15 text-sky-400',
  },
  debug: {
    text: 'text-[var(--sl-muted)] opacity-70',
    bg: '',
    badge: 'bg-white/5 text-[var(--sl-muted)]',
  },
};

const defaultLevelStyle = { text: 'text-[var(--sl-muted)]', bg: '', badge: 'bg-white/5 text-[var(--sl-muted)]' };

const CANNOT_COPY = 'This browser cannot copy here. Choose Export, or select the text and copy it yourself';

export default function LogsPage() {
  const [filter, setFilter] = useState<keyof typeof logLines>('');
  const allLines = useLoad(logLines['']);
  const ofThisKind = useLoad(logLines[filter]);
  const [textSearch, setTextSearch] = useState('');
  const [autoScroll, setAutoScroll] = useState(true);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const { toast } = useToast();
  const copy = useCopy();
  const confirmDialog = useConfirm();

  const filtersActive = !!(filter || textSearch);

  /* ── derived data ──────────────────────────────────────── */
  // Lines from before the filter was chosen stay until the new ones are here. That there are none of a
  // kind can only be known when SideLink was asked for that kind.
  const known: Loaded<LogEntry[]> = ofThisKind.state !== 'loaded' && allLines.state === 'loaded' && allLines.value.some((log) => log.level === filter)
    ? { ...allLines, value: allLines.value.filter((log) => log.level === filter), problem: ofThisKind.state === 'failed' ? ofThisKind.problem : null }
    : ofThisKind;
  const matching = (logs: LogEntry[]) => {
    const q = textSearch.toLowerCase().trim();
    if (!q) return logs;
    return logs.filter((log) =>
      log.message.toLowerCase().includes(q)
      || log.code.toLowerCase().includes(q)
      || log.level.toLowerCase().includes(q),
    );
  };
  const shownLines = known.state === 'loaded' ? matching(known.value) : [];
  const newest = shownLines.at(-1)?.id;

  useEffect(() => { void logLines[filter].read(); }, [filter]);

  useSSE({
    'log': (data) => addLogLine(data as LogEntry),
  });

  useEffect(() => {
    if (autoScroll && endRef.current) {
      endRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [newest, autoScroll]);

  /* ── actions ───────────────────────────────────────────── */
  const clearLogs = async () => {
    const ok = await confirmDialog({
      title: 'Clear logs',
      message: 'This deletes every line in Logs. It cannot be undone.',
      confirmLabel: 'Clear all',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.clearLogs();
      // A new line can have come since, so the page asks what is there.
      await Promise.all(Object.values(logLines).map((load) => load.isWatched ? load.read() : load.forget()));
      toast('success', 'Logs cleared');
    } catch {
      toast('error', 'The logs were not cleared');
    }
  };

  const copyLogEntry = async (log: LogEntry) => {
    const line = `[${new Date(log.at).toLocaleString()}] [${log.level}]${log.code ? ` [${log.code}]` : ''} ${log.message}`;
    if (!await copy(line, null, CANNOT_COPY)) return;
    setCopiedId(log.id);
    setTimeout(() => setCopiedId(null), 1500);
  };

  const exportLogs = () => {
    const lines = shownLines.map(
      (l) => `[${new Date(l.at).toLocaleString()}] [${l.level.toUpperCase()}]${l.code ? ` [${l.code}]` : ''} ${l.message}`,
    );
    const blob = new Blob([lines.join('\n')], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `sidelink-logs-${new Date().toISOString().slice(0, 10)}.txt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    toast('success', `Exported ${shownLines.length} line${shownLines.length === 1 ? '' : 's'}`);
  };

  const copyAllLogs = () => {
    const text = shownLines.map(
      (l) => `[${new Date(l.at).toLocaleTimeString()}] [${l.level}]${l.code ? ` [${l.code}]` : ''} ${l.message}`,
    ).join('\n');
    void copy(text, `Copied ${shownLines.length} line${shownLines.length === 1 ? '' : 's'}`, CANNOT_COPY);
  };

  const clearFilters = () => {
    setFilter('');
    setTextSearch('');
  };

  return (
    <div className="sl-page h-full animate-fadeIn">
      <PageHeader
        eyebrow="Logs"
        title="What SideLink did"
        description="New lines appear by themselves. They help to find out why something failed."
        stats={[
          { label: 'Lines shown', value: countText(known, (logs) => matching(logs).length), tone: 'sky' },
          { label: 'Filter', value: filter ? LEVELS[filter] : 'All', tone: filter ? 'amber' : 'slate' },
          { label: 'Auto-scroll', value: autoScroll ? 'On' : 'Off', tone: autoScroll ? 'teal' : 'slate' },
        ]}
      />

      {/* ── toolbar ───────────────────────────────────────── */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-3 flex-wrap">
          {/* level tab bar */}
          <div className="sl-tab-bar">
            <button
              onClick={() => setFilter('')}
              aria-pressed={filter === ''}
              data-active={filter === ''}
            >
              All
            </button>
            {(Object.entries(LEVELS) as [keyof typeof LEVELS, string][]).map(([l, label]) => (
              <button
                key={l}
                onClick={() => setFilter(filter === l ? '' : l)}
                aria-pressed={filter === l}
                data-active={filter === l}
              >
                {label}
              </button>
            ))}
          </div>

          {/* search */}
          <SearchInput
            value={textSearch}
            onChange={setTextSearch}
            placeholder="Search logs..."
            className="w-52"
            debounceMs={150}
          />

          {/* clear filters */}
          {filtersActive && (
            <button
              onClick={clearFilters}
              className="sl-btn-ghost sl-btn-xs text-amber-400 hover:text-amber-300 flex items-center gap-1"
            >
              <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
              Clear filters
            </button>
          )}
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {/* auto-scroll toggle button */}
          <button
            onClick={() => setAutoScroll((v) => !v)}
            aria-pressed={autoScroll}
            className={`sl-btn-ghost sl-btn-xs flex items-center gap-1.5 rounded-lg transition-all ${
              autoScroll
                ? 'bg-teal-500/10 text-teal-400 border border-teal-500/20'
                : 'text-[var(--sl-muted)]'
            }`}
          >
            <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 13.5L12 21m0 0l-7.5-7.5M12 21V3" />
            </svg>
            Auto-scroll
          </button>

          {/* export */}
          <button
            onClick={exportLogs}
            disabled={shownLines.length === 0}
            className="sl-btn-ghost sl-btn-xs flex items-center gap-1.5 disabled:opacity-50"
          >
            <DownloadIcon />
            Export
          </button>

          {/* copy all */}
          <button
            onClick={copyAllLogs}
            disabled={shownLines.length === 0}
            className="sl-btn-ghost sl-btn-xs flex items-center gap-1.5 disabled:opacity-50"
          >
            <CopyIcon />
            Copy
          </button>

          {/* clear logs */}
          <button onClick={clearLogs} className="sl-btn-danger sl-btn-xs">
            Clear
          </button>
        </div>
      </div>

      {/* ── log output ────────────────────────────────────── */}
      <LoadedList from={logLines[filter]} now={known} isEmpty={(logs) => matching(logs).length === 0} loading={
        <div className="sl-card flex-1 flex items-center justify-center py-16">
          <div className="h-5 w-5 animate-spin rounded-full border-2 border-[var(--sl-accent)] border-t-transparent" />
        </div>
      } empty={
        <div className="sl-card flex-1 flex items-center justify-center py-16">
          <p className="text-[var(--sl-muted)] text-[13px]">
            {textSearch ? `No logs matching "${textSearch}"` : filter ? 'No lines of this kind' : 'No logs yet'}
          </p>
        </div>
      }>
        {(logs) => <div className="sl-console flex-1 overflow-x-auto overflow-y-auto p-3 text-[12px]">
          {matching(logs).map((log) => {
            const style = levelStyle[log.level] ?? defaultLevelStyle;
            return (
              <div
                key={log.id}
                className={`group py-0.5 flex items-start gap-2 hover:bg-white/[0.03] rounded px-1.5 min-w-0 ${style.bg}`}
              >
                {/* timestamp */}
                <span
                  className="font-mono text-[var(--sl-muted)] opacity-50 shrink-0 tabular-nums"
                  title={new Date(log.at).toLocaleString()}
                >
                  {new Date(log.at).toLocaleTimeString()}
                </span>

                {/* level badge */}
                <span
                  className={`shrink-0 text-[10px] font-semibold uppercase px-1.5 py-0.5 rounded ${style.badge}`}
                >
                  {ONE_LINE[log.level]}
                </span>

                {/* code tag */}
                {log.code && (
                  <span className="text-[var(--sl-muted)] shrink-0 font-mono">[{log.code}]</span>
                )}

                {/* message */}
                <span className={`break-words flex-1 ${style.text}`}>
                  {log.message}
                </span>

                {/* copy single log button */}
                <button
                  onClick={() => copyLogEntry(log)}
                  className="sl-hover-action -my-1 shrink-0 rounded p-1.5 opacity-60 transition-opacity hover:bg-white/10 hover:opacity-100 focus-visible:opacity-100"
                  title="Copy this line"
                >
                  {copiedId === log.id ? (
                    <svg className="h-3 w-3 text-teal-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                    </svg>
                  ) : (
                    <CopyIcon className="h-3 w-3" />
                  )}
                </button>
              </div>
            );
          })}
          <div ref={endRef} />
        </div>}
      </LoadedList>
    </div>
  );
}
