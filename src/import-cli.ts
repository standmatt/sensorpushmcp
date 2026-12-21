/**
 * node dist/import-cli.js <export.csv[.gz]> [--sensor NAME] [--before ISO] [--dry-run]
 *
 * Imports a SensorPush app CSV export (see src/import.ts). Runs inside the app
 * container (scripts/import-csv.sh does that from the Mac), next to the running
 * server: SQLite's WAL lets both write. The file is streamed, so memory stays
 * small whatever its size.
 *
 * --sensor defaults to the export's file name prefix ("Garage-starts-…" → Garage).
 */
import { createReadStream, statSync } from 'node:fs';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';
import { configFromEnv } from './config';
import { openDb } from './db';
import { importCsv } from './import';
import { Store } from './store';
import { parseDateTime } from './time';

function usage(msg?: string): never {
  if (msg) console.error(`✗ ${msg}`);
  console.error('usage: import-cli <export.csv[.gz]> [--sensor NAME] [--before ISO] [--dry-run]');
  process.exit(2);
}

const args = process.argv.slice(2);
let file: string | undefined;
let sensorName: string | undefined;
let beforeRaw: string | undefined;
let dryRun = false;
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === '--sensor') sensorName = args[++i];
  else if (a === '--before') beforeRaw = args[++i];
  else if (a === '--dry-run') dryRun = true;
  else if (a.startsWith('--')) usage(`unknown option ${a}`);
  else file = a;
}
if (!file) usage();

const config = configFromEnv();
sensorName ??= /^(.+?)-starts-/.exec(basename(file))?.[1];
if (!sensorName) usage('--sensor is required (the file name has no "<name>-starts-" prefix)');

let before: number | undefined;
if (beforeRaw !== undefined) {
  before = parseDateTime(beforeRaw, config.timeZone);
  if (Number.isNaN(before)) usage(`--before: can't read ${beforeRaw}`);
}

const db = openDb();
try {
  const store = new Store(db, config.timeZone);
  const [sensor] = store.resolveSensors([sensorName]);
  if (!statSync(file, { throwIfNoEntry: false })?.isFile())
    throw new Error(`No such file: ${file}`);
  // readline doesn't pass stream errors (an unreadable file, a corrupt .gz) to
  // its iterator, so catch them here and stop reading.
  let streamError: Error | null = null;
  const raw = createReadStream(file);
  const input = file.endsWith('.gz') ? raw.pipe(createGunzip()) : raw;
  const lines = createInterface({ input, crlfDelay: Infinity });
  for (const s of new Set([raw, input])) {
    s.on('error', (err: Error) => {
      streamError ??= err;
      lines.close();
    });
  }
  const summary = await importCsv(store, lines, {
    sensor: sensor!,
    timeZone: config.timeZone,
    before,
    dryRun,
  });
  // Rows read before the error are stored (an import can simply be re-run).
  if (streamError) throw new Error(`Reading ${file} failed: ${(streamError as Error).message}`);
  console.log(JSON.stringify(summary, null, 2));
} catch (err) {
  console.error(`✗ ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  db.close();
}
