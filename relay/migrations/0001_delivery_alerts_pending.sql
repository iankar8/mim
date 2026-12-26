-- Apply separately during low traffic, after all readers order by created_at,rowid.
-- This table is normally created lazily. Allow migration before the first poll too.
CREATE TABLE IF NOT EXISTS delivery_alerts(
  id TEXT PRIMARY KEY,
  handle TEXT NOT NULL,
  to_home TEXT,
  kind TEXT NOT NULL,
  msg_id TEXT,
  task_id TEXT,
  to_agent TEXT,
  age_s INTEGER,
  created_at INTEGER NOT NULL,
  acked INTEGER NOT NULL DEFAULT 0,
  message TEXT
);

-- Keep IS 0 in sync with both branches of pullDeliveryAlerts. On the tested SQLite
-- versions this also leaves legacy acked=0 readers on their original table scan.
-- Roll back by dropping idx_delivery_alerts_pending BEFORE restoring legacy readers.
CREATE INDEX IF NOT EXISTS idx_delivery_alerts_pending
  ON delivery_alerts(to_home, handle) WHERE acked IS 0;
