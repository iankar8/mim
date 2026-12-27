import assert from 'node:assert/strict';
import test from 'node:test';

// The UI reads the URL once when types.ts loads.
globalThis.location = new URL('http://127.0.0.1/');
const { clock, dayLabel, createActivityLabels } = await import('../app-ui/src/types.ts');
delete globalThis.location;

function compare(labels, ms, locale = []) {
  const d = new Date(ms);
  assert.equal(labels.clock(ms), d.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' }));
  assert.equal(labels.dayLabel(ms), d.toDateString() === new Date().toDateString()
    ? 'Today' : d.toLocaleDateString(locale, { weekday: 'long', month: 'short', day: 'numeric' }));
}

test('standalone and activity labels preserve valid and malformed timestamps', () => {
  const render = createActivityLabels();
  for (const ms of [0, -1, Date.now(), '2025-01-01T00:00:03Z', null, 'bad', undefined, NaN, Infinity, 8.65e15]) {
    compare({ clock, dayLabel }, ms);
    compare(render, ms);
  }
});

test('activity labels still work when Intl is unavailable', t => {
  const saved = globalThis.Intl;
  t.after(() => { globalThis.Intl = saved; });
  globalThis.Intl = undefined;
  const render = createActivityLabels();
  for (const ms of [0, Date.now(), NaN]) compare(render, ms);
});

test('Today changes at local midnight', t => {
  const before = new Date(2025, 0, 15, 23, 59, 59).getTime();
  t.mock.timers.enable({ apis: ['Date'], now: before });
  const labels = createActivityLabels();
  assert.equal(labels.dayLabel(before), 'Today');
  t.mock.timers.tick(1000);
  compare(labels, before);
  assert.equal(createActivityLabels().dayLabel(before + 1000), 'Today');
});

test('a render picks up time zone changes and handles both daylight saving transitions', t => {
  const old = process.env.TZ;
  t.after(() => { if (old === undefined) delete process.env.TZ; else process.env.TZ = old; });
  for (const zone of ['America/New_York', 'Asia/Kolkata', 'Pacific/Chatham', 'UTC']) {
    process.env.TZ = zone;
    const render = createActivityLabels();
    for (const iso of ['2021-11-07T05:30Z', '2021-11-07T06:30Z', '2021-03-14T06:59Z', '2021-03-14T07:00Z']) {
      compare(render, Date.parse(iso));
    }
  }
});

test('formatters are lazy and follow the default locale on each render', t => {
  let locale;
  const Native = Intl.DateTimeFormat;
  const formatter = t.mock.method(Intl, 'DateTimeFormat', function (locales, options) {
    assert.deepEqual(locales, []);
    return new Native(locale, options);
  });
  const first = createActivityLabels();
  assert.equal(first.dayLabel(Date.now()), 'Today');
  assert.equal(formatter.mock.callCount(), 0);
  for (let i = 0; i < 150; ++i) first.clock(60000 * i);
  assert.equal(formatter.mock.callCount(), 1);
  for (let i = 0; i < 150; ++i) first.dayLabel(86400000 * i);
  assert.equal(formatter.mock.callCount(), 2);
  for (locale of ['ar-EG', 'ja-JP-u-ca-japanese']) compare(createActivityLabels(), 0, locale);
  assert.equal(formatter.mock.callCount(), 6);
});
