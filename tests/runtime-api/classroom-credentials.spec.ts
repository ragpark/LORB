/**
 * The Google credential store, against Postgres.
 *
 * Needs Postgres with the migrations applied (`pnpm db:setup`). The properties here are about what
 * happens to a recoverable secret in a real table — that the plaintext is not in it, that a row
 * cannot be moved between teachers, that a withdrawn grant leaves nothing behind — so an in-memory
 * double would not exercise any of them.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import {
  createCredentialStore,
  CredentialError,
  type CredentialStore,
} from "../../packages/runtime-api/src/services/classroom-credentials.js";
import { parseEncryptionKeys } from "../../packages/runtime-api/src/services/secret-box.js";
import { GoogleApiError, type TokenResponse } from "../../packages/runtime-api/src/services/classroom-client.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://lorb:lorb@localhost:5432/lorb";
const keys = (spec: string) => parseEncryptionKeys(spec);
const KEY_1 = `k1:${Buffer.alloc(32, 1).toString("base64")}`;
const KEY_2 = `k2:${Buffer.alloc(32, 2).toString("base64")}`;

const tokens = (over: Partial<TokenResponse> = {}): TokenResponse => ({
  accessToken: "access-token-value",
  refreshToken: "1//refresh-token-value",
  expiresInSeconds: 3600,
  grantedScopes: ["https://www.googleapis.com/auth/classroom.courses.readonly"],
  googleSubject: "google-sub-1",
  ...over,
});

/** A Google stub recording what it was asked, so refresh and revoke can be observed. */
function googleStub(over: Partial<Record<"refresh" | "revoke", unknown>> = {}) {
  const seen = { refreshed: [] as string[], revoked: [] as string[] };
  return {
    seen,
    client: {
      refreshAccessToken: async ({ refreshToken }: { refreshToken: string }) => {
        seen.refreshed.push(refreshToken);
        if (over.refresh instanceof Error) throw over.refresh;
        return (over.refresh as TokenResponse) ?? tokens({ refreshToken: undefined, accessToken: "refreshed-access" });
      },
      revoke: async (token: string) => {
        seen.revoked.push(token);
        if (over.revoke instanceof Error) throw over.revoke;
      },
    } as never,
  };
}

