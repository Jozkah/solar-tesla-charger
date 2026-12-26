// The car's share of a recovered gap, taken from TeslaMate. A fake TeslaMateApi
// (same date filter, paging and null-for-empty as the real one) sits behind
// global fetch; the DB is a throwaway. Coordinates are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'car-share-test-'));
const example = JSON.parse(fs.readFileSync(new URL('../config.json.example', import.meta.url), 'utf8'));
fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify({
  ...example, shelly: { ...example.shelly, devices: example.shelly.devices.map((d, i) => ({ ...d, ip: `192.0.2.${i + 1}` })) },
}));
// Read at import time by server/config.js. Every value a real .env could supply
// is pinned here, so the suite never sees the real TeslaMate or home location.
Object.assign(process.env, {
  CONFIG_PATH: path.join(tmpDir, 'config.json'), DB_PATH: path.join(tmpDir, 'test.db'),
  TESLAMATEAPI_BASE_URL: 'http://teslamate.test/api/', TESLAMATEAPI_CAR_ID: '7', TESLAMATEAPI_TOKEN: 'test-token',
  WEATHER_LAT: '10', WEATHER_LON: '20',
});
const { default: config } = await import('../server/config.js');
const db = await import('../server/db.js');
const backfill = await import('../server/backfill.js');
const { startOfDayMs } = await import('../server/rollup.js');
const { carBuckets, fillCarShare } = await import('../server/car-share.js');
test.after(() => {
  db.default.close(); // Windows can't delete an open file
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const MIN = 60_000, DAY = 86_400_000;
// Around noon three days ago, on a 10-minute mark: inside sample retention.
const T0 = Math.floor((startOfDayMs(Date.now() - 3 * DAY) + DAY / 2) / (10 * MIN)) * 10 * MIN;
const at = (min) => T0 + min * MIN;
const iso = (ts) => `${new Date(ts + 3_600_000).toISOString().slice(0, 19)}+01:00`; // as the API sends it
const detail = (ts, amps, phases = 1) => ({
  date: iso(ts),
  charger_details: { charger_actual_current: amps, charger_voltage: 240, charger_phases: phases, charger_pilot_current: 32, charger_power: Math.floor(amps * 0.24) },
});
const HOME = { latitude: 10.0005, longitude: 20.0005 }; // ~80 m off
const AWAY = { latitude: 10.05, longitude: 20 }; // ~5.5 km off
const charge = (id, start, end, place, details) => ({ charge_id: id, start_date: iso(start), end_date: iso(end), address: 'Somewhere', ...place, details });

// 10 A for ten minutes, then 20 A for ten, starting four minutes into a bucket.
const steps = [detail(at(4), 10, 0), detail(at(14), 20), detail(at(24), 0)];
const homeCharge = charge(1, at(4), at(24), HOME, steps);

function fakeTeslaMate(t, charges, { failDetail } = {}) {
  const ok = (body) => ({ ok: true, status: 200, json: async () => body });
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const u = new URL(url);
    if (u.host !== 'teslamate.test') throw new TypeError('fetch failed');
    assert.equal(opts.headers.Authorization, 'Bearer test-token');
    if (u.pathname === '/api/v1/cars/7/charges') {
      const q = (k) => u.searchParams.get(k);
      const show = Number(q('show') || 100), page = Number(q('page') || 1);
      const hits = charges
        .filter((c) => Date.parse(c.start_date) >= Date.parse(q('startDate')) && Date.parse(c.end_date) <= Date.parse(q('endDate')))
        .sort((a, b) => Date.parse(b.start_date) - Date.parse(a.start_date))
        .slice((page - 1) * show, page * show)
        .map(({ details, ...c }) => c);
      return ok({ data: { charges: hits.length ? hits : null } });
    }
    const id = Number(/^\/api\/v1\/cars\/7\/charges\/(\d+)$/.exec(u.pathname)?.[1]);
    const c = charges.find((x) => x.charge_id === id);
    // The API reports its own failures as 200 with an error body.
    if (!c || id === failDetail) return ok({ error: 'Unable to load charge details.' });
    const { details, ...rest } = c;
    return ok({ data: { charge: { ...rest, charge_details: details } } });
  });
}

function seed(minutes) {
  db.default.exec('DELETE FROM samples; DELETE FROM daily_stats;');
  for (const m of minutes) db.recordSample({ ts: at(m), gridPower: 5000, importW: 5000, mode: 'backfill', action: 'backfill' });
}
const car = (min) => {
  const { charging, charge_w, charge_amps, grid_power } = db.queries.samplesBetween.get(at(min), at(min) + 1);
  return [charging, charge_w, charge_amps, grid_power];
};
const NO_CAR = [0, 0, null, 5000];
const saveRollup = (ts) => db.default.prepare('INSERT INTO daily_stats (day_ts, car_wh) VALUES (?, 0)').run(startOfDayMs(ts));
const hasRollup = (ts) => !!db.queries.dayRollup.get(startOfDayMs(ts));

test('carBuckets weights by time, so partly charged buckets keep their Wh', () => {
  const b = carBuckets([steps]);
  // 10 A x 240 V x 10 min = 400 Wh, then 20 A x 240 V x 10 min = 800 Wh.
  assert.deepEqual([...b].map(([ts, v]) => [ts, Math.round(v.w), Math.round(v.amps)]), [
    [at(0), 1440, 6], // 6 min at 2400 W = 240 Wh
    [at(10), 3840, 16], // 4 min at 2400 W + 6 min at 4800 W = 640 Wh
    [at(20), 1920, 8], // 4 min at 4800 W = 320 Wh
  ]);
});

