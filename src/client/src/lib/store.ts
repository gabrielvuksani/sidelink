import { useSyncExternalStore } from 'react';

/** Something that lives longer than the page that shows it. */
export class Store<T> {
  private readonly watchers = new Set<() => void>();

  constructor(private now: T) {}

  readonly get = (): T => this.now;

  /** A page shows it now. Not always the one that started it: that one can have been left and opened again. */
  get isWatched(): boolean { return this.watchers.size > 0; }

  readonly set = (next: T): void => {
    this.now = next;
    for (const watcher of this.watchers) watcher();
  };

  readonly subscribe = (watcher: () => void): (() => void) => {
    this.watchers.add(watcher);
    return () => { this.watchers.delete(watcher); };
  };
}

export const useStore = <T>(store: Store<T>): T => useSyncExternalStore(store.subscribe, store.get, store.get);
