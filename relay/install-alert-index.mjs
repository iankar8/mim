// Optional setup after all readers order by created_at,rowid. In a maintenance
// task with a D1 binding, call `await installAlertIndex(env.DB)` once. Keep it
// out of automatic migrations and request handlers. A rejected batch leaves
// scans working. Never split the batch or retry a size refusal on every poll.
export function installAlertIndex(db) {
  const index = 'idx_delivery_alerts_pending ON delivery_alerts(to_home, handle) WHERE acked IS 0';
  return db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS delivery_alerts(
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
    )`),
    // D1 rolls back every statement on a failed CHECK. Do not reuse or
    // drop a pre-existing guard table. Count all rows, including acked ones.
    db.prepare(`CREATE TABLE _mim_alert_index_guard(
      compatible INTEGER NOT NULL CONSTRAINT alert_index_conflict CHECK(compatible=1),
      bounded INTEGER NOT NULL CONSTRAINT alert_index_exceeds_1024_rows_or_key_bytes CHECK(bounded=1)
    )`),
    db.prepare(`INSERT INTO _mim_alert_index_guard
      SELECT NOT EXISTS(
        SELECT 1 FROM sqlite_master WHERE name='idx_delivery_alerts_pull' COLLATE NOCASE
          OR (name='idx_delivery_alerts_pending' COLLATE NOCASE AND
              (type<>'index' OR tbl_name<>'delivery_alerts' OR
               replace(replace(sql,char(10),''),' ','') IS NOT replace('CREATE INDEX ${index}',' ','')))
      ), CASE
        WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='idx_delivery_alerts_pending') THEN 1
        WHEN EXISTS(SELECT rowid FROM delivery_alerts LIMIT 1 OFFSET 1024) THEN 0
        WHEN EXISTS(SELECT 1 FROM delivery_alerts WHERE acked IS 0 AND
          (handle IS NULL OR octet_length(handle)+coalesce(octet_length(to_home),0)>1024)) THEN 0
        ELSE 1 END`),
    db.prepare('DROP TABLE _mim_alert_index_guard'),
    // IS 0 matches both lookups in pullDeliveryAlerts. Legacy acked=0
    // readers retain their original tied-page order on the tested engines.
    db.prepare(`CREATE INDEX IF NOT EXISTS ${index}`),
  ]);
}
