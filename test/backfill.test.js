// Unit tests for the pure half of server/backfill.js: parsing the Shelly EM
// em_data.csv log and turning 10-minute Wh buckets into sample rows. The last
// tests boot the real controller to cover recovery across a restart.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEmData, bucketInterval, bucketsToSamples, gapToRecover, fetchEmData, BUSY_BODY } from '../server/backfill-pure.js';

const T0 = Date.UTC(2026, 8, 3, 12, 0); // 2026-09-03 12:00 UTC
const csv = `Date/time UTC,Active energy Wh (1),Returned energy Wh (1),Min V,Max V
2026-09-03 12:00,100.00,0.00,226.0,232.0
2026-09-03 12:10,0.00,300.00,228.0,234.0

garbage line
2026-09-03 12:20,50.00,25.00,230.0,230.0
2026-09-03 12:3`; // cut mid-transfer

test('parseEmData skips header, blanks, junk and a truncated last line', () => {
  const rows = parseEmData(csv);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], { ts: T0, wh: 100, returnedWh: 0, minV: 226, maxV: 232 });
  assert.equal(rows[1].ts, T0 + 600_000);
});

test('parseEmData sorts by time and tolerates CRLF', () => {
  const rows = parseEmData('2026-09-03 12:10,1,0\r\n2026-09-03 12:00,2,0\r\n');
  assert.deepEqual(rows.map((r) => r.ts), [T0, T0 + 600_000]);
  assert.equal(rows[0].minV, null);
});

test('bucketInterval is the median spacing, 10 min when unknown', () => {
  assert.equal(bucketInterval([]), 600_000);
  assert.equal(bucketInterval([{ ts: 0 }, { ts: 60_000 }, { ts: 120_000 }, { ts: 900_000 }]), 60_000);
});

test('bucketsToSamples: sign convention, export/import split, voltage mean, window clipping', () => {
  const grid = parseEmData(csv);
  const solar = [
    { ts: T0, wh: 0, returnedWh: 500, minV: 230, maxV: 230 },
    { ts: T0 + 600_000, wh: 0, returnedWh: 0, minV: 230, maxV: 230 },
    { ts: T0 + 1_200_000, wh: 0, returnedWh: 100, minV: 230, maxV: 230 },
  ];
  const out = bucketsToSamples({ channels: { grid, solarPanels2: solar }, from: T0, to: T0 + 1_200_000 });
  assert.equal(out.length, 2); // 12:20 bucket starts at `to`, excluded
  // 100 Wh over 10 min = 600 W import
  assert.equal(out[0].gridPower, 600);
  assert.equal(out[0].importW, 600);
  assert.equal(out[0].exportW, 0);
  assert.equal(out[0].solarPanels2, -3000); // 500 Wh returned in 10 min, negative = generation
  assert.equal(out[0].voltage, 229.5); // mean of (226+232)/2 and (230+230)/2
  // 300 Wh returned = 1800 W export
  assert.equal(out[1].gridPower, -1800);
  assert.equal(out[1].exportW, 1800);
  assert.equal(out[1].importW, 0);
  for (const s of out) {
    assert.equal(s.mode, 'backfill');
    assert.equal(s.action, 'backfill');
    assert.equal(s.chargeW, 0);
    assert.equal(s.charging, false);
    assert.equal(s.floor1W, null);
  }
});

// The real log is per minute for about the last two days and per 10 minutes
// before that, so one window can hold both.
test('bucketsToSamples: mixed 1-min and 10-min rows keep total Wh', () => {
  const min = (n) => T0 + n * 60_000;
  const grid = [
    { ts: min(0), wh: 100, returnedWh: 0, minV: 230, maxV: 230 },
    { ts: min(10), wh: 0, returnedWh: 300, minV: 230, maxV: 230 },
  ];
  // 12:20 bucket: all ten minutes. 12:30 bucket: only five of them were logged.
  for (let i = 20; i < 35; i++) grid.push({ ts: min(i), wh: 10, returnedWh: 0, minV: i === 23 ? 220 : 229, maxV: i === 27 ? 236 : 231 });
  for (const i of [2, 7]) Object.assign(grid[i], { minV: null, maxV: null }); // 12:20 and 12:25 carry no voltage
  // Same window, 10-min rows only, and nothing at all for 12:30.
  const floor1 = [0, 10, 20].map((n) => ({ ts: min(n), wh: 50, returnedWh: 0, minV: null, maxV: null }));

  const out = bucketsToSamples({ channels: { grid, floor1 }, from: T0, to: min(40) });
  assert.deepEqual(out.map((s) => s.ts), [min(0), min(10), min(20), min(30)]);
  assert.deepEqual(out.map((s) => s.gridPower), [600, -1800, 600, 300]);
  assert.deepEqual(out.map((s) => s.floor1W), [300, 300, 300, null]);
  assert.deepEqual(out.map((s) => s.solarPanels2), [null, null, null, null]);
  assert.deepEqual(out.map((s) => s.voltage), [230, 230, 228, 230]); // 12:20: (min 220 + max 236) / 2
  // 100 - 300 + 100 + 50 Wh in the log; each sample stands for 10 minutes.
  assert.equal(out.reduce((sum, s) => sum + s.gridPower / 6, 0), -50);
});

test('bucketsToSamples: 1-min rows only yield whole buckets that start inside the window', () => {
  const grid = Array.from({ length: 20 }, (_, i) => ({ ts: T0 + i * 60_000, wh: 10, returnedWh: 0, minV: 230, maxV: 230 }));
  const out = bucketsToSamples({ channels: { grid }, from: T0 + 3 * 60_000, to: T0 + 15 * 60_000 });
  assert.deepEqual(out.map((s) => [s.ts, s.gridPower]), [[T0 + 600_000, 600]]);
});

