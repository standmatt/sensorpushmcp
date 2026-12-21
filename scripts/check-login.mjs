// Checks a SensorPush login before set-keys.sh stores it. Reads the email and
// password from stdin (two lines), so neither appears on a command line. Runs
// the real auth flow and lists the sensors; prints only names and counts.
import { readFileSync } from 'node:fs';

const BASE = 'https://api.sensorpush.com/api/v1';
const input = readFileSync(0, 'utf8');
const nl = input.indexOf('\n');
const email = input.slice(0, nl);
const password = input.slice(nl + 1);

async function post(path, body, token) {
  const headers = { accept: 'application/json', 'content-type': 'application/json' };
  if (token) headers.authorization = token;
  const res = await fetch(BASE + path, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) {
    let msg = res.statusText;
    try {
      msg = JSON.parse(text).message ?? msg;
    } catch {
      // not JSON
    }
    throw new Error(`${path}: HTTP ${res.status} ${msg}`);
  }
  return JSON.parse(text);
}

try {
  const { authorization } = await post('/oauth/authorize', { email, password });
  const { accesstoken } = await post('/oauth/accesstoken', { authorization });
  const sensors = await post('/devices/sensors', { active: false }, accesstoken);
  const names = Object.values(sensors).map((s) => s.name);
  console.log(`  ✓ login works; ${names.length} sensor(s): ${names.join(', ')}`);
} catch (err) {
  console.error(`✗ SensorPush login failed: ${err.message}`);
  console.error(
    '  Check the email/password, and that this account accepted the API terms at https://dashboard.sensorpush.com/',
  );
  process.exit(1);
}
