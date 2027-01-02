import { useEffect } from 'react';

let activeLocks = 0;
let previousBodyOverflow = '';
let lockedMain: HTMLElement | null = null;
let previousMainOverflow = '';

function acquireScrollLock(): () => void {
  if (activeLocks === 0) {
    previousBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    lockedMain = document.getElementById('main-content');
    if (lockedMain) {
      previousMainOverflow = lockedMain.style.overflow;
      lockedMain.style.overflow = 'hidden';
    }
  }
  activeLocks += 1;

  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeLocks = Math.max(0, activeLocks - 1);
    if (activeLocks !== 0) return;

    document.body.style.overflow = previousBodyOverflow;
    if (lockedMain) lockedMain.style.overflow = previousMainOverflow;
    lockedMain = null;
    previousMainOverflow = '';
  };
}

/**
 * Lock the document and the Flightdeck scroll owner while any modal is open.
 */
export function useBodyScrollLock(locked: boolean) {
  useEffect(() => {
    if (!locked) return;
    return acquireScrollLock();
  }, [locked]);
}
