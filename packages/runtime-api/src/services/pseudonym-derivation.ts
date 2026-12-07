/**
 * The guard over the two inputs every learner pseudonym is derived from.
 *
 * `computePseudonym` hashes `issuer|subject|purpose` under the tenant secret, so a learner's
 * pseudonym depends on `PSEUDONYM_TENANT_SECRET` and `OIDC_ISSUER` together. Changing either one
 * renames every learner: their future pseudonym differs from their past one, everything already
 * recorded belongs to an actor who no longer corresponds to anybody, and none of it can be put back,
 * because the mapping was deliberately never stored.
 *
 * The secret is already documented as effectively unrotatable. The issuer was not — it is ordinary
 * configuration, changed as a matter of course when a surface is moved onto an identity provider,
 * and nothing noticed. This turns that silent, irreversible outcome into a service that refuses to
 * start and names both sides of the change.
 *
 * It deliberately does not try to be clever about recovery. There is no recovery; there is only
 * noticing in time.
 */
import type { Pool } from "pg";
import { computePseudonym } from "./pseudonym-service.js";

/**
 * The sentinel this fingerprint is computed over.
 *
 * A fixed subject and its own purpose, so the value is a pseudonym of nothing: it proves the pair of
 * inputs is unchanged while revealing no more than any row already in the attempt table, and it
 * cannot collide with a real learner's pseudonym, whose purpose is "launch".
 */
const SENTINEL_SUBJECT = "__pseudonym_derivation_check__";
const SENTINEL_PURPOSE = "derivation-fingerprint";

export type DerivationOutcome =
  /** Nothing was recorded before. This deployment's inputs are now the recorded ones. */
  | { kind: "recorded"; issuer: string }
  /** The inputs match what every existing pseudonym was derived under. */
  | { kind: "unchanged"; issuer: string }
  /** The inputs changed and an operator accepted it in advance. */
  | { kind: "accepted"; from: string; to: string }
  /** The inputs changed and nobody accepted it. The caller must refuse to serve. */
  | { kind: "changed"; from: string; to: string; fingerprint: string };

export class PseudonymDerivationChanged extends Error {
  readonly from: string;
  readonly to: string;
  readonly fingerprint: string;
  constructor(outcome: { from: string; to: string; fingerprint: string }) {
    super(
      [
        "Learner pseudonyms on this deployment were derived under a different identity configuration.",
        `Recorded issuer: ${outcome.from}`,
        `Configured issuer: ${outcome.to}`,
        "",
        "Every learner's pseudonym is derived from the tenant secret and the issuer together, so this",
        "change renames every learner and detaches every attempt and statement already recorded. It",
        "cannot be undone, because the mapping is deliberately never stored.",
        "",
        "If OIDC_ISSUER or PSEUDONYM_TENANT_SECRET was changed by mistake, put the previous value back",
        "and this deployment will start. To sign learners in through another provider without renaming",
        "them, add it as a federated connection inside the existing issuer instead — see",
        "docs/runbooks/google-classroom.md.",
        "",
        "If this change is deliberate and the loss of attribution is understood and planned for, set",
        `PSEUDONYM_DERIVATION_ACKNOWLEDGED=${outcome.fingerprint}`,
      ].join("\n"),
    );
    this.name = "PseudonymDerivationChanged";
    this.from = outcome.from;
    this.to = outcome.to;
    this.fingerprint = outcome.fingerprint;
  }
}

export function derivationFingerprint(secret: Buffer, issuer: string): string {
  return computePseudonym(secret, issuer, SENTINEL_SUBJECT, SENTINEL_PURPOSE);
}

export interface DerivationCheckOptions {
  pool: Pool;
  secret: Buffer;
  issuer: string;
  /**
   * The fingerprint an operator has accepted, from `PSEUDONYM_DERIVATION_ACKNOWLEDGED`.
   *
   * It is the *new* fingerprint rather than a boolean on purpose: a bare flag left set in the
   * environment would wave through every future change as well, which is the one thing this must not
   * do. A value only acknowledges the change it names.
   */
  acknowledged?: string;
}

/**
 * Compares this deployment's derivation inputs against what it recorded, and records them on first
 * run.
 *
 * Returns rather than throws, so the caller decides what a change means — the Runtime API refuses to
 * start, while a tool that only reports on the deployment can print it.
 */
export async function checkPseudonymDerivation(options: DerivationCheckOptions): Promise<DerivationOutcome> {
  const fingerprint = derivationFingerprint(options.secret, options.issuer);
  const existing = await options.pool.query(
    "select issuer, fingerprint from pseudonym_derivation where only_row",
  );
  const row = existing.rows[0] as { issuer: string; fingerprint: string } | undefined;

  if (!row) {
    // First run against this database. Recording unconditionally is right: there are no pseudonyms
    // yet to be detached, so whatever is configured now is the truth for everything that follows.
    // `on conflict do nothing` because two replicas can reach this at once, and the row they would
    // each write is identical.
    await options.pool.query(
      "insert into pseudonym_derivation (only_row, issuer, fingerprint) values (true, $1, $2) on conflict (only_row) do nothing",
      [options.issuer, fingerprint],
    );
    return { kind: "recorded", issuer: options.issuer };
  }

  if (row.fingerprint === fingerprint) return { kind: "unchanged", issuer: row.issuer };

  if (options.acknowledged && options.acknowledged === fingerprint) {
    await options.pool.query(
      `update pseudonym_derivation
          set issuer = $1, fingerprint = $2, recorded_at = now(),
              acknowledged_at = now(), acknowledged_from_issuer = $3
        where only_row`,
      [options.issuer, fingerprint, row.issuer],
    );
    return { kind: "accepted", from: row.issuer, to: options.issuer };
  }

  return { kind: "changed", from: row.issuer, to: options.issuer, fingerprint };
}
