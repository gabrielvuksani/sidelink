// ─── Apple Sign-in Logger ────────────────────────────────────────────
// Defaults to the console. Context setup routes it through LogService.

interface AuthLogger {
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

let target: AuthLogger = {
  info: (msg) => console.log(`[APPLE_AUTH] ${msg}`),
  warn: (msg) => console.warn(`[APPLE_AUTH] ${msg}`),
  error: (msg) => console.error(`[APPLE_AUTH] ${msg}`),
};

export const authLogger: AuthLogger = {
  info: (msg, meta) => target.info(msg, meta),
  warn: (msg, meta) => target.warn(msg, meta),
  error: (msg, meta) => target.error(msg, meta),
};

/** Override the default console logger (call from context setup). */
export function setAuthLogger(l: AuthLogger): void {
  target = l;
}
