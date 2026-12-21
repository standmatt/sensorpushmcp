/**
 * Parsing for SensorPush app CSV exports, e.g.
 *
 *   Timestamp,Temperature (°F),Relative Humidity (%)
 *   2021-12-26 08:21:08,71.5127,48.6265
 *
 * Timestamps have no zone: they're local wall-clock time (checked against the
 * API: the CSV's 2025-12-01 03:18:02 is the API's 08:18:02Z in New York).
 * Columns are found by name, so exports with dew point, VPD or pressure work
 * too; °C, hPa/mbar and kPa pressure are converted to the stored units
 * (°F, inHg).
 */
import type { Measure } from './sensorpush';
import { offsetMinutes, parseDateTime } from './time';

export interface CsvColumns {
  time: number;
  measures: Partial<Record<Measure, { index: number; convert: (v: number) => number }>>;
}

const cToF = (c: number) => (c * 9) / 5 + 32;
const same = (v: number) => v;

/** Split one CSV line, honouring double quotes. */
export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

/** Find the time and measure columns (and their units) from the header row. */
export function detectColumns(header: string[]): CsvColumns {
  const h = header.map((s) => s.replace(/^\uFEFF/, '').toLowerCase());
  const find = (test: (s: string) => boolean) => h.findIndex(test);
  const time = find((s) => /time|date|observed/.test(s));
  if (time < 0) throw new Error(`No timestamp column in header: ${header.join(', ')}`);

  const measures: CsvColumns['measures'] = {};
  const tempUnit = (s: string) => (/°c|\(c\)|celsius/.test(s) ? cToF : same);
  const temp = find((s) => /temp/.test(s) && !/dew|thermocouple|heat/.test(s));
  if (temp >= 0) measures.temperature = { index: temp, convert: tempUnit(h[temp]!) };
  const hum = find((s) => /humid|\brh\b/.test(s));
  if (hum >= 0) measures.humidity = { index: hum, convert: same };
  const dew = find((s) => /dew/.test(s));
  if (dew >= 0) measures.dewpoint = { index: dew, convert: tempUnit(h[dew]!) };
  const vpd = find((s) => /vpd|vapou?r pressure/.test(s));
  if (vpd >= 0)
    measures.vpd = { index: vpd, convert: /\(pa\)/.test(h[vpd]!) ? (v) => v / 1000 : same };
  const bar = find((s) => /barometric|pressure/.test(s) && !/vapou?r|vpd/.test(s));
  if (bar >= 0) {
    const s = h[bar]!;
    const convert = /hpa|mbar/.test(s)
      ? (v: number) => v * 0.02953
      : /kpa/.test(s)
        ? (v: number) => v * 0.2953
        : same;
    measures.barometric_pressure = { index: bar, convert };
  }
  if (Object.keys(measures).length === 0) {
    throw new Error(`No temperature/humidity columns in header: ${header.join(', ')}`);
  }
  return { time, measures };
}

const US_DATETIME = /^(\d{1,2})\/(\d{1,2})\/(\d{4})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]m)?$/i;

/**
 * Epoch ms of a CSV timestamp: ISO (with or without an offset; without = local
 * time in `timeZone`), "YYYY-MM-DD HH:MM:SS", or US "M/D/YYYY h:mm[:ss] [AM|PM]".
 * NaN if unreadable.
 */
export function parseCsvTime(raw: string, timeZone: string): number {
  const v = raw.trim();
  const us = US_DATETIME.exec(v);
  if (us) {
    const [, mo, d, y, hh, mi, ss, ampm] = us;
    let hour = Number(hh);
    if (ampm) hour = (hour % 12) + (ampm.toLowerCase() === 'pm' ? 12 : 0);
    const p = (n: number | string) => String(n).padStart(2, '0');
    return parseDateTime(`${y}-${p(mo!)}-${p(d!)}T${p(hour)}:${mi}:${p(ss ?? 0)}`, timeZone);
  }
  return parseDateTime(v.replace(' ', 'T'), timeZone);
}

/**
 * Local times in a fall-back hour happen twice; parsed naively the second pass
 * lands on the first. Rows are in time order, so when time steps back by up to
 * an hour across an offset change, the row belongs to the second pass.
 */
export function disambiguate(t: number, prev: number | null, timeZone: string): number {
  if (prev === null || t >= prev || prev - t > 3_600_000) return t;
  // parseDateTime resolves an ambiguous time to the first pass (e.g. EDT); the
  // second pass is the same wall time an hour later in UTC, past the offset change.
  const later = t + 3_600_000;
  return offsetMinutes(later, timeZone) !== offsetMinutes(t, timeZone) ? later : t;
}
