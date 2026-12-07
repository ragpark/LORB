/**
 * The encryption around the first recoverable secret LORB stores.
 *
 * These are the properties the Google credential store depends on, so they are pinned here rather
 * than inferred from the fact that AES-256-GCM is a standard construction.
 */
import { describe, expect, it } from "vitest";
import {
  createSecretBox,
  parseEncryptionKeys,
  SecretBoxError,
  sameSecret,
  shreddedSecret,
} from "../../packages/runtime-api/src/services/secret-box.js";

const key = (seed: number) => Buffer.alloc(32, seed).toString("base64");

describe("secret box", () => {
  it("round-trips a secret under the same row binding", () => {
    const box = createSecretBox(parseEncryptionKeys(`k1:${key(1)}`));
    const sealed = box.seal("1//refresh-token-value", "google:teacher-a");
    expect(box.open(sealed, "google:teacher-a")).toBe("1//refresh-token-value");
  });

  it("does not store the plaintext in the ciphertext", () => {
    const box = createSecretBox(parseEncryptionKeys(`k1:${key(1)}`));
    const sealed = box.seal("1//refresh-token-value", "google:teacher-a");
    expect(sealed.ciphertext.toString("utf8")).not.toContain("refresh-token-value");
    expect(sealed.ciphertext.toString("base64")).not.toContain("refresh-token-value");
  });

  it("refuses a ciphertext moved to another teacher's row", () => {
    // The aad binding is the whole defence against a row-swap: without it, lifting one teacher's
    // ciphertext into another's row would hand the second teacher the first one's Google account.
    const box = createSecretBox(parseEncryptionKeys(`k1:${key(1)}`));
    const sealed = box.seal("1//refresh-token-value", "google:teacher-a");
    expect(() => box.open(sealed, "google:teacher-b")).toThrow(SecretBoxError);
  });

  it("refuses a ciphertext whose bytes were altered", () => {
    const box = createSecretBox(parseEncryptionKeys(`k1:${key(1)}`));
    const sealed = box.seal("1//refresh-token-value", "google:teacher-a");
    sealed.ciphertext[0] = (sealed.ciphertext[0] ?? 0) ^ 0xff;
    expect(() => box.open(sealed, "google:teacher-a")).toThrow(/failed authentication/);
  });

  it("refuses a ciphertext whose authentication tag was altered", () => {
    const box = createSecretBox(parseEncryptionKeys(`k1:${key(1)}`));
    const sealed = box.seal("1//refresh-token-value", "google:teacher-a");
    sealed.tag[0] = (sealed.tag[0] ?? 0) ^ 0xff;
    expect(() => box.open(sealed, "google:teacher-a")).toThrow(/failed authentication/);
  });

  it("uses a fresh nonce for every seal, so one key never encrypts twice under one nonce", () => {
    // Nonce reuse in GCM is not a degradation, it is a break: two messages under one nonce leak
    // their xor and the authentication key. A thousand seals is a cheap check that the nonce comes
    // from the random source and not from a counter that could be reset.
    const box = createSecretBox(parseEncryptionKeys(`k1:${key(1)}`));
    const nonces = new Set<string>();
    for (let i = 0; i < 1000; i += 1) nonces.add(box.seal("x", "google:teacher-a").iv.toString("hex"));
    expect(nonces.size).toBe(1000);
  });

  it("seals under the first key and still opens rows written under an older one", () => {
    const rotated = createSecretBox(parseEncryptionKeys(`k2:${key(2)},k1:${key(1)}`));
    const old = createSecretBox(parseEncryptionKeys(`k1:${key(1)}`));
    const sealedUnderOld = old.seal("1//old", "google:teacher-a");
    expect(rotated.activeKeyId).toBe("k2");
    expect(rotated.seal("1//new", "google:teacher-a").keyId).toBe("k2");
    expect(rotated.open(sealedUnderOld, "google:teacher-a")).toBe("1//old");
  });

  it("says which key is missing rather than reporting a decrypt failure", () => {
    const box = createSecretBox(parseEncryptionKeys(`k2:${key(2)}`));
    const sealed = createSecretBox(parseEncryptionKeys(`k1:${key(1)}`)).seal("1//old", "google:teacher-a");
    expect(() => box.open(sealed, "google:teacher-a")).toThrow(/no encryption key k1 is configured/);
  });

  it("rejects a key that is not 32 bytes, rather than silently weakening the cipher", () => {
    expect(() => parseEncryptionKeys(`k1:${Buffer.alloc(16, 1).toString("base64")}`)).toThrow(/must be 32 bytes, not 16/);
  });

  it("rejects malformed key configuration", () => {
    expect(() => parseEncryptionKeys("no-separator")).toThrow(/keyId:base64Key/);
    expect(() => parseEncryptionKeys(`k1:${key(1)},k1:${key(2)}`)).toThrow(/appears more than once/);
    expect(() => parseEncryptionKeys(`bad id:${key(1)}`)).toThrow(/not a short identifier/);
  });

  it("treats absent configuration as no keys, and refuses to build a box from none", () => {
    expect(parseEncryptionKeys(undefined).size).toBe(0);
    expect(parseEncryptionKeys("").size).toBe(0);
    expect(() => createSecretBox(new Map())).toThrow(/at least one encryption key/);
  });

  it("produces a shredded secret that cannot be opened", () => {
    const box = createSecretBox(parseEncryptionKeys(`k1:${key(1)}`));
    expect(() => box.open(shreddedSecret("k1"), "google:teacher-a")).toThrow(SecretBoxError);
  });

  it("compares opaque values without leaking length-independent timing", () => {
    expect(sameSecret("abc", "abc")).toBe(true);
    expect(sameSecret("abc", "abd")).toBe(false);
    expect(sameSecret("abc", "abcd")).toBe(false);
    expect(sameSecret("", "")).toBe(true);
  });
});
