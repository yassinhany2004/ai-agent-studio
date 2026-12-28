import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const VERSION = 'v1';

/**
 * AES-256-GCM vault for API keys. The 32-byte master key is either provided via
 * AI_AGENT_STUDIO_MASTER_KEY or generated once in <dataDir>/master.key (0600).
 * Plaintext keys never leave this module except when building the Authorization
 * header for the provider the user explicitly configured.
 */
export class Vault {
  private readonly key: Buffer;

  constructor(dataDir: string, envKey?: string) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    if (envKey) {
      const parsed = parseMasterKey(envKey);
      if (!parsed) throw new Error('AI_AGENT_STUDIO_MASTER_KEY must be 32 bytes encoded as hex or base64');
      this.key = parsed;
      return;
    }
    const keyFile = path.join(dataDir, 'master.key');
    if (fs.existsSync(keyFile)) {
      const raw = fs.readFileSync(keyFile, 'utf8').trim();
      const parsed = parseMasterKey(raw);
      if (!parsed) throw new Error(`Invalid master key file: ${keyFile}`);
      this.key = parsed;
    } else {
      this.key = crypto.randomBytes(32);
      fs.writeFileSync(keyFile, this.key.toString('base64'), { mode: 0o600 });
      try {
        fs.chmodSync(keyFile, 0o600);
      } catch {
        /* best effort on unusual filesystems */
      }
    }
  }

  encrypt(plaintext: string): string {
    if (!plaintext) return '';
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [VERSION, iv.toString('base64url'), tag.toString('base64url'), ciphertext.toString('base64url')].join('.');
  }

  decrypt(blob: string | null | undefined): string {
    if (!blob) return '';
    const parts = blob.split('.');
    if (parts.length !== 4 || parts[0] !== VERSION) throw new Error('Unsupported secret format');
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  }
}

function parseMasterKey(value: string): Buffer | null {
  const trimmed = value.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, 'hex');
  try {
    const buf = Buffer.from(trimmed, 'base64');
    if (buf.length === 32) return buf;
  } catch {
    /* ignore */
  }
  return null;
}

/** Returns a display-safe hint. Never returns the full key. */
export function maskSecret(secret: string | null | undefined): string {
  if (!secret) return '';
  if (secret.length >= 12) return `••••••••${secret.slice(-4)}`;
  if (secret.length >= 4) return `••••${secret.slice(-2)}`;
  return '••••';
}

/** Removes any accidental echo of a secret from untrusted error text. */
export function scrubSecret(text: string, secret?: string | null): string {
  let out = String(text || '');
  if (secret && secret.length >= 4) out = out.split(secret).join('[redacted]');
  out = out.replace(/\b(sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,})\b/g, '[redacted]');
  return out;
}
