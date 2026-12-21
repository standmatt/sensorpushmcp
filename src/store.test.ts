import { DAY, HOUR, MIN, T0, seeded, setup } from './testing';

describe('store queries', () => {
  it('names sensors by id, name or unique partial name', async () => {
    const { app } = await seeded(1);
    const s = app.store;
    expect(s.resolveSensors(['freezer']).map((x) => x.id)).toEqual(['A.1']);
    expect(s.resolveSensors(['B.2']).map((x) => x.name)).toEqual(['Living Room']);
    expect(s.resolveSensors(['living']).map((x) => x.id)).toEqual(['B.2']);
    expect(s.resolveSensors(undefined)).toHaveLength(2);
    expect(() => s.resolveSensors(['garage'])).toThrow(/No sensor matches "garage"/);
    expect(() => s.resolveSensors(['r'])).toThrow(/matches Freezer, Living Room/);
  });

  it('parses ranges: days, local times, durations', () => {
    const { app } = setup();
    const s = app.store;
    expect(s.range()).toEqual({ from: T0 - DAY, to: T0 });
    expect(s.range('7d')).toEqual({ from: T0 - 7 * DAY, to: T0 });
    expect(s.range('2026-12-14', '2026-12-14')).toEqual({
      from: Date.parse('2026-12-14T05:00:00Z'),
      to: Date.parse('2026-12-15T05:00:00Z'),
    });
    expect(s.range('2026-12-15T08:00', '30m').from).toBe(Date.parse('2026-12-15T13:00:00Z'));
    expect(() => s.range('soon')).toThrow(/YYYY-MM-DD/);
    expect(() => s.range('1h', '2h')).toThrow(/before/);
  });

  it('lists sensors with their latest reading and staleness', async () => {
    const h = await seeded(1);
    const [freezer] = h.app.store.listSensors();
    expect(freezer).toMatchObject({
      name: 'Freezer',
      battery_voltage: 2.9,
      latest: { time: '2026-12-15T11:59:00-05:00', temperature: 0, humidity: 40 },
      minutes_since_reading: 1,
      stale: false,
    });
    h.clock.t += 2 * HOUR;
    expect(h.app.store.listSensors()[0]!.stale).toBe(true);
  });

  it('buckets readings on local boundaries', async () => {
    const { app } = await seeded(3);
    const r = app.store.readings({
      sensors: app.store.resolveSensors(['freezer']),
      range: app.store.range('2026-12-14', '2026-12-14'),
      interval: '1d',
      measures: ['temperature'],
    });
    expect(r.sensors[0]!.points).toEqual([
      {
        start: '2026-12-14T00:00:00-05:00',
        samples: 1440,
        temperature_avg: 1.25, // 2 h at 15 °F out of 24
        temperature_min: 0,
        temperature_max: 15,
      },
    ]);
    const hourly = app.store.readings({
      sensors: app.store.resolveSensors(['freezer']),
      range: app.store.range('2026-12-14T11:00', '2026-12-14T14:00'),
      interval: '1h',
      measures: ['temperature'],
    });
    expect(hourly.sensors[0]!.points.map((p) => [p.start, p.temperature_avg])).toEqual([
      ['2026-12-14T11:00:00-05:00', 0],
      ['2026-12-14T12:00:00-05:00', 15],
      ['2026-12-14T13:00:00-05:00', 15],
    ]);
  });

  it('picks an interval for auto and caps the points', async () => {
    const { app } = await seeded(3);
    const s = app.store;
    const r = s.readings({
      sensors: s.resolveSensors(undefined),
      range: s.range('3d'),
      interval: 'auto',
      measures: ['temperature'],
    });
    expect(r.interval).toBe('15m');
    expect(() =>
      s.readings({
        sensors: s.resolveSensors(undefined),
        range: s.range('3d'),
        interval: 'raw',
        measures: ['temperature'],
      }),
    ).toThrow(/max 2000/);
  });

  it('reports min, max and when', async () => {
    const { app } = await seeded(3);
    const r = app.store.stats({
      sensors: app.store.resolveSensors(['freezer']),
      range: app.store.range('3d'),
      measures: ['temperature', 'barometric_pressure'],
    });
    expect(r.sensors[0]).toMatchObject({
      samples: 3 * 1440,
      temperature: {
        min: 0,
        max: 15,
        max_at: '2026-12-14T12:00:00-05:00',
      },
    });
    // The freezer has no pressure sensor.
    expect(r.sensors[0]).not.toHaveProperty('barometric_pressure');
  });

  it('finds excursions', async () => {
    const { app } = await seeded(3);
    const r = app.store.excursions({
      sensor: app.store.resolveSensors(['freezer'])[0]!,
      range: app.store.range('3d'),
      measure: 'temperature',
      above: 10,
    });
    expect(r).toMatchObject({
      periods_found: 1,
      total_minutes: 119,
      longest_periods: [
        {
          start: '2026-12-14T12:00:00-05:00',
          end: '2026-12-14T13:59:00-05:00',
          peak: 15,
          samples: 120,
        },
      ],
    });
    expect(() =>
      app.store.excursions({
        sensor: app.store.resolveSensors(['freezer'])[0]!,
        range: app.store.range('3d'),
        measure: 'temperature',
      }),
    ).toThrow(/exactly one/);
  });

  it('summarizes sync status per sensor', async () => {
    const { app } = await seeded(1);
    const s = app.store.syncStatus();
    expect(s.now).toBe('2026-12-15T12:00:00-05:00');
    expect(s.synced_through).toBe('2026-12-15T12:00:00-05:00');
    expect(s.sensors).toEqual([
      expect.objectContaining({ name: 'Freezer', samples: 1440 }),
      expect.objectContaining({ name: 'Living Room', samples: 1440 }),
    ]);
    expect(MIN).toBe(60_000);
  });
});

describe('store input guards', () => {
  it('refuses measures and intervals outside the fixed lists', async () => {
    const { app } = await seeded(1);
    const s = app.store;
    const sensors = s.resolveSensors(undefined);
    const range = s.range('1h');
    expect(() =>
      s.readings({
        sensors,
        range,
        interval: 'auto',
        measures: ['temperature; DROP TABLE x' as never],
      }),
    ).toThrow(/Unknown measure/);
    expect(() =>
      s.readings({ sensors, range, interval: '2h' as never, measures: ['temperature'] }),
    ).toThrow(/Unknown interval/);
    expect(() => s.stats({ sensors, range, measures: ['observed' as never] })).toThrow(
      /Unknown measure/,
    );
  });
});
