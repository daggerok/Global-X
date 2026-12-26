/** `Dec 23 2026` or an ISO date as UTC midnight, NaN for anything else. */
export function navDay(text: unknown): number {
  const value = String(text ?? '').trim().replace(',', '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return Date.parse(`${value}T00:00:00Z`);
  return /^[A-Za-z]{3,9} \d{1,2} \d{4}$/.test(value) ? Date.parse(`${value} UTC`) : NaN;
}

/**
 * Why the NAV date of a fund is marked as old, '' when it is not: another fund of the feed has a newer NAV, or more than 3
 * weekdays passed since the date (the limit of the updater's STALE NAV warning). A closed fund has its own badge.
 */
export function oldNavText(fund: { asOfDate?: unknown; status?: unknown }, newest: number, now: number): string {
  const day = navDay(fund.asOfDate);
  if (fund.status === 'closed' || isNaN(day)) return '';
  let weekdays = 0;
  for (let at = day + 86400000; at < Math.floor(now / 86400000) * 86400000; at += 86400000) {
    const weekday = new Date(at).getUTCDay();
    if (weekday !== 0 && weekday !== 6) weekdays += 1;
  }
  const reasons: string[] = [];
  if (newest > day) reasons.push('other funds have a newer NAV');
  if (weekdays > 3) reasons.push(`${weekdays} weekdays passed since this date`);
  return reasons.length ? `Old NAV: ${reasons.join(', ')}. The last published figures are kept until the fund page can be read` : '';
}
