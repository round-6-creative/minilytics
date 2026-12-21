import type { Context } from 'hono';
import { isAdminEmail, isHosted } from './auth';
import { getSite, type AppEnv, type Env, type Site, type SiteWithOwner } from './env';
import { convertMinor, currencyDecimals, formatMoney, loadRates, refreshRates } from './fx';
import { verifyStandardWebhook, verifyStripeWebhook } from './lib/crypto';
import { notify } from './notify';

export { currencyDecimals };

interface PaymentInput {
  id: string;
  provider: string;
  ts: number;
  amount: number; // minor units; negative for refunds
  kind: 'payment' | 'refund';
  currency: string;
  visitorId?: string | null;
  sessionId?: string | null;
  customerId?: string | null;
  email?: string | null;
  name?: string | null;
  subscriptionId?: string | null;
  checkoutId?: string | null;
  productId?: string | null;
  renewal?: boolean;
  /** Length of the billing period this payment covers, in days. */
  periodDays?: number | null;
}

export type MatchedBy = 'metadata' | 'return_page' | 'customer' | 'email' | 'timing';

/** The visit that gets the credit: the visitor's last visit that came from somewhere (last non-direct touch). */
export function creditedSessionSql() {
  // The index is named because SQLite otherwise walks every earlier visit of the whole site.
  return `SELECT id FROM sessions INDEXED BY sessions_visitor WHERE site_id = ? AND visitor_id = ? AND started_at <= ?
          ORDER BY (channel != 'Direct') DESC, started_at DESC LIMIT 1`;
}

/** First touch: the visitor's very first visit. Takes the same parameters as creditedSessionSql. */
export function firstSessionSql() {
  return `SELECT id FROM sessions INDEXED BY sessions_visitor WHERE site_id = ? AND visitor_id = ? AND started_at <= ?
          ORDER BY started_at ASC LIMIT 1`;
}

/**
 * Work out which visitor paid and which visit gets the credit, trying the most reliable signal first:
 *  1. metadata   ml_visitor_id passed to the checkout
 *  2. return_page  the visitor landed on your return URL with ?payment_id= (Dodo) or ?session_id= (Stripe)
 *  3. customer   the same customer paid before (renewals)
 *  4. email      the email matches a visitor you identify()'d
 *  5. timing     exactly one visitor clicked a Dodo/Stripe checkout link (or a checkout goal) shortly before the payment
 * Credit goes to the last non-direct visit, so "saw a tweet, came back directly 17 days later and paid"
 * is credited to the tweet.
 */
async function attribute(db: D1Database, site: Site, p: PaymentInput) {
  let visitorId = p.visitorId ?? null;
  let matchedBy: MatchedBy | null = visitorId ? 'metadata' : null;
  let renewal = !!p.renewal;

  if (!visitorId) {
    const claim = await db
      .prepare('SELECT visitor_id FROM payment_claims WHERE site_id = ? AND payment_id IN (?, ?, ?) ORDER BY ts LIMIT 1')
      .bind(site.id, p.id, p.subscriptionId ?? p.id, p.checkoutId ?? p.id)
      .first<{ visitor_id: string }>();
    if (claim) [visitorId, matchedBy] = [claim.visitor_id, 'return_page'];
  }

  if (p.customerId || p.email) {
    const prev = await db
      .prepare(
        `SELECT visitor_id FROM payments WHERE site_id = ? AND kind = 'payment' AND visitor_id IS NOT NULL AND id != ?
           AND ((customer_id IS NOT NULL AND customer_id = ?) OR (email IS NOT NULL AND email = ?))
         ORDER BY ts ASC LIMIT 1`,
      )
      .bind(site.id, p.id, p.customerId ?? null, p.email ?? null)
      .first<{ visitor_id: string }>();
    if (prev) {
      if (!visitorId) [visitorId, matchedBy] = [prev.visitor_id, 'customer'];
      // Same customer paid before: a subscription renewal or repeat purchase.
      if (p.kind === 'payment') renewal = true;
    }
  }
  if (!visitorId && p.email) {
    const v = await db
      .prepare('SELECT id FROM visitors WHERE site_id = ? AND email = ? ORDER BY first_seen DESC LIMIT 1')
      .bind(site.id, p.email)
      .first<{ id: string }>();
    if (v) [visitorId, matchedBy] = [v.id, 'email'];
  }
  let reason: string | null = null;
  if (!visitorId && p.kind === 'payment' && !renewal) {
    const t = await matchByTiming(db, site, p);
    if (t.visitorId) [visitorId, matchedBy] = [t.visitorId, 'timing'];
    reason = t.reason;
  }

  let sessionId: string | null = null;
  let firstSessionId: string | null = null;
  if (visitorId) {
    const [last, first] = await db.batch<{ id: string }>([
      db.prepare(creditedSessionSql()).bind(site.id, visitorId, p.ts + 60_000),
      db.prepare(firstSessionSql()).bind(site.id, visitorId, p.ts + 60_000),
    ]);
    sessionId = last.results[0]?.id ?? p.sessionId ?? null;
    firstSessionId = first.results[0]?.id ?? sessionId;
  }
  return { visitorId, sessionId, firstSessionId, renewal, matchedBy, reason };
}

const TIMING_WINDOW_MS = 3 * 3_600_000;
const MIN = 60_000;

/**
 * Last resort when nothing identifies the buyer: look at who clicked a Dodo/Stripe checkout link (or a checkout goal)
 * in the 3 hours before the payment. The strongest sign is coming back to the site right after paying
 * (Dodo and Stripe redirect buyers to your return page); people who clicked Buy and gave up don't.
 * Only ever picks a visitor when the evidence points to exactly one person.
 */
