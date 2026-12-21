import { configFromEnv } from './config';

describe('config', () => {
  it('decodes the base64 password set-keys.sh writes, which wins over a plain one', () => {
    const pw = 'p@ss "w#rd" $x\\y';
    const c = configFromEnv({
      SENSORPUSH_EMAIL: ' me@example.com ',
      SENSORPUSH_PASSWORD_B64: Buffer.from(pw).toString('base64'),
      SENSORPUSH_PASSWORD: 'ignored',
    });
    expect(c.sensorpushEmail).toBe('me@example.com');
    expect(c.sensorpushPassword).toBe(pw);
    expect(configFromEnv({ SENSORPUSH_PASSWORD: 'plain' }).sensorpushPassword).toBe('plain');
  });

  it('rejects a malformed key hash or time zone', () => {
    expect(() => configFromEnv({ SP_MCP_KEY_HASH: 'abc' })).toThrow(/SHA-256/);
    expect(() => configFromEnv({ SP_TIMEZONE: 'Mars/Base' })).toThrow();
  });

  it('has safe defaults: MCP off, no syncing, a minute between API calls', () => {
    const c = configFromEnv({});
    expect(c.mcpKeyHash).toBe('');
    expect(c.sensorpushEmail).toBe('');
    expect(c.minCallGapMs).toBe(60_000);
    expect(c.sync.intervalMs).toBe(5 * 60_000);
  });
});
