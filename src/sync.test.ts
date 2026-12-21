import { DAY, HOUR, MIN, T0, setup } from './testing';

const count = (h: ReturnType<typeof setup>) =>
  (h.app.store.db.prepare('SELECT COUNT(*) AS n FROM samples').get() as { n: number }).n;

describe('sync', () => {
  it('backfills in windows, stores everything once, and records the run', async () => {
    const h = setup();
    h.api.fill('A.1', T0 - 30 * DAY, T0, 10 * MIN, () => ({ temperature: 1 }));
    const r = await h.app.sync!.runOnce();
    expect(r).toMatchObject({ ok: true, incomplete: false, syncedThrough: T0 });
    expect(r.samplesAdded).toBe(30 * 144);
    expect(count(h)).toBe(30 * 144);
    // sensors + gateways + the oldest-sample probe + 6 five-day windows
    expect(h.api.calls.map((c) => c.endpoint)).toEqual([
      'sensors',
      'gateways',
      ...Array(7).fill('samples'),
    ]);
    expect(h.app.store.allSensors().map((s) => s.name)).toEqual(['Freezer', 'Living Room']);
    expect(h.app.store.syncStatus().last_sync).toMatchObject({ ok: true, samples_added: 4320 });
  });

  it('backfills the whole history, however old, with no cutoff', async () => {
    const h = setup(); // backfillDays: 30
    h.api.fill('A.1', T0 - 900 * DAY, T0, DAY, () => ({ temperature: 1 }));
    h.api.fill('B.2', T0 - 400 * DAY, T0, DAY, () => ({ temperature: 70 }));
    const r = await h.app.sync!.runOnce();
    expect(r).toMatchObject({ ok: true, incomplete: false });
    expect(count(h)).toBe(900 + 400);
    const probe = h.api.calls.find((c) => c.endpoint === 'samples')!;
    expect(probe.req).toMatchObject({ limit: 1, startTime: '2014-01-01T00:00:00.000Z' });
    const firstWindow = h.api.calls.filter((c) => c.endpoint === 'samples')[1]!;
    expect(firstWindow.req!.startTime).toBe(new Date(T0 - 900 * DAY).toISOString());
  });

  it('keeps probing past a truncated probe, and falls back to backfillDays with no data', async () => {
    const h = setup();
    h.api.fill('A.1', T0 - 50 * DAY, T0, DAY, () => ({ temperature: 1 }));
    const real = h.api.samples.bind(h.api);
    let probes = 0;
    h.api.samples = async (req) => {
      if (req.limit === 1 && ++probes === 1) {
        return { sensors: {}, truncated: true, last_time: new Date(T0 - 2000 * DAY).toISOString() };
      }
      return real(req);
    };
    await h.app.sync!.runOnce();
    expect(probes).toBe(2);
    expect(count(h)).toBe(50);

    const empty = setup();
    await empty.app.sync!.runOnce();
    const windows = empty.api.calls.filter((c) => c.endpoint === 'samples' && c.req!.limit > 1);
    expect(windows[0]!.req!.startTime).toBe(new Date(T0 - 30 * DAY).toISOString());
  });

  it('later runs start at the cursor minus the overlap and add only new samples', async () => {
    const h = setup();
    h.api.fill('A.1', T0 - DAY, T0, MIN, () => ({ temperature: 1 }));
    await h.app.sync!.runOnce();
    h.api.calls = [];

    h.clock.t = T0 + 5 * MIN;
    h.api.fill('A.1', T0, T0 + 5 * MIN, MIN, () => ({ temperature: 2 }));
    const r = await h.app.sync!.runOnce();
    expect(r.samplesAdded).toBe(5);
    // Metadata isn't refetched within 15 minutes.
    expect(h.api.calls.map((c) => c.endpoint)).toEqual(['samples']);
    expect(h.api.calls[0]!.req!.startTime).toBe(new Date(T0 - 2 * HOUR).toISOString());
  });

  it('picks up samples a gateway uploads late', async () => {
    const h = setup();
    await h.app.sync!.runOnce();
    // A sample from 90 minutes ago shows up only now.
    h.clock.t = T0 + 5 * MIN;
    h.api.fill('B.2', T0 - 90 * MIN, T0 - 89 * MIN, MIN, () => ({ temperature: 70 }));
    expect((await h.app.sync!.runOnce()).samplesAdded).toBe(1);
  });

  it('goes back deepResyncDays once a day', async () => {
    const h = setup();
    await h.app.sync!.runOnce();
    h.clock.t = T0 + DAY + MIN;
    h.api.calls = [];
    await h.app.sync!.runOnce();
    const first = h.api.calls.find((c) => c.endpoint === 'samples')!;
    expect(Date.parse(first.req!.startTime!)).toBe(h.clock.t - 7 * DAY);
    // ...and not again the same day.
    h.clock.t += 5 * MIN;
    h.api.calls = [];
    await h.app.sync!.runOnce();
    expect(Date.parse(h.api.calls[0]!.req!.startTime!)).toBe(T0 + DAY + MIN - 2 * HOUR);
  });

  it('follows truncated responses from last_time', async () => {
    const h = setup({ sync: { ...defaults(), backfillDays: 2 } });
    h.api.fill('A.1', T0 - 2 * DAY, T0, MIN, () => ({ temperature: 1 }));
    h.api.truncateAt = T0 - DAY;
    const r = await h.app.sync!.runOnce();
    expect(r.ok).toBe(true);
    expect(count(h)).toBe(2 * 1440);
    const samples = h.api.calls.filter((c) => c.endpoint === 'samples');
    expect(samples[2]!.req!.startTime).toBe(new Date(T0 - DAY).toISOString()); // [0] is the probe
  });

  it('continues past a sensor that hits the per-call limit', async () => {
    const h = setup({ sync: { ...defaults(), backfillDays: 1, limit: 500 } });
    h.api.fill('A.1', T0 - DAY, T0, MIN, () => ({ temperature: 1 }));
    await h.app.sync!.runOnce();
    expect(count(h)).toBe(1440);
  });

  it('stops at maxPagesPerRun and resumes on the next run', async () => {
    const h = setup({ sync: { ...defaults(), backfillDays: 20, maxPagesPerRun: 3 } });
    h.api.fill('A.1', T0 - 20 * DAY, T0, HOUR, () => ({ temperature: 1 }));
    const r1 = await h.app.sync!.runOnce();
    expect(r1).toMatchObject({ ok: true, incomplete: true, syncedThrough: T0 - 5 * DAY });
    expect(count(h)).toBe(15 * 24);
    const r2 = await h.app.sync!.runOnce();
    expect(r2).toMatchObject({ ok: true, incomplete: false, syncedThrough: T0 });
    expect(count(h)).toBe(20 * 24);
  });

  it('records a failure and keeps the progress made before it', async () => {
    const h = setup({ sync: { ...defaults(), backfillDays: 10 } });
    h.api.fill('A.1', T0 - 10 * DAY, T0, HOUR, () => ({ temperature: 1 }));
    const realSamples = h.api.samples.bind(h.api);
    let n = 0;
    h.api.samples = async (req) => {
      if (++n === 3) throw new Error('/samples: HTTP 500 boom'); // probe, window, this
      return realSamples(req);
    };
    const r = await h.app.sync!.runOnce();
    expect(r).toMatchObject({ ok: false, error: '/samples: HTTP 500 boom' });
    expect(h.app.store.getState('samples_cursor')).toBe(String(T0 - 5 * DAY));
    expect(h.app.store.syncStatus().last_sync).toMatchObject({
      ok: false,
      error: '/samples: HTTP 500 boom',
    });
    h.api.samples = realSamples;
    expect((await h.app.sync!.runOnce()).ok).toBe(true);
    expect(count(h)).toBe(10 * 24);
  });

  it('never filters to inactive sensors (active: false means ONLY inactive)', async () => {
    const h = setup();
    h.api.fill('B.2', T0 - DAY, T0, HOUR, () => ({ temperature: 70 }));
    const r = await h.app.sync!.runOnce();
    expect(r.samplesAdded).toBe(24);
    expect(h.app.store.allSensors().map((s) => s.name)).toEqual(['Freezer', 'Living Room']);
    for (const c of h.api.calls.filter((c) => c.endpoint === 'samples')) {
      expect(c.req).not.toHaveProperty('active');
    }
  });

  it('shares a run in progress', async () => {
    const h = setup();
    const [a, b] = await Promise.all([h.app.sync!.runOnce(), h.app.sync!.runOnce()]);
    expect(a).toBe(b);
  });
});

function defaults() {
  return {
    intervalMs: 5 * MIN,
    backfillDays: 30,
    overlapMs: 2 * HOUR,
    deepResyncDays: 7,
    metadataEveryMs: 15 * MIN,
    windowDays: 5,
    limit: 10_000,
    maxPagesPerRun: 200,
  };
}
