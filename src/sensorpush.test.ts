import { SensorPushClient, SensorPushError, jwtExpiry } from './sensorpush';

const jwt = (expSeconds: number) =>
  `h.${Buffer.from(JSON.stringify({ exp: expSeconds })).toString('base64url')}.s`;

interface Call {
  path: string;
  body: Record<string, unknown>;
  auth: string | undefined;
  at: number;
}

function fakeFetch(
  clock: { t: number },
  handlers: Record<string, (n: number) => [number, unknown]>,
) {
  const calls: Call[] = [];
  const counts: Record<string, number> = {};
  const f = (async (url: string, init: RequestInit) => {
    const path = url.replace('https://api.sensorpush.com/api/v1', '');
    const headers = init.headers as Record<string, string>;
    calls.push({
      path,
      body: JSON.parse(init.body as string),
      auth: headers.authorization,
      at: clock.t,
    });
    counts[path] = (counts[path] ?? 0) + 1;
    const [status, body] = handlers[path]!(counts[path]!);
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { f, calls };
}

function client(handlers: Record<string, (n: number) => [number, unknown]>, minGapMs = 60_000) {
  const clock = { t: 1_000_000_000_000 };
  const { f, calls } = fakeFetch(clock, handlers);
  const sleeps: number[] = [];
  const c = new SensorPushClient({
    email: 'me@example.com',
    password: 'hunter2',
    fetch: f,
    now: () => clock.t,
    minGapMs,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.t += ms;
    },
  });
  return { c, calls, clock, sleeps };
}

const auth = (clock: { t: number }) => ({
  '/oauth/authorize': (): [number, unknown] => [200, { authorization: 'code' }],
  '/oauth/accesstoken': (): [number, unknown] => [
    200,
    { accesstoken: jwt(Math.floor(clock.t / 1000) + 3600) },
  ],
});

describe('SensorPushClient', () => {
  it('authorizes, then sends the raw access token', async () => {
    const clock = { t: 0 };
    const h = client({
      ...auth(clock),
      '/devices/sensors': () => [200, { 'A.1': { id: 'A.1', name: 'Freezer' } }],
    });
    clock.t = h.clock.t;
    Object.assign(clock, h.clock);
    expect(await h.c.sensors()).toEqual({ 'A.1': { id: 'A.1', name: 'Freezer' } });
    expect(h.calls.map((c) => c.path)).toEqual([
      '/oauth/authorize',
      '/oauth/accesstoken',
      '/devices/sensors',
    ]);
    expect(h.calls[0]!.body).toEqual({ email: 'me@example.com', password: 'hunter2' });
    expect(h.calls[1]!.body).toEqual({ authorization: 'code' });
    expect(h.calls[2]!.auth).toMatch(/^h\./); // no "Bearer"
    // No `active` flag: false would mean "only inactive sensors".
    expect(h.calls[2]!.body).toEqual({});
  });

  it('reuses the token until shortly before it expires', async () => {
    let token = 0;
    const h = client(
      {
        '/oauth/authorize': () => [200, { authorization: 'code' }],
        '/oauth/accesstoken': () => [
          200,
          { accesstoken: jwt(Math.floor(h.clock.t / 1000) + 3600) + ++token },
        ],
        '/devices/gateways': () => [200, {}],
      },
      0,
    );
    await h.c.gateways();
    await h.c.gateways();
    expect(h.calls.filter((c) => c.path === '/oauth/authorize')).toHaveLength(1);
    h.clock.t += 56 * 60_000; // within 5 minutes of expiry
    await h.c.gateways();
    expect(h.calls.filter((c) => c.path === '/oauth/authorize')).toHaveLength(2);
  });

  it('re-authenticates once when a token is rejected', async () => {
    const h = client(
      {
        '/oauth/authorize': () => [200, { authorization: 'code' }],
        '/oauth/accesstoken': (n) => [200, { accesstoken: `t${n}` }],
        '/devices/gateways': (n) => (n === 1 ? [401, { message: 'expired' }] : [200, {}]),
      },
      0,
    );
    expect(await h.c.gateways()).toEqual({});
    expect(h.calls.filter((c) => c.path === '/devices/gateways').map((c) => c.auth)).toEqual([
      't1',
      't2',
    ]);
  });

  it('waits a minute between calls to the same endpoint', async () => {
    const h = client({
      '/oauth/authorize': () => [200, { authorization: 'code' }],
      '/oauth/accesstoken': () => [200, { accesstoken: 'tok' }],
      '/samples': () => [200, { sensors: {} }],
    });
    await h.c.samples({ limit: 1 });
    await h.c.samples({ limit: 1 });
    const at = h.calls.filter((c) => c.path === '/samples').map((c) => c.at);
    expect(at[1]! - at[0]!).toBe(60_000);
  });

  it('reports the API message and status, never the request', async () => {
    const h = client({
      '/oauth/authorize': () => [403, { message: 'invalid user' }],
    });
    const err = await h.c.sensors().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SensorPushError);
    expect((err as SensorPushError).status).toBe(403);
    expect((err as Error).message).toBe('/oauth/authorize: HTTP 403 invalid user');
    expect((err as Error).message).not.toContain('hunter2');
  });

  it('reads JWT expiry', () => {
    expect(jwtExpiry(jwt(1234))).toBe(1_234_000);
    expect(jwtExpiry('not-a-jwt')).toBeNull();
    expect(jwtExpiry('a.!!!.c')).toBeNull();
  });
});
