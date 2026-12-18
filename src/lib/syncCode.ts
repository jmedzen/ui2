/**
 * Sync codes (shared by the browser and the /api/sync route).
 *
 * 16 characters from a 31-letter alphabet without look-alikes (no 0/O, 1/I/L),
 * grouped by four: about 79 random bits, far beyond guessing.
 */
export const SYNC_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const GROUP = `[${SYNC_ALPHABET}]{4}`;
export const SYNC_CODE_PATTERN = new RegExp(`^${GROUP}-${GROUP}-${GROUP}-${GROUP}$`);

/** Upper-cases, drops spaces and fixes the dashes of a typed code. */
export function normalizeSyncCode(input: string): string {
  const compact = (input || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (compact.length !== 16) return compact;
  return compact.match(/.{4}/g)!.join('-');
}

export function isValidSyncCode(code: string): boolean {
  return SYNC_CODE_PATTERN.test(code);
}

/** A new random code (crypto-strong). */
export function generateSyncCode(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < 16; i += 1) {
    out += SYNC_ALPHABET[bytes[i] % SYNC_ALPHABET.length];
    if (i % 4 === 3 && i < 15) out += '-';
  }
  return out;
}

/** Hex SHA-256, the row key on the server. */
export async function syncCodeId(code: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`fayun-sync:${code}`));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Largest stored sync payload, in UTF-8 bytes of the JSON text (audit S1, B5).
 *
 * Counted in bytes, not characters: Chinese notes take three bytes a
 * character, and D1 refuses a row above 2 MB. Together with SYNC_MAX_VAULTS
 * this bounds the sync table to about 115 MB, under a quarter of the Free
 * plan's 500 MB database.
 */
export const MAX_SYNC_BYTES = 384 * 1024;
/** Most vaults kept at once (configurable with the SYNC_MAX_VAULTS var). */
export const SYNC_MAX_VAULTS = 300;
/** Most new vaults per Taipei day (SYNC_MAX_NEW_PER_DAY var). */
export const SYNC_MAX_NEW_PER_DAY = 40;
/**
 * Most new vaults one IP address may create per Taipei day (SYNC_MAX_NEW_PER_IP
 * var; audit 2026-12-18, N1). Without it one caller could take the whole
 * day's SYNC_MAX_NEW_PER_DAY and, within about eight days, all SYNC_MAX_VAULTS,
 * locking every new reader out of sync. A reader sets up one code, so 3 leaves
 * room for a mistake or a household sharing one connection.
 */
export const SYNC_MAX_NEW_PER_IP = 3;
/**
 * A vault still at its first version (never written again after it was
 * created) that no device has used for this long is deleted by the daily
 * maintenance, so codes created and abandoned do not hold a place for 90 days.
 * A device that still has the code simply creates it again on its next sync.
 */
export const SYNC_UNUSED_NEW_DAYS = 7;
/** A vault no device has used for this long is deleted by the daily maintenance. */
export const SYNC_RETENTION_DAYS = 90;
/** `last_seen` is refreshed at most this often, to keep pulls free of D1 writes. */
export const SYNC_SEEN_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** UTF-8 length of a string. */
export function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}
