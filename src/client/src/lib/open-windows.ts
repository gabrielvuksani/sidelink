import { useSyncExternalStore } from 'react';

interface OpenWindow {
  element: HTMLElement;
  /** Where messages are drawn while it is open. */
  messages: HTMLElement;
}

/** The windows that are open, the top one last. Nothing outside that one can be pressed, reached with Tab or read out. */
const windows: OpenWindow[] = [];
const listeners = new Set<() => void>();
const tell = () => { for (const listener of listeners) listener(); };

export function topWindow(): HTMLElement | null {
  return windows.at(-1)?.element ?? null;
}

/** Returns what takes the window off again. */
export function addWindow(added: OpenWindow): () => void {
  windows.push(added);
  tell();
  return () => {
    windows.splice(windows.indexOf(added), 1);
    tell();
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Null when no window is open. */
export function useMessagePlace(): HTMLElement | null {
  return useSyncExternalStore(subscribe, () => windows.at(-1)?.messages ?? null, () => null);
}
