-- Run both statements in one D1 migration or one DB.batch() during low traffic.
-- Building the index scans all messages once and can hold up other writes.
-- On previously analyzed databases, CREATE alone can slow the alert copy lookup.
-- Rerun this whole migration to repair a partial install without rebuilding the index.
-- To roll back, drop idx_messages_unwiped. The wipe still works without it.
CREATE INDEX IF NOT EXISTS idx_messages_unwiped ON messages(acked) WHERE acked=1 AND envelope<>'';
ANALYZE idx_messages_unwiped;
