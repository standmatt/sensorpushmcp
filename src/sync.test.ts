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
    // sensors + gateways + 6 five-day windows
    expect(h.api.calls.map((c) => c.endpoint)).toEqual([
      'sensors',
      'gateways',
      ...Array(6).fill('samples'),
    ]);
    expect(h.app.store.allSensors().map((s) => s.name)).toEqual(['Freezer', 'Living Room']);
    expect(h.app.store.syncStatus().last_sync).toMatchObject({ ok: true, samples_added: 4320 });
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
    expect(samples[1]!.req!.startTime).toBe(new Date(T0 - DAY).toISOString());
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
      if (++n === 2) throw new Error('/samples: HTTP 500 boom');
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
