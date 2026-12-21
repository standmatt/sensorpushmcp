/**
 * Import a SensorPush app CSV export into the samples table.
 *
 * The API is the source of truth wherever it has data, so only rows from before
 * a sensor's first API sample are imported (Matt's call, 2026-12-21): `before`
 * defaults to MIN(observed) of that sensor's `source = 'api'` samples. Rows are
 * tagged `source = 'csv'`, and existing samples are never overwritten, so
 * re-running an import adds nothing.
 */
import { disambiguate, detectColumns, parseCsvTime, splitCsvLine } from './csv';
import type { Measure } from './sensorpush';
import type { Store, SensorRow } from './store';

const BATCH = 5000;

export interface ImportOptions {
  sensor: SensorRow;
  timeZone: string;
  /** Import only rows before this instant. Default: the sensor's first API sample. */
  before?: number;
  dryRun?: boolean;
}

export interface ImportSummary {
  sensor: string;
  columns: Measure[];
  rows: number;
  unreadable: number;
  /** Rows at or after `before`: the API has that period. */
  skipped_api_period: number;
  imported: number;
  already_stored: number;
  before: string | null;
  first: string | null;
  last: string | null;
  dry_run: boolean;
}

export async function importCsv(
  store: Store,
  lines: AsyncIterable<string> | Iterable<string>,
  opts: ImportOptions,
): Promise<ImportSummary> {
  const before = opts.before ?? store.apiOldest(opts.sensor.id) ?? Infinity;
  let columns: ReturnType<typeof detectColumns> | null = null;
  let rows = 0;
  let unreadable = 0;
  let skipped = 0;
  let imported = 0;
  let already = 0;
  let prev: number | null = null;
  let first: number | null = null;
  let last: number | null = null;
  let batch: Array<{ observed: number; values: Partial<Record<Measure, number>> }> = [];

  const flush = () => {
    if (batch.length === 0) return;
    const added = opts.dryRun ? batch.length : store.importSamples(opts.sensor.id, batch);
    imported += added;
    already += batch.length - added;
    batch = [];
  };

  for await (const line of lines) {
    if (line.trim() === '') continue;
    const cells = splitCsvLine(line);
    if (!columns) {
      columns = detectColumns(cells);
      continue;
    }
    rows++;
    let t = parseCsvTime(cells[columns.time] ?? '', opts.timeZone);
    if (Number.isNaN(t)) {
      unreadable++;
      continue;
    }
    t = disambiguate(t, prev, opts.timeZone);
    prev = t;
    if (t >= before) {
      skipped++;
      continue;
    }
    const values: Partial<Record<Measure, number>> = {};
    let any = false;
    for (const [m, col] of Object.entries(columns.measures) as [
      Measure,
      { index: number; convert: (v: number) => number },
    ][]) {
      const raw = cells[col.index];
      if (raw === undefined || raw === '') continue;
      const v = Number(raw);
      if (!Number.isFinite(v)) continue;
      values[m] = col.convert(v);
      any = true;
    }
    if (!any) {
      unreadable++;
      continue;
    }
    first = first === null ? t : Math.min(first, t);
    last = last === null ? t : Math.max(last, t);
    batch.push({ observed: t, values });
    if (batch.length >= BATCH) flush();
  }
  flush();
  if (!columns) throw new Error('The file is empty.');

  return {
    sensor: opts.sensor.name,
    columns: Object.keys(columns.measures) as Measure[],
    rows,
    unreadable,
    skipped_api_period: skipped,
    imported,
    already_stored: opts.dryRun ? 0 : already,
    before: Number.isFinite(before) ? store.iso(before) : null,
    first: store.iso(first),
    last: store.iso(last),
    dry_run: opts.dryRun ?? false,
  };
}
