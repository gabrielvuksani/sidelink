import { useCallback } from 'react';
import type { Load } from '../lib/loads';
import { usePageRefresh } from './usePageRefresh';

/** Reads them when the page opens, and again when somebody comes back to it. `loads` has to stay the same list. */
export function usePageLoads(loads: readonly Load<any>[], options?: Parameters<typeof usePageRefresh>[1]) {
  const reload = useCallback(() => Promise.all(loads.map((load) => load.read())), [loads]);
  usePageRefresh(reload, options);
  return reload;
}
