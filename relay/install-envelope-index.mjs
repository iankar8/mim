// Optional setup after creating the messages table. In a maintenance task
// with a D1 binding, call `await installEnvelopeIndex(env.DB)` once. Never
// invoke it in cleanup or automatic migrations. A size refusal leaves the
// current wipe working, including after an indexed table grows past the cap.
export function installEnvelopeIndex(db) {
  const index = "idx_messages_unwiped ON messages(acked) WHERE acked=1 AND envelope<>''";
  // Keep the checks, build and statistics in one D1 transaction. CREATE
  // without ANALYZE can change the alert copy plan on analyzed databases.
  return db.batch([
    db.prepare(`CREATE TABLE _mim_wipe_index_guard(
      compatible INTEGER NOT NULL CONSTRAINT wipe_index_conflict CHECK(compatible=1),
      bounded INTEGER NOT NULL CONSTRAINT wipe_index_exceeds_1024_rows_or_1MiB CHECK(bounded=1)
    )`),
    // Bound both the full table walk and any repeat ANALYZE. Check the row
    // limit first so a refused large table never needs a full size scan.
    db.prepare(`INSERT INTO _mim_wipe_index_guard
      SELECT NOT EXISTS(
        SELECT 1 FROM sqlite_master WHERE name='idx_messages_unwiped' COLLATE NOCASE
          AND (type<>'index' OR tbl_name<>'messages' OR sql IS NOT 'CREATE INDEX ${index.replaceAll("'", "''")}')
      ), CASE
        WHEN EXISTS(SELECT rowid FROM messages LIMIT 1 OFFSET 1024) THEN 0
        WHEN (SELECT sum(octet_length(envelope)) FROM messages)>1048576 THEN 0
        ELSE 1 END`),
    db.prepare('DROP TABLE _mim_wipe_index_guard'),
    db.prepare(`CREATE INDEX IF NOT EXISTS ${index}`),
    db.prepare('ANALYZE idx_messages_unwiped'),
  ]);
}
