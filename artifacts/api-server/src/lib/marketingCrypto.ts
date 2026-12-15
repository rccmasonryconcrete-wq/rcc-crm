import crypto from "node:crypto";

// AES-256-GCM encryption for social platform OAuth tokens stored in
// marketing_tokens. The key is derived (scrypt) from MARKETING_TOKEN_KEY
// when set, otherwise from SESSION_SECRET — so tokens are never stored in
// plaintext even without extra configuration. Ciphertext format:
// base64(iv).base64(authTag).base64(data)

function keyMaterial(): string {
  const source = process.env.MARKETING_TOKEN_KEY || process.env.SESSION_SECRET;
  if (!source) {
    throw new Error(
      "MARKETING_TOKEN_KEY (or SESSION_SECRET) must be set to encrypt social platform tokens",
    );
  }
  return source;
}

let cachedKey: Buffer | null = null;
function getKey(): Buffer {
  if (!cachedKey) {
    cachedKey = crypto.scryptSync(keyMaterial(), "rcc-marketing-tokens", 32);
  }
  return cachedKey;
}

export function encryptToken(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getKey(), iv);
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64")}.${tag.toString("base64")}.${data.toString("base64")}`;
}

export function decryptToken(ciphertext: string): string {
  const [ivB64, tagB64, dataB64] = ciphertext.split(".");
  if (!ivB64 || !tagB64 || !dataB64) throw new Error("Malformed encrypted token");
  const decipher = crypto.createDecipheriv("aes-256-gcm", getKey(), Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64")),
    decipher.final(),
  ]).toString("utf8");
}
