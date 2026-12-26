#!/usr/bin/env node
// CLI: fill the car's share from TeslaMate into rows a meter backfill already
// wrote (mode = 'backfill'), then reset those days' rollups. Live rows are never
// touched and it is safe to repeat, e.g. once a charge that was still running
// when the meters came back has finished.
//   node server/fill-car-share.js --from 2026-12-20T12:00Z --to 2026-12-26T22:00Z --dry-run
//   node server/fill-car-share.js --from 2026-12-20T12:00Z --to 2026-12-26T22:00Z
// Try it against a copy first (DB_PATH=...).
import { fillCarShare } from './car-share.js';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const date = (flag) => (args.includes(flag) ? Date.parse(args[args.indexOf(flag) + 1]) : NaN);
const from = date('--from'), to = date('--to');
if (!(to > from)) { console.error('usage: fill-car-share.js --from <ISO date> --to <ISO date> [--dry-run]'); process.exit(2); }

try {
  const r = await fillCarShare({ from, to, dryRun });
  console.log(`[car] ${r.home} home charges in the window, ${r.away} elsewhere skipped`);
  console.log(`[car] ${dryRun ? 'would fill' : 'filled'} ${r.rows} backfill rows with ${(r.wh / 1000).toFixed(1)} kWh and reset ${r.days} day rollups`);
} catch (e) {
  console.error(`[car] failed, nothing written: ${e.cause?.message || e.message || e}`);
  process.exit(1);
}
