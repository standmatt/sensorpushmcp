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

describe('query plans', () => {
  it('get_readings never sorts through a temp table (the container /tmp is a 16 MB tmpfs)', async () => {
    const { app } = await seeded(2);
    const s = app.store;
    const seen: string[] = [];
    const prepare = s.db.prepare.bind(s.db);
    s.db.prepare = ((sql: string) => {
      // Only queries over samples grow with history (sorting the sensor list is fine).
      if (/FROM samples/.test(sql)) seen.push(sql);
      return prepare(sql);
    }) as typeof s.db.prepare;
    for (const interval of ['raw', '5m', '1h', '1d'] as const) {
      s.readings({
        sensors: s.resolveSensors(['freezer']),
        range: s.range(interval === 'raw' ? '1h' : '2d'),
        interval,
        measures: ['temperature', 'humidity'],
      });
    }
    s.db.prepare = prepare;
    const params = ['A.1', 0, Date.now()];
    for (const sql of seen) {
      const n = (sql.match(/\?/g) ?? []).length;
      const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...params.slice(0, n))
        .map((r) => (r as { detail: string }).detail)
        .join(' | ');
      expect(plan, sql).not.toMatch(/TEMP B-TREE/);
    }
    expect(seen.length).toBeGreaterThan(0);
  });
});

describe('buckets across DST', () => {
  async function minutes(fromIso: string, toIso: string) {
    const h = setup();
    await h.app.sync!.runOnce();
    const from = Date.parse(fromIso);
    const to = Date.parse(toIso);
    const samples = [];
    for (let t = from; t < to; t += MIN) {
      samples.push({ observed: new Date(t).toISOString(), temperature: 50 });
    }
    h.app.store.insertSamples({ 'A.1': samples });
    return h.app.store;
  }
  const hourly = (s: Awaited<ReturnType<typeof minutes>>, day: string) =>
    s
      .readings({
        sensors: s.resolveSensors(['freezer']),
        range: s.range(day, day),
        interval: '1h',
        measures: ['temperature'],
      })
      .sensors[0]!.points.map((p) => [p.start, p.samples]);

  it('fall back: 25 hours of readings in 24 buckets, the 1 am bucket holding both passes', async () => {
    const s = await minutes('2025-11-02T04:00:00Z', '2025-11-03T05:00:00Z');
    const pts = hourly(s, '2025-11-02');
    expect(pts).toHaveLength(24);
    expect(pts.slice(0, 3)).toEqual([
      ['2025-11-02T00:00:00-04:00', 60],
      ['2025-11-02T01:00:00-04:00', 120],
      ['2025-11-02T02:00:00-05:00', 60],
    ]);
    expect(pts.reduce((n, p) => n + (p[1] as number), 0)).toBe(25 * 60);
  });

  it('spring forward: 23 hours in 23 buckets, none overlapping', async () => {
    const s = await minutes('2026-03-08T05:00:00Z', '2026-03-09T04:00:00Z');
    const pts = hourly(s, '2026-03-08');
    expect(pts).toHaveLength(23);
    expect(pts.slice(0, 3)).toEqual([
      ['2026-03-08T00:00:00-05:00', 60],
      ['2026-03-08T01:00:00-05:00', 60],
      ['2026-03-08T03:00:00-04:00', 60],
    ]);
    expect(pts.reduce((n, p) => n + (p[1] as number), 0)).toBe(23 * 60);
  });

  it('daily buckets on DST days are 25 and 23 hours long', async () => {
    const s = await minutes('2025-11-01T04:00:00Z', '2025-11-04T05:00:00Z');
    const days = s
      .readings({
        sensors: s.resolveSensors(['freezer']),
        range: s.range('2025-11-01', '2025-11-03'),
        interval: '1d',
        measures: ['temperature'],
      })
      .sensors[0]!.points.map((p) => p.samples);
    expect(days).toEqual([24 * 60, 25 * 60, 24 * 60]);
  });

  it('refuses a scan over too many buckets', async () => {
    const s = await minutes('2025-11-01T04:00:00Z', '2025-11-01T05:00:00Z');
    expect(() =>
      s.readings({
        sensors: s.resolveSensors(['freezer']),
        range: s.range('2010-01-01'),
        interval: '1m',
        measures: ['temperature'],
      }),
    ).toThrow(/buckets \(max 20000\)/);
  });
});
