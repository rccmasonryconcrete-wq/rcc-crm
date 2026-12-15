import { randomBytes, scryptSync, timingSafeEqual, createHash } from "crypto";

// Password hashing for per-user login credentials (admins + workers).
// Format: `scrypt:<salt-hex>:<hash-hex>` so the scheme is self-describing
// and can be rotated later without a schema change.

const KEY_LEN = 64;

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, KEY_LEN).toString("hex");
  return `scrypt:${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string | null | undefined): boolean {
  if (!stored) return false;
  const parts = stored.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, expectedHex] = parts;
  try {
    const actual = scryptSync(password, salt!, KEY_LEN);
    const expected = Buffer.from(expectedHex!, "hex");
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// Legacy worker PIN hashes (workers.pin_hash) are unsalted SHA-256; only
// used to verify the one-time setup code during password migration.
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

// One-time worker setup codes: high-entropy, human-typable. 10 chars from a
// 32-symbol unambiguous alphabet = 50 bits of entropy — unguessable within
// any realistic first-login window (vs. the old 4-digit PINs). Grouped as
// XXXXX-XXXXX for readability.
const SETUP_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no I/L/O/0/1
export function generateSetupCode(): string {
  const bytes = randomBytes(10);
  let out = "";
  for (let i = 0; i < 10; i++) {
    out += SETUP_CODE_ALPHABET[bytes[i]! % SETUP_CODE_ALPHABET.length];
    if (i === 4) out += "-";
  }
  return out;
}
