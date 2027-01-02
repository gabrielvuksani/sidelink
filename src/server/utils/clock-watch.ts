import os from 'node:os';

const MINUTE_MS = 60_000;
const read = () => ({ now: Date.now(), onFor: os.uptime() * 1000 });

/**
 * Notices when somebody sets the clock. Times that SideLink noted have to move along then, or a
 * wait would be over at once or last longer. How long the computer has been on counts its sleep
 * too, on all three systems, and nobody can set it. A restart of SideLink starts anew here: then
 * only times that are still to come are wrong.
 */
export class ClockWatch {
  private start = read();
  private lastNow = this.start.now;

  /**
   * `move` gets how far the clock was set, and what it says now: nothing SideLink noted can be
   * later than that. When it throws, the next call tries again.
   */
  follow(move: (byMs: number, nowMs: number) => void): void {
    const at = read();
    const byMs = Math.round(at.now - this.start.now - (at.onFor - this.start.onFor));
    // The two are never quite the same, and some systems only count whole seconds.
    const isSet = Math.abs(byMs) >= MINUTE_MS;
    if (isSet || at.now < this.lastNow) move(isSet ? byMs : 0, at.now);
    if (isSet) this.start = at;
    this.lastNow = at.now;
  }
}

/** A point in time that moves along when somebody sets the clock. For what is kept in memory. */
export class Moment {
  private clock = new ClockWatch();

  constructor(private ms = Date.now()) {}

  /** What the clock says then, as it is set now. */
  get at(): number {
    this.clock.follow((byMs) => { this.ms += byMs; });
    return this.ms;
  }
}
