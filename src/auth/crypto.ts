import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** Parses TOKEN_ENCRYPTION_KEY (base64 of exactly 32 bytes). Throws a message that never contains the value. */
export function parseEncryptionKey(value: string | undefined, name = 'TOKEN_ENCRYPTION_KEY'): Buffer {
  if (!value) throw new Error(`${name} is required (32 random bytes, base64: openssl rand -base64 32)`);
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32) throw new Error(`${name} must be 32 bytes encoded as base64 (got ${key.length} bytes)`);
  return key;
}

/** Parses a shared HMAC key such as MCP_REQUEST_STATE_KEY: at least 32 bytes once base64-decoded. */
export function requireStrongKey(value: string | undefined, name: string): string {
  if (!value) throw new Error(`${name} is required (openssl rand -base64 32)`);
  if (Buffer.from(value, 'base64').length < 32) throw new Error(`${name} must be at least 32 bytes (base64)`);
  return value;
}

const b64u = (b: Buffer) => b.toString('base64url');

/** AES-256-GCM, versioned: `v1:<iv>:<ciphertext>:<tag>` (base64url parts). */
export function encrypt(key: Buffer, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `v1:${b64u(iv)}:${b64u(ct)}:${b64u(cipher.getAuthTag())}`;
}

export function decrypt(key: Buffer, payload: string): string {
  const [version, iv, ct, tag] = payload.split(':');
  if (version !== 'v1' || !iv || ct === undefined || !tag) throw new Error('Unsupported ciphertext format');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
}

export const randomToken = (bytes = 32) => b64u(randomBytes(bytes));

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** Constant-time comparison of two strings of any length (compares their SHA-256 digests). */
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

/** RFC 7636 S256: base64url(sha256(verifier)). */
export const pkceChallenge = (verifier: string) => b64u(createHash('sha256').update(verifier).digest());

/** RFC 7636: 43-128 chars of [A-Za-z0-9-._~]. */
export const isValidVerifier = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9\-._~]{43,128}$/.test(v);
export const isValidChallenge = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9\-_]{43}$/.test(v);
