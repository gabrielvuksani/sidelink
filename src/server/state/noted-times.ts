// ─── Times SideLink Noted About Apple ───────────────────────────────
// When somebody sets the clock, every time in here has to move along, or a wait would be over at once
// or last longer. That has to happen before one of them is read, and before a new one is written beside
// them, because the new one would be moved too. So it happens under every statement, and nobody can forget it.

import BetterSqlite3 from 'better-sqlite3';
import { ClockWatch } from '../utils/clock-watch';
import { isAboutTheDisk } from '../utils/errors';

/** When SideLink asked Apple for something, and when it heard what became of it. The dates Apple gives are its own and stay. */
const NOTED: Record<string, string[]> = {
  certificates: ['created_at', 'revoked_at', 'ended_at_apple', 'asked_to_end_at', 'not_seen_since'],
  certificate_requests: ['sent_at', 'accepted_at'],
  certificate_tries: ['last_at'],
  certificate_presses: ['pressed_at'],
  app_id_creations: ['asked_at'],
  provisioning_profiles: ['created_at'],
  device_registrations: ['registered_at'],
  apple_sign_ins: ['sent_at', 'paused_at'],
};
const IS_NOTED = new RegExp(`\\b(?:${Object.keys(NOTED).join('|')})\\b`);
const IS_LOOK = /^\s*SELECT\b/i;

export class TimedSqlite extends BetterSqlite3 {
  private clock: ClockWatch | null = null;

  /** From here on, when all tables are there. SideLink may have been off when somebody put the clock right. */
  watchTheClock(): void {
    this.function('move_time', (at: unknown, byMs: unknown) => {
      const ms = Date.parse(String(at));
      return Number.isFinite(ms) ? new Date(ms + Number(byMs)).toISOString() : at;
    });
    this.move(0, Date.now());
    this.clock = new ClockWatch();
  }

  override prepare(sql: string): any {
    if (this.clock && IS_NOTED.test(sql)) {
      try {
        this.clock.follow((byMs, nowMs) => this.move(byMs, nowMs));
      } catch (error) {
        // While the disk takes nothing, people can still look. But nothing new is noted beside times that are off.
        if (!isAboutTheDisk(error) || !IS_LOOK.test(sql)) throw error;
      }
    }
    return super.prepare(sql);
  }

  private move(byMs: number, nowMs: number): void {
    const now = new Date(nowMs).toISOString();
    this.transaction(() => {
      for (const [table, columns] of Object.entries(NOTED)) {
        for (const column of columns) {
          if (byMs !== 0) super.prepare(`UPDATE ${table} SET ${column} = move_time(${column}, ?) WHERE ${column} IS NOT NULL`).run(byMs);
          // Noted while the clock was ahead. Nobody knows how far, so the wait begins now.
          super.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} > ?`).run(now, now);
        }
      }
    })();
  }
}
