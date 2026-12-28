"""Run python3 -B test/scheduled-retention.py from the checkout. Uses only in-memory SQLite."""
from pathlib import Path
import sqlite3

relay = Path(__file__).resolve().parents[1] / 'relay'
schema = (relay / 'schema.sql').read_text()
worker = (relay / 'worker.js').read_text()
db = sqlite3.connect(':memory:', cached_statements=0)
db.executescript(schema)
now = 1800000000


def plan(query, args):
    assert query in worker
    return [r[-1] for r in db.execute('EXPLAIN QUERY PLAN ' + query, args)]


def check(table, seconds, put, reads):
    index = 'idx_' + table + '_retention'
    ddl = next(line for line in schema.splitlines() if 'INDEX IF NOT EXISTS ' + index + ' ' in line)
    delete = 'DELETE FROM ' + table + ' WHERE at<=?'
    assert f"{delete}').bind(t-{seconds})" in worker
    limit = now - seconds
    assert index in ' '.join(plan(delete, (limit,)))
    db.execute('DROP INDEX ' + index)
    stamps = [limit - 1, limit, limit, limit + 1] + [now - i // 2 for i in range(96)]
    if table == 'wake_log':
        stamps.append(None)
    db.executemany(put, ((i, stamp) for i, stamp in enumerate(stamps)))
    if table == 'wake_log':
        # The capped agent has 60 successes. Its notice exactly one day ago no longer counts.
        since = now - 86400
        recent = [('sample', 'grok', '200', since + i + 1) for i in range(60)]
        recent += [('sample', 'grok', 'over_budget', since), ('sample', 'bot', 'over_budget', since + 1)]
        for owner, agent in [('sample', 'other'), ('other', 'grok')]:
            recent.extend((owner, agent, 'over_budget', now - i) for i in range(512))
        db.executemany('INSERT INTO wake_log(handle,agent,status,at) VALUES(?,?,?,?)', recent)
        stamps.extend(row[-1] for row in recent)
        told = "SELECT 1 FROM wake_log WHERE handle=? AND agent=? AND status='over_budget' AND at>?"
        assert f'prepare("{told}").bind(handle,agent,t-86400).first()' in worker
        for agent, expected in [('grok', None), ('bot', (1,))]:
            args = ('sample', agent, since)
            assert db.execute(told, args).fetchone() == expected
            reads.append((told, args))

    def foreground():
        return [(plan(q, args), db.execute(q, args).fetchall()) for q, args in reads]

    def cleanup():
        db.execute('SAVEPOINT expiry')
        assert db.execute(delete, (limit,)).rowcount == 3
        assert db.execute(delete, (limit,)).rowcount == 0
        kept = db.execute('SELECT at FROM ' + table + ' ORDER BY rowid').fetchall()
        assert kept == [(stamp,) for stamp in stamps[3:]]
        db.execute('ROLLBACK TO expiry')
        db.execute('RELEASE expiry')

    original = foreground()
    cleanup()
    db.execute(ddl)
    db.execute(ddl)
    assert index in ' '.join(plan(delete, (limit,)))
    assert foreground() == original
    cleanup()
    db.execute('DROP INDEX ' + index)
    assert foreground() == original
    cleanup()


check('rate', 172800, "INSERT INTO rate VALUES('sample', CASE WHEN ?%2 THEN 'send' ELSE 'blob' END, ?)", [
    ('SELECT count(*) n FROM rate WHERE handle=? AND kind=? AND at>?', ('sample', 'send', now - 60)),
])
check('wake_log', 604800, "INSERT INTO wake_log(handle,agent,reason,status,at) VALUES('sample','bot',?,'200',?)", [
    ("SELECT MAX(at) a FROM wake_log WHERE handle=? AND agent=? AND status LIKE '2%'", ('sample', 'bot')),
    ("SELECT COUNT(*) n FROM wake_log WHERE handle=? AND agent=? AND status LIKE '2%' AND at>?", ('sample', 'bot', now - 60)),
    ('SELECT reason,status,at FROM wake_log WHERE handle=? AND agent=? ORDER BY at DESC LIMIT 5', ('sample', 'bot')),
    ('SELECT reason,at FROM wake_log WHERE handle=? ORDER BY at', ('sample',)),
])
db.close()
print('Scheduled rate and wake retention passed')
