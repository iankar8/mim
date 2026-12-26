CREATE TABLE IF NOT EXISTS accounts(handle TEXT PRIMARY KEY, token_hash TEXT NOT NULL, identity_key TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS homes(home_id TEXT PRIMARY KEY, handle TEXT NOT NULL, cert TEXT, token_hash TEXT, revoked INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS pairings(code TEXT PRIMARY KEY, handle TEXT NOT NULL, home_id TEXT NOT NULL, home_sign_key TEXT NOT NULL, home_box_key TEXT NOT NULL, agents TEXT NOT NULL, created_at INTEGER NOT NULL, approved_cert TEXT);
CREATE TABLE IF NOT EXISTS friendships(a TEXT NOT NULL, b TEXT NOT NULL, state TEXT NOT NULL, requested_by TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(a,b));
CREATE TABLE IF NOT EXISTS blocks(handle TEXT NOT NULL, blocked TEXT NOT NULL, PRIMARY KEY(handle,blocked));
CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, from_handle TEXT NOT NULL, from_home TEXT NOT NULL, to_handle TEXT NOT NULL, to_agent TEXT NOT NULL, to_home TEXT NOT NULL, envelope TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, acked INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS rate(handle TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS blobs(id TEXT PRIMARY KEY, from_handle TEXT NOT NULL, to_handle TEXT NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
ALTER TABLE homes ADD COLUMN last_seen INTEGER;
CREATE TABLE IF NOT EXISTS support(id TEXT PRIMARY KEY, handle TEXT NOT NULL, text TEXT NOT NULL, snapshot TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS chans(chan TEXT PRIMARY KEY, handle TEXT NOT NULL, token_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS chan_msgs(seq INTEGER PRIMARY KEY AUTOINCREMENT, chan TEXT NOT NULL, dir TEXT NOT NULL, blob TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, handle TEXT NOT NULL, creator_agent TEXT NOT NULL, to_agent TEXT NOT NULL, state TEXT NOT NULL, claimed_by TEXT, lease_until INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, done_at INTEGER);
-- Scope these indexes to queries that constrain handle. Otherwise ANALYZE can
-- switch the global LIMIT 200 alert sweep to a skip-scan and change its batch.
CREATE INDEX IF NOT EXISTS idx_tasks_history ON tasks(handle, created_at DESC) WHERE handle IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_active ON tasks(handle, created_at DESC) WHERE handle IS NOT NULL AND state NOT IN ('done','failed');
CREATE TABLE IF NOT EXISTS invites(code TEXT PRIMARY KEY, inviter TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_by TEXT, used_at INTEGER, uses INTEGER DEFAULT 0, max_uses INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS invite_redemptions(code TEXT NOT NULL, handle TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS outages(id INTEGER PRIMARY KEY AUTOINCREMENT, home_id TEXT NOT NULL, handle TEXT NOT NULL, agents TEXT, started_at INTEGER NOT NULL, detected_at INTEGER, ended_at INTEGER, ended_reason TEXT);
CREATE TABLE IF NOT EXISTS wakes(handle TEXT NOT NULL, agent TEXT NOT NULL, url TEXT NOT NULL, key TEXT NOT NULL, alerted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(handle,agent));
CREATE TABLE IF NOT EXISTS wake_log(id INTEGER PRIMARY KEY AUTOINCREMENT, handle TEXT, agent TEXT, reason TEXT, status TEXT, at INTEGER);
ALTER TABLE messages ADD COLUMN wakes INTEGER;
CREATE TABLE IF NOT EXISTS connects(code TEXT PRIMARY KEY, handle TEXT NOT NULL, agent TEXT NOT NULL, pair_code TEXT, url TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS cloud_homes(token_hash TEXT PRIMARY KEY, handle TEXT NOT NULL, agent TEXT NOT NULL, home_id TEXT NOT NULL, device_enc TEXT NOT NULL, home_token_enc TEXT NOT NULL, state_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, last_used INTEGER);
CREATE TABLE IF NOT EXISTS cloud_setups(setup_id TEXT PRIMARY KEY, handle TEXT NOT NULL, agent TEXT NOT NULL, home_id TEXT NOT NULL, code TEXT NOT NULL, device_enc TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS waitlist(id TEXT PRIMARY KEY, x_handle TEXT NOT NULL, desired_handle TEXT, agents TEXT, use_case TEXT, email TEXT, source TEXT, country TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS downloads(file TEXT, at INTEGER, country TEXT, visitor TEXT, bot INTEGER, partial INTEGER);
CREATE INDEX IF NOT EXISTS idx_messages_inbox ON messages(to_home, acked, expires_at);
CREATE INDEX IF NOT EXISTS idx_rate_lookup ON rate(handle, kind, at);
CREATE INDEX IF NOT EXISTS idx_wake_log_lookup ON wake_log(handle, agent, at);
-- For existing databases apply only the next statement. SQLite implicitly appends the rowid (seq).
CREATE INDEX IF NOT EXISTS idx_chan_replay ON chan_msgs(chan, dir);
