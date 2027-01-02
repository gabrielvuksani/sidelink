import { useEffect, useRef } from 'react';
import type { AppleLock } from '../lib/apple-sign-in';

/** For an account that Apple has locked, or may have. Nothing goes on before its owner has ticked it. */
export function AppleUnlockedCheck({ lock, onTick }: { lock: AppleLock | null; onTick: (isTicked: boolean) => void }) {
  const box = useRef<HTMLInputElement>(null);
  // Nothing else goes on before this, so a new lock leads here. A screen reader then reads it after the message.
  useEffect(() => { if (lock?.isNew) box.current?.focus(); }, [lock?.number, lock?.isNew]);
  if (lock === null) return null;
  return (
    <label className="flex items-start gap-2.5 text-[12px] text-[var(--sl-text)]">
      <input
        ref={box}
        type="checkbox"
        checked={lock.isTicked}
        onChange={e => onTick(e.target.checked)}
        className="mt-0.5 h-4 w-4 shrink-0 rounded border-[var(--sl-border)] bg-transparent text-[var(--sl-accent)] focus:ring-[var(--sl-accent)]"
      />
      {lock.isCertain ? 'I unlocked this account at iforgot.apple.com at least ten minutes ago' : 'I could sign in at account.apple.com, and if I unlocked the account for that, it was at least ten minutes ago'}
    </label>
  );
}
