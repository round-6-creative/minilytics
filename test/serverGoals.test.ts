import { describe, expect, it } from 'vitest';
import type { Site } from '../src/worker/env';
import { recordServerGoal } from '../src/worker/payments';
import { migratedD1 } from './d1';

const SITE: Site = {
  id: 'site_dropfolio',
  name: 'Dropfolio',
  domain: 'dropfol.io',
  timezone: 'Europe/Paris',
  currency: 'USD',
  api_key: 'ml_key_test',
  dodo_webhook_secret: null,
  stripe_webhook_secret: null,
  stripe_app: null,
  owner_id: null,
  created_at: 1700000000000,
};

function seedSite(raw: ReturnType<typeof migratedD1>['raw']) {
  raw
    .prepare('INSERT INTO sites (id, name, domain, timezone, currency, api_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(SITE.id, SITE.name, SITE.domain, SITE.timezone, SITE.currency, SITE.api_key, SITE.created_at);
}

describe('recordServerGoal', () => {
  it('attaches a server goal to an existing visitor, backfills identity, and deduplicates with once=true', async () => {
    const { d1, raw } = migratedD1();
    seedSite(raw);
    const t0 = 1796166000000;
    raw.prepare('INSERT INTO visitors (site_id, id, first_seen) VALUES (?, ?, ?)').run(SITE.id, 'vis_1', t0);
    raw
      .prepare(
        "INSERT INTO sessions (site_id, id, visitor_id, started_at, last_seen_at, pageviews, goals, hostname, entry_page, exit_page, source, channel) VALUES (?, ?, ?, ?, ?, 2, 0, 'dropfol.io', '/', '/auth', 'ChatGPT', 'AI')",
      )
      .run(SITE.id, 'ses_1', 'vis_1', t0, t0 + 1000);

    const first = await recordServerGoal(d1, SITE, {
      name: 'signup_completed',
      visitorId: 'vis_1',
      sessionId: 'ses_1',
      userId: 'usr_1',
      email: 'Creator@Example.com',
      displayName: 'Alice',
      path: '/auth',
      once: true,
      now: t0 + 5000,
    });
    expect(first).toEqual({ status: 200, ok: true, visitor_id: 'vis_1', matched_by: 'visitor' });

    // Second call with once=true must not double-count
    const second = await recordServerGoal(d1, SITE, {
      name: 'signup_completed',
      visitorId: 'vis_1',
      userId: 'usr_1',
      once: true,
      now: t0 + 9000,
    });
    expect(second).toEqual({ status: 200, ok: true, deduplicated: true, visitor_id: 'vis_1', matched_by: 'visitor' });

    const goalsCount = raw
      .prepare("SELECT count(*) AS n FROM events WHERE site_id = ? AND visitor_id = 'vis_1' AND type = 'goal' AND name = 'signup_completed'")
      .get(SITE.id) as { n: number };
    expect(goalsCount.n).toBe(1);

    const sessionRow = raw.prepare("SELECT goals FROM sessions WHERE id = 'ses_1'").get() as { goals: number };
    expect(sessionRow.goals).toBe(1);

    const visitorRow = raw.prepare("SELECT user_id, email, name FROM visitors WHERE id = 'vis_1'").get() as {
      user_id: string;
      email: string;
      name: string;
    };
    expect(visitorRow).toEqual({ user_id: 'usr_1', email: 'creator@example.com', name: 'Alice' });
  });

  it('matches by email when visitor_id is absent (cross-browser email confirmation)', async () => {
    const { d1, raw } = migratedD1();
    seedSite(raw);
    const t0 = 1796166000000;
    raw
      .prepare('INSERT INTO visitors (site_id, id, first_seen, email) VALUES (?, ?, ?, ?)')
      .run(SITE.id, 'vis_2', t0, 'bob@example.com');
    raw
      .prepare(
        "INSERT INTO sessions (site_id, id, visitor_id, started_at, last_seen_at, pageviews, goals, hostname, entry_page, exit_page, source, channel) VALUES (?, ?, ?, ?, ?, 1, 0, 'dropfol.io', '/', '/auth', 'Google', 'Organic Search')",
      )
      .run(SITE.id, 'ses_2', 'vis_2', t0, t0 + 1000);

    const res = await recordServerGoal(d1, SITE, {
      name: 'signup_completed',
      email: 'BOB@example.com',
      userId: 'usr_2',
      once: true,
      now: t0 + 3000,
    });
    expect(res).toEqual({ status: 200, ok: true, visitor_id: 'vis_2', matched_by: 'email' });
  });

  it('creates an idempotent synthetic server session when no browser visit exists (ad blocker)', async () => {
    const { d1, raw } = migratedD1();
    seedSite(raw);
    const t0 = 1796166000000;

    const first = await recordServerGoal(d1, SITE, {
      name: 'signup_completed',
      userId: 'usr_adblock',
      email: 'blocked@example.com',
      path: '/auth',
      once: true,
      now: t0,
    });
    expect(first.status).toBe(200);
    if (first.status === 200) {
      expect(first.matched_by).toBe('server_fallback');
      expect(first.visitor_id.startsWith('srv_')).toBe(true);
    }

    const second = await recordServerGoal(d1, SITE, {
      name: 'signup_completed',
      userId: 'usr_adblock',
      once: true,
      now: t0 + 60_000,
    });
    expect(second.status).toBe(200);
    if (second.status === 200) {
      expect(second.deduplicated).toBe(true);
    }

    const eventsCount = raw.prepare("SELECT count(*) AS n FROM events WHERE name = 'signup_completed'").get() as { n: number };
    expect(eventsCount.n).toBe(1);
  });

  it('returns 404 when only an unknown visitor_id is provided with no user_id or email', async () => {
    const { d1, raw } = migratedD1();
    seedSite(raw);
    const res = await recordServerGoal(d1, SITE, {
      name: 'signup_completed',
      visitorId: 'vis_missing',
    });
    expect(res).toEqual({ status: 404, error: 'visitor not found' });
  });

  it('uses indexes for visitor identity and once-dedupe queries', () => {
    const { raw } = migratedD1();
    const userPlan = raw
      .prepare('EXPLAIN QUERY PLAN SELECT id FROM visitors INDEXED BY visitors_site_user WHERE site_id = ? AND user_id = ?')
      .all(SITE.id, 'u1')
      .map((r) => String((r as { detail: string }).detail))
      .join(' ');
    expect(userPlan).toContain('visitors_site_user');

    const emailPlan = raw
      .prepare('EXPLAIN QUERY PLAN SELECT id FROM visitors INDEXED BY visitors_site_email WHERE site_id = ? AND email = ?')
      .all(SITE.id, 'a@b.com')
      .map((r) => String((r as { detail: string }).detail))
      .join(' ');
    expect(emailPlan).toContain('visitors_site_email');

    const dedupePlan = raw
      .prepare(
        `EXPLAIN QUERY PLAN SELECT 1 FROM events INDEXED BY events_session
         WHERE site_id = ?
           AND session_id IN (SELECT id FROM sessions INDEXED BY sessions_visitor WHERE site_id = ? AND visitor_id = ?)
           AND type = 'goal' AND name = ?
         LIMIT 1`,
      )
      .all(SITE.id, SITE.id, 'v1', 'signup_completed')
      .map((r) => String((r as { detail: string }).detail))
      .join(' ');
    expect(dedupePlan).toContain('events_session');
    expect(dedupePlan).toContain('sessions_visitor');
  });
});