async function matchByTiming(db: D1Database, site: Site, p: PaymentInput): Promise<{ visitorId: string | null; reason: string }> {
  const clicks = await db
    .prepare(
      `SELECT e.visitor_id, MAX(e.ts) AS last_click FROM events e
       WHERE e.site_id = ? AND e.ts BETWEEN ? AND ?
         AND ((e.type = 'outbound' AND (e.name LIKE '%dodopayments.com%' OR e.name LIKE '%buy.stripe.com%' OR e.name LIKE '%checkout.stripe.com%'))
              OR (e.type = 'goal' AND (e.name LIKE '%checkout%' OR e.name LIKE '%buy%' OR e.name LIKE '%purchase%')))
         AND NOT EXISTS (SELECT 1 FROM payments o WHERE o.site_id = e.site_id AND o.visitor_id = e.visitor_id
                         AND o.kind = 'payment' AND o.id != ? AND o.ts BETWEEN ? AND ?)
       GROUP BY e.visitor_id ORDER BY last_click DESC LIMIT 50`,
    )
    .bind(site.id, p.ts - TIMING_WINDOW_MS, p.ts + 2 * MIN, p.id, p.ts - TIMING_WINDOW_MS, p.ts + TIMING_WINDOW_MS)
    .all<{ visitor_id: string; last_click: number }>();
  const cands = clicks.results;
  if (!cands.length) return { visitorId: null, reason: 'No one clicked a checkout link in the 3 hours before this payment (was the script installed yet?)' };
  if (cands.length === 1) return { visitorId: cands[0].visitor_id, reason: 'Only checkout click before the payment' };

  // Who came back to the site shortly after the payment, after having clicked checkout?
  const placeholders = cands.map(() => '?').join(',');
  const views = await db
    .prepare(
      `SELECT visitor_id, ts FROM events
       WHERE site_id = ? AND type = 'pageview' AND ts BETWEEN ? AND ? AND visitor_id IN (${placeholders})
       LIMIT 1000`,
    )
    .bind(site.id, p.ts - MIN, p.ts + 30 * MIN, ...cands.map((c) => c.visitor_id))
    .all<{ visitor_id: string; ts: number }>();
  const lastClick = new Map(cands.map((c) => [c.visitor_id, c.last_click]));
  // A pageview after their last checkout click = they came back from the checkout.
  const returned = [...new Set(views.results.filter((v) => v.ts > (lastClick.get(v.visitor_id) ?? Infinity)).map((v) => v.visitor_id))];
  if (returned.length === 1) return { visitorId: returned[0], reason: 'Came back to the site right after paying' };

  // Nobody (or several people) came back: fall back to a single clicker in the 30 minutes before paying.
  const recent = cands.filter((c) => c.last_click >= p.ts - 30 * MIN && c.last_click <= p.ts + MIN);
  if (recent.length === 1) return { visitorId: recent[0].visitor_id, reason: 'Only checkout click in the 30 minutes before the payment' };

  return {
    visitorId: null,
    reason: `${cands.length} people clicked checkout before this payment${returned.length > 1 ? ` and ${returned.length} came back right after` : ''}; too close to call`,
  };
}

/**
 * A payment in another currency is stored in the site's currency (so revenue adds up) at the day's
 * reference rate, with the original amount kept next to it. No rate: stored as charged.
 */
async function toSiteCurrency(db: D1Database, site: Site, amount: number, currency: string) {
  const from = currency.toUpperCase();
  if (from === site.currency) return { amount, currency: from, origAmount: null, origCurrency: null };
  let rates = await loadRates(db);
  // Only when no rates were ever fetched; a currency the source does not publish is not worth a fetch per payment.
  if (!rates.size) {
    try {
      await refreshRates(db);
      rates = await loadRates(db, true);
    } catch {}
  }
  const converted = convertMinor(amount, from, site.currency, rates);
  if (converted === null) return { amount, currency: from, origAmount: null, origCurrency: null };
  return { amount: converted, currency: site.currency, origAmount: amount, origCurrency: from };
}

/** A refund in the original currency of a converted payment uses that payment's own rate. */
function refundInSiteCurrency(
  site: Site,
  original: { amount: number; currency: string; orig_amount?: number | null; orig_currency?: string | null },
  amount: number,
  currency: string,
) {
  const cur = currency.toUpperCase();
  if (original.orig_currency && original.orig_amount && cur === original.orig_currency && cur !== site.currency) {
    return { amount: Math.round((Math.abs(amount) * original.amount) / original.orig_amount), currency: original.currency, origAmount: -Math.abs(amount), origCurrency: cur };
  }
  return { amount: Math.abs(amount), currency: cur, origAmount: null, origCurrency: null };
}