test('bucketsToSamples with no channel data yields nothing', () => {
  assert.deepEqual(bucketsToSamples({ channels: {}, from: 0, to: 1 }), []);
});

test('gapToRecover: long gaps only, never without a start, capped look-back', () => {
  const MIN = 60_000, DAY = 86_400_000;
  const limits = { minGapMs: 10 * MIN, maxAgeMs: 58 * DAY };
  assert.deepEqual(gapToRecover(T0 - 10 * MIN, T0, limits), { from: T0 - 10 * MIN, to: T0 });
  assert.equal(gapToRecover(T0 - 10 * MIN + 1, T0, limits), null);
  assert.equal(gapToRecover(0, T0, limits), null); // empty DB
  assert.equal(gapToRecover(T0 + DAY, T0, limits), null); // clock was set back
  assert.deepEqual(gapToRecover(T0 - 90 * DAY, T0, limits), { from: T0 - 58 * DAY, to: T0 });
});

test('fetchEmData treats the busy body as an error and non-2xx as an error', async () => {
  const mk = (ok, status, body) => async () => ({ ok, status, text: async () => body });
  await assert.rejects(() => fetchEmData('1.2.3.4', 0, { fetchImpl: mk(true, 200, BUSY_BODY) }), /busy/);
  await assert.rejects(() => fetchEmData('1.2.3.4', 0, { fetchImpl: mk(false, 500, '') }), /HTTP 500/);
  assert.equal(await fetchEmData('1.2.3.4', 1, { fetchImpl: mk(true, 200, 'Date/time UTC,a,b\n') }), 'Date/time UTC,a,b\n');
});

// --- Recovery across a restart ----------------------------------------------
// Boots the real controller (a new module instance per boot, like a new
// process) over a throwaway DB, on a fake clock. No real device is reachable:
// fetch is faked, the meter IPs are TEST-NET and every other device is off.

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'backfill-test-'));
const example = JSON.parse(fs.readFileSync(new URL('../config.json.example', import.meta.url), 'utf8'));
const off = { enabled: false };
fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify({
  ...example, wallconnector: off, solax: off, weather: off, cameras: off, kasa: off, notify: off,
  shelly: { ...example.shelly, devices: example.shelly.devices.map((d, i) => ({ ...d, ip: `192.0.2.${i + 1}` })) },
}));
// Read at import time by server/config.js, so set before the dynamic imports.
process.env.CONFIG_PATH = path.join(tmpDir, 'config.json');
process.env.DB_PATH = path.join(tmpDir, 'test.db');
process.env.DRY_RUN = '1';
const db = await import('../server/db.js');
const backfill = await import('../server/backfill.js');
test.after(() => {
  db.default.close(); // Windows can't delete an open file
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const LAST = Date.UTC(2026, 11, 20, 9, 0); // last row before the outage
const BOOT = Date.UTC(2026, 11, 23, 12, 0); // restarted while the meters were still away
let boots = 0;

async function bootController(t, { lastSampleTs, downMs }) {
  db.deleteSamplesBetween(0, Number.MAX_SAFE_INTEGER);
  if (lastSampleTs) db.recordSample({ ts: lastSampleTs, gridPower: 111, mode: 'auto' });

  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: BOOT });
  const backAt = BOOT + downMs;
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (Date.now() < backAt || !/^http:\/\/192\.0\.2\.\d\//.test(url)) throw new TypeError('fetch failed');
    if (url.endsWith('/status')) {
      const em = { power: 500, voltage: 230, pf: 1, total: Date.now(), total_returned: 0, is_valid: true };
      return { ok: true, json: async () => ({ emeters: [em, em] }) };
    }
    if (url.endsWith('/em_data.csv')) {
      let csv = 'Date/time UTC,Active energy Wh (1),Returned energy Wh (1),Min V,Max V\n';
      for (let ts = LAST - 3_600_000; ts < Date.now(); ts += 600_000) {
        csv += `${new Date(ts).toISOString().slice(0, 16).replace('T', ' ')},100.00,0.00,229.0,231.0\n`;
      }
      return { ok: true, text: async () => csv };
    }
    throw new Error(`unexpected request: ${url}`);
  });

  const controller = await import(`../server/controller.js?boot=${++boots}`);
  controller.start();
  t.after(controller.stop);
  // 60 s: past the outage, short of the 90 s startup repair.
  for (let ms = 0; ms < 60_000; ms += 500) {
    t.mock.timers.tick(500);
    await new Promise(setImmediate);
  }
  return { status: backfill.getStatus(), backAt };
}

test('empty DB: the first fresh reading schedules nothing', async (t) => {
  const { status } = await bootController(t, { lastSampleTs: null, downMs: 0 });
  assert.ok(db.queries.firstSampleTs.get().ts >= BOOT); // the controller is up and recording
  assert.deepEqual(status, { running: false, last: null, pending: null });
});

test('restart mid-outage recovers everything since the last sample in the DB', async (t) => {
  const { status, backAt } = await bootController(t, { lastSampleTs: LAST, downMs: 30_000 });
  assert.ok(status.last, 'a recovery ran');
  assert.equal(status.last.error, null);
  assert.equal(status.last.from, LAST);
  assert.ok(status.last.to >= backAt && status.last.to <= backAt + 15_000, 'up to the first control cycle with meters');
  const rows = db.queries.samplesBetween.all(LAST, BOOT);
  assert.equal(rows.length, 75 * 6); // 75 h of 10-minute rows
  assert.equal(rows[0].grid_power, 111); // the live row is kept
  assert.ok(rows.slice(1).every((r) => r.mode === 'backfill' && r.grid_power === 600));
});
