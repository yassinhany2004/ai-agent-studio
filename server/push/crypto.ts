import crypto from 'node:crypto';

/**
 * Web Push (RFC 8030) message encryption (RFC 8291) and VAPID signing (RFC 8292),
 * written against Node's own crypto so a deployment needs no extra dependency.
 *
 * The values below are the ones the RFC names, kept in the RFC's spelling so the
 * Appendix A test vector can be checked line for line (see scripts/push-vector.mjs).
 */

export interface PushTarget {
  endpoint: string;
  /** The browser's public key, base64url, uncompressed P-256 point. */
  p256dh: string;
  /** The browser's authentication secret, base64url, 16 bytes. */
  auth: string;
}

export interface VapidPair {
  /** base64url uncompressed public point - what the page subscribes with. */
  publicKey: string;
  /** JWK of the private key, JSON text. */
  privateJwk: string;
  subject: string;
}

const RECORD_SIZE = 4096;
const hkdf = (key: Buffer, data: Buffer): Buffer => crypto.createHmac('sha256', key).update(data).digest();

export function b64u(buf: Buffer): string {
  return buf.toString('base64url');
}

export function fromB64u(value: string): Buffer {
  return Buffer.from(String(value || '').replace(/\s+/g, ''), 'base64url');
}

/** Uncompressed P-256 point from a JWK's x/y. */
export function publicPointFromJwk(jwk: crypto.JsonWebKey): Buffer {
  return Buffer.concat([Buffer.from([0x04]), fromB64u(String(jwk.x)), fromB64u(String(jwk.y))]);
}

/**
 * Encrypts one push message for one subscription. Returns the whole request body:
 * the aes128gcm header (salt, record size, key id) followed by the ciphertext.
 */
export function encryptPayload(
  plaintext: Buffer,
  target: PushTarget,
  opts: { salt?: Buffer; ecdh?: crypto.ECDH } = {},
): Buffer {
  const uaPublic = fromB64u(target.p256dh);
  if (uaPublic.length !== 65) throw new Error('push subscription key must be an uncompressed P-256 point');
  const authSecret = fromB64u(target.auth);
  if (authSecret.length !== 16) throw new Error('push subscription auth secret must be 16 bytes');

  // A caller may pass a key pair it already holds (the RFC test vector does).
  const ecdh = opts.ecdh || crypto.createECDH('prime256v1');
  if (!opts.ecdh) ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  const salt = opts.salt || crypto.randomBytes(16);

  // RFC 8291 §3.3-3.4: combine the ECDH secret and the auth secret into the IKM.
  const prkKey = hkdf(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'ascii'), uaPublic, asPublic]);
  const ikm = hkdf(prkKey, Buffer.concat([keyInfo, Buffer.from([1])]));

  // RFC 8188: the content encryption key and nonce for this record.
  const prk = hkdf(salt, ikm);
  const cek = hkdf(prk, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0', 'ascii'), Buffer.from([1])])).subarray(0, 16);
  const nonce = hkdf(prk, Buffer.concat([Buffer.from('Content-Encoding: nonce\0', 'ascii'), Buffer.from([1])])).subarray(0, 12);

  // A single record ends with the 0x02 padding delimiter.
  const record = Buffer.concat([plaintext, Buffer.from([2])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(record), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.alloc(16 + 4 + 1 + 65);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(asPublic.length, 20);
  asPublic.copy(header, 21);
  return Buffer.concat([header, ciphertext]);
}

export function generateVapid(subject: string): VapidPair {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const priv = privateKey.export({ format: 'jwk' });
  const pub = publicKey.export({ format: 'jwk' });
  return { publicKey: b64u(publicPointFromJwk(pub)), privateJwk: JSON.stringify(priv), subject };
}

/** The Authorization header value for one push request. */
export function vapidHeader(endpoint: string, pair: VapidPair, now: number = Date.now()): string {
  const header = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' }), 'utf8'));
  const claims = b64u(
    Buffer.from(
      JSON.stringify({
        aud: new URL(endpoint).origin,
        exp: Math.floor(now / 1000) + 12 * 60 * 60,
        sub: pair.subject,
      }),
      'utf8',
    ),
  );
  const signingInput = `${header}.${claims}`;
  const key = crypto.createPrivateKey({ key: JSON.parse(pair.privateJwk), format: 'jwk' });
  const signature = crypto.sign('sha256', Buffer.from(signingInput, 'ascii'), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${signingInput}.${b64u(signature)}, k=${pair.publicKey}`;
}