export async function recordPayment(db: D1Database, site: Site, p: PaymentInput) {
  const { visitorId, sessionId, firstSessionId, renewal, matchedBy } = await attribute(db, site, p);
  const existed = await db.prepare('SELECT 1 FROM payments WHERE id = ?').bind(p.id).first();
  const money = await toSiteCurrency(db, site, p.amount, p.currency);
  // Seen before (a retry, or Stripe's invoice.paid arriving before checkout.session.completed): fill in what
  // was missing, and let checkout metadata win over a weaker match.
  const better = `(payments.visitor_id IS NULL OR excluded.matched_by = 'metadata')`;
  const stmts = [
    db
      .prepare(
        `INSERT INTO payments (id, site_id, provider, ts, amount, kind, currency, visitor_id, session_id, customer_id, email, name, renewal, matched_by, subscription_id, checkout_id, product_id,
           first_session_id, period_days, orig_amount, orig_currency)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           first_session_id = CASE WHEN ${better} THEN COALESCE(excluded.first_session_id, payments.first_session_id) ELSE payments.first_session_id END,
           visitor_id = CASE WHEN ${better} THEN COALESCE(excluded.visitor_id, payments.visitor_id) ELSE payments.visitor_id END,
           session_id = CASE WHEN ${better} THEN COALESCE(excluded.session_id, payments.session_id) ELSE payments.session_id END,
           matched_by = CASE WHEN ${better} THEN COALESCE(excluded.matched_by, payments.matched_by) ELSE payments.matched_by END,
           checkout_id = COALESCE(payments.checkout_id, excluded.checkout_id),
           subscription_id = COALESCE(payments.subscription_id, excluded.subscription_id),
           period_days = COALESCE(payments.period_days, excluded.period_days)
         WHERE payments.site_id = excluded.site_id`,
      )
      .bind(
        p.id,
        site.id,
        p.provider,
        p.ts,
        money.amount,
        p.kind,
        money.currency,
        visitorId,
        sessionId,
        p.customerId ?? null,
        p.email ?? null,
        p.name ?? null,
        renewal ? 1 : 0,
        matchedBy,
        p.subscriptionId ?? null,
        p.checkoutId ?? null,
        p.productId ?? null,
        firstSessionId,
        p.periodDays ?? null,
        money.origAmount,
        money.origCurrency,
      ),
  ];
  // A payment tells us who an anonymous visitor really is.
  if (visitorId && p.kind === 'payment' && (p.email || p.name)) {
    stmts.push(
      db.prepare('INSERT OR IGNORE INTO visitors (site_id, id, first_seen) VALUES (?, ?, ?)').bind(site.id, visitorId, p.ts),
      db
        .prepare('UPDATE visitors SET email = COALESCE(email, ?), name = COALESCE(name, ?) WHERE site_id = ? AND id = ?')
        .bind(p.email ?? null, p.name ?? null, site.id, visitorId),
    );
  }
  await db.batch(stmts);
  return { visitorId, sessionId, isNew: !existed, renewal, amount: money.amount, currency: money.currency };
}

/**
 * Sites whose payments and alerts belong to the workspace's own notification channel. On a hosted install
 * other accounts' sites are theirs, not the owner's to be told about.
 */
export function inWorkspace(env: Env, site: SiteWithOwner): boolean {
  return !isHosted(env) || !site.owner_id || isAdminEmail(env, site.owner_email);
}

/** Tell the notification webhook about a new payment or refund: the amount and where the buyer came from. */
async function announcePayment(
  db: D1Database,
  site: Site & { mute?: boolean },
  origin: string,
  p: { kind: 'payment' | 'refund'; amount: number; currency: string; renewal?: boolean; sessionId?: string | null },
) {
  if (site.mute) return;
  const s = p.sessionId
    ? await db
        .prepare('SELECT source, channel, utm_campaign, ref, country FROM sessions WHERE site_id = ? AND id = ?')
        .bind(site.id, p.sessionId)
        .first<{ source: string; channel: string; utm_campaign: string | null; ref: string | null; country: string | null }>()
    : null;
  const amount = formatMoney(Math.abs(p.amount), p.currency);
  const title =
    p.kind === 'refund' ? `↩️ ${site.name}: ${amount} refunded` : `💰 ${site.name}: ${amount} ${p.renewal ? 'renewal' : 'new sale'}`;
  const from = s
    ? `Source: ${s.source}${s.utm_campaign || s.ref ? ` (${s.utm_campaign || s.ref})` : ''}${s.country ? ` · ${s.country}` : ''}`
    : 'Source: not linked to a visit';
  await notify(db, p.kind === 'refund' ? 'refund' : 'sale', title, `${from}\n${origin}/site/${site.id}`, {
    site: site.name,
    site_id: site.id,
    amount: p.amount,
    currency: p.currency,
    source: s?.source ?? null,
  });
}

/** Run after the response has gone out (falls back to nothing when there is no execution context, as in tests). */
function later(c: Context<AppEnv>, work: Promise<unknown>) {
  try {
    c.executionCtx.waitUntil(work.catch(() => {}));
  } catch {
    work.catch(() => {});
  }
}

/** Remember how the provider's last webhook went, for the tracking health check. */
function markWebhook(db: D1Database, siteId: string, provider: string, ok: boolean, error: string | null = null, now = Date.now()) {
  return db
    .prepare(
      ok
        ? `INSERT INTO webhook_status (site_id, provider, last_ok_at, ok_count, fail_count) VALUES (?1, ?2, ?3, 1, 0)
           ON CONFLICT (site_id, provider) DO UPDATE SET last_ok_at = ?3, ok_count = ok_count + 1, fail_count = 0`
        : `INSERT INTO webhook_status (site_id, provider, last_fail_at, last_error, fail_count) VALUES (?1, ?2, ?3, ?4, 1)
           ON CONFLICT (site_id, provider) DO UPDATE SET last_fail_at = ?3, last_error = ?4, fail_count = fail_count + 1`,
    )
    .bind(...(ok ? [siteId, provider, now] : [siteId, provider, now, error]))
    .run()
    .catch(() => {});
}