describe("Google credential store", () => {
  let pool: pg.Pool;
  let teacher: string;

  beforeAll(() => { pool = new pg.Pool({ connectionString: DATABASE_URL }); });
  afterAll(async () => { await pool.end(); });
  beforeEach(() => { teacher = `teacher-${randomUUID()}`; });

  const storeWith = (google: { client: never }, keySpec = KEY_1, now?: () => number): CredentialStore =>
    createCredentialStore({
      pool: () => pool, client: google.client, encryptionKeys: keys(keySpec),
      clientId: "cid", clientSecret: "csecret", ...(now ? { now } : {}),
    });

  it("stores no plaintext refresh token in the row", async () => {
    const store = storeWith(googleStub());
    await store.save(teacher, tokens());
    const row = (await pool.query("select * from google_credential where teacher_pseudonym = $1", [teacher])).rows[0];
    // Every column, concatenated: the token must not appear anywhere in the row, under any encoding.
    const everything = Object.values(row as Record<string, unknown>)
      .map((value) => (Buffer.isBuffer(value) ? value.toString("binary") + value.toString("base64") : String(value)))
      .join("|");
    expect(everything).not.toContain("refresh-token-value");
    expect(everything).not.toContain("1//");
    expect(row.key_id).toBe("k1");
  });

  it("returns an access token by refreshing the stored grant", async () => {
    const google = googleStub();
    const store = storeWith(google);
    await store.save(teacher, tokens());
    expect(await store.accessTokenFor(teacher)).toBe("refreshed-access");
    expect(google.seen.refreshed).toEqual(["1//refresh-token-value"]);
  });

  it("caches the access token, then refreshes again once it is near expiry", async () => {
    const google = googleStub();
    let clock = 1_000_000;
    const store = storeWith(google, KEY_1, () => clock);
    await store.save(teacher, tokens());
    await store.accessTokenFor(teacher);
    await store.accessTokenFor(teacher);
    expect(google.seen.refreshed).toHaveLength(1);
    // Inside the hour but within the expiry margin: a token that would die mid-call is not reused.
    clock += 3600_000 - 30_000;
    await store.accessTokenFor(teacher);
    expect(google.seen.refreshed).toHaveLength(2);
  });

  it("never exposes the refresh token through the connection description", async () => {
    const store = storeWith(googleStub());
    await store.save(teacher, tokens());
    const summary = await store.describe(teacher);
    expect(summary.connected).toBe(true);
    expect(summary.grantedScopes).toEqual(["https://www.googleapis.com/auth/classroom.courses.readonly"]);
    expect(JSON.stringify(summary)).not.toContain("refresh-token-value");
    expect(Object.keys(summary)).not.toContain("refreshToken");
  });

  it("refuses a ciphertext moved into another teacher's row", async () => {
    // The row-binding check, end to end: the database is where a ciphertext could actually be moved.
    const store = storeWith(googleStub());
    const other = `teacher-${randomUUID()}`;
    await store.save(teacher, tokens());
    await store.save(other, tokens({ refreshToken: "1//other-token" }));
    await pool.query(
      `update google_credential a
          set refresh_token_ciphertext = b.refresh_token_ciphertext,
              refresh_token_iv = b.refresh_token_iv, refresh_token_tag = b.refresh_token_tag
         from google_credential b
        where a.teacher_pseudonym = $1 and b.teacher_pseudonym = $2`,
      [other, teacher],
    );
    await expect(store.accessTokenFor(other)).rejects.toMatchObject({ code: "CLASSROOM_CREDENTIAL_UNREADABLE" });
  });

  it("keeps the stored token when a reauthorisation returns none", async () => {
    // Google only issues a refresh token on first consent. Overwriting with nothing here would
    // disconnect the teacher at the exact moment they were reconnecting.
    const google = googleStub();
    const store = storeWith(google);
    await store.save(teacher, tokens());
    await store.save(teacher, tokens({ refreshToken: undefined, grantedScopes: ["a", "b"] }));
    const summary = await store.describe(teacher);
    expect(summary.grantedScopes).toEqual(["a", "b"]);
    await store.accessTokenFor(teacher);
    expect(google.seen.refreshed).toEqual(["1//refresh-token-value"]);
  });

  it("refuses a first authorisation that carries no refresh token", async () => {
    const store = storeWith(googleStub());
    await expect(store.save(teacher, tokens({ refreshToken: undefined })))
      .rejects.toMatchObject({ code: "CLASSROOM_NO_REFRESH_TOKEN" });
  });

  it("persists a replacement refresh token issued during a refresh", async () => {
    const google = googleStub({ refresh: tokens({ refreshToken: "1//rotated", accessToken: "a2" }) });
    const store = storeWith(google);
    await store.save(teacher, tokens());
    await store.accessTokenFor(teacher);
    store.forgetCachedAccess(teacher);
    await store.accessTokenFor(teacher);
    expect(google.seen.refreshed).toEqual(["1//refresh-token-value", "1//rotated"]);
  });

  it("marks the grant revoked when Google rejects it, instead of retrying a dead credential", async () => {
    const google = googleStub({ refresh: new GoogleApiError("Token revoked", 400, "invalid_grant") });
    const store = storeWith(google);
    await store.save(teacher, tokens());
    await expect(store.accessTokenFor(teacher)).rejects.toMatchObject({ code: "CLASSROOM_REAUTHORISATION_REQUIRED" });
    expect((await store.describe(teacher)).connected).toBe(false);
  });

  it("withdraws at Google before forgetting locally, and shreds the ciphertext", async () => {
    const google = googleStub();
    const store = storeWith(google);
    await store.save(teacher, tokens());
    const result = await store.disconnect(teacher);
    expect(result.revokedAtGoogle).toBe(true);
    expect(google.seen.revoked).toEqual(["1//refresh-token-value"]);
    const row = (await pool.query("select * from google_credential where teacher_pseudonym = $1", [teacher])).rows[0];
    expect(row.revoked_at).not.toBeNull();
    expect(row.granted_scopes).toEqual([]);
    expect(row.refresh_token_ciphertext.length).toBeLessThanOrEqual(1);
    expect((await store.describe(teacher)).connected).toBe(false);
  });

  it("still shreds locally when Google cannot be reached to revoke", async () => {
    // The teacher asked this platform to stop holding the credential. That part happens regardless.
    const google = googleStub({ revoke: new GoogleApiError("unreachable", 503) });
    const store = storeWith(google);
    await store.save(teacher, tokens());
    const result = await store.disconnect(teacher);
    expect(result.revokedAtGoogle).toBe(false);
    expect(result.detail).toContain("unreachable");
    expect((await store.describe(teacher)).connected).toBe(false);
  });

  it("reports a grant sealed under a retired key as unreadable rather than as working", async () => {
    const underK1 = storeWith(googleStub(), KEY_1);
    await underK1.save(teacher, tokens());
    const underK2Only = storeWith(googleStub(), KEY_2);
    const summary = await underK2Only.describe(teacher);
    expect(summary.connected).toBe(true);
    expect(summary.unreadable).toBe(true);
    await expect(underK2Only.accessTokenFor(teacher)).rejects.toMatchObject({ code: "CLASSROOM_CREDENTIAL_UNREADABLE" });
  });

  it("opens a grant sealed under a previous key while it is being rotated", async () => {
    const underK1 = storeWith(googleStub(), KEY_1);
    await underK1.save(teacher, tokens());
    const rotated = storeWith(googleStub(), `${KEY_2},${KEY_1}`);
    expect((await rotated.describe(teacher)).unreadable).toBeUndefined();
    expect(await rotated.accessTokenFor(teacher)).toBe("refreshed-access");
  });

  it("reconnecting after a disconnect clears the revocation", async () => {
    const store = storeWith(googleStub());
    await store.save(teacher, tokens());
    await store.disconnect(teacher);
    await store.save(teacher, tokens({ refreshToken: "1//fresh" }));
    expect((await store.describe(teacher)).connected).toBe(true);
    expect(await store.accessTokenFor(teacher)).toBe("refreshed-access");
  });

  it("reports an unconnected account rather than inventing a token", async () => {
    const store = storeWith(googleStub());
    expect(await store.describe(teacher)).toEqual({ connected: false, grantedScopes: [] });
    await expect(store.accessTokenFor(teacher)).rejects.toBeInstanceOf(CredentialError);
    await expect(store.accessTokenFor(teacher)).rejects.toMatchObject({ code: "CLASSROOM_NOT_CONNECTED" });
  });

  it("answers scope questions from what Google granted", async () => {
    const store = storeWith(googleStub());
    await store.save(teacher, tokens({ grantedScopes: ["scope.a"] }));
    expect(await store.hasScope(teacher, "scope.a")).toBe(true);
    expect(await store.hasScope(teacher, "scope.b")).toBe(false);
  });
});
