/** Reading the weekly summary back. The worker stores it as the text it sends to Telegram/Slack (weeklyDigest in src/worker/cron.ts). */

export interface DigestRow {
  name: string;
  visitors: number;
  /** Percent change against the week before; null when that week had no visitors. */
  change: number | null;
  /** Revenue clause as written: "$11 (+20%) from 1 payment" or "no revenue ($11 the week before)". */
  money: string | null;
}

/** One row per site, or null when any line has a shape this does not know (the card then shows the plain text). */
export function parseDigest(body: string): DigestRow[] | null {
  const rows: DigestRow[] = [];
  for (const line of body.split('\n')) {
    if (!line.trim()) continue;
    const m = /^•\s*(.+): ([\d,]+) visitors?(?: \(([+-]?\d+)%\))?(?:, (.+))?$/.exec(line.trim());
    if (!m) return null;
    rows.push({ name: m[1], visitors: Number(m[2].replace(/,/g, '')), change: m[3] === undefined ? null : Number(m[3]), money: m[4] ?? null });
  }
  return rows.length ? rows : null;
}

const DAY = 86_400_000;

/**
 * "23–29 Nov": the seven days before the day the summary was written, in the sites' own timezone, as the worker
 * counts them. Sites in different timezones can disagree by a day; the most common answer wins.
 */
export function digestWeek(ts: number, timezones: string[]): string {
  const counts = new Map<number, number>();
  for (const tz of timezones.length ? timezones : ['UTC']) {
    let local: number;
    try {
      const [y, mo, d] = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ts).split('-').map(Number);
      local = Date.UTC(y, mo - 1, d);
    } catch {
      local = Math.floor(ts / DAY) * DAY;
    }
    counts.set(local, (counts.get(local) ?? 0) + 1);
  }
  const today = [...counts].sort((a, b) => b[1] - a[1])[0][0];
  const from = new Date(today - 7 * DAY);
  const to = new Date(today - DAY);
  const month = (d: Date) => d.toLocaleString('en', { month: 'short', timeZone: 'UTC' });
  return month(from) === month(to) ? `${from.getUTCDate()}–${to.getUTCDate()} ${month(to)}` : `${from.getUTCDate()} ${month(from)} – ${to.getUTCDate()} ${month(to)}`;
}
