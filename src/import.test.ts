import { detectColumns, disambiguate, parseCsvTime, splitCsvLine } from './csv';
import { importCsv } from './import';
import { setup } from './testing';

const NY = 'America/New_York';

/** The SensorPush app's real export format. */
const EXPORT = [
  'Timestamp,Temperature (°F),Relative Humidity (%)',
  '2025-11-30 23:58:02,63.10,48.80',
  '2025-11-30 23:59:02,63.20,48.70',
  '2025-12-01 03:17:02,63.1343,48.8096',
  '2025-12-01 03:18:02,63.1149,48.8401', // = the API's first sample, 08:18:02Z
  '2025-12-01 03:19:02,63.1149,48.9011',
];

async function withApiSample() {
  const h = setup();
  await h.app.sync!.runOnce(); // sensors, no samples
  h.app.store.insertSamples({
    'A.1': [{ observed: '2025-12-01T08:18:02.000Z', temperature: 63.1149, humidity: 48.8401 }],
  });
  return h;
}

describe('CSV parsing', () => {
  it('splits quoted fields', () => {
    expect(splitCsvLine('a,"b, c","d ""q"""')).toEqual(['a', 'b, c', 'd "q"']);
  });

  it('finds columns and converts units', () => {
    const c = detectColumns([
      'Timestamp',
      'Temperature (°C)',
      'Relative Humidity (%)',
      'Dew Point (°C)',
      'Barometric Pressure (hPa)',
    ]);
    expect(c.time).toBe(0);
    expect(c.measures.temperature!.convert(100)).toBe(212);
    expect(c.measures.dewpoint!.convert(0)).toBe(32);
    expect(c.measures.humidity!.index).toBe(2);
    expect(c.measures.barometric_pressure!.convert(1013.25)).toBeCloseTo(29.92, 2);
    expect(detectColumns(['Timestamp', 'Temperature (°F)']).measures.temperature!.convert(70)).toBe(
      70,
    );
    expect(() => detectColumns(['Temperature'])).toThrow(/timestamp/);
    expect(() => detectColumns(['Timestamp', 'Battery'])).toThrow(/temperature/);
  });

  it('reads local timestamps in the export and US formats', () => {
    expect(parseCsvTime('2025-12-01 03:18:02', NY)).toBe(Date.parse('2025-12-01T08:18:02Z'));
    expect(parseCsvTime('7/4/2024 1:05 PM', NY)).toBe(Date.parse('2024-07-04T17:05:00Z'));
    expect(parseCsvTime('2024-07-04T13:05:00Z', NY)).toBe(Date.parse('2024-07-04T13:05:00Z'));
    expect(parseCsvTime('nope', NY)).toBeNaN();
  });

  it('puts the second pass of a fall-back hour an hour later', () => {
    const rows = ['00:59:00', '01:30:00', '01:59:00', '01:00:00', '01:30:00', '02:00:00'];
    let prev: number | null = null;
    const out = rows.map((r) => {
      prev = disambiguate(parseCsvTime(`2025-11-02 ${r}`, NY), prev, NY);
      return new Date(prev).toISOString().slice(11, 16);
    });
    expect(out).toEqual(['04:59', '05:30', '05:59', '06:00', '06:30', '07:00']);
    // An ordinary step back (not at a DST change) is left alone.
    const t = parseCsvTime('2025-06-01 10:00:00', NY);
    expect(disambiguate(t, t + 60_000, NY)).toBe(t);
  });
});

describe('CSV import', () => {
  it('imports only what predates the API, tagged csv, and never overwrites', async () => {
    const h = await withApiSample();
    const freezer = h.app.store.resolveSensors(['freezer'])[0]!;
    const s = await importCsv(h.app.store, EXPORT, { sensor: freezer, timeZone: NY });
    expect(s).toMatchObject({
      rows: 5,
      imported: 3,
      skipped_api_period: 2,
      unreadable: 0,
      before: '2025-12-01T03:18:02-05:00',
      first: '2025-11-30T23:58:02-05:00',
      last: '2025-12-01T03:17:02-05:00',
      columns: ['temperature', 'humidity'],
    });
    const rows = h.app.store.db
      .prepare("SELECT source, COUNT(*) AS n FROM samples WHERE sensor_id = 'A.1' GROUP BY source")
      .all();
    expect(rows).toEqual([
      { source: 'api', n: 1 },
      { source: 'csv', n: 3 },
    ]);
    // The API's own sample keeps its values.
    expect(
      h.app.store.db
        .prepare('SELECT source FROM samples WHERE observed = ?')
        .get(Date.parse('2025-12-01T08:18:02Z')),
    ).toEqual({ source: 'api' });

    // Re-running adds nothing.
    const again = await importCsv(h.app.store, EXPORT, { sensor: freezer, timeZone: NY });
    expect(again).toMatchObject({ imported: 0, already_stored: 3 });

    expect(h.app.store.syncStatus().sensors).toContainEqual(
      expect.objectContaining({ name: 'Freezer', samples: 4, imported_from_csv: 3 }),
    );
  });

  it('dry-runs without writing, and counts unreadable rows', async () => {
    const h = await withApiSample();
    const freezer = h.app.store.resolveSensors(['freezer'])[0]!;
    const s = await importCsv(h.app.store, [...EXPORT, 'garbage,x,y', '2025-11-01 00:00:00,,'], {
      sensor: freezer,
      timeZone: NY,
      dryRun: true,
    });
    expect(s).toMatchObject({ dry_run: true, imported: 3, unreadable: 2 });
    expect(h.app.store.db.prepare('SELECT COUNT(*) AS n FROM samples').get()).toEqual({ n: 1 });
  });

  it('accepts an explicit cutoff, and imports everything for a sensor with no API data', async () => {
    const h = await withApiSample();
    const store = h.app.store;
    const living = store.resolveSensors(['living'])[0]!;
    expect((await importCsv(store, EXPORT, { sensor: living, timeZone: NY })).imported).toBe(5);
    const freezer = store.resolveSensors(['freezer'])[0]!;
    const cut = await importCsv(store, EXPORT, {
      sensor: freezer,
      timeZone: NY,
      before: Date.parse('2025-12-01T05:00:00Z'), // midnight in New York
    });
    expect(cut).toMatchObject({ imported: 2, skipped_api_period: 3 });
  });

  it('later API samples still land after an import', async () => {
    const h = await withApiSample();
    const freezer = h.app.store.resolveSensors(['freezer'])[0]!;
    await importCsv(h.app.store, EXPORT, { sensor: freezer, timeZone: NY });
    expect(h.app.store.apiOldest('A.1')).toBe(Date.parse('2025-12-01T08:18:02Z'));
  });
});
