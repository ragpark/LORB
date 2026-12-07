/**
 * The store for a teacher's Google authorisation, and the only place a refresh token is in the
 * clear.
 *
 * The shape of this module is the security boundary. Nothing it returns contains a token: callers
 * receive either a short-lived access token to put straight into one Google call, or a description
 * of the connection fit to render. A caller cannot ask for the refresh token, so no route can leak
 * it by returning more of its own state than it meant to — the usual way a credential escapes.
 *
 * The access token is deliberately not persisted. It lives an hour, so storing it would add a second
 * recoverable secret to the database to save one round trip to Google per request; it is cached in
 * memory for the life of the process instead, which survives exactly as long as it is useful.
 */
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  createSecretBox,
  SecretBoxError,
  shreddedSecret,
  type SecretBox,
} from "./secret-box.js";
import {
  GoogleApiError,
  type ClassroomClient,
  type TokenResponse,
} from "./classroom-client.js";

/** What a route may know about a connection. Deliberately holds no token of any kind. */
export interface ConnectionSummary {
  connected: boolean;
  connectedAt?: string;
  /** The scopes Google granted, so the UI can say which actions will not work. */
  grantedScopes: string[];
  /** True when the stored grant was encrypted under a key that is no longer configured. */
  unreadable?: boolean;
  /** Set when Google has rejected the stored grant and the teacher must reauthorise. */
  needsReauthorisation?: boolean;
}

export class CredentialError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "CredentialError";
    this.code = code;
  }
}

interface CachedAccess { token: string; expiresAtMs: number }

export interface CredentialStoreOptions {
  pool: () => Pool;
  client: ClassroomClient;
  encryptionKeys: Map<string, Buffer>;
  clientId: string;
  clientSecret: string;
  /** Overridable so the suite can test expiry without waiting an hour. */
  now?: () => number;
}

/**
 * Binds a ciphertext to the row that owns it. A ciphertext lifted from one teacher's row into
 * another's fails to decrypt rather than granting the wrong Google account.
 */
const bindingFor = (teacherPseudonym: string) => `google-credential:${teacherPseudonym}`;

/** Refresh this long before expiry, so a call does not start with a token that dies mid-flight. */
const EXPIRY_MARGIN_MS = 60_000;