/** Try again to link payments that have no visitor yet (e.g. ones recorded before a fallback existed). */
export async function rematchPayments(db: D1Database, site: Site) {
  const rows = await db
    .prepare("SELECT * FROM payments WHERE site_id = ? AND kind = 'payment' AND visitor_id IS NULL ORDER BY ts LIMIT 500")
    .bind(site.id)
    .all<{ id: string; ts: number; amount: number; currency: string; customer_id: string | null; email: string | null; name: string | null; provider: string; subscription_id: string | null }>();
  let matched = 0;
  const details: { id: string; name: string | null; matched: boolean; reason: string | null }[] = [];
  for (const r of rows.results) {
    const a = await attribute(db, site, {
      id: r.id,
      provider: r.provider,
      ts: r.ts,
      amount: r.amount,
      kind: 'payment',
      currency: r.currency,
      customerId: r.customer_id,
      email: r.email,
      name: r.name,
      subscriptionId: r.subscription_id,
    });
    details.push({ id: r.id, name: r.name, matched: !!a.visitorId, reason: a.reason });
    if (!a.visitorId) continue;
    matched++;
    await db.batch([
      db
        .prepare('UPDATE payments SET visitor_id = ?, session_id = ?, first_session_id = ?, matched_by = ?, renewal = ? WHERE site_id = ? AND id = ?')
        .bind(a.visitorId, a.sessionId, a.firstSessionId, a.matchedBy, a.renewal ? 1 : 0, site.id, r.id),
      db.prepare('INSERT OR IGNORE INTO visitors (site_id, id, first_seen) VALUES (?, ?, ?)').bind(site.id, a.visitorId, r.ts),
      db
        .prepare('UPDATE visitors SET email = COALESCE(email, ?), name = COALESCE(name, ?) WHERE site_id = ? AND id = ?')
        .bind(r.email, r.name, site.id, a.visitorId),
    ]);
  }
  return { checked: rows.results.length, matched, details };
}

const str = (v: unknown) => (typeof v === 'string' && v ? v : null);

function pickMeta(meta: Record<string, unknown> | undefined, keys: string[]): string | null {
  if (!meta) return null;
  for (const k of keys) if (str(meta[k])) return meta[k] as string;
  return null;
}

const DODO_PRODUCT = /dodopayments\.com\/buy\/(pdt_[\w-]+)/;

/** The Dodo product of a checkout link (https://checkout.dodopayments.com/buy/pdt_...), if it is one. */
export function dodoProductOfLink(url: string): string | null {
  return DODO_PRODUCT.exec(url)?.[1] ?? null;
}

/**
 * Does this Dodo payment belong to this site? true = yes, false = another site's, null = can't tell yet.
 * Dodo sends every payment in the account to every webhook, so this is decided per product. `learn` is
 * set when the payment itself proves the product is this site's.
 */
async function ownsDodoPayment(db: D1Database, site: Site, products: string[], visitorId: string | null) {
  const manual = (site.dodo_product_ids ?? '').split(',').filter(Boolean);
  if (manual.length) return { owned: products.some((id) => manual.includes(id)), learn: false };

  // The buyer's visitor id is first-party to one site's domain.
  if (visitorId) {
    const r = await db.prepare('SELECT site_id FROM visitors WHERE id = ? LIMIT 10').bind(visitorId).all<{ site_id: string }>();
    const sites = r.results.map((x) => x.site_id);
    if (sites.includes(site.id)) return { owned: true, learn: true };
    if (sites.length) return { owned: false, learn: false };
  }
  if (products.length) {
    const r = await db
      .prepare(`SELECT site_id FROM dodo_products WHERE product_id IN (${products.map(() => '?').join(',')})`)
      .bind(...products)
      .all<{ site_id: string }>();
    const sites = r.results.map((x) => x.site_id);
    if (sites.includes(site.id)) return { owned: true, learn: false };
    if (sites.length) return { owned: false, learn: false };
  }
  // A new product: it's this site's if no other site of the same owner takes Dodo payments.
  const other = await db
    .prepare('SELECT 1 FROM sites WHERE id != ? AND dodo_webhook_secret IS NOT NULL AND owner_id IS ? LIMIT 1')
    .bind(site.id, site.owner_id ?? null)
    .first();
  return { owned: other ? null : true, learn: !other };
}

/**
 * Remember that these products (or this one payment) belong to the site: count its waiting payments,
 * and drop the copies other sites were holding.
 */
export async function learnDodoProducts(db: D1Database, site: Site, products: string[], paymentId: string | null = null) {
  if (paymentId) {
    const row = await db
      .prepare('SELECT product_id FROM pending_payments WHERE site_id = ? AND payment_id = ?')
      .bind(site.id, paymentId)
      .first<{ product_id: string | null }>();
    if (!row && !products.length) return;
    if (row?.product_id) products = [...products, row.product_id];
  }
  if (!products.length && !paymentId) return;
  const ph = products.map(() => '?').join(',') || "''";
  const pending = await db
    .prepare(`SELECT payload FROM pending_payments WHERE site_id = ? AND (product_id IN (${ph}) OR payment_id = ?)`)
    .bind(site.id, ...products, paymentId ?? '')
    .all<{ payload: string }>();
  await db.batch([
    ...products.map((id) => db.prepare('INSERT OR IGNORE INTO dodo_products (product_id, site_id) VALUES (?, ?)').bind(id, site.id)),
    db.prepare(`DELETE FROM pending_payments WHERE product_id IN (${ph}) OR payment_id = ?`).bind(...products, paymentId ?? ''),
  ]);
  for (const row of pending.results) await recordPayment(db, site, JSON.parse(row.payload) as PaymentInput);
}

