/** A date the way people say it, such as "Friday, January 2". */
export function formatDay(value: string | number | Date): string {
  return new Date(value).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
}

/** A date that can be far away, such as "January 2, 2028". */
export function formatDate(value: string | number | Date): string {
  return new Date(value).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
}

/** A time of day, such as "2:05 PM". */
export function formatTime(value: string | number | Date): string {
  return new Date(value).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

/** A time to come, with the day when that is not today: "2:05 PM", "2:05 PM on Friday, January 2". Never a minute too soon. */
export function formatWhen(value: string | number | Date): string {
  const minute = Math.ceil(new Date(value).getTime() / 60_000) * 60_000;
  return new Date(minute).toDateString() === new Date().toDateString() ? formatTime(minute) : `${formatTime(minute)} on ${formatDay(minute)}`;
}

/** A length of time exactly as it was set: "2 days", "25 hours", "1 hour 30 minutes". */
export function formatSpan(ms: number): string {
  const count = (amount: number, unit: string) => `${amount} ${unit}${amount === 1 ? '' : 's'}`;
  const minutes = Math.round(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  if (minutes % 60 > 0) return [hours > 0 ? count(hours, 'hour') : '', count(minutes % 60, 'minute')].filter(Boolean).join(' ');
  return hours > 0 && hours % 24 === 0 ? count(hours / 24, 'day') : count(hours, 'hour');
}

/** How long until something ends, for its last day: "in 9 hours". Rounded down, like the hours that stand beside an app. */
export function formatHoursLeft(ms: number): string {
  const hours = Math.floor(ms / 3_600_000);
  return hours < 1 ? 'in less than an hour' : `in ${hours} hour${hours === 1 ? '' : 's'}`;
}
