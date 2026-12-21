/**
 * Client for the SensorPush Cloud API (https://api.sensorpush.com/api/v1).
 *
 * Auth is the documented two-step flow: POST /oauth/authorize with the account's
 * email + password returns an authorization code, POST /oauth/accesstoken turns
 * it into an access token, sent as the raw `Authorization` header value (the
 * API's own curl examples; no "Bearer"). Tokens are cached until shortly before
 * their JWT `exp` (or ACCESS_TOKEN_TTL_MS if that can't be read), and a 401/403
 * on a data call re-authenticates once.
 *
 * SensorPush asks that requests be made "no more than once per minute", so each
 * endpoint waits `minGapMs` (default 60 s) after its previous call. The sync loop
 * runs every few minutes, so this only slows the first backfill.
 *
 * Every endpoint is a POST with a JSON body. The password is never logged: errors
 * carry the HTTP status and the API's `message`, nothing from the request.
 */

export const DEFAULT_BASE_URL = 'https://api.sensorpush.com/api/v1';

/** Fallback when the token's JWT `exp` can't be read (the docs say 1 h or 12 h). */
const ACCESS_TOKEN_TTL_MS = 50 * 60_000;
/** Re-authenticate this long before the token expires. */
const TOKEN_EARLY_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 120_000;

export type Measure = 'temperature' | 'humidity' | 'dewpoint' | 'vpd' | 'barometric_pressure';
export const MEASURES: readonly Measure[] = [
  'temperature',
  'humidity',
  'dewpoint',
  'vpd',
  'barometric_pressure',
];

export interface ApiSensor {
  id: string;
  deviceId?: string;
  name?: string;
  type?: string;
  address?: string;
  active?: boolean;
  battery_voltage?: number;
  rssi?: number;
  calibration?: { temperature?: number; humidity?: number };
  alerts?: Record<string, { enabled?: boolean; min?: number | null; max?: number | null }>;
  tags?: unknown;
}

export interface ApiGateway {
  name?: string;
  last_seen?: string;
  last_alert?: string;
  message?: string;
  paired?: string | boolean;
  version?: string;
}

export interface ApiSample {
  observed: string;
  temperature?: number;
  humidity?: number;
  dewpoint?: number;
  vpd?: number;
  barometric_pressure?: number;
  altitude?: number;
}

export interface ApiSamples {
  last_time?: string;
  sensors?: Record<string, ApiSample[]>;
  truncated?: boolean;
  status?: string;
  total_samples?: number;
  total_sensors?: number;
}

export interface SamplesRequest {
  /** ISO-8601, inclusive. */
  startTime?: string;
  /** ISO-8601, exclusive when sent with startTime. */
  stopTime?: string;
  /** Samples per sensor per call. */
  limit: number;
  sensors?: string[];
  measures?: Measure[];
  /**
   * A filter, not an "include" switch: true (the API's default) returns only active
   * sensors, false returns ONLY inactive ones. Leave it unset.
   */
  active?: boolean;
}

/** The parts of the SensorPush API the sync job uses (tests pass a fake). */
export interface SensorPushApi {
  sensors(): Promise<Record<string, ApiSensor>>;
  gateways(): Promise<Record<string, ApiGateway>>;
  samples(req: SamplesRequest): Promise<ApiSamples>;
}

export class SensorPushError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'SensorPushError';
    this.status = status;
  }
}

export interface SensorPushClientOptions {
  email: string;
  password: string;
  baseUrl?: string;
  /** Minimum time between two calls to the same endpoint. */
  minGapMs?: number;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Epoch ms of a JWT's `exp` claim, or null if it isn't a readable JWT. */
export function jwtExpiry(token: string): number | null {
  const payload = token.split('.')[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      exp?: unknown;
    };
    return typeof claims.exp === 'number' ? claims.exp * 1000 : null;
  } catch {
    return null;
  }
}

export class SensorPushClient implements SensorPushApi {
  private readonly opts: Required<Omit<SensorPushClientOptions, 'email' | 'password'>>;
  private readonly email: string;
  private readonly password: string;
  private token: { value: string; renewAt: number } | null = null;
  private readonly lastCall = new Map<string, number>();
  /** Calls run one at a time, so the per-endpoint spacing holds. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: SensorPushClientOptions) {
    this.email = options.email;
    this.password = options.password;
    this.opts = {
      baseUrl: options.baseUrl ?? DEFAULT_BASE_URL,
      minGapMs: options.minGapMs ?? 60_000,
      fetch: options.fetch ?? fetch,
      now: options.now ?? Date.now,
      sleep: options.sleep ?? realSleep,
    };
  }

  sensors(): Promise<Record<string, ApiSensor>> {
    // No `active` flag: it's a filter, and false would return only inactive sensors.
    return this.authed('/devices/sensors', {});
  }

  gateways(): Promise<Record<string, ApiGateway>> {
    return this.authed('/devices/gateways', {});
  }

  samples(req: SamplesRequest): Promise<ApiSamples> {
    return this.authed('/samples', req);
  }

  private authed<T>(path: string, body: object): Promise<T> {
    const run = async (): Promise<T> => {
      try {
        return await this.post<T>(path, body, await this.accessToken());
      } catch (err) {
        // An expired or revoked token: get a fresh one and try once more.
        if (err instanceof SensorPushError && (err.status === 401 || err.status === 403)) {
          this.token = null;
          return this.post<T>(path, body, await this.accessToken());
        }
        throw err;
      }
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.opts.now() < this.token.renewAt) return this.token.value;
    const { authorization } = await this.post<{ authorization?: string }>('/oauth/authorize', {
      email: this.email,
      password: this.password,
    });
    if (!authorization) throw new SensorPushError(502, 'oauth/authorize returned no code');
    const { accesstoken } = await this.post<{ accesstoken?: string }>('/oauth/accesstoken', {
      authorization,
    });
    if (!accesstoken) throw new SensorPushError(502, 'oauth/accesstoken returned no token');
    const expires = jwtExpiry(accesstoken) ?? this.opts.now() + ACCESS_TOKEN_TTL_MS;
    this.token = { value: accesstoken, renewAt: expires - TOKEN_EARLY_MS };
    return accesstoken;
  }

  private async post<T>(path: string, body: object, token?: string): Promise<T> {
    const last = this.lastCall.get(path);
    if (last !== undefined) {
      const wait = last + this.opts.minGapMs - this.opts.now();
      if (wait > 0) await this.opts.sleep(wait);
    }
    this.lastCall.set(path, this.opts.now());

    const headers: Record<string, string> = {
      accept: 'application/json',
      'content-type': 'application/json',
    };
    if (token) headers.authorization = token;

    let res: Response;
    try {
      res = await this.opts.fetch(this.opts.baseUrl + path, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new SensorPushError(0, `${path}: ${(err as Error).message}`);
    }
    const text = await res.text();
    if (!res.ok) {
      let message = res.statusText || 'request failed';
      try {
        const parsed = JSON.parse(text) as { message?: unknown };
        if (typeof parsed.message === 'string') message = parsed.message;
      } catch {
        // not JSON; keep the status text
      }
      throw new SensorPushError(res.status, `${path}: HTTP ${res.status} ${message.slice(0, 200)}`);
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new SensorPushError(502, `${path}: response was not JSON`);
    }
  }
}