/** Dodo Payments webhook: POST /api/webhooks/dodo/:siteId */
export async function handleDodoWebhook(c: Context<AppEnv>) {
  const found = await getSite(c.env.DB, c.req.param('siteId')!);
  if (!found) return c.json({ error: 'unknown site' }, 404);
  const site = { ...found, mute: !inWorkspace(c.env, found) };
  if (!site.dodo_webhook_secret) return c.json({ error: 'webhook secret not configured for this site' }, 400);

  const body = await c.req.text();
  const ok = await verifyStandardWebhook(
    site.dodo_webhook_secret,
    {
      id: c.req.header('webhook-id') ?? null,
      timestamp: c.req.header('webhook-timestamp') ?? null,
      signature: c.req.header('webhook-signature') ?? null,
    },
    body,
  );
  if (!ok) {
    await markWebhook(c.env.DB, site.id, 'dodo', false, 'The signature did not match the signing secret saved for this site');
    return c.json({ error: 'invalid signature' }, 401);
  }
  later(c, markWebhook(c.env.DB, site.id, 'dodo', true));
  const origin = new URL(c.req.url).origin;

  const event = JSON.parse(body) as { type: string; timestamp?: string; data: Record<string, any> };
  const data = event.data ?? {};
  const customer = (data.customer ?? {}) as Record<string, unknown>;
  const meta = { ...(customer.metadata as object), ...(data.metadata as object) } as Record<string, unknown>;
  const ts = Date.parse(data.created_at ?? event.timestamp ?? '') || Date.now();

  const products: string[] = Array.isArray(data.product_cart) ? data.product_cart.map((p: any) => p?.product_id).filter(Boolean) : [];

  if (event.type === 'payment.succeeded') {
    let amount = Number(data.total_amount) || 0;
    let currency = String(data.currency ?? site.currency);
    if (currency.toUpperCase() !== site.currency && str(data.settlement_currency)?.toUpperCase() === site.currency) {
      amount = Number(data.settlement_amount) || amount;
      currency = data.settlement_currency;
    }
    const payment: PaymentInput = {
      id: String(data.payment_id),
      provider: 'dodo',
      ts,
      amount,
      kind: 'payment',
      currency,
      visitorId: pickMeta(meta, ['ml_visitor_id', 'visitor_id', 'minilytics_visitor_id']),
      sessionId: pickMeta(meta, ['ml_session_id', 'session_id', 'minilytics_session_id']),
      customerId: str(customer.customer_id) ?? str(data.customer_id),
      email: str(customer.email)?.toLowerCase() ?? null,
      name: str(customer.name),
      subscriptionId: str(data.subscription_id) ?? (Array.isArray(data.subscription_ids) ? str(data.subscription_ids[0]) : null),
      productId: products[0] ?? null,
    };
    const { owned, learn } = await ownsDodoPayment(c.env.DB, site, products, payment.visitorId ?? null);
    if (owned === false) return c.json({ ok: true, ignored: 'another site\'s product' });
    if (owned === null) {
      await c.env.DB.prepare('INSERT OR IGNORE INTO pending_payments (site_id, payment_id, product_id, ts, payload) VALUES (?, ?, ?, ?, ?)')
        .bind(site.id, payment.id, payment.productId, ts, JSON.stringify(payment))
        .run();
      return c.json({ ok: true, pending: 'unknown product' });
    }
    const res = await recordPayment(c.env.DB, site, payment);
    if (res.isNew) later(c, announcePayment(c.env.DB, site, origin, { kind: 'payment', ...res }));
    if (learn) await learnDodoProducts(c.env.DB, site, products);
  } else if (event.type.startsWith('subscription.') && str(data.subscription_id)) {
    // Subscription events say how often it bills, which payments alone don't.
    const unit = ({ day: 1, week: 7, month: 30, year: 365 } as Record<string, number>)[String(data.payment_frequency_interval ?? '').toLowerCase()];
    const count = Number(data.payment_frequency_count) || 1;
    if (unit) {
      await c.env.DB.prepare('UPDATE payments SET period_days = ? WHERE site_id = ? AND subscription_id = ? AND period_days IS NULL')
        .bind(unit * count, site.id, String(data.subscription_id))
        .run();
    }
  } else if (event.type === 'refund.succeeded') {
    const original = await c.env.DB.prepare('SELECT * FROM payments WHERE id = ? AND site_id = ?')
      .bind(String(data.payment_id), site.id)
      .first<{ visitor_id: string | null; session_id: string | null; first_session_id: string | null; currency: string; amount: number; orig_amount: number | null; orig_currency: string | null }>();
    // A refund of a payment this site never recorded (another product, or before tracking) isn't this site's.
    if (!original) {
      await c.env.DB.prepare('DELETE FROM pending_payments WHERE site_id = ? AND payment_id = ?').bind(site.id, String(data.payment_id)).run();
      return c.json({ ok: true, ignored: 'unknown payment' });
    }
    // No amount on the event means the whole payment was refunded.
    const money = Number(data.amount)
      ? refundInSiteCurrency(site, original, Number(data.amount), String(data.currency ?? original.orig_currency ?? original.currency ?? site.currency))
      : { amount: Math.abs(original.amount), currency: original.currency, origAmount: null, origCurrency: null };
    const res = await c.env.DB.prepare(
      `INSERT OR IGNORE INTO payments (id, site_id, provider, ts, amount, kind, currency, visitor_id, session_id, customer_id, email, name, first_session_id, orig_amount, orig_currency)
       VALUES (?, ?, 'dodo', ?, ?, 'refund', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        String(data.refund_id ?? `refund_${data.payment_id}`),
        site.id,
        ts,
        -money.amount,
        money.currency,
        original.visitor_id ?? null,
        original.session_id ?? null,
        str(customer.customer_id),
        str(customer.email)?.toLowerCase() ?? null,
        str(customer.name),
        original.first_session_id ?? null,
        money.origAmount,
        money.origCurrency,
      )
      .run();
    if (res.meta?.changes) {
      later(c, announcePayment(c.env.DB, site, origin, { kind: 'refund', amount: money.amount, currency: money.currency, sessionId: original.session_id }));
    }
  }
  // Every other event type is acknowledged so Dodo doesn't retry it.
  return c.json({ ok: true });
}

/** Whether a Stripe event belongs to this site. Refunds pass, because only a payment already on the site can be refunded. */
export function matchesStripeApp(stripeApp: string | null | undefined, type: string, o: Record<string, any>): boolean {
  if (!stripeApp || type === 'charge.refunded') return true;
  // Older API versions put an invoice's subscription metadata on the object, newer ones under `parent`.
  const details = o.subscription_details ?? o.parent?.subscription_details;
  return (o.metadata?.app ?? details?.metadata?.app) === stripeApp;
}

interface StoredPayment {
  id: string;
  amount: number;
  currency: string;
  visitor_id: string | null;
  session_id: string | null;
  first_session_id?: string | null;
  orig_amount?: number | null;
  orig_currency?: string | null;
}

/** Days covered by a Stripe invoice's first line (about 30 for monthly, 365 for yearly), or null. */
export function stripePeriodDays(invoice: Record<string, any>): number | null {
  const period = invoice.lines?.data?.[0]?.period;
  const days = Math.round((Number(period?.end) - Number(period?.start)) / 86_400);
  return Number.isFinite(days) && days >= 1 && days <= 1100 ? days : null;
}

/** Stripe webhook: POST /api/webhooks/stripe/:siteId */
export async function handleStripeWebhook(c: Context<AppEnv>) {
  const found = await getSite(c.env.DB, c.req.param('siteId')!);
  if (!found) return c.json({ error: 'unknown site' }, 404);
  const site = { ...found, mute: !inWorkspace(c.env, found) };
  if (!site.stripe_webhook_secret) return c.json({ error: 'webhook secret not configured for this site' }, 400);

  const body = await c.req.text();
  if (!(await verifyStripeWebhook(site.stripe_webhook_secret, c.req.header('stripe-signature') ?? null, body))) {
    await markWebhook(c.env.DB, site.id, 'stripe', false, 'The signature did not match the signing secret saved for this site');
    return c.json({ error: 'invalid signature' }, 401);
  }
  later(c, markWebhook(c.env.DB, site.id, 'stripe', true));
  const origin = new URL(c.req.url).origin;
  const announce = (res: Awaited<ReturnType<typeof recordPayment>>) => {
    if (res.isNew) later(c, announcePayment(c.env.DB, site, origin, { kind: 'payment', ...res }));
  };

  const event = JSON.parse(body) as { type: string; data: { object: Record<string, any> } };
  const o = event.data?.object ?? {};
  // A Stripe account selling several products sends all of them to every webhook.
  if (!matchesStripeApp(site.stripe_app, event.type, o)) return c.json({ ok: true, ignored: 'another product' });
  const ts = (Number(o.created) || Date.now() / 1000) * 1000;
  // Older API versions put these on the object, newer ones under `parent`.
  const subscriptionId = str(o.subscription) ?? str(o.parent?.subscription_details?.subscription);

  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    if (o.payment_status !== 'paid') return c.json({ ok: true, ignored: 'not paid yet' });
    // Payment links can't carry metadata, so the script puts the visitor in client_reference_id: ml_<vid>__<sid>.
    const ref = /^ml_([\w-]+?)__([\w-]+)$/.exec(o.client_reference_id ?? '');
    announce(await recordPayment(c.env.DB, site, {
      // A subscription's first invoice also arrives as invoice.paid; the same id makes them one payment.
      id: (o.mode === 'subscription' ? str(o.invoice) : str(o.payment_intent)) ?? String(o.id),
      provider: 'stripe',
      ts,
      amount: Number(o.amount_total) || 0,
      kind: 'payment',
      currency: String(o.currency ?? site.currency),
      visitorId: pickMeta(o.metadata, ['ml_visitor_id', 'visitor_id']) ?? ref?.[1],
      sessionId: pickMeta(o.metadata, ['ml_session_id', 'session_id']) ?? ref?.[2],
      customerId: str(o.customer),
      email: str(o.customer_details?.email)?.toLowerCase() ?? null,
      name: str(o.customer_details?.name),
      subscriptionId,
      checkoutId: str(o.id),
    }));
  } else if (event.type === 'invoice.paid') {
    // One-time Checkout payments are counted above; here only subscription invoices (first payment and renewals).
    if (!String(o.billing_reason).startsWith('subscription') || !(Number(o.amount_paid) > 0)) {
      return c.json({ ok: true, ignored: 'not a subscription payment' });
    }
    announce(await recordPayment(c.env.DB, site, {
      id: String(o.id),
      provider: 'stripe',
      ts,
      amount: Number(o.amount_paid),
      kind: 'payment',
      currency: String(o.currency ?? site.currency),
      customerId: str(o.customer),
      email: str(o.customer_email)?.toLowerCase() ?? null,
      name: str(o.customer_name),
      subscriptionId,
      renewal: o.billing_reason === 'subscription_cycle',
      periodDays: stripePeriodDays(o),
    }));
  } else if (event.type === 'charge.refunded') {
    const original =
      (await c.env.DB.prepare('SELECT * FROM payments WHERE site_id = ? AND id IN (?, ?)')
        .bind(site.id, str(o.payment_intent) ?? '', str(o.invoice) ?? '')
        .first<StoredPayment>()) ??
      // Newer API versions don't link a charge to its invoice; fall back to the customer's latest payment.
      (await c.env.DB.prepare("SELECT * FROM payments WHERE site_id = ? AND customer_id = ? AND kind = 'payment' ORDER BY ts DESC LIMIT 1")
        .bind(site.id, str(o.customer) ?? '')
        .first<StoredPayment>());
    if (!original) return c.json({ ok: true, ignored: 'unknown payment' });
    const money = refundInSiteCurrency(site, original, Number(o.amount_refunded) || 0, String(o.currency ?? site.currency));
    const seen = await c.env.DB.prepare('SELECT amount FROM payments WHERE id = ?').bind(`${o.id}:refund`).first<{ amount: number }>();
    // amount_refunded is the running total, so a second partial refund replaces the row.
    await c.env.DB.prepare(
      `INSERT OR REPLACE INTO payments (id, site_id, provider, ts, amount, kind, currency, visitor_id, session_id, customer_id, email, name, first_session_id, orig_amount, orig_currency)
       VALUES (?, ?, 'stripe', ?, ?, 'refund', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        `${o.id}:refund`,
        site.id,
        Date.now(),
        -money.amount,
        money.currency,
        original.visitor_id,
        original.session_id,
        str(o.customer),
        str(o.billing_details?.email)?.toLowerCase() ?? null,
        str(o.billing_details?.name),
        original.first_session_id ?? null,
        money.origAmount,
        money.origCurrency,
      )
      .run();
    if (!seen || seen.amount !== -money.amount) {
      later(c, announcePayment(c.env.DB, site, origin, { kind: 'refund', amount: money.amount, currency: money.currency, sessionId: original.session_id }));
    }
  }
  // Every other event type is acknowledged so Stripe doesn't retry it.
  return c.json({ ok: true });
}

async function siteFromApiKey(c: Context<AppEnv>): Promise<Site | null> {
  const key = c.req.header('authorization')?.replace(/^Bearer\s+/i, '');
  if (!key) return null;
  return c.env.DB.prepare('SELECT * FROM sites WHERE api_key = ?').bind(key).first<Site>();
}

/**
 * Generic payments API, for any provider without a built-in integration.
 * POST /api/v1/payments  Authorization: Bearer <site api key>
 * { "transaction_id": "...", "amount": 29.99, "currency": "USD", "visitor_id": "<ml_vid cookie>", "email": "..." }
 */
export async function handlePaymentApi(c: Context<AppEnv>) {
  const site = await siteFromApiKey(c);
  if (!site) return c.json({ error: 'invalid api key' }, 401);
  const b = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!b || !str(b.transaction_id) || typeof b.amount !== 'number') {
    return c.json({ error: 'transaction_id (string) and amount (number, e.g. 29.99) are required' }, 400);
  }
  const currency = (str(b.currency) ?? site.currency).toUpperCase();
  const minor = Math.round((b.amount as number) * 10 ** currencyDecimals(currency));
  const refunded = b.refunded === true;
  const res = await recordPayment(c.env.DB, site, {
    id: `${site.id}:${b.transaction_id}${refunded ? ':refund' : ''}`,
    provider: 'api',
    ts: typeof b.timestamp === 'string' ? Date.parse(b.timestamp) || Date.now() : Date.now(),
    amount: refunded ? -Math.abs(minor) : minor,
    kind: refunded ? 'refund' : 'payment',
    currency,
    visitorId: str(b.visitor_id),
    sessionId: str(b.session_id),
    customerId: str(b.customer_id),
    email: str(b.email)?.toLowerCase() ?? null,
    name: str(b.name),
    renewal: b.renewal === true,
    subscriptionId: str(b.subscription_id),
    periodDays: typeof b.period_days === 'number' && b.period_days >= 1 && b.period_days <= 1100 ? Math.round(b.period_days) : null,
  });
  // The generic API has no owner lookup, so it only announces on a self-hosted install.
  if (res.isNew && !isHosted(c.env)) later(c, announcePayment(c.env.DB, site, new URL(c.req.url).origin, { kind: refunded ? 'refund' : 'payment', ...res }));
  return c.json({ ok: true, attributed: !!res.sessionId, visitor_id: res.visitorId });
}

