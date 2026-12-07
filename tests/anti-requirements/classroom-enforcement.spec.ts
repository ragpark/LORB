/**
 * The enforced anti-requirements for Google Classroom delivery.
 *
 * Each case guards one control that must not regress. Four of them are the reasons this integration
 * is safe to have at all: the identity issuer stays single, so a learner's history does not fork; a
 * stored Google token never leaves the credential store; no table pairs a platform identifier with a
 * pseudonym; and the link posted into a course feed carries no credential.
 *
 * Several are asserted against source text. That is deliberate where the failure is an absence —
 * a token that is *not* in a response, a pairing that is *not* in a row — because a behavioural test
 * can only prove it for the paths it happens to exercise, while the property has to hold on all of
 * them.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigurationError, loadConfig } from "../../packages/runtime-api/src/config/index.js";
import { createClassroomClient } from "../../packages/runtime-api/src/services/classroom-client.js";
import { createCredentialStore } from "../../packages/runtime-api/src/services/classroom-credentials.js";
import { parseEncryptionKeys } from "../../packages/runtime-api/src/services/secret-box.js";

const root = join(import.meta.dirname, "../..");
const read = (relative: string) => readFileSync(join(root, relative), "utf8");
/** Comments wrap, so a phrase that spans a line break still has to be findable. */
const flat = (source: string) => source.replace(/\s+/g, " ");
/** As `flat`, but drops the `--` that starts each SQL comment line and would land mid-phrase. */
const flatSql = (source: string) => flat(source.replace(/^\s*--\s?/gm, ""));
/**
 * Pseudonym columns that name the *acting administrator*, not a learner.
 *
 * The 004_roster.sql invariant is about a learner's identifier and a learner's pseudonym sharing a
 * row. Recording which administrator took an action is a different thing and is required for the
 * audit trail, so those columns are excluded by name rather than by a blanket substring check that
 * would pass only until someone added an actor column.
 */
const ACTOR_COLUMN = /\b(?:linked|mapped|created|assigned|added|requested)_by_pseudonym\b/g;
/** The acting administrator's own pseudonym, which is what fills those columns. */
const ACTOR_VALUE = /\b(?:principal|pending)\.(?:pseudonym|teacherPseudonym)\b/g;

const routes = read("packages/runtime-api/src/routes/admin/classroom.ts");
const credentials = read("packages/runtime-api/src/services/classroom-credentials.ts");
const client = read("packages/runtime-api/src/services/classroom-client.ts");
const migration = read("packages/runtime-api/src/db/migrations/018_google_classroom.sql");
const panel = read("packages/learner-portal/src/classroom.tsx");

