/**
 * Client-side sealing for locked chats.
 *
 * The passphrase never leaves the browser and is never sent to the server. It is
 * stretched with PBKDF2-SHA-256 into a 256-bit AES-GCM key that lives only in
 * this tab's memory, and every stored chat string is sealed here before it is
 * uploaded. The server receives ciphertext and a random salt; it has nothing to
 * derive the key from.
 *
 * Losing the passphrase means the stored chats are gone: there is no recovery
 * code, no escrow and no server-side copy. That is the point, and the UI says it
 * out loud before the first lock.
 */

const SEAL_PREFIX = 'enc:v1:';
const KDF_ITERATIONS = 600_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const SEAL_MARKER = SEAL_PREFIX;
export const KDF_ROUNDS = KDF_ITERATIONS;

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/');
  const pad = padded.length % 4 === 0 ? '' : '='.repeat(4 - (padded.length % 4));
  const bin = atob(padded + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomSalt(): string {
  const salt = new Uint8Array(new ArrayBuffer(SALT_BYTES));
  crypto.getRandomValues(salt);
  return toBase64Url(salt);
}

/** True when a stored string is ciphertext produced by this module. */
export function isSealed(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith(SEAL_PREFIX);
}

/**
 * PBKDF2-SHA-256 over the passphrase. 600k rounds is the OWASP 2023 floor for
 * this PRF; it costs a fraction of a second in the browser and a lot of work per
 * guess for anyone holding a copy of the database.
 */
export async function deriveKey(passphrase: string, salt: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', encoder.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: fromBase64Url(salt) as unknown as BufferSource, iterations: KDF_ITERATIONS, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function sealText(key: CryptoKey, plaintext: string): Promise<string> {
  const iv = new Uint8Array(new ArrayBuffer(IV_BYTES));
  crypto.getRandomValues(iv);
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as unknown as BufferSource }, key, encoder.encode(plaintext));
  return `${SEAL_PREFIX}${toBase64Url(iv)}.${toBase64Url(new Uint8Array(cipher))}`;
}

/** Returns null when the blob cannot be opened with this key (wrong passphrase or tampered). */
export async function openText(key: CryptoKey, blob: string | null | undefined): Promise<string | null> {
  if (!blob) return '';
  if (!isSealed(blob)) return blob;
  const body = blob.slice(SEAL_PREFIX.length);
  const dot = body.indexOf('.');
  if (dot <= 0) return null;
  try {
    const iv = fromBase64Url(body.slice(0, dot));
    const data = fromBase64Url(body.slice(dot + 1));
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv as unknown as BufferSource }, key, data as unknown as BufferSource);
    return decoder.decode(plain);
  } catch {
    return null;
  }
}

/** A fixed token sealed under the key: opening it is how the browser checks a passphrase. */
export const VERIFIER_TEXT = 'ai-agent-studio:lock-verifier:v1';

export async function makeVerifier(key: CryptoKey): Promise<string> {
  return sealText(key, VERIFIER_TEXT);
}

export async function checkVerifier(key: CryptoKey, verifier: string): Promise<boolean> {
  const opened = await openText(key, verifier);
  return opened === VERIFIER_TEXT;
}