async function shortHash(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest.slice(0, 12), (b) => b.toString(16).padStart(2, '0')).join('');
}

function cleanGoalPath(path: string | null): string {
  if (!path) return '/';
  const trimmed = path.trim();
  if (!trimmed.startsWith('/')) return '/';
  return trimmed.slice(0, 500);
}

export interface ServerGoalInput {
  name: string;
  visitorId?: string | null;
  sessionId?: string | null;
  userId?: string | null;
  email?: string | null;
  displayName?: string | null;
  path?: string | null;
  once?: boolean;
  props?: Record<string, unknown> | null;
  now?: number;
}

export async function recordServerGoal(
  db: D1Database,
  site: Site,
  input: ServerGoalInput,
): Promise<
  | { status: 200; ok: true; deduplicated?: boolean; visitor_id: string; matched_by: 'visitor' | 'user_id' | 'email' | 'server_fallback' }
  | { status: 404; error: string }
> {
  const name = input.name.slice(0, 64);
  const now = input.now ?? Date.now();
  const userId = input.userId?.slice(0, 128) ?? null;
  const email = input.email?.toLowerCase().slice(0, 200) ?? null;
  const displayName = input.displayName?.slice(0, 128) ?? null;
  const requestedPath = input.path ? cleanGoalPath(input.path) : null;

  let resolvedVid: string | null = null;
  let session: { id: string; exit_page: string } | null = null;
  let matchedBy: 'visitor' | 'user_id' | 'email' | 'server_fallback' = 'visitor';

  const latestSessionFor = async (vid: string, preferredSid?: string | null) => {
    if (preferredSid) {
      const exact = await db
        .prepare('SELECT id, exit_page FROM sessions WHERE site_id = ? AND id = ? AND visitor_id = ? LIMIT 1')
        .bind(site.id, preferredSid, vid)
        .first<{ id: string; exit_page: string }>();
      if (exact) return exact;
    }
    return db
      .prepare('SELECT id, exit_page FROM sessions INDEXED BY sessions_visitor WHERE site_id = ? AND visitor_id = ? ORDER BY started_at DESC LIMIT 1')
      .bind(site.id, vid)
      .first<{ id: string; exit_page: string }>();
  };

  if (input.visitorId) {
    const s = await latestSessionFor(input.visitorId, input.sessionId);
    if (s) {
      resolvedVid = input.visitorId;
      session = s;
      matchedBy = 'visitor';
    }
  }

  if (!session && userId) {
    const v = await db
      .prepare('SELECT id FROM visitors INDEXED BY visitors_site_user WHERE site_id = ? AND user_id = ? ORDER BY first_seen DESC LIMIT 1')
      .bind(site.id, userId)
      .first<{ id: string }>();
    if (v) {
      const s = await latestSessionFor(v.id);
      if (s) {
        resolvedVid = v.id;
        session = s;
        matchedBy = 'user_id';
      }
    }
  }

  if (!session && email) {
    const v = await db
      .prepare('SELECT id FROM visitors INDEXED BY visitors_site_email WHERE site_id = ? AND email = ? ORDER BY first_seen DESC LIMIT 1')
      .bind(site.id, email)
      .first<{ id: string }>();
    if (v) {
      const s = await latestSessionFor(v.id);
      if (s) {
        resolvedVid = v.id;
        session = s;
        matchedBy = 'email';
      }
    }
  }

  const stmts: D1PreparedStatement[] = [];

  if (!session) {
    const identityKey = userId || email;
    if (!identityKey) {
      return { status: 404, error: 'visitor not found' };
    }
    const suffix = await shortHash(`${site.id}:${identityKey}`);
    resolvedVid = `srv_${suffix}`;
    const syntheticSid = `srvs_${suffix}`;
    const goalPath = requestedPath ?? '/';
    matchedBy = 'server_fallback';

    // Reuse an existing synthetic server session if this user was already recorded via server fallback.
    const existingSynthetic = await latestSessionFor(resolvedVid, syntheticSid);
    if (existingSynthetic) {
      session = existingSynthetic;
    } else {
      session = { id: syntheticSid, exit_page: goalPath };
      stmts.push(
        db
          .prepare('INSERT OR IGNORE INTO visitors (site_id, id, first_seen, user_id, email, name) VALUES (?, ?, ?, ?, ?, ?)')
          .bind(site.id, resolvedVid, now, userId, email, displayName),
        db
          .prepare(
            `INSERT OR IGNORE INTO sessions (site_id, id, visitor_id, started_at, last_seen_at, pageviews, goals, hostname, entry_page, exit_page, source, channel)
             VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?, 'Server', 'Direct')`,
          )
          .bind(site.id, syntheticSid, resolvedVid, now, now, site.domain.replace(/^www\./, '').toLowerCase(), goalPath, goalPath),
      );
    }
  } else if (userId || email || displayName) {
    stmts.push(
      db.prepare('INSERT OR IGNORE INTO visitors (site_id, id, first_seen) VALUES (?, ?, ?)').bind(site.id, resolvedVid!, now),
      db
        .prepare(
          'UPDATE visitors SET user_id = COALESCE(?, user_id), email = COALESCE(?, email), name = COALESCE(?, name) WHERE site_id = ? AND id = ?',
        )
        .bind(userId, email, displayName, site.id, resolvedVid!),
    );
  }

  if (input.once) {
    const already = await db
      .prepare(
        `SELECT 1 FROM events INDEXED BY events_session
         WHERE site_id = ?
           AND session_id IN (SELECT id FROM sessions INDEXED BY sessions_visitor WHERE site_id = ? AND visitor_id = ?)
           AND type = 'goal' AND name = ?
         LIMIT 1`,
      )
      .bind(site.id, site.id, resolvedVid!, name)
      .first();
    if (already) {
      if (stmts.length) await db.batch(stmts);
      return { status: 200, ok: true, deduplicated: true, visitor_id: resolvedVid!, matched_by: matchedBy };
    }
  }

  const eventPath = requestedPath ?? session.exit_page ?? '/';
  const propsJson = input.props && typeof input.props === 'object' ? JSON.stringify(input.props).slice(0, 1000) : null;
  stmts.push(
    db.prepare('UPDATE sessions SET goals = goals + 1, last_seen_at = MAX(last_seen_at, ?) WHERE site_id = ? AND id = ?').bind(now, site.id, session.id),
    db
      .prepare("INSERT INTO events (site_id, session_id, visitor_id, ts, type, name, path, props) VALUES (?, ?, ?, ?, 'goal', ?, ?, ?)")
      .bind(site.id, session.id, resolvedVid!, now, name, eventPath, propsJson),
  );
  await db.batch(stmts);

  return { status: 200, ok: true, visitor_id: resolvedVid!, matched_by: matchedBy };
}