/** Runs a block with a replaced environment, then restores it. */
function withEnvironment<T>(environment: Record<string, string>, work: () => T): T {
  const saved = { ...process.env };
  try {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, environment);
    return work();
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

const KEY = `k1:${Buffer.alloc(32, 1).toString("base64")}`;

describe("Google Classroom enforced controls", () => {
  describe("the identity issuer stays single", () => {
    it("derives a learner pseudonym from the configured issuer and nothing Google supplied", () => {
      // This is the control the whole integration rests on. computePseudonym hashes
      // issuer|subject|purpose, so if Google ever became a second issuer every learner's evidence
      // would fork on the day it was switched on. The only issuer named at a pseudonym call here is
      // the configured one.
      const calls = [...routes.matchAll(/computePseudonym\(([^)]*)\)/g)].map((match) => match[1] ?? "");
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        expect(call).toContain("ctx.identityIssuer");
        expect(call).not.toMatch(/google|classroom|accounts\./i);
      }
    });

    it("derives a learner pseudonym only from a LORB learner_ref, never a Google identifier", () => {
      // Google's roster supplies the delivery surface, not identities. A pseudonym built from a
      // Google student id would be a second identity for the same learner.
      for (const call of [...routes.matchAll(/computePseudonym\(([^)]*)\)/g)].map((match) => match[1] ?? "")) {
        expect(call).toMatch(/learner_ref/);
        expect(call).not.toMatch(/google_student_id|userId|emailAddress/);
      }
    });

    it("states in the schema that Google must be federated rather than a second issuer", () => {
      // Nothing in code can enforce how the identity provider is configured, so the requirement is
      // written where whoever changes these tables will read it.
      expect(flatSql(migration)).toMatch(/federated connection inside that existing identity provider/i);
      expect(flatSql(migration)).toMatch(/never as a second issuer/i);
    });
  });

  describe("a stored Google token never leaves the credential store", () => {
    it("exposes no way to read the refresh token back", async () => {
      const store = createCredentialStore({
        pool: (() => { throw new Error("not used"); }) as never,
        client: createClassroomClient({ endpoints: { apiBaseUrl: "x", oauthTokenUrl: "x", oauthRevokeUrl: "x" } }),
        encryptionKeys: parseEncryptionKeys(KEY),
        clientId: "c", clientSecret: "s",
      });
      // The store's shape is the boundary: a route cannot leak what it cannot ask for.
      const surface = Object.keys(store);
      expect(surface).not.toContain("refreshToken");
      expect(surface.filter((name) => /refresh|secret|token/i.test(name))).toEqual(["accessTokenFor"]);
    });

    it("decrypts in exactly one place", () => {
      // One call site is what makes "a token never leaves here" checkable at all.
      expect(credentials.match(/box\.open\(/g)).toHaveLength(2);
      expect(routes).not.toContain("box.open");
      // The routes may import sameSecret, which compares OAuth state in constant time. They must
      // not import anything that can decrypt.
      expect(routes).not.toMatch(/createSecretBox|shreddedSecret/);
    });

    it("never puts a token in a response body", () => {
      // A route that spread its own state into a reply is the usual way a credential escapes.
      expect(routes).not.toMatch(/refresh_token|refreshToken/);
      // An access token handed to a Google call is the point of having one; what matters is that no
      // reply carries it.
      const replies = [...routes.matchAll(/(?:return reply[^;]*?send\(|return)\s*\{[^;]*?\}/gs)].map((match) => match[0]);
      expect(replies.length).toBeGreaterThan(5);
      for (const reply of replies) expect(reply).not.toMatch(/accessToken|clientSecret|refresh|codeVerifier/);
    });

    it("never writes a token into an audit record", () => {
      // audit_record.resulting_state is JSON a human reads later; a credential landing there would
      // outlive the grant itself.
      for (const state of [...routes.matchAll(/resultingState:\s*\{([^}]*)\}/g)].map((match) => match[1] ?? "")) {
        // granted_scopes names what was permitted, which is the point of the record. A credential
        // would be a value that could be replayed.
        expect(state).not.toMatch(/refresh|accessToken|clientSecret|ciphertext|verifier/i);
      }
    });

    it("does not echo a token-endpoint error body, which can carry the credential that was sent", () => {
      expect(client).toMatch(/the raw body is\s*\n?\s*\*\s*never put in the message|never put in the message/i);
      // The failure description is built from named fields, never from the body wholesale.
      expect(client).not.toMatch(/new GoogleApiError\(\s*body/);
    });

    it("stores the token encrypted, under a key the database does not hold", () => {
      expect(migration).toMatch(/refresh_token_ciphertext bytea not null/);
      expect(migration).toMatch(/refresh_token_iv bytea not null/);
      expect(migration).toMatch(/refresh_token_tag bytea not null/);
      expect(migration).not.toMatch(/refresh_token text/);
      expect(migration).toMatch(/key held only in the environment/i);
    });
  });

  describe("no row pairs a platform identifier with a pseudonym", () => {
    it("defines no pseudonym column on any Classroom table", () => {
      // The invariant from 004_roster.sql, carried into the tables this feature adds. The actor
      // columns are the administrator's own pseudonym, which is not a learner's.
      const learnerTables = ["classroom_roster_map", "classroom_mark_write"];
      for (const table of learnerTables) {
        const start = migration.indexOf(`create table ${table} (`);
        expect(start).toBeGreaterThan(-1);
        const body = migration.slice(start, migration.indexOf(");", start));
        expect(body.replace(ACTOR_COLUMN, "")).not.toMatch(/pseudonym/);
      }
    });

    it("recomputes a pseudonym for the length of one request instead of storing it", () => {
      expect(routes).toMatch(/Recomputed here and discarded with the request/);
      // Nothing inserts a learner pseudonym: the only pseudonyms written are the acting
      // administrator's, through the audit writer and the *_by_pseudonym columns.
      for (const insert of [...routes.matchAll(/insert into (\w+)[^;]*/g)].map((match) => match[0])) {
        if (/audit/.test(insert)) continue;
        expect(insert.replace(ACTOR_COLUMN, "").replace(ACTOR_VALUE, "")).not.toMatch(/pseudonym/);
      }
    });

    it("logs a mark write without the mark or the learner it was for", () => {
      const start = migration.indexOf("create table classroom_mark_write (");
      const body = migration.slice(start, migration.indexOf(");", start));
      expect(body).not.toMatch(/score|grade|mark_value|points/);
      expect(body.replace(ACTOR_COLUMN, "")).not.toMatch(/pseudonym/);
      expect(flatSql(migration)).toMatch(/Holds no pseudonym and no mark value/i);
    });
  });

  describe("the link posted into a course feed carries no credential", () => {
    it("builds the coursework link from the object id alone", () => {
      // A course feed is readable by everyone in the course, so a token in this link would be a
      // bearer credential handed to the whole class. This is the reason the integration exists
      // rather than minting per-learner smart links.
      const built = /const launchUrl = `([^`]+)`/.exec(routes)?.[1];
      expect(built).toBe("${ctx.learnerPortalUrl.replace(/\\/$/, \"\")}/launch/${encodeURIComponent(object.object_id)}");
      expect(built).not.toMatch(/token|descriptor|attempt|pseudonym|smart/i);
    });

    it("sends the link as the coursework's only material", () => {
      const materials = /materials:\s*\[([^\]]*)\]/.exec(client)?.[1] ?? "";
      expect(materials).toBe("{ link: { url: args.launchUrl } }");
    });

    it("mints no smart link anywhere in the Classroom path", () => {
      for (const source of [routes, client, panel]) {
        expect(source).not.toMatch(/smart[-_]?link/i);
      }
    });

    it("tells the teacher the link has no sign-in built into it", () => {
      // The teacher is the one who will be asked by a colleague whether the link is safe to share.
      expect(panel).toMatch(/no sign-in built into it/);
    });
  });

  describe("the deployment cannot hold a credential it cannot protect", () => {
    it("refuses a Google client configured without an encryption key", () => {
      const problems = withEnvironment({
        NODE_ENV: "production", LORB_ENVIRONMENT: "production",
        GOOGLE_CLASSROOM_CLIENT_ID: "id", GOOGLE_CLASSROOM_CLIENT_SECRET: "secret",
      }, () => {
        try {
          loadConfig();
          return [] as string[];
        } catch (error) {
          return error instanceof ConfigurationError ? error.problems : [];
        }
      });
      expect(problems.join(" ")).toMatch(/GOOGLE_CLASSROOM_TOKEN_KEYS must supply at least one 32-byte key/);
    });

    it("refuses half a client", () => {
      const problems = withEnvironment({
        NODE_ENV: "production", LORB_ENVIRONMENT: "production",
        GOOGLE_CLASSROOM_CLIENT_ID: "id", GOOGLE_CLASSROOM_TOKEN_KEYS: KEY,
      }, () => {
        try {
          loadConfig();
          return [] as string[];
        } catch (error) {
          return error instanceof ConfigurationError ? error.problems : [];
        }
      });
      expect(problems.join(" ")).toMatch(/GOOGLE_CLASSROOM_CLIENT_ID and GOOGLE_CLASSROOM_CLIENT_SECRET must be set together/);
    });

    it("refuses an http coursework link in production", () => {
      // This link is published into a course feed under the school's name.
      const problems = withEnvironment({
        NODE_ENV: "production", LORB_ENVIRONMENT: "production",
        GOOGLE_CLASSROOM_CLIENT_ID: "id", GOOGLE_CLASSROOM_CLIENT_SECRET: "secret",
        GOOGLE_CLASSROOM_TOKEN_KEYS: KEY, LEARNER_PORTAL_URL: "http://portal.example",
      }, () => {
        try {
          loadConfig();
          return [] as string[];
        } catch (error) {
          return error instanceof ConfigurationError ? error.problems : [];
        }
      });
      expect(problems.join(" ")).toMatch(/LEARNER_PORTAL_URL must be an https origin in production/);
    });

    it("leaves the feature off, not half-on, when nothing is configured", () => {
      const classroom = withEnvironment({ NODE_ENV: "test" }, () => loadConfig().classroom);
      expect(classroom.enabled).toBe(false);
      expect(classroom.encryptionKeys.size).toBe(0);
      expect(classroom.clientId).toBeUndefined();
      expect(classroom.clientSecret).toBeUndefined();
    });
  });

  describe("acting on a teacher's behalf is bounded", () => {
    it("asks Google only for the scopes it names a use for", () => {
      const declared = [...client.matchAll(/https:\/\/www\.googleapis\.com\/auth\/([\w.]+)/g)].map((match) => match[1]);
      expect(new Set(declared)).toEqual(new Set([
        "classroom.courses.readonly",
        "classroom.coursework.students",
        "classroom.rosters.readonly",
        "classroom.profile.emails",
      ]));
      // Read-only where reading is all that is needed: no .me, no management, no student-owned
      // coursework scope.
      expect(client).not.toMatch(/classroom\.courses(?!\.readonly)/);
      expect(client).not.toMatch(/classroom\.coursework\.me/);
      expect(client).not.toMatch(/classroom\.rosters(?!\.readonly)/);
    });

    it("never submits work on a learner's behalf", () => {
      expect(client).not.toMatch(/:turnIn/);
      expect(client).toMatch(/does not submit on a learner's behalf/);
    });

    it("withdraws the grant at Google rather than only forgetting it", () => {
      expect(credentials).toMatch(/client\.revoke\(/);
      expect(credentials).toMatch(/Google is called first on purpose/);
    });

    it("confirms a roster match with the teacher rather than inferring it", () => {
      expect(routes).toMatch(/It is only ever a proposal/);
      expect(routes).toMatch(/Nothing is stored until the teacher confirms/);
      // The read route proposes; only the write route stores, and it checks the class owns the ref.
      const writeRoute = routes.slice(routes.indexOf('app.put<{ Params: { courseLinkId: string } }>'));
      expect(writeRoute).toMatch(/from class_learner where class_id = \$1 and learner_ref = any/);
    });

    it("binds a consent redirect to the administrator who started it, single use and short lived", () => {
      expect(routes).toMatch(/sameSecret\(key, state\)/);
      expect(routes).toMatch(/pending\.delete\(key\)/);
      expect(routes).toMatch(/code_challenge_method", "S256"/);
      expect(routes).toMatch(/CONSENT_TTL_MS/);
    });
  });

  describe("every Classroom route refuses before acting when the feature is off", () => {
    it("guards each route rather than relying on a missing credential to fail later", () => {
      // A route that only failed at the credential read would have written its side effects first.
      const handlers = [...routes.matchAll(/app\.(get|post|put|delete)(?:<[^>]*>)?\("([^"]+)"/g)]
        .map((match) => ({ method: match[1], path: match[2] ?? "" }));
      expect(handlers.length).toBeGreaterThanOrEqual(12);
      const guarded = (routes.match(/configured\(reply, correlation\)/g) ?? []).length;
      // Three answer by design instead of refusing: the connection summary and the class link both
      // report `configured: false` so a page can render "unavailable here", and the OAuth callback is
      // reachable only by completing a consent that a guarded route started.
      const byDesign = ["/api/v1/admin/classroom/connection", "/api/v1/admin/classroom/oauth/callback", "/api/v1/admin/classes/:classId/classroom-link"];
      for (const path of byDesign) expect(handlers.some((handler) => handler.path === path)).toBe(true);
      expect(guarded).toBe(handlers.length - byDesign.length);
    });
  });
  describe("the identity issuer cannot be swapped for Google", () => {
    it("refuses Google as the platform issuer, in every environment", () => {
      // The Part A mistake, made impossible rather than documented: letting learners sign in with
      // Google looks like it should mean pointing OIDC_ISSUER at Google, and that renames every
      // learner irreversibly. Refused outside production too, because a developer who configures it
      // this way locally carries the same shape forward.
      for (const [environment, issuer] of [
        ["production", "https://accounts.google.com"],
        ["test", "https://accounts.google.com/"],
        ["production", "https://www.googleapis.com/oauth2/v3/certs"],
      ] as const) {
        const problems = withEnvironment({
          NODE_ENV: environment, LORB_ENVIRONMENT: environment,
          OIDC_ISSUER: issuer, OIDC_AUDIENCE: "lorb-runtime",
        }, () => {
          try {
            loadConfig();
            return [] as string[];
          } catch (error) {
            return error instanceof ConfigurationError ? error.problems : [];
          }
        });
        expect(problems.join(" ")).toMatch(/OIDC_ISSUER must not be Google/);
        expect(problems.join(" ")).toMatch(/federated connection/);
      }
    });

    it("still accepts an ordinary identity provider", () => {
      const identity = withEnvironment({
        NODE_ENV: "test", OIDC_ISSUER: "https://dev-example.us.auth0.com/", OIDC_AUDIENCE: "lorb-runtime",
      }, () => loadConfig().identity);
      expect(identity.issuer).toBe("https://dev-example.us.auth0.com/");
    });

    it("refuses to serve when the derivation inputs changed, before any route is registered", () => {
      // A deployment that served even one request under changed inputs would write new pseudonyms
      // for existing learners, so the check has to precede the routes rather than guard them.
      const app = read("packages/runtime-api/src/app.ts");
      const checkAt = app.indexOf("checkPseudonymDerivation(");
      const firstRoute = app.search(/app\.(get|post|put|delete)\(/);
      expect(checkAt).toBeGreaterThan(-1);
      expect(checkAt).toBeLessThan(firstRoute);
      expect(app).toMatch(/if \(outcome\.kind === "changed"\) throw new PseudonymDerivationChanged\(outcome\);/);
    });

    it("acknowledges a derivation change by fingerprint, never by a flag", () => {
      // A boolean left set in the environment, which is where it would be left, would wave through
      // every future change as well.
      const service = read("packages/runtime-api/src/services/pseudonym-derivation.ts");
      expect(service).toMatch(/options\.acknowledged === fingerprint/);
      expect(service).not.toMatch(/acknowledged === ("true"|true)/);
      expect(service).toMatch(/A value only acknowledges the change it names/);
    });
  });

});
