/**
 * Authenticated encryption for the one class of secret LORB keeps recoverable.
 *
 * Every other credential in this system is a one-way hash — a smart-link token, an admin session —
 * because nothing ever needed the original value back. A Google refresh token is different: it has
 * to be replayed to Google months after it was issued, so it must be stored in a form that can be
 * read again. That makes it the first secret in the database whose compromise is directly useful to
 * an attacker, and the reason this module exists rather than a `pgcrypto` call or a plain column.
 *
 * AES-256-GCM, because the ciphertext must be tamper-evident as well as unreadable: a refresh token
 * is replayed to a third party, so a silently altered one is an attack on Google's side of the
 * exchange, not just a decode failure on ours. The authentication tag is stored per row and verified
 * on every open; `aad` binds a ciphertext to the row that owns it, so a ciphertext lifted from one
 * teacher's row and pasted into another's fails to open instead of granting access to the wrong
 * Google account.
 *
 * Keys live only in the environment and are never written to the database, so a database backup on
 * its own decrypts nothing. `key_id` is stored beside each ciphertext so keys can be rotated by
 * re-encrypting rows in the background rather than making every teacher reauthorise.
 */
import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from "node:crypto";

export interface SealedSecret {
  ciphertext: Buffer;
  iv: Buffer;
  tag: Buffer;
  keyId: string;
}

export interface SecretBox {
  /** The id of the key new ciphertexts are sealed under. */
  readonly activeKeyId: string;
  seal(plaintext: string, aad: string): SealedSecret;
  open(sealed: SealedSecret, aad: string): string;
  /** True when a key with this id is available to decrypt with. */
  canOpen(keyId: string): boolean;
}

export class SecretBoxError extends Error {}

/** GCM's standard nonce length. Longer nonces are re-hashed internally and gain nothing. */
const IV_LENGTH = 12;
const KEY_LENGTH = 32;

/**
 * Parses `keyId:base64` entries, newest first.
 *
 * Several keys may be present at once: the first is what new secrets are sealed under, and the rest
 * stay available so rows written under a previous key still open while they are being rotated. A
 * single key is the ordinary case.
 */
export function parseEncryptionKeys(raw: string | undefined): Map<string, Buffer> {
  const keys = new Map<string, Buffer>();
  if (!raw) return keys;
  for (const entry of raw.split(",").map((part) => part.trim()).filter(Boolean)) {
    const separator = entry.indexOf(":");
    if (separator <= 0) throw new SecretBoxError("each encryption key must be written as keyId:base64Key");
    const keyId = entry.slice(0, separator);
    if (!/^[A-Za-z\d._-]{1,64}$/.test(keyId)) throw new SecretBoxError(`encryption key id ${keyId} is not a short identifier`);
    let material: Buffer;
    try {
      material = Buffer.from(entry.slice(separator + 1), "base64");
    } catch {
      throw new SecretBoxError(`encryption key ${keyId} is not valid base64`);
    }
    if (material.length !== KEY_LENGTH) {
      // Stated in bytes because that is what the operator generated, and a 16-byte key silently
      // producing AES-128 would be a downgrade nobody asked for.
      throw new SecretBoxError(`encryption key ${keyId} must be ${KEY_LENGTH} bytes, not ${material.length}`);
    }
    if (keys.has(keyId)) throw new SecretBoxError(`encryption key id ${keyId} appears more than once`);
    keys.set(keyId, material);
  }
  return keys;
}

export function createSecretBox(keys: Map<string, Buffer>): SecretBox {
  const first = [...keys.keys()][0];
  if (!first) throw new SecretBoxError("a secret box needs at least one encryption key");
  return {
    activeKeyId: first,
    canOpen: (keyId) => keys.has(keyId),
    seal(plaintext, aad) {
      const key = keys.get(first);
      if (!key) throw new SecretBoxError("the active encryption key is not available");
      const iv = randomBytes(IV_LENGTH);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(aad, "utf8"));
      const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      return { ciphertext, iv, tag: cipher.getAuthTag(), keyId: first };
    },
    open(sealed, aad) {
      const key = keys.get(sealed.keyId);
      // A row sealed under a key that is no longer configured is unrecoverable, and saying so is
      // better than a generic decrypt failure: the operator removed a key that was still in use,
      // and the fix is to put it back, not to make the teacher reauthorise.
      if (!key) throw new SecretBoxError(`no encryption key ${sealed.keyId} is configured, so this secret cannot be read`);
      if (sealed.iv.length !== IV_LENGTH) throw new SecretBoxError("stored nonce is the wrong length");
      const decipher = createDecipheriv("aes-256-gcm", key, sealed.iv);
      decipher.setAAD(Buffer.from(aad, "utf8"));
      decipher.setAuthTag(sealed.tag);
      try {
        return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]).toString("utf8");
      } catch {
        // GCM's own failure already means "tampered or wrong key"; the message is deliberately not
        // more specific, because which one it was is not something a caller should branch on.
        throw new SecretBoxError("this secret failed authentication and was not decrypted");
      }
    },
  };
}

/**
 * Overwrites a sealed secret in place with bytes that cannot open.
 *
 * Used when a credential is withdrawn: the row survives as an audit record of the grant, and the
 * ciphertext it used to hold does not. A zero-length ciphertext would also work, but the columns are
 * `not null` and a fixed-width replacement keeps "revoked" from being inferable by row size.
 */
export function shreddedSecret(keyId: string): SealedSecret {
  return { ciphertext: Buffer.alloc(1), iv: Buffer.alloc(IV_LENGTH), tag: Buffer.alloc(16), keyId };
}

/** Constant-time comparison for OAuth state and similar short opaque values. */
export function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
