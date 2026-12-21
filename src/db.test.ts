import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIGRATIONS, openDb } from './db';

describe('migrations', () => {
  it('migrations 2 and 3 restart the backfill on a database from the first deploy', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sp-db-'));
    try {
      const path = join(dir, 'sensorpush.sqlite');
      // A database as the first deploy left it: migration 1 only, a cursor
      // partway through an empty backfill, and an unfinished run.
      const old = new Database(path);
      old.exec(MIGRATIONS[0]!);
      old.pragma('user_version = 1');
      old
        .prepare(
          `INSERT INTO sync_state VALUES ('samples_cursor', '1766718820117'),
             ('deep_resync_at', '1797822820117'), ('metadata_at', '1797822820117')`,
        )
        .run();
      old.prepare('INSERT INTO sync_runs (started_at) VALUES (1797822820117)').run();
      old.close();

      const db = openDb(path);
      expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
      expect(db.prepare('SELECT * FROM sync_state').all()).toEqual([]);
      expect(db.prepare('SELECT COUNT(*) AS n FROM sync_runs').get()).toEqual({ n: 1 });
      db.close();

      // Runs once: a cursor set afterwards survives the next start.
      const again = openDb(path);
      again.prepare("INSERT INTO sync_state VALUES ('samples_cursor', '5')").run();
      again.close();
      const third = openDb(path);
      expect(third.prepare('SELECT value FROM sync_state').get()).toEqual({ value: '5' });
      third.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
