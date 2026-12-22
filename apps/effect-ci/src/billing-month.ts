/** Midnight UTC of the billing day in the month `offset` from `now`'s; day 31 is the last day of a shorter one. */
const billingDay = (now: number, day: number, offset: number): number => {
  const date = new Date(now), year = date.getUTCFullYear(), month = date.getUTCMonth() + offset;
  return Date.UTC(year, month, Math.min(day, new Date(Date.UTC(year, month + 1, 0)).getUTCDate()));
};
export const billingMonth = (now: number, day: number): { readonly start: number; readonly end: number } =>
  now >= billingDay(now, day, 0) ? { start: billingDay(now, day, 0), end: billingDay(now, day, 1) }
    : { start: billingDay(now, day, -1), end: billingDay(now, day, 0) };