export function createCredentialStore(options: CredentialStoreOptions) {
  const box: SecretBox = createSecretBox(options.encryptionKeys);
  const now = options.now ?? (() => Date.now());
  const accessCache = new Map<string, CachedAccess>();

  async function readRow(teacherPseudonym: string) {
    const result = await options.pool().query(
      `select refresh_token_ciphertext, refresh_token_iv, refresh_token_tag, key_id, granted_scopes,
              google_subject, connected_at
         from google_credential
        where teacher_pseudonym = $1 and revoked_at is null`,
      [teacherPseudonym],
    );
    return result.rows[0] as
      | {
          refresh_token_ciphertext: Buffer;
          refresh_token_iv: Buffer;
          refresh_token_tag: Buffer;
          key_id: string;
          granted_scopes: string[];
          google_subject: string;
          connected_at: Date;
        }
      | undefined;
  }

  return {
    /**
     * Records a fresh authorisation.
     *
     * Google returns a refresh token only on first consent, so a reauthorisation that does not carry
     * one must keep the token already stored rather than overwrite it with nothing — which would
     * disconnect the teacher at the moment they were reconnecting.
     */
    async save(teacherPseudonym: string, tokens: TokenResponse, client?: PoolClient): Promise<void> {
      const runner = client ?? options.pool();
      if (!tokens.refreshToken) {
        const existing = await readRow(teacherPseudonym);
        if (!existing) {
          throw new CredentialError(
            "CLASSROOM_NO_REFRESH_TOKEN",
            "Google did not return a refresh token and none is stored, so consent must be re-prompted",
          );
        }
        await runner.query(
          `update google_credential
              set granted_scopes = $2, google_subject = $3, updated_at = now()
            where teacher_pseudonym = $1`,
          [teacherPseudonym, tokens.grantedScopes, tokens.googleSubject ?? existing.google_subject],
        );
        accessCache.delete(teacherPseudonym);
        return;
      }
      const sealed = box.seal(tokens.refreshToken, bindingFor(teacherPseudonym));
      await runner.query(
        `insert into google_credential
           (teacher_pseudonym, refresh_token_ciphertext, refresh_token_iv, refresh_token_tag, key_id,
            granted_scopes, google_subject)
         values ($1,$2,$3,$4,$5,$6,$7)
         on conflict (teacher_pseudonym) do update
            set refresh_token_ciphertext = excluded.refresh_token_ciphertext,
                refresh_token_iv = excluded.refresh_token_iv,
                refresh_token_tag = excluded.refresh_token_tag,
                key_id = excluded.key_id,
                granted_scopes = excluded.granted_scopes,
                google_subject = excluded.google_subject,
                updated_at = now(),
                -- A reconnect after a revocation reopens the same row, so the revocation must be
                -- cleared or the credential would be stored and immediately treated as withdrawn.
                revoked_at = null`,
        [
          teacherPseudonym, sealed.ciphertext, sealed.iv, sealed.tag, sealed.keyId,
          tokens.grantedScopes, tokens.googleSubject ?? "",
        ],
      );
      accessCache.delete(teacherPseudonym);
    },

    /** What the UI may be told. Never a token. */
    async describe(teacherPseudonym: string): Promise<ConnectionSummary> {
      const row = await readRow(teacherPseudonym);
      if (!row) return { connected: false, grantedScopes: [] };
      return {
        connected: true,
        connectedAt: row.connected_at.toISOString(),
        grantedScopes: row.granted_scopes,
        // Surfaced rather than thrown: the connection exists, and the teacher needs to be told the
        // deployment lost the key rather than being shown a working connection that fails on use.
        ...(box.canOpen(row.key_id) ? {} : { unreadable: true }),
      };
    },

    /** True when Google granted this scope, so a caller can refuse before making a doomed call. */
    async hasScope(teacherPseudonym: string, scope: string): Promise<boolean> {
      const row = await readRow(teacherPseudonym);
      return Boolean(row?.granted_scopes.includes(scope));
    },

    /**
     * A usable access token, refreshing through Google when the cached one is spent.
     *
     * The returned value goes straight into one Google call. It is not stored and not logged.
     */
    async accessTokenFor(teacherPseudonym: string): Promise<string> {
      const cached = accessCache.get(teacherPseudonym);
      if (cached && cached.expiresAtMs - EXPIRY_MARGIN_MS > now()) return cached.token;

      const row = await readRow(teacherPseudonym);
      if (!row) throw new CredentialError("CLASSROOM_NOT_CONNECTED", "This account has not authorised Google Classroom");

      let refreshToken: string;
      try {
        refreshToken = box.open(
          { ciphertext: row.refresh_token_ciphertext, iv: row.refresh_token_iv, tag: row.refresh_token_tag, keyId: row.key_id },
          bindingFor(teacherPseudonym),
        );
      } catch (error) {
        if (error instanceof SecretBoxError) {
          throw new CredentialError("CLASSROOM_CREDENTIAL_UNREADABLE", "The stored Google authorisation could not be read");
        }
        throw error;
      }

      let tokens: TokenResponse;
      try {
        tokens = await options.client.refreshAccessToken({
          refreshToken, clientId: options.clientId, clientSecret: options.clientSecret,
        });
      } catch (error) {
        // A teacher who withdrew access in their Google account leaves a refresh token that will
        // never work again. Marking it revoked here stops every later call retrying a dead grant,
        // and makes the UI say "reconnect" instead of showing an error on each action.
        if (error instanceof GoogleApiError && (error.needsReauthorisation || error.googleStatus === "invalid_grant")) {
          await this.markRevoked(teacherPseudonym);
          throw new CredentialError("CLASSROOM_REAUTHORISATION_REQUIRED", "Google has rejected the stored authorisation; it must be granted again");
        }
        throw error;
      }

      // Google sometimes issues a replacement refresh token on refresh. Persisting it keeps the
      // grant alive; ignoring it would strand the teacher when the old one is retired.
      if (tokens.refreshToken) await this.save(teacherPseudonym, tokens);

      accessCache.set(teacherPseudonym, {
        token: tokens.accessToken,
        expiresAtMs: now() + tokens.expiresInSeconds * 1000,
      });
      return tokens.accessToken;
    },

    /**
     * Withdraws the grant: at Google first, then locally.
     *
     * Google is called first on purpose. If the local row were deleted first and the Google call
     * then failed, the platform would have forgotten a grant that still exists in the teacher's
     * account, with nothing left to revoke it with. A Google failure is reported but does not stop
     * the local shred: the teacher asked for this platform to stop holding the credential, and that
     * part must happen either way.
     */
    async disconnect(teacherPseudonym: string): Promise<{ revokedAtGoogle: boolean; detail?: string }> {
      const row = await readRow(teacherPseudonym);
      if (!row) return { revokedAtGoogle: false, detail: "no live authorisation was stored" };

      let revokedAtGoogle = false;
      let detail: string | undefined;
      if (box.canOpen(row.key_id)) {
        try {
          const refreshToken = box.open(
            { ciphertext: row.refresh_token_ciphertext, iv: row.refresh_token_iv, tag: row.refresh_token_tag, keyId: row.key_id },
            bindingFor(teacherPseudonym),
          );
          await options.client.revoke(refreshToken);
          revokedAtGoogle = true;
        } catch (error) {
          detail = error instanceof Error ? error.message : "the grant could not be withdrawn at Google";
        }
      } else {
        detail = "the stored authorisation could not be read, so it could not be withdrawn at Google";
      }

      await this.markRevoked(teacherPseudonym);
      return { revokedAtGoogle, ...(detail ? { detail } : {}) };
    },

    /**
     * Marks the grant withdrawn and overwrites the ciphertext.
     *
     * The row survives as the record that this teacher held Google access between two dates. What it
     * held does not.
     */
    async markRevoked(teacherPseudonym: string): Promise<void> {
      const shredded = shreddedSecret(box.activeKeyId);
      await options.pool().query(
        `update google_credential
            set revoked_at = coalesce(revoked_at, now()),
                refresh_token_ciphertext = $2, refresh_token_iv = $3, refresh_token_tag = $4,
                key_id = $5, granted_scopes = '{}', updated_at = now()
          where teacher_pseudonym = $1`,
        [teacherPseudonym, shredded.ciphertext, shredded.iv, shredded.tag, shredded.keyId],
      );
      accessCache.delete(teacherPseudonym);
    },

    /** Drops the in-memory access token, without touching the stored grant. */
    forgetCachedAccess(teacherPseudonym: string): void {
      accessCache.delete(teacherPseudonym);
    },
  };
}

export type CredentialStore = ReturnType<typeof createCredentialStore>;
