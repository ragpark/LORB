/**
 * The guard over the inputs every learner pseudonym is derived from.
 *
 * Needs Postgres with the migrations applied (`pnpm db:setup`). What is being tested is a row in a
 * real table surviving a restart and being compared against configuration, so an in-memory double
 * would test nothing.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import {
  checkPseudonymDerivation,
  derivationFingerprint,
  PseudonymDerivationChanged,
} from "../../packages/runtime-api/src/services/pseudonym-derivation.js";
import { computePseudonym } from "../../packages/runtime-api/src/services/pseudonym-service.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://lorb:lorb@localhost:5432/lorb";
const ISSUER = "https://ies.example.test";
const OTHER_ISSUER = "https://accounts.google.com";
const SECRET = Buffer.alloc(32, 11);
const OTHER_SECRET = Buffer.alloc(32, 22);

describe("pseudonym derivation guard", () => {
  let pool: pg.Pool;

  beforeAll(() => { pool = new pg.Pool({ connectionString: DATABASE_URL }); });
  afterAll(async () => { await pool.end(); });
  // One row, ever, so each case starts from an empty table.
  beforeEach(async () => { await pool.query("delete from pseudonym_derivation"); });

  it("records the inputs on a first run, when there is nothing to detach", async () => {
    const outcome = await checkPseudonymDerivation({ pool, secret: SECRET, issuer: ISSUER });
    expect(outcome).toEqual({ kind: "recorded", issuer: ISSUER });
    const stored = await pool.query("select issuer, fingerprint from pseudonym_derivation where only_row");
    expect(stored.rows[0].issuer).toBe(ISSUER);
    expect(stored.rows[0].fingerprint).toBe(derivationFingerprint(SECRET, ISSUER));
  });

  it("passes unchanged inputs on every later run", async () => {
    await checkPseudonymDerivation({ pool, secret: SECRET, issuer: ISSUER });
    for (let restart = 0; restart < 3; restart += 1) {
      expect(await checkPseudonymDerivation({ pool, secret: SECRET, issuer: ISSUER }))
        .toEqual({ kind: "unchanged", issuer: ISSUER });
    }
  });

  it("detects a changed issuer", async () => {
    // The Part A mistake: pointing the platform at Google so learners can sign in with Google.
    await checkPseudonymDerivation({ pool, secret: SECRET, issuer: ISSUER });
    const outcome = await checkPseudonymDerivation({ pool, secret: SECRET, issuer: OTHER_ISSUER });
    expect(outcome.kind).toBe("changed");
    expect(outcome).toMatchObject({ from: ISSUER, to: OTHER_ISSUER });
  });

  it("detects a changed tenant secret", async () => {
    // Same blast radius, already documented as effectively unrotatable — and now also caught.
    await checkPseudonymDerivation({ pool, secret: SECRET, issuer: ISSUER });
    const outcome = await checkPseudonymDerivation({ pool, secret: OTHER_SECRET, issuer: ISSUER });
    expect(outcome.kind).toBe("changed");
    // The issuer is unchanged, so the message cannot lean on it; the fingerprint is what differs.
    expect(outcome).toMatchObject({ from: ISSUER, to: ISSUER });
  });

  it("does not record a change it refused, so a restart refuses again", async () => {
    await checkPseudonymDerivation({ pool, secret: SECRET, issuer: ISSUER });
    await checkPseudonymDerivation({ pool, secret: SECRET, issuer: OTHER_ISSUER });
    const stored = await pool.query("select issuer, acknowledged_at from pseudonym_derivation where only_row");
    expect(stored.rows[0].issuer).toBe(ISSUER);
    expect(stored.rows[0].acknowledged_at).toBeNull();
    expect((await checkPseudonymDerivation({ pool, secret: SECRET, issuer: OTHER_ISSUER })).kind).toBe("changed");
  });

  it("accepts a change an operator acknowledged by its fingerprint", async () => {
    await checkPseudonymDerivation({ pool, secret: SECRET, issuer: ISSUER });
    const expected = derivationFingerprint(SECRET, OTHER_ISSUER);
    const outcome = await checkPseudonymDerivation({ pool, secret: SECRET, issuer: OTHER_ISSUER, acknowledged: expected });
    expect(outcome).toEqual({ kind: "accepted", from: ISSUER, to: OTHER_ISSUER });
    const stored = await pool.query("select issuer, acknowledged_at, acknowledged_from_issuer from pseudonym_derivation where only_row");
    expect(stored.rows[0].issuer).toBe(OTHER_ISSUER);
    // Recorded as accepted, so the audit trail tells a planned migration from a forced mistake.
    expect(stored.rows[0].acknowledged_at).not.toBeNull();
    expect(stored.rows[0].acknowledged_from_issuer).toBe(ISSUER);
  });

  it("does not let one acknowledgement wave through a second change", async () => {
    // The reason the variable holds a fingerprint and not a boolean. A flag left set in the
    // environment — which is where it would be left — would approve every future change too.
    await checkPseudonymDerivation({ pool, secret: SECRET, issuer: ISSUER });
    const first = derivationFingerprint(SECRET, OTHER_ISSUER);
    await checkPseudonymDerivation({ pool, secret: SECRET, issuer: OTHER_ISSUER, acknowledged: first });
    const outcome = await checkPseudonymDerivation({
      pool, secret: SECRET, issuer: "https://third.example.test", acknowledged: first,
    });
    expect(outcome.kind).toBe("changed");
  });

  it("ignores an acknowledgement that does not name this change", async () => {
    await checkPseudonymDerivation({ pool, secret: SECRET, issuer: ISSUER });
    for (const wrong of ["true", "yes", "", derivationFingerprint(SECRET, "https://unrelated.test")]) {
      expect((await checkPseudonymDerivation({ pool, secret: SECRET, issuer: OTHER_ISSUER, acknowledged: wrong })).kind)
        .toBe("changed");
    }
  });

  it("holds exactly one row however many replicas start at once", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () =>
      checkPseudonymDerivation({ pool, secret: SECRET, issuer: ISSUER })));
    expect((await pool.query("select count(*)::int as n from pseudonym_derivation")).rows[0].n).toBe(1);
    // Every replica agrees the inputs are right; none of them reports a change.
    expect(results.every((outcome) => outcome.kind === "recorded" || outcome.kind === "unchanged")).toBe(true);
  });

  it("refuses a second row even if something tries to write one", async () => {
    await checkPseudonymDerivation({ pool, secret: SECRET, issuer: ISSUER });
    await expect(pool.query(
      "insert into pseudonym_derivation (only_row, issuer, fingerprint) values (false, $1, $2)",
      ["https://sneaky.test", "x"],
    )).rejects.toThrow();
  });

  describe("the fingerprint", () => {
    it("cannot collide with a real learner's pseudonym", async () => {
      // A learner pseudonym is computed with purpose "launch"; this one is not, so the sentinel can
      // never be mistaken for a learner, nor a learner for the sentinel.
      const sentinel = derivationFingerprint(SECRET, ISSUER);
      for (const subject of ["__pseudonym_derivation_check__", "alice", "9b-01"]) {
        expect(computePseudonym(SECRET, ISSUER, subject, "launch")).not.toBe(sentinel);
      }
    });

    it("changes when either input changes, and only then", () => {
      const base = derivationFingerprint(SECRET, ISSUER);
      expect(derivationFingerprint(SECRET, ISSUER)).toBe(base);
      expect(derivationFingerprint(OTHER_SECRET, ISSUER)).not.toBe(base);
      expect(derivationFingerprint(SECRET, OTHER_ISSUER)).not.toBe(base);
    });

    it("does not reveal the secret or the issuer", () => {
      const fingerprint = derivationFingerprint(SECRET, ISSUER);
      expect(fingerprint).not.toContain(SECRET.toString("hex"));
      expect(fingerprint).not.toContain(SECRET.toString("base64"));
      expect(fingerprint).not.toContain(ISSUER);
      expect(fingerprint).toMatch(/^[\da-f]{64}$/);
    });
  });

  describe("the refusal", () => {
    it("names both sides and the way out", () => {
      const error = new PseudonymDerivationChanged({ from: ISSUER, to: OTHER_ISSUER, fingerprint: "abc123" });
      expect(error.message).toContain(ISSUER);
      expect(error.message).toContain(OTHER_ISSUER);
      // An operator reading this at three in the morning needs the undo, not a description.
      expect(error.message).toContain("put the previous value back");
      expect(error.message).toContain("federated connection inside the existing issuer");
      expect(error.message).toContain("PSEUDONYM_DERIVATION_ACKNOWLEDGED=abc123");
    });

    it("says the change cannot be undone, rather than implying a retry might help", () => {
      const error = new PseudonymDerivationChanged({ from: ISSUER, to: OTHER_ISSUER, fingerprint: "abc" });
      expect(error.message).toMatch(/cannot be undone/);
      expect(error.message).not.toMatch(/try again|retry/i);
    });

    it("does not put the secret in a message that will be logged", () => {
      const error = new PseudonymDerivationChanged({
        from: ISSUER, to: OTHER_ISSUER, fingerprint: derivationFingerprint(SECRET, OTHER_ISSUER),
      });
      expect(error.message).not.toContain(SECRET.toString("hex"));
      expect(error.message).not.toContain(SECRET.toString("base64"));
    });
  });

  it("is keyed to the database, so a fresh database starts clean", async () => {
    // A restore into an empty database records afresh rather than refusing to start, which is the
    // right behaviour: there are no pseudonyms there to detach.
    await checkPseudonymDerivation({ pool, secret: SECRET, issuer: ISSUER });
    await pool.query("delete from pseudonym_derivation");
    expect((await checkPseudonymDerivation({ pool, secret: OTHER_SECRET, issuer: OTHER_ISSUER })).kind).toBe("recorded");
    expect(randomUUID()).toBeTruthy();
  });
});
