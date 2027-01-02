// The same moved clock for node programs that a test starts. shift-clock.ts loads it through NODE_OPTIONS.
const offset = Number(process.env.SHIFT_DAYS ?? 0) * 86_400_000;
const Real = Date;
globalThis.Date = class Shifted extends Real {
  constructor(...a) { if (a.length === 0) super(Real.now() + offset); else super(...a); }
  static now() { return Real.now() + offset; }
};
