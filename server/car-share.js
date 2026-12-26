// The car's share of a recovered gap. The Shelly log has no car channel and the
// Wall Connector keeps no history, so backfill.js writes its rows with
// charge_w = 0. TeslaMate logged the charge itself: this averages its current x
// voltage into the same 10-minute buckets and fills those rows in. Backfill
// only; live car power stays on the Wall Connector.
import config from './config.js';
import * as db from './db.js';
import { DEFAULT_INTERVAL_MS as BUCKET_MS } from './backfill-pure.js';
import { startOfDayMs } from './rollup.js';
import { tmaUrl, tmaHeaders } from './drives.js';

const DAY_MS = 86_400_000;
const HOME_RADIUS_M = 200;
const MAX_HOLD_MS = 30 * 60_000; // a longer hole is no data, as in computeDayRollup
const TIMEOUT_MS = 15_000; // per request
const PAGE_SIZE = 100;
const MAX_PAGES = 20;

// charges: one charge_details array per charge. Returns Map(bucket start ->
// { w, amps }) averaged over the whole bucket. Weighted by time, not by row, so
// a bucket the car charged in for only four minutes keeps the right Wh.
export function carBuckets(charges) {
  const buckets = new Map();
  for (const rows of charges) {
    for (let i = 0; i + 1 < rows.length; i++) {
      const c = rows[i].charger_details;
      const start = Date.parse(rows[i].date), end = Date.parse(rows[i + 1].date);
      if (!(end - start <= MAX_HOLD_MS)) continue;
      // charger_power is whole kW, too coarse. Phases arrive as 0 when unknown.
      const watts = c.charger_actual_current * c.charger_voltage * (c.charger_phases || 1);
      for (let t = start; t < end;) {
        const ts = Math.floor(t / BUCKET_MS) * BUCKET_MS;
        const until = Math.min(end, ts + BUCKET_MS);
        const share = (until - t) / BUCKET_MS;
        const b = buckets.get(ts) || { w: 0, amps: 0 };
        b.w += watts * share;
        b.amps += c.charger_actual_current * share;
        buckets.set(ts, b);
        t = until;
      }
    }
  }
  return buckets;
}

function isHome(charge) {
  const { lat, lon } = config.weather;
  const rad = Math.PI / 180;
  const dy = (charge.latitude - lat) * rad;
  const dx = (charge.longitude - lon) * rad * Math.cos(lat * rad);
  return Math.hypot(dx, dy) * 6_371_000 <= HOME_RADIUS_M;
}

async function getData(suffix) {
  const res = await fetch(tmaUrl(suffix), { headers: tmaHeaders(), signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`TeslaMateApi HTTP ${res.status}`);
  const { data, error } = await res.json();
  if (!data) throw new Error(`TeslaMateApi: ${error || 'no data'}`); // its own failures come as 200
  return data;
}

// Finished charges overlapping [from, to). The API only returns charges that lie
// entirely inside its date range, so ask for two days more on either side.
async function chargesBetween(from, to) {
  const date = (ms) => encodeURIComponent(`${new Date(ms).toISOString().slice(0, 19)}Z`);
  const range = `startDate=${date(from - 2 * DAY_MS)}&endDate=${date(to + 2 * DAY_MS)}`;
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const charges = (await getData(`/charges?${range}&show=${PAGE_SIZE}&page=${page}`)).charges || [];
    all.push(...charges);
    if (charges.length < PAGE_SIZE) break;
  }
  return all.filter((c) => Date.parse(c.start_date) < to && Date.parse(c.end_date) > from);
}

// Fills charging / charge_w / charge_amps of the backfill rows in [from, to) and
// drops the rollups of the days it changed. Everything is fetched before the
// first write, so an error leaves the rows as they were. Safe to repeat.
export async function fillCarShare({ from, to, dryRun = false }) {
  if (config.weather.lat == null || config.weather.lon == null) {
    throw new Error('home location not set (WEATHER_LAT / WEATHER_LON), cannot tell home charges from others');
  }
  // As in controller.js: a day at the retention edge could not be rolled up again.
  from = Math.max(from, Date.now() - ((config.db.sampleRetentionDays || 60) - 2) * DAY_MS);
  const charges = await chargesBetween(from, to);
  const home = charges.filter(isHome);
  const details = [];
  for (const c of home) details.push((await getData(`/charges/${c.charge_id}`)).charge.charge_details || []);

  const buckets = carBuckets(details);
  const rows = db.queries.backfillBetween.all(from, to)
    .map(({ ts }) => ({ ts, ...buckets.get(Math.floor(ts / BUCKET_MS) * BUCKET_MS) }))
    .filter((r) => r.w >= 1);
  const days = new Set(rows.map((r) => startOfDayMs(r.ts)));
  if (!dryRun && rows.length) db.fillCar(rows, days);
  return {
    home: home.length, away: charges.length - home.length, rows: rows.length, days: days.size,
    wh: Math.round(rows.reduce((sum, r) => sum + r.w, 0) * BUCKET_MS / 3_600_000),
  };
}