/**
 * Server-side goals (e.g. "signup_completed" from your backend).
 * POST /api/v1/goals  { "visitor_id"?: "...", "user_id"?: "...", "email"?: "...", "name": "signup_completed", "once"?: true }
 */
export async function handleGoalApi(c: Context<AppEnv>) {
  const site = await siteFromApiKey(c);
  if (!site) return c.json({ error: 'invalid api key' }, 401);
  const b = await c.req.json<Record<string, unknown>>().catch(() => null);
  const vid = str(b?.visitor_id);
  const sid = str(b?.session_id);
  const userId = str(b?.user_id);
  const email = str(b?.email);
  const displayName = str(b?.display_name);
  const path = str(b?.path);
  const name = str(b?.name)?.slice(0, 64);
  if (!name || (!vid && !userId && !email)) {
    return c.json({ error: 'name and at least one of visitor_id, user_id, or email are required' }, 400);
  }
  const res = await recordServerGoal(c.env.DB, site, {
    name,
    visitorId: vid,
    sessionId: sid,
    userId,
    email,
    displayName,
    path,
    once: b?.once === true,
    props: b?.props && typeof b.props === 'object' ? (b.props as Record<string, unknown>) : null,
  });
  if (res.status === 404) return c.json({ error: res.error }, 404);
  return c.json({
    ok: true,
    deduplicated: res.deduplicated === true,
    visitor_id: res.visitor_id,
    matched_by: res.matched_by,
  });
}
