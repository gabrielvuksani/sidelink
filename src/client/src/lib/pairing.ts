import type { PairingCode } from './lists';
import type { Loaded } from './loads';

/**
 * The code somebody can use now. After a failed look nobody knows if it was replaced, and after its time it is
 * over, so then there is none to show or to copy.
 */
export function usablePairing(pairing: Loaded<PairingCode>, now: number): (PairingCode & { endsAt: number }) | null {
  if (pairing.state !== 'loaded' || pairing.problem !== null) return null;
  // By the time that is left and not by the clock of the computer, which can differ from this one.
  const endsAt = pairing.at + pairing.value.ttlMs;
  return now < endsAt ? { ...pairing.value, endsAt } : null;
}
