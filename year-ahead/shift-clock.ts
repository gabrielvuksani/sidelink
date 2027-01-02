// Moves the clock the tests see by SHIFT_DAYS. Fake timers still win where a test sets them.
const offset = Number(process.env.SHIFT_DAYS ?? 0) * 86_400_000;
const Real = Date;
class Shifted extends Real {
  constructor(...a: any[]) { if (a.length === 0) super(Real.now() + offset); else super(...(a as [any])); }
  static now() { return Real.now() + offset; }
}
globalThis.Date = Shifted as any;
// Programs a test starts get the same clock. Without this, the renew command saw today and found nothing due.
const child = `--require ${new URL('./shift-child.cjs', import.meta.url).pathname}`;
if (!process.env.NODE_OPTIONS?.includes('shift-child')) process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} ${child}`.trim();
