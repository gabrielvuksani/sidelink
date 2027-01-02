import { useEffect, useRef } from 'react';
import type { AppleCodeState } from '../../../shared/types';
import { watchCode } from '../lib/apple-code';
import { useSSE } from './useSSE';

/** Hears what becomes of the request on a screen: see `watchCode`. Without an ID it rests. */
export function useCodeState(id: string | undefined, hear: (state: AppleCodeState) => void): void {
  const newest = useRef(hear);
  newest.current = hear;
  const look = useRef(() => {});
  useSSE({ 'account-update': () => look.current() });

  useEffect(() => {
    if (id === undefined) return;
    const watch = watchCode(id, (state) => newest.current(state));
    look.current = watch.look;
    // Timers stand still while a computer sleeps.
    const comesBack = () => { if (!document.hidden) watch.look(); };
    document.addEventListener('visibilitychange', comesBack);
    window.addEventListener('focus', comesBack);
    return () => {
      watch.stop();
      look.current = () => {};
      document.removeEventListener('visibilitychange', comesBack);
      window.removeEventListener('focus', comesBack);
    };
  }, [id]);
}
