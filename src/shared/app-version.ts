/**
 * Which of two app versions is newer: above zero when `a` is, below zero when `b` is.
 *
 * `1.2.0-beta.1` comes before `1.2.0`, and what follows a `+` only names a build, as in
 * semantic versions. Apps write other things as well. Their numbers still compare, also
 * when there are more or fewer than three. An ending such as the b3 in `1.0b3` can mean a
 * test version or a correction, so it only counts when both have one.
 */
export function compareAppVersions(a: string, b: string): number {
  const left = readVersion(a);
  const right = readVersion(b);
  for (let i = 0; i < Math.max(left.numbers.length, right.numbers.length); i++) {
    const difference = (left.numbers[i] ?? 0) - (right.numbers[i] ?? 0);
    if (difference !== 0) return difference;
  }
  if (left.early && right.early) return compareEarly(left.early, right.early);
  if (left.early || right.early) return left.early ? -1 : 1;
  return left.ending && right.ending ? left.ending.localeCompare(right.ending, 'en', { numeric: true }) : 0;
}

function readVersion(version: string): { numbers: number[]; early: string; ending: string } {
  const [, numbers, ending] = version.trim().replace(/^v/i, '').split('+')[0].match(/^(\d+(?:\.\d+)*)?(.*)$/s)!;
  const early = numbers && ending.startsWith('-') ? ending.slice(1) : '';
  return { numbers: numbers ? numbers.split('.').map(Number) : [], early, ending: early ? '' : ending };
}

/** Part by part: numbers as numbers and before words, and the shorter one first. */
function compareEarly(a: string, b: string): number {
  const left = a.split('.');
  const right = b.split('.');
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    if (left[i] === undefined || right[i] === undefined) return left[i] === undefined ? -1 : 1;
    const areNumbers = [left[i], right[i]].map((part) => /^\d+$/.test(part));
    const difference = areNumbers[0] && areNumbers[1] ? Number(left[i]) - Number(right[i])
      : areNumbers[0] !== areNumbers[1] ? (areNumbers[0] ? -1 : 1)
        : left[i] < right[i] ? -1 : left[i] > right[i] ? 1 : 0;
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * The version a source offers now and the file it is in, always from the same place. AltStore keeps both in
 * `versions`, newest first. The fields of the app itself are from before that list and count without it.
 */
export function offeredVersion(app: { version?: string; downloadURL?: string; versions?: { version: string; downloadURL: string }[] }): { version: string | null; downloadURL: string | null } {
  const { version, downloadURL } = app.versions?.[0]?.downloadURL ? app.versions[0] : app;
  return { version: version || null, downloadURL: downloadURL || null };
}
