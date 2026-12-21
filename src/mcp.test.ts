/** The Claude connector endpoint: /mcp, with its key in a request header. */
import { MCP_KEY, seeded, setup } from './testing';

describe('MCP connector', () => {
  it('accepts the key as a Bearer token or X-API-Key', async () => {
    const h = setup();
    expect((await h.mcp('tools/list')).statusCode).toBe(200);
    expect((await h.mcp('tools/list', {}, { authorization: `bearer ${MCP_KEY}` })).statusCode).toBe(
      200,
    );
    expect((await h.mcp('tools/list', {}, { 'x-api-key': MCP_KEY })).statusCode).toBe(200);
  });

  it('401s a missing or wrong key, then locks out that IP, but not the real key', async () => {
    const h = setup({ maxFailedAuth: 3 });
    const bad: Record<string, string>[] = [
      {},
      { authorization: 'Bearer wrong' },
      { authorization: MCP_KEY },
    ];
    for (const headers of bad) {
      const res = await h.mcp('tools/list', {}, headers);
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: 'unauthorized' });
    }
    const locked = await h.mcp('tools/list', {}, { authorization: 'Bearer wrong' });
    expect(locked.statusCode).toBe(429);
    expect(locked.headers['retry-after']).toBeDefined();
    expect((await h.mcp('tools/list')).statusCode).toBe(200);
  });

  it('is off (404) without a configured key', async () => {
    const h = setup({ mcpKeyHash: '' });
    expect((await h.mcp('tools/list')).statusCode).toBe(404);
  });

  it('refuses a foreign Host or Origin', async () => {
    const h = setup();
    const auth = { authorization: `Bearer ${MCP_KEY}` };
    expect((await h.mcp('tools/list', {}, { ...auth, host: 'evil.example' })).statusCode).toBe(403);
    expect(
      (await h.mcp('tools/list', {}, { ...auth, origin: 'https://evil.example' })).statusCode,
    ).toBe(403);
    expect(
      (await h.mcp('tools/list', {}, { ...auth, host: 'sensors.example.com' })).statusCode,
    ).toBe(200);
  });

  it('serves health without auth and nothing else', async () => {
    const h = setup();
    expect((await h.app.inject({ url: '/api/health' })).json()).toEqual({ ok: true });
    expect((await h.app.inject({ url: '/docs' })).statusCode).toBe(404);
  });

  it('lists the tools, all read-only except sync_now', async () => {
    const h = setup();
    const { tools } = (await h.mcp('tools/list')).json().result as {
      tools: { name: string; annotations?: { readOnlyHint?: boolean } }[];
    };
    expect(tools.map((t) => t.name).sort()).toEqual([
      'find_excursions',
      'get_readings',
      'get_stats',
      'list_gateways',
      'list_sensors',
      'sync_now',
      'sync_status',
    ]);
    for (const t of tools) expect(t.annotations?.readOnlyHint).toBe(t.name !== 'sync_now');
  });

  it('answers questions from the stored data', async () => {
    const h = await seeded(3);
    const sensors = await h.tool('list_sensors');
    expect(sensors.data).toMatchObject({
      now: '2026-12-15T12:00:00-05:00',
      sensors: [{ name: 'Freezer' }, { name: 'Living Room' }],
    });

    const readings = await h.tool('get_readings', { sensors: ['living'], from: '24h' });
    expect(readings.data).toMatchObject({ interval: '5m', units: { temperature: '°F' } });

    const ex = await h.tool('find_excursions', { sensor: 'freezer', above: 10 });
    expect(ex.data).toMatchObject({ periods_found: 1, total_minutes: 119 });

    expect((await h.tool('list_gateways')).data).toMatchObject({ gateways: [{ name: 'Home' }] });
    expect((await h.tool('sync_status')).data).toMatchObject({ syncing_enabled: true });
  });

  it('returns readable tool errors', async () => {
    const h = await seeded(1);
    const r = await h.tool('get_stats', { sensors: ['garage'] });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/No sensor matches "garage". Sensors: Freezer, Living Room/);
  });

  it('syncs on request', async () => {
    const h = setup();
    h.api.fill('A.1', h.clock.t - 60 * 60_000, h.clock.t, 60_000, () => ({ temperature: 1 }));
    const r = await h.tool('sync_now');
    expect(r.data).toMatchObject({ finished: true, ok: true, samples_added: 60 });

    // ...but not again straight away.
    expect((await h.tool('sync_now')).data).toMatchObject({ started: false });
    h.clock.t += 3 * 60_000;
    expect((await h.tool('sync_now')).data).toMatchObject({ finished: true, ok: true });

    const off = setup({}, { api: null });
    expect((await off.tool('sync_now')).data).toMatchObject({ started: false });
  });
});
