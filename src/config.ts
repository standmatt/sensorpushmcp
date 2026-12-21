/**
 * Server settings from the environment (see .env.example). Nothing secret lives
 * in code or git: in production the connector key's hash and the SensorPush
 * login come from /opt/sensorpush/secrets.env on the VM, written by
 * scripts/set-keys.sh.
 */
import { DEFAULT_SYNC, type SyncConfig } from './sync';

export interface ServerConfig {
  /** NODE_ENV=production: trustProxy (behind the edge Caddy) and JSON logs. */
  production: boolean;
  /** SHA-256 hex of the Claude connector's key (SP_MCP_KEY_HASH). Empty = MCP disabled. */
  mcpKeyHash: string;
  /** Public hostname; the MCP endpoint refuses any other Host (DNS rebinding). */
  publicHost: string;
  /** IANA zone for days, buckets and the offsets on returned times. */
  timeZone: string;
  /** Bad credentials per client IP inside `lockoutMs` before it gets 429s. */
  maxFailedAuth: number;
  lockoutMs: number;
  /** SensorPush account. Either empty = no syncing (the MCP still serves stored data). */
  sensorpushEmail: string;
  sensorpushPassword: string;
  /** Minimum time between calls to one SensorPush endpoint ("once per minute"). */
  minCallGapMs: number;
  sync: SyncConfig;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const mcpKeyHash = (env.SP_MCP_KEY_HASH ?? '').trim().toLowerCase();
  if (mcpKeyHash && !SHA256_HEX.test(mcpKeyHash)) {
    throw new Error('SP_MCP_KEY_HASH must be a 64-char SHA-256 hex digest');
  }

  const timeZone = env.SP_TIMEZONE || 'America/New_York';
  new Intl.DateTimeFormat('en-US', { timeZone }); // throws on an unknown zone

  const d = DEFAULT_SYNC;
  return {
    production: env.NODE_ENV === 'production',
    mcpKeyHash,
    publicHost: (env.SP_PUBLIC_HOST ?? '').trim().toLowerCase(),
    timeZone,
    maxFailedAuth: positiveInt(env.SP_MAX_FAILED_AUTH, 10),
    lockoutMs: positiveInt(env.SP_LOCKOUT_SECONDS, 900) * 1000,
    sensorpushEmail: (env.SENSORPUSH_EMAIL ?? '').trim(),
    sensorpushPassword: password(env),
    minCallGapMs: positiveInt(env.SP_MIN_CALL_GAP_SECONDS, 60) * 1000,
    sync: {
      ...d,
      intervalMs: positiveInt(env.SP_SYNC_INTERVAL_MINUTES, d.intervalMs / 60_000) * 60_000,
      backfillDays: positiveInt(env.SP_BACKFILL_DAYS, d.backfillDays),
      overlapMs: positiveInt(env.SP_OVERLAP_MINUTES, d.overlapMs / 60_000) * 60_000,
      deepResyncDays: positiveInt(env.SP_DEEP_RESYNC_DAYS, d.deepResyncDays),
    },
  };
}

/**
 * SENSORPUSH_PASSWORD_B64 (what set-keys.sh writes: base64, so no character in
 * the password can upset the env file's parsing), or SENSORPUSH_PASSWORD.
 */
function password(env: NodeJS.ProcessEnv): string {
  const b64 = (env.SENSORPUSH_PASSWORD_B64 ?? '').trim();
  if (b64) return Buffer.from(b64, 'base64').toString('utf8');
  return env.SENSORPUSH_PASSWORD ?? '';
}

function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`Expected a positive integer, got ${raw}`);
  return n;
}
