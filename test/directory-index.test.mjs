// MIM_BENCH=1 node --test test/directory-index.test.mjs adds CPU and storage measurements.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const read = file => readFileSync(new URL('../relay/' + file, import.meta.url), 'utf8');
const schema = read('schema.sql');
const worker = read('worker.js');
const names = ['idx_accounts_token', 'idx_homes_token', 'idx_homes_handle'];
const migrate = names.map(name => schema.match(new RegExp('CREATE INDEX IF NOT EXISTS ' + name + ' [^;]+;'))[0]);
const rollback = names.map(name => 'DROP INDEX ' + name + ';').join('\n');
const queries = [...worker.matchAll(/\.prepare\('([^'\n]+)'\)/g)].map(m => m[1]);
const select = start => queries.find(q => q.startsWith(start));
const account = select('SELECT handle FROM accounts WHERE token_hash');
const home = select('SELECT * FROM homes WHERE token_hash');
const directory = select('SELECT home_id,cert,COALESCE(last_seen,created_at) ls FROM homes');
const sweep = select('SELECT home_id,handle,cert,COALESCE(last_seen,created_at) ls FROM homes');
const listed = select('SELECT home_id FROM homes WHERE handle=');

function seed(db, n) {
  const seq = 'WITH RECURSIVE s(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM s WHERE i<?) ';
  db.prepare(seq + "INSERT INTO accounts SELECT 'u'||i,printf('%064x',i),'id',1 FROM s").run(n);
  db.prepare(seq + "INSERT INTO homes SELECT 'h'||i,'u'||((i+1)/2),'{}',printf('%064x',i),0,1,1 FROM s").run(n * 2);
  db.exec(`
    INSERT INTO accounts VALUES('owner','acct','key',1);
    INSERT INTO homes VALUES
      ('z','owner','{}','live',0,1,1),('b','other','{}',NULL,0,1,1),
      ('old','owner','{}','revoked',1,1,1),('a','owner','{}','second',0,1,1),
      ('new','owner',NULL,NULL,0,1,1);
  `);
}

test('directory lookups preserve eligibility, order, revocation and global sweep results', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(schema);
  seed(db, 100);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const ids = sql => all(sql, 'owner').map(h => h.home_id);
  const check = () => {
    assert.equal(db.prepare(account).get('acct').handle, 'owner');
    assert.equal(db.prepare(home).get('live').home_id, 'z');
    for (const key of ['acct', 'revoked', 'absent', null]) assert.equal(db.prepare(home).get(key), undefined);
    assert.deepEqual(ids(directory), ['z', 'a']);
    assert.deepEqual(ids(listed), ['z', 'a', 'new']);
  };
  check(); // fresh database
  db.exec(rollback);
  check();
  const before = all(sweep);
  const installed = () => all("SELECT name FROM sqlite_schema WHERE type='index' ORDER BY name");
  for (const ddl of [migrate, [...migrate].reverse()]) {
    // An existing installation may stop between statements. An aborted build
    // must leave the previously installed indexes intact and be safe to retry.
    for (const sql of ddl) {
      const prior = installed();
      db.exec('BEGIN');
      db.exec(sql);
      db.exec('ROLLBACK');
      assert.deepEqual(installed(), prior);
      check();
      db.exec(sql);
      db.exec(sql);
      check();
      assert.deepEqual(all(sweep), before);
    }
    for (const stats of ['none', 'targeted', 'all']) {
      if (stats === 'targeted') for (const name of names) db.exec('ANALYZE ' + name);
      if (stats === 'all') db.exec('ANALYZE');
      check();
      assert.deepEqual(all(sweep), before);
      for (const [sql, name] of [[account, names[0]], [home, names[1]], [directory, names[2]], [listed, names[2]]]) {
        const plan = all('EXPLAIN QUERY PLAN ' + sql, 'owner').map(r => r.detail).join(' ');
        assert.ok(plan.includes('SEARCH') && plan.includes(name), plan);
      }
    }
    db.exec('BEGIN');
    db.exec("UPDATE homes SET revoked=1 WHERE home_id='z'");
    assert.equal(db.prepare(home).get('live'), undefined);
    assert.deepEqual(ids(directory), ['a']);
    db.exec("UPDATE homes SET token_hash='paired', cert='{}' WHERE home_id='new'");
    assert.equal(db.prepare(home).get('paired').home_id, 'new');
    assert.deepEqual(ids(directory), ['a', 'new']);
    db.exec('ROLLBACK');
    assert.equal(db.prepare(home).get('paired'), undefined);
    check();
    db.exec(rollback);
    check();
  }
});

if (process.env.MIM_BENCH === '1') {
  for (const count of [100, 50000]) test('local SQLite, ' + count + ' background accounts', t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec(schema);
    db.exec(rollback);
    seed(db, count);
    const write = db.prepare("INSERT INTO homes VALUES('x'||?,'owner','{}',printf('%064x',?),0,1,1)");
    for (const indexed of [false, true]) {
      if (indexed) db.exec(migrate.join('\n'));
      db.exec('ANALYZE');
      const bytes = db.prepare('SELECT page_size*page_count AS n FROM pragma_page_size,pragma_page_count').get().n;
      const cpu = (fn, reps = 1) => {
        fn();
        const samples = Array.from({ length: 11 }, () => {
          const start = process.cpuUsage();
          for (let i = 0; i < reps; i++) fn();
          const {user, system} = process.cpuUsage(start);
          return (user + system) / reps;
        });
        return samples.sort((a, b) => a - b)[5];
      };
      const lookup = (sql, key) => {
        const stmt = db.prepare(sql);
        // Match the Worker's .first() for point lookups and .all() for listing homes.
        const run = sql === directory ? () => stmt.all(key) : () => stmt.get(key);
        return cpu(run, indexed || count === 100 ? 100 : 1);
      };
      const insert1000 = cpu(() => {
        db.exec('BEGIN');
        for (let i = 0; i < 1000; i++) write.run(i, count * 2 + i + 1);
        db.exec('ROLLBACK');
      });
      t.diagnostic(JSON.stringify({count, indexed, bytes, medianCpuUs: {
        home: lookup(home, 'live'), account: lookup(account, 'acct'),
        fallback: lookup(home, 'acct'), directory: lookup(directory, 'owner'), insert1000
      }}));
    }
  });
}