test('carBuckets counts every phase and does not bridge a hole in the log', () => {
  const b = carBuckets([[detail(at(0), 10, 3), detail(at(10), 10, 3), detail(at(50), 10, 3)]]);
  assert.deepEqual([...b].map(([ts, v]) => [ts, Math.round(v.w)]), [[at(0), 7200]]);
});

test('fillCarShare fills backfill rows from home charges only and resets their day', async (t) => {
  fakeTeslaMate(t, [homeCharge, charge(2, at(30), at(50), AWAY, [detail(at(30), 32), detail(at(50), 0)])]);
  seed([0, 10, 20, 30, 40]);
  db.recordSample({ ts: at(15), gridPower: 5000, chargeW: 7, chargeAmps: 1, charging: true, mode: 'auto' });
  saveRollup(at(0)); saveRollup(at(0) - DAY);

  // The charge began before the window: it still counts, the row before does not.
  const r = await fillCarShare({ from: at(10), to: at(50) });
  assert.deepEqual(r, { home: 1, away: 1, rows: 2, days: 1, wh: 960 });
  assert.deepEqual(car(0), NO_CAR);
  assert.deepEqual(car(10), [1, 3840, 16, 5000]);
  assert.deepEqual(car(15), [1, 7, 1, 5000]); // live row
  assert.deepEqual(car(20), [1, 1920, 8, 5000]);
  assert.deepEqual(car(30), NO_CAR); // charging elsewhere
  assert.equal(hasRollup(at(0)), false);
  assert.equal(hasRollup(at(0) - DAY), true);
});

test('fillCarShare --dry-run reports the same and writes nothing', async (t) => {
  fakeTeslaMate(t, [homeCharge]);
  seed([0, 10, 20]);
  saveRollup(at(0));
  assert.deepEqual(await fillCarShare({ from: at(0), to: at(30), dryRun: true }), { home: 1, away: 0, rows: 3, days: 1, wh: 1200 });
  for (const m of [0, 10, 20]) assert.deepEqual(car(m), NO_CAR);
  assert.equal(hasRollup(at(0)), true);
});

test('fillCarShare reads past the first page of charges', async (t) => {
  const later = Array.from({ length: 120 }, (_, i) => charge(100 + i, at(60 + i), at(60 + i) + 1000, HOME, []));
  fakeTeslaMate(t, [homeCharge, ...later]);
  seed([10]);
  await fillCarShare({ from: at(0), to: at(30) });
  assert.deepEqual(car(10), [1, 3840, 16, 5000]);
});

test('fillCarShare leaves days at the retention edge alone', async (t) => {
  const old = -70 * 24 * 60; // 70 days earlier; retention is 60
  fakeTeslaMate(t, [charge(3, at(old), at(old + 10), HOME, [detail(at(old), 10), detail(at(old + 10), 0)])]);
  seed([old]);
  saveRollup(at(old));
  assert.equal((await fillCarShare({ from: at(old), to: at(0) })).rows, 0);
  assert.deepEqual(car(old), NO_CAR);
  assert.equal(hasRollup(at(old)), true);
});

test('fillCarShare writes nothing when any TeslaMate call fails', async (t) => {
  fakeTeslaMate(t, [homeCharge, charge(4, at(30), at(40), HOME, [])], { failDetail: 4 });
  seed([0, 10, 20, 30]);
  await assert.rejects(fillCarShare({ from: at(0), to: at(40) }), /Unable to load charge details/);
  for (const m of [0, 10, 20, 30]) assert.deepEqual(car(m), NO_CAR);
});

test('fillCarShare refuses to guess when the home location is not set', async (t) => {
  fakeTeslaMate(t, [homeCharge]);
  seed([0, 10, 20]);
  const { lat } = config.weather;
  config.weather.lat = null;
  t.after(() => { config.weather.lat = lat; });
  await assert.rejects(fillCarShare({ from: at(0), to: at(30) }), /WEATHER_LAT/);
  assert.deepEqual(car(10), NO_CAR);
});

// The meter half of a recovery: em_data.csv with 100 Wh per 10 minutes.
async function recover(t, from, to) {
  const teslaMate = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (!/^http:\/\/192\.0\.2\.\d\/emeter\/\d\/em_data\.csv$/.test(url)) return teslaMate(url, opts);
    const rows = [];
    for (let ts = from; ts < to; ts += 10 * MIN) rows.push(`${new Date(ts).toISOString().slice(0, 16).replace('T', ' ')},100.00,0.00,229.0,231.0`);
    return { ok: true, text: async () => rows.join('\n') };
  });
  const logged = [];
  for (const m of ['log', 'warn']) t.mock.method(console, m, (s) => logged.push(s));
  backfill.schedule(from, to);
  for (let i = 0; i < 200 && !logged.some((s) => s.startsWith('[car]')); i++) await new Promise((r) => setTimeout(r, 10));
  return logged;
}

test('a recovered gap gets its car share', async (t) => {
  fakeTeslaMate(t, [homeCharge]);
  seed([]);
  await recover(t, at(0), at(40));
  assert.deepEqual([0, 10, 20, 30].map(car), [[1, 1440, 6, 600], [1, 3840, 16, 600], [1, 1920, 8, 600], [0, 0, null, 600]]);
});

test('a recovered gap keeps its meter rows when TeslaMate is down', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('fetch failed'); });
  seed([]);
  const logged = await recover(t, at(0), at(40));
  assert.deepEqual([0, 10, 20, 30].map(car), Array(4).fill([0, 0, null, 600]));
  const { last, pending } = backfill.getStatus();
  assert.deepEqual([last.rows, last.error, pending], [4, null, null]); // no meter retry
  assert.ok(logged.some((s) => /^\[car\].*fetch failed/.test(s)));
});
