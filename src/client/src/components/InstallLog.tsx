import { useState } from 'react';
import { jobLog } from '../lib/lists';
import { useLoad } from '../lib/loads';
import { LoadedList } from './LoadedList';

/** The log in the Install window, open from the start. */
export function InstallLog({ jobId }: { jobId: string }) {
  const [isOpen, setIsOpen] = useState(true);
  const log = jobLog(jobId);
  const now = useLoad(log.load);
  return (
    <div className="rounded-[24px] border border-[var(--sl-border)] bg-[var(--sl-bg)] overflow-hidden">
      <button
        onClick={() => setIsOpen((prev) => !prev)}
        aria-expanded={isOpen}
        className="w-full px-4 py-3 text-left text-[12px] text-[var(--sl-muted)] hover:text-[var(--sl-text)] hover:bg-[var(--sl-surface-soft)] transition-colors"
      >
        <span aria-hidden="true">{isOpen ? '\u25be' : '\u25b8'}</span> Log{now.state === 'loaded' && ` (${now.value.length})`}
      </button>
      {isOpen && (
        <div className="max-h-52 overflow-auto px-4 py-3 text-[11px] leading-relaxed bg-black/40">
          <LoadedList
            from={log.load}
            onRetry={log.read}
            loading={<p className="font-mono text-[var(--sl-muted)]">Loading the log…</p>}
            empty={<p className="font-mono text-[var(--sl-muted)]">Nothing in the log yet.</p>}
          >
            {(lines) => <div className="font-mono">{lines.map((line) => (
              <p key={line.id} className={line.level === 'error' ? 'text-red-300' : line.level === 'warn' ? 'text-amber-300' : line.level === 'debug' ? 'text-slate-400' : 'text-[var(--sl-text)]'}>
                [{new Date(line.at).toLocaleTimeString()}]
                {' '}{line.message}
              </p>
            ))}</div>}
          </LoadedList>
        </div>
      )}
    </div>
  );
}
