import { navigate } from '../App';
import type { Alert, PortfolioSite } from '../lib/api';
import { fmtAgo } from '../lib/format';
import { Favicon } from './Icons';

const TONE: Record<string, string> = {
  tracking: 'border-amber-200 bg-amber-50 text-amber-900',
  webhook: 'border-amber-200 bg-amber-50 text-amber-900',
  spike: 'border-sky-200 bg-sky-50 text-sky-900',
};

interface DigestRow {
  name: string;
  visitors: string;
  change: number | null;
  /** Revenue clause as the worker wrote it: "$11 (+20%) from 1 payment" or "no revenue ($11 the week before)". */
  money: string | null;
}

/** The weekly summary is stored as the text sent to Telegram/Slack; read its lines back into rows. */
export function parseDigest(body: string): DigestRow[] | null {
  const rows: DigestRow[] = [];
  for (const line of body.split('\n')) {
    if (!line.trim()) continue;
    const m = /^•\s*(.+): ([\d,]+) visitors?(?: \(([+-]?\d+)%\))?(?:, (.+))?$/.exec(line.trim());
    if (!m) return null;
    rows.push({ name: m[1], visitors: m[2], change: m[3] === undefined ? null : Number(m[3]), money: m[4] ?? null });
  }
  return rows.length ? rows : null;
}

/** "23–29 Nov": the seven days before the Monday the summary was written. */
function weekRange(ts: number): string {
  const monday = Math.floor(ts / 86_400_000) * 86_400_000;
  const from = new Date(monday - 7 * 86_400_000);
  const to = new Date(monday - 86_400_000);
  const day = (d: Date) => d.getUTCDate();
  const month = (d: Date) => d.toLocaleString('en', { month: 'short', timeZone: 'UTC' });
  return month(from) === month(to) ? `${day(from)}–${day(to)} ${month(to)}` : `${day(from)} ${month(from)} – ${day(to)} ${month(to)}`;
}

function Delta({ pct }: { pct: number | null }) {
  if (pct === null) return <span className="text-stone-400">new</span>;
  if (pct === 0) return <span className="text-stone-400">0%</span>;
  return (
    <span className={pct > 0 ? 'text-emerald-600' : 'text-red-500'}>
      {Math.abs(pct)}% {pct > 0 ? '↑' : '↓'}
    </span>
  );
}

function Dismiss({ onClick }: { onClick: () => void }) {
  return (
    <button className="-mr-1.5 rounded-lg px-1.5 text-stone-400 hover:bg-black/5 hover:text-ink" onClick={onClick} aria-label="Dismiss">
      ✕
    </button>
  );
}

function Digest({ alert, rows, sites, onDismiss }: { alert: Alert; rows: DigestRow[]; sites: PortfolioSite[]; onDismiss: () => void }) {
  return (
    <div className="card px-5 pb-3 pt-4 text-sm">
      <div className="flex items-baseline gap-2">
        <div className="font-medium">Weekly summary</div>
        <div className="flex-1 text-stone-400">{weekRange(alert.ts)}</div>
        <Dismiss onClick={onDismiss} />
      </div>
      <div className="mt-2 grid grid-cols-[1fr_auto_4.5rem] gap-x-4 text-xs text-stone-400">
        <span />
        <span className="text-right">Visitors</span>
        <span className="text-right">Change</span>
      </div>
      <div className="mt-1 divide-y divide-stone-100">
        {rows.map((r) => {
          const site = sites.find((s) => s.name === r.name);
          const lost = r.money?.startsWith('no revenue');
          return (
            <button
              key={r.name}
              disabled={!site}
              onClick={() => site && navigate(`/site/${site.id}`)}
              className="-mx-2 grid w-[calc(100%+1rem)] grid-cols-[1fr_auto_4.5rem] items-center gap-x-4 rounded-lg px-2 py-1.5 text-left enabled:hover:bg-stone-50"
            >
              <span className="flex min-w-0 items-center gap-2.5">
                <Favicon domain={site?.domain} siteId={site?.id} size={16} />
                <span className="min-w-0">
                  <span className="block truncate">{r.name}</span>
                  {r.money && <span className={`block text-xs ${lost ? 'text-stone-400' : 'text-revenue'}`}>{r.money}</span>}
                </span>
              </span>
              <span className="text-right tabular-nums">{r.visitors}</span>
              <span className="text-right text-xs tabular-nums">
                <Delta pct={r.change} />
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function Alerts({ alerts, sites, onDismiss }: { alerts: Alert[]; sites: PortfolioSite[]; onDismiss: (id: number | 'all') => void }) {
  const nameOf = (id: string | null) => sites.find((s) => s.id === id)?.name;
  // Short notices (tracking, webhooks, spikes) first; the weekly summaries are long, so they sit side by side below.
  const shown = alerts.slice(0, 6).map((a) => ({ a, rows: a.kind === 'digest' && a.body ? parseDigest(a.body) : null }));
  const digests = shown.filter((x): x is { a: Alert; rows: DigestRow[] } => x.rows !== null);
  const notices = shown.filter((x) => x.rows === null).map((x) => x.a);
  return (
    <div className="mt-8">
      <div className="flex items-center justify-between px-1">
        <div className="text-sm font-medium text-stone-600">Alerts</div>
        <button className="text-xs text-stone-400 hover:text-ink" onClick={() => onDismiss('all')}>
          Dismiss all
        </button>
      </div>
      {notices.length > 0 && (
        <div className="mt-2 grid items-start gap-4 lg:grid-cols-2">
          {notices.map((a) => {
            const faded = a.resolved_at && a.kind !== 'spike';
            return (
              <div key={a.id} className={`flex items-start gap-3 rounded-2xl border px-5 py-4 text-sm ${TONE[a.kind] ?? 'card'} ${faded ? 'opacity-60' : ''}`}>
                <div className="min-w-0 flex-1">
                  <div className="font-medium">
                    {a.title}
                    {a.resolved_at && (a.kind === 'tracking' || a.kind === 'webhook') ? ' (resolved)' : ''}
                  </div>
                  {a.body && <div className="mt-1 whitespace-pre-line opacity-80">{a.body}</div>}
                  <div className="mt-2 text-xs opacity-60">
                    {fmtAgo(Date.now() - a.ts)} ago
                    {a.site_id && nameOf(a.site_id) && (
                      <>
                        {' · '}
                        <button className="underline underline-offset-2" onClick={() => navigate(a.kind === 'webhook' || a.kind === 'tracking' ? `/site/${a.site_id}/settings` : `/site/${a.site_id}`)}>
                          Open {nameOf(a.site_id)}
                        </button>
                      </>
                    )}
                  </div>
                </div>
                <Dismiss onClick={() => onDismiss(a.id)} />
              </div>
            );
          })}
        </div>
      )}
      {digests.length > 0 && (
        <div className={`${notices.length ? "mt-4" : "mt-2"} grid items-start gap-4 lg:grid-cols-2`}>
          {digests.map(({ a, rows }) => (
            <Digest key={a.id} alert={a} rows={rows} sites={sites} onDismiss={() => onDismiss(a.id)} />
          ))}
        </div>
      )}
    </div>
  );
}
