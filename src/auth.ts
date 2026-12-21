import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Credentials are 32 random bytes, stored server-side only as SHA-256 hex.
 * SHA-256 (rather than bcrypt) fits because they're random keys, not human
 * passwords: there's nothing to brute-force.
 */
export function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/**
 * The label of the stored hash `provided` matches, or null. Compares against every
 * stored hash in constant time, so timing reveals neither whether nor which one
 * matched.
 */
export function matchKey(
  provided: string | undefined,
  hashes: ReadonlyMap<string, string>,
): string | null {
  if (!provided) return null;
  const digest = Buffer.from(hashKey(provided), 'hex');
  let match: string | null = null;
  for (const [stored, label] of hashes) {
    if (timingSafeEqual(digest, Buffer.from(stored, 'hex'))) match = label;
  }
  return match;
}
