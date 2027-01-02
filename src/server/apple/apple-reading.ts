// What Apple wrote, read strictly. Something that is there and cannot be read is no yes and no zero.

/** Apple writes its numbers as numbers and as text. Null for everything else, also for an empty text. */
export function asNumber(value: unknown): number | null {
  const number = typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(number) ? number as number : null;
}

/** Something with names in it. A list, a day and a piece of data are objects as well, and none of that. */
export function isDictionary(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

/** A number or a name that Apple gave to something. */
export function isNamed(value: unknown): boolean {
  return asNumber(value) !== null || (typeof value === 'string' && value.trim() !== '');
}
