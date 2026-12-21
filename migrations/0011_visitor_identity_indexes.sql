-- Indexed visitor lookups by user_id and email for server-side goal recording
-- (for example, signups under ad blockers or cross-browser magic links).
CREATE INDEX IF NOT EXISTS visitors_site_user ON visitors (site_id, user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS visitors_site_email ON visitors (site_id, email) WHERE email IS NOT NULL;
