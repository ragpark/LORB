/**
 * Google Classroom as a delivery surface for LORB learning objects.
 *
 * The journey: a teacher drafts content in an assistant session, it lands in the LORB catalogue, and
 * they assign it to a course they teach in Google Classroom. Learners open the coursework, arrive at
 * LORB's ordinary launch URL, and sign in as they always do.
 *
 * Three decisions run through every route here.
 *
 * The coursework link is the object's plain launch URL and carries no credential. A course feed is
 * readable by everyone in the course, so a per-learner token posted into it would be a bearer
 * credential handed to the whole class. The learner's own sign-in identifies them, which is also
 * what keeps their evidence on the pseudonym the rest of their record already uses.
 *
 * Learner identity comes from the linked LORB class, never from Google's roster. `learner_ref` is
 * the identifier the identity provider issues, so it is the only value that produces the right
 * pseudonym. Google supplies the surface, not the identities — which is why Google must be a
 * federated connection inside the existing provider rather than a second issuer. See
 * 018_google_classroom.sql for what happens if that is got wrong.
 *
 * The Google↔LORB roster match is confirmed by the teacher and is needed only to write a mark back.
 * It is stored as two platform identifiers with no pseudonym, so it does not reconstitute the
 * pairing 004_roster.sql exists to prevent.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  type AdminRouteContext,
  AdminAuthError,
  correlationOf,
  requireAdmin,
  requireIdempotencyKey,
  sendAdminError,
  withAdminTransaction,
  writeAudit,
} from "./shared.js";
import { adminDbPool } from "../../db/pool.js";
import { computePseudonym } from "../../services/pseudonym-service.js";
import { resultsByPseudonym } from "../../../../evidence-api/src/read-model.js";
import { sameSecret } from "../../services/secret-box.js";
import {
  CLASSROOM_SCOPES,
  GoogleApiError,
  REQUESTED_SCOPES,
  type ClassroomClient,
} from "../../services/classroom-client.js";
import { CredentialError, type CredentialStore } from "../../services/classroom-credentials.js";
import type { CatalogueStore } from "../../catalogue/index.js";
import type { RuntimeStore } from "../../store/index.js";

export interface ClassroomRouteContext {
  admin: AdminRouteContext;
  enabled: boolean;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  oauthAuthorizeUrl: string;
  credentials: CredentialStore;
  client: ClassroomClient;
  catalogue: CatalogueStore;
  store: RuntimeStore;
  /** The identity issuer learner pseudonyms are derived under: the single configured OIDC issuer. */
  identityIssuer: string;
  tenantSecret: Buffer;
  /** Where a learner is sent to open an object. The coursework link is built from this. */
  learnerPortalUrl: string;
}

const linkCourseSchema = z.object({
  class_id: z.string().uuid(),
  google_course_id: z.string().min(1).max(128),
}).strict();

const LEARNER_REF = /^[A-Za-z\d._:-]{1,128}$/;

const mapRosterSchema = z.object({
  matches: z.array(z.object({
    google_student_id: z.string().min(1).max(128),
    learner_ref: z.string().regex(LEARNER_REF),
  }).strict()).min(1).max(500),
}).strict();

const assignSchema = z.object({
  object_id: z.string().uuid(),
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(2000).optional(),
  max_points: z.number().int().min(1).max(1000).optional(),
}).strict();

/**
 * Pending consent requests, keyed by the opaque state value.
 *
 * In memory on purpose: a consent round trip lasts seconds, and these rows would otherwise be a
 * table of short-lived secrets to protect and expire. A process restart mid-consent costs the
 * teacher one retry, which is the right trade for not storing them.
 */
interface PendingConsent { teacherPseudonym: string; codeVerifier: string; createdAtMs: number; returnTo?: string }
const CONSENT_TTL_MS = 10 * 60_000;

function pendingConsents() {
  const pending = new Map<string, PendingConsent>();
  return {
    put(state: string, entry: PendingConsent) {
      // Swept on write rather than on a timer, so an idle process holds nothing.
      const cutoff = Date.now() - CONSENT_TTL_MS;
      for (const [key, value] of pending) if (value.createdAtMs < cutoff) pending.delete(key);
      pending.set(state, entry);
    },
    /** Single use: a consent redirect replayed by a third party finds nothing. */
    take(state: string): PendingConsent | undefined {
      for (const [key, value] of pending) {
        if (sameSecret(key, state)) {
          pending.delete(key);
          return value.createdAtMs >= Date.now() - CONSENT_TTL_MS ? value : undefined;
        }
      }
      return undefined;
    },
    get size() { return pending.size; },
  };
}

/** PKCE S256, so an intercepted authorisation code cannot be redeemed without the verifier. */
function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export function registerAdminClassroomRoutes(app: FastifyInstance, ctx: ClassroomRouteContext) {
  const consents = pendingConsents();

  /** Every route refuses before touching anything when the deployment has not configured Google. */
  const configured = (reply: unknown, correlation: string): boolean => {
    if (ctx.enabled) return true;
    sendAdminError(reply as never, "CLASSROOM_NOT_CONFIGURED", correlation);
    return false;
  };

  /** Maps a Google or credential failure onto the admin error contract. */
  const upstream = (reply: unknown, error: unknown, correlation: string): void => {
    if (error instanceof CredentialError) return sendAdminError(reply as never, error.code, correlation);
    if (error instanceof GoogleApiError) {
      if (error.needsReauthorisation) return sendAdminError(reply as never, "CLASSROOM_REAUTHORISATION_REQUIRED", correlation);
      if (error.status === 403) return sendAdminError(reply as never, "CLASSROOM_SCOPE_NOT_GRANTED", correlation);
      if (error.status === 404) return sendAdminError(reply as never, "CLASSROOM_COURSE_NOT_FOUND", correlation);
      return sendAdminError(reply as never, "CLASSROOM_UPSTREAM_FAILED", correlation);
    }
    throw error;
  };

  // ---------------------------------------------------------------------------
  // Connection

  /** What this account's Google connection looks like. Never carries a token. */
  app.get("/api/v1/admin/classroom/connection", async (req, reply) => {
    const principal = await requireAdmin(req, reply, ctx.admin, "classroom.connection.read", "classroom");
    if (!principal) return;
    const correlation = correlationOf(req);
    if (!ctx.enabled) {
      // Not an error: a deployment without Google configured should render as "unavailable here",
      // not as a failed request on a page the administrator opened for something else.
      return { configured: false, connected: false, granted_scopes: [], requested_scopes: [], correlation_id: correlation };
    }
    const summary = await ctx.credentials.describe(principal.pseudonym);
    return {
      configured: true,
      connected: summary.connected,
      ...(summary.connectedAt ? { connected_at: summary.connectedAt } : {}),
      granted_scopes: summary.grantedScopes,
      requested_scopes: REQUESTED_SCOPES,
      // The teacher may have declined a scope; the UI says what will not work rather than letting
      // the action fail later.
      missing_scopes: summary.connected ? REQUESTED_SCOPES.filter((scope) => !summary.grantedScopes.includes(scope)) : [],
      ...(summary.unreadable ? { unreadable: true } : {}),
      correlation_id: correlation,
    };
  });

  /**
   * Begins consent. Returns the URL for the administrator's browser to visit rather than
   * redirecting, so the caller is an ordinary authenticated XHR and the admin session is not
   * dragged through a cross-site redirect.
   */
  app.post("/api/v1/admin/classroom/oauth/start", async (req, reply) => {
    const principal = await requireAdmin(req, reply, ctx.admin, "classroom.connect.start", "classroom");
    if (!principal) return;
    const correlation = correlationOf(req);
    if (!configured(reply, correlation)) return;

    const state = randomBytes(32).toString("base64url");
    const { verifier, challenge } = pkcePair();
    consents.put(state, { teacherPseudonym: principal.pseudonym, codeVerifier: verifier, createdAtMs: Date.now() });

    const url = new URL(ctx.oauthAuthorizeUrl);
    url.searchParams.set("client_id", ctx.clientId);
    url.searchParams.set("redirect_uri", ctx.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", ["openid", ...REQUESTED_SCOPES].join(" "));
    // offline, because the whole point is to act on the teacher's behalf later; consent, because
    // Google issues a refresh token only when it re-prompts, and a silent re-grant would leave the
    // platform with an access token that expires in an hour and no way to renew it.
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
    url.searchParams.set("include_granted_scopes", "true");
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    return { authorization_url: url.toString(), correlation_id: correlation };
  });

  /**
   * Where Google sends the teacher back.
   *
   * Deliberately not administrator-authenticated: it is a top-level browser navigation from Google,
   * so it carries no bearer token. The `state` value is what authenticates it — minted against an
   * authenticated principal, single use, short lived, compared in constant time. A reply here is
   * HTML, because the only consumer is a browser window that needs to close itself.
   */
  app.get("/api/v1/admin/classroom/oauth/callback", async (req, reply) => {
    const correlation = correlationOf(req);
    const query = (req as { query: Record<string, unknown> }).query ?? {};
    const page = (title: string, detail: string, ok: boolean) =>
      (reply as never as { code: (n: number) => { type: (t: string) => { send: (b: string) => unknown } } })
        .code(ok ? 200 : 400).type("text/html; charset=utf-8").send(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>` +
          `<style>body{font:16px system-ui,sans-serif;margin:3rem auto;max-width:34rem;padding:0 1rem;color:#1b1b1b}` +
          `h1{font-size:1.2rem}p{color:#555}</style></head><body>` +
          `<h1>${title}</h1><p>${detail}</p>` +
          // Closes itself when it was opened as a popup; says what to do when it was not.
          `<script>if(window.opener){window.opener.postMessage({lorb:"classroom-connected",ok:${ok}},"*");setTimeout(function(){window.close()},400)}</script>` +
          `<p>You can close this window and return to the administration workspace.</p>` +
          `</body></html>`,
        );

    if (typeof query.error === "string") {
      // The teacher pressed cancel on Google's consent screen. Not a platform failure.
      return page("Google Classroom was not connected", "Consent was not granted, so nothing was stored.", false);
    }
    const state = typeof query.state === "string" ? query.state : "";
    const code = typeof query.code === "string" ? query.code : "";
    const pending = state ? consents.take(state) : undefined;
    if (!pending || !code) {
      return page("That sign-in could not be matched", "The request had expired or was already used. Start again from the administration workspace.", false);
    }
    try {
      const tokens = await ctx.client.exchangeCode({
        code, clientId: ctx.clientId, clientSecret: ctx.clientSecret,
        redirectUri: ctx.redirectUri, codeVerifier: pending.codeVerifier,
      });
      await ctx.credentials.save(pending.teacherPseudonym, tokens);
      await withAdminTransaction(async (client) => {
        await writeAudit(client, {
          actorPseudonym: pending.teacherPseudonym, actorRole: "admin", actionType: "classroom.connect",
          // No targetId: audit_record.target_id is a uuid, and a Google connection has none. The
          // target type says what was acted on.
          targetType: "classroom",
          // The scopes granted, not the credential. An audit row must never be a place a secret lands.
          resultingState: { granted_scopes: tokens.grantedScopes },
          outcome: "ALLOWED", correlationId: correlation,
        });
      });
      return page("Google Classroom connected", "Your courses can now be chosen in the administration workspace.", true);
    } catch (error) {
      const detail = error instanceof CredentialError || error instanceof GoogleApiError
        ? error.message
        : "The authorisation could not be completed.";
      return page("Google Classroom was not connected", detail, false);
    }
  });

  /** Withdraws the grant, at Google and here. */
  app.delete("/api/v1/admin/classroom/connection", async (req, reply) => {
    const principal = await requireAdmin(req, reply, ctx.admin, "classroom.disconnect", "classroom");
    if (!principal) return;
    const correlation = correlationOf(req);
    if (!configured(reply, correlation)) return;
    const result = await ctx.credentials.disconnect(principal.pseudonym);
    await withAdminTransaction(async (client) => {
      await writeAudit(client, {
        actorPseudonym: principal.pseudonym, actorRole: principal.role, actionType: "classroom.disconnect",
        targetType: "classroom",
        resultingState: { revoked_at_google: result.revokedAtGoogle, ...(result.detail ? { detail: result.detail } : {}) },
        outcome: "ALLOWED", correlationId: correlation,
      });
    });
    return { disconnected: true, revoked_at_google: result.revokedAtGoogle, ...(result.detail ? { detail: result.detail } : {}), correlation_id: correlation };
  });

  // ---------------------------------------------------------------------------
  // Courses and linking

  /** Courses this teacher teaches, for the picker. */
  app.get("/api/v1/admin/classroom/courses", async (req, reply) => {
    const principal = await requireAdmin(req, reply, ctx.admin, "classroom.courses.read", "classroom");
    if (!principal) return;
    const correlation = correlationOf(req);
    if (!configured(reply, correlation)) return;
    try {
      const accessToken = await ctx.credentials.accessTokenFor(principal.pseudonym);
      const courses = await ctx.client.listTeachingCourses(accessToken);
      const linked = (await adminDbPool().query(
        "select google_course_id, class_id from classroom_course_link where unlinked_at is null",
      )).rows as Array<{ google_course_id: string; class_id: string }>;
      const linkedBy = new Map(linked.map((row) => [row.google_course_id, row.class_id]));
      return {
        items: courses.map((course) => ({
          google_course_id: course.id,
          name: course.name,
          ...(course.section ? { section: course.section } : {}),
          // So the picker can show a course as taken rather than failing on selection.
          ...(linkedBy.has(course.id) ? { linked_class_id: linkedBy.get(course.id) } : {}),
        })),
        correlation_id: correlation,
      };
    } catch (error) {
      return upstream(reply, error, correlation);
    }
  });

  /** Binds a LORB class to a Google course. */
  app.post("/api/v1/admin/classroom/course-links", async (req, reply) => {
    const principal = await requireAdmin(req, reply, ctx.admin, "classroom.course.link", "classroom");
    if (!principal) return;
    const correlation = correlationOf(req);
    if (!configured(reply, correlation)) return;
    const parsed = linkCourseSchema.safeParse(req.body);
    if (!parsed.success) return sendAdminError(reply, "ADMIN_REQUEST_INVALID", correlation);

    const owned = await adminDbPool().query(
      "select class_id from class where class_id = $1 and status = 'ACTIVE' and created_by_pseudonym = $2",
      [parsed.data.class_id, principal.pseudonym],
    );
    if (!owned.rowCount) return sendAdminError(reply, "CLASS_NOT_FOUND", correlation);

    let courseName: string;
    try {
      const accessToken = await ctx.credentials.accessTokenFor(principal.pseudonym);
      const courses = await ctx.client.listTeachingCourses(accessToken);
      // Checked against what the teacher actually teaches, not taken on trust from the request: a
      // course id they do not teach would otherwise be bound to their class and fail only later.
      const course = courses.find((candidate) => candidate.id === parsed.data.google_course_id);
      if (!course) return sendAdminError(reply, "CLASSROOM_COURSE_NOT_FOUND", correlation);
      courseName = course.name;
    } catch (error) {
      return upstream(reply, error, correlation);
    }

    try {
      const result = await withAdminTransaction(async (client) => {
        const classTaken = await client.query(
          "select 1 from classroom_course_link where class_id = $1 and unlinked_at is null",
          [parsed.data.class_id],
        );
        if (classTaken.rowCount) throw new AdminAuthError("CLASSROOM_CLASS_ALREADY_LINKED");
        const courseTaken = await client.query(
          "select 1 from classroom_course_link where google_course_id = $1 and unlinked_at is null",
          [parsed.data.google_course_id],
        );
        if (courseTaken.rowCount) throw new AdminAuthError("CLASSROOM_COURSE_ALREADY_LINKED");
        const courseLinkId = randomUUID();
        await client.query(
          `insert into classroom_course_link
             (course_link_id, class_id, google_course_id, google_course_name, linked_by_pseudonym)
           values ($1,$2,$3,$4,$5)
           on conflict (class_id, google_course_id) do update
              set unlinked_at = null, google_course_name = excluded.google_course_name,
                  linked_by_pseudonym = excluded.linked_by_pseudonym, linked_at = now()`,
          [courseLinkId, parsed.data.class_id, parsed.data.google_course_id, courseName, principal.pseudonym],
        );
        const stored = await client.query(
          "select course_link_id from classroom_course_link where class_id = $1 and google_course_id = $2",
          [parsed.data.class_id, parsed.data.google_course_id],
        );
        const id = (stored.rows[0] as { course_link_id: string }).course_link_id;
        await writeAudit(client, {
          actorPseudonym: principal.pseudonym, actorRole: principal.role, actionType: "classroom.course.link",
          targetType: "class", targetId: parsed.data.class_id,
          resultingState: { course_link_id: id, google_course_id: parsed.data.google_course_id, google_course_name: courseName },
          outcome: "ALLOWED", correlationId: correlation,
        });
        return { course_link_id: id, google_course_name: courseName };
      });
      return reply.code(201).send({ ...result, ...parsed.data, correlation_id: correlation });
    } catch (error) {
      if (error instanceof AdminAuthError) return sendAdminError(reply, error.code, correlation);
      throw error;
    }
  });

  /** Releases the binding. Coursework already in Google is left alone; it is the teacher's. */
  app.delete<{ Params: { courseLinkId: string } }>("/api/v1/admin/classroom/course-links/:courseLinkId", async (req, reply) => {
    const principal = await requireAdmin(req, reply, ctx.admin, "classroom.course.unlink", "classroom");
    if (!principal) return;
    const correlation = correlationOf(req);
    if (!configured(reply, correlation)) return;
    const link = await ownedLink(req.params.courseLinkId, principal.pseudonym);
    if (!link) return sendAdminError(reply, "CLASSROOM_COURSE_LINK_NOT_FOUND", correlation);
    await withAdminTransaction(async (client) => {
      await client.query("update classroom_course_link set unlinked_at = now() where course_link_id = $1", [req.params.courseLinkId]);
      await writeAudit(client, {
        actorPseudonym: principal.pseudonym, actorRole: principal.role, actionType: "classroom.course.unlink",
        targetType: "class", targetId: link.class_id,
        resultingState: { course_link_id: req.params.courseLinkId, google_course_id: link.google_course_id },
        outcome: "ALLOWED", correlationId: correlation,
      });
    });
    return { unlinked: true, course_link_id: req.params.courseLinkId, correlation_id: correlation };
  });

  /** The live link for a class, with how much of its roster has been matched. */
  app.get<{ Params: { classId: string } }>("/api/v1/admin/classes/:classId/classroom-link", async (req, reply) => {
    const principal = await requireAdmin(req, reply, ctx.admin, "classroom.connection.read", "classroom");
    if (!principal) return;
    const correlation = correlationOf(req);
    const found = await adminDbPool().query(
      `select l.course_link_id, l.google_course_id, l.google_course_name, l.linked_at,
              (select count(*)::int from classroom_roster_map m where m.course_link_id = l.course_link_id) as mapped_count,
              (select count(*)::int from class_learner cl where cl.class_id = l.class_id) as learner_count
         from classroom_course_link l
         join class c on c.class_id = l.class_id
        where l.class_id = $1 and l.unlinked_at is null and c.created_by_pseudonym = $2`,
      [req.params.classId, principal.pseudonym],
    );
    const row = found.rows[0];
    if (!row) return { linked: false, configured: ctx.enabled, correlation_id: correlation };
    return { linked: true, configured: ctx.enabled, ...row, correlation_id: correlation };
  });

  // ---------------------------------------------------------------------------
  // Roster matching

  /**
   * The Google roster beside this class's learners, with a proposed match.
   *
   * The proposal compares the Google profile email against each `learner_ref`, whole and then local
   * part. The local-part comparison is what usually fires, because `learner_ref` is the identifier
   * the identity provider issues and its permitted shape excludes `@` (see LEARNER_REF in
   * classes.ts), so a learner whose Google address is `a.smith@school.test` typically carries
   * `a.smith` here.
   *
   * It is only ever a proposal, and a deliberately weak one. Two learners can share a local part
   * across domains, so acting on this automatically is exactly the inference that puts one
   * learner's mark on another's work. Nothing is stored until the teacher confirms the match.
   */
  app.get<{ Params: { courseLinkId: string } }>("/api/v1/admin/classroom/course-links/:courseLinkId/roster", async (req, reply) => {
    const principal = await requireAdmin(req, reply, ctx.admin, "classroom.roster.read", "classroom");
    if (!principal) return;
    const correlation = correlationOf(req);
    if (!configured(reply, correlation)) return;
    const link = await ownedLink(req.params.courseLinkId, principal.pseudonym);
    if (!link) return sendAdminError(reply, "CLASSROOM_COURSE_LINK_NOT_FOUND", correlation);
    if (!(await ctx.credentials.hasScope(principal.pseudonym, CLASSROOM_SCOPES.roster))) {
      return sendAdminError(reply, "CLASSROOM_SCOPE_NOT_GRANTED", correlation);
    }
    try {
      const accessToken = await ctx.credentials.accessTokenFor(principal.pseudonym);
      const students = await ctx.client.listStudents(accessToken, link.google_course_id);
      const learners = (await adminDbPool().query(
        "select learner_ref, display_name from class_learner where class_id = $1 order by display_name",
        [link.class_id],
      )).rows as Array<{ learner_ref: string; display_name: string }>;
      const existing = new Map(((await adminDbPool().query(
        "select google_student_id, learner_ref from classroom_roster_map where course_link_id = $1",
        [req.params.courseLinkId],
      )).rows as Array<{ google_student_id: string; learner_ref: string }>).map((row) => [row.google_student_id, row.learner_ref]));
      const byRef = new Map(learners.map((learner) => [learner.learner_ref.toLowerCase(), learner.learner_ref]));
      /** Whole address first, then the part before the @. Never a partial or fuzzy comparison. */
      const suggest = (email: string | undefined): string | null => {
        if (!email) return null;
        const lowered = email.toLowerCase();
        return byRef.get(lowered) ?? byRef.get(lowered.split("@")[0] ?? "") ?? null;
      };
      return {
        course_link_id: req.params.courseLinkId,
        class_learners: learners,
        google_students: students.map((student) => ({
          google_student_id: student.userId,
          full_name: student.fullName,
          ...(student.emailAddress ? { email: student.emailAddress } : {}),
          mapped_learner_ref: existing.get(student.userId) ?? null,
          suggested_learner_ref: existing.get(student.userId) ?? suggest(student.emailAddress),
        })),
        correlation_id: correlation,
      };
    } catch (error) {
      return upstream(reply, error, correlation);
    }
  });

  /** Stores the teacher's confirmed matches. Replaces the set, so removing a match is possible. */
  app.put<{ Params: { courseLinkId: string } }>("/api/v1/admin/classroom/course-links/:courseLinkId/roster", async (req, reply) => {
    const principal = await requireAdmin(req, reply, ctx.admin, "classroom.roster.map", "classroom");
    if (!principal) return;
    const correlation = correlationOf(req);
    if (!configured(reply, correlation)) return;
    const link = await ownedLink(req.params.courseLinkId, principal.pseudonym);
    if (!link) return sendAdminError(reply, "CLASSROOM_COURSE_LINK_NOT_FOUND", correlation);
    const parsed = mapRosterSchema.safeParse(req.body);
    if (!parsed.success) return sendAdminError(reply, "CLASSROOM_ROSTER_MAP_INVALID", correlation);

    // A duplicate either way would send one learner's mark to another learner, so it is refused
    // before anything is written rather than relying on the unique index to reject it mid-loop.
    const refs = parsed.data.matches.map((match) => match.learner_ref);
    const googleIds = parsed.data.matches.map((match) => match.google_student_id);
    if (new Set(refs).size !== refs.length || new Set(googleIds).size !== googleIds.length) {
      return sendAdminError(reply, "CLASSROOM_ROSTER_MAP_INVALID", correlation);
    }
    try {
      const result = await withAdminTransaction(async (client) => {
        const known = await client.query(
          "select learner_ref from class_learner where class_id = $1 and learner_ref = any($2::text[])",
          [link.class_id, refs],
        );
        if (known.rowCount !== refs.length) throw new AdminAuthError("CLASSROOM_ROSTER_MAP_INVALID");
        await client.query("delete from classroom_roster_map where course_link_id = $1", [req.params.courseLinkId]);
        for (const match of parsed.data.matches) {
          await client.query(
            `insert into classroom_roster_map (course_link_id, google_student_id, learner_ref, mapped_by_pseudonym)
             values ($1,$2,$3,$4)`,
            [req.params.courseLinkId, match.google_student_id, match.learner_ref, principal.pseudonym],
          );
        }
        await writeAudit(client, {
          actorPseudonym: principal.pseudonym, actorRole: principal.role, actionType: "classroom.roster.map",
          targetType: "class", targetId: link.class_id,
          // A count, not the matches: an audit row listing identifier pairs would be the standing
          // table this schema is shaped to avoid.
          resultingState: { course_link_id: req.params.courseLinkId, mapped_count: parsed.data.matches.length },
          outcome: "ALLOWED", correlationId: correlation,
        });
        return { mapped_count: parsed.data.matches.length };
      });
      return { ...result, course_link_id: req.params.courseLinkId, correlation_id: correlation };
    } catch (error) {
      if (error instanceof AdminAuthError) return sendAdminError(reply, error.code, correlation);
      throw error;
    }
  });

  // ---------------------------------------------------------------------------
  // Assignment

  /**
   * Assigns a published object to the linked Google course.
   *
   * Order matters. The LORB assignment is recorded first, inside a transaction, and the Google call
   * happens after it commits. Posting to Google first and failing locally would leave coursework in
   * a teacher's course that LORB has no record of and cannot mark; this way a Google failure leaves
   * a LORB assignment the teacher can retry with the same idempotency key.
   */
  app.post<{ Params: { classId: string } }>("/api/v1/admin/classes/:classId/classroom-assignments", async (req, reply) => {
    const principal = await requireAdmin(req, reply, ctx.admin, "classroom.assign", "classroom");
    if (!principal) return;
    const correlation = correlationOf(req);
    if (!configured(reply, correlation)) return;
    const idempotencyKey = requireIdempotencyKey(req, reply);
    if (!idempotencyKey) return;
    const parsed = assignSchema.safeParse(req.body);
    if (!parsed.success) return sendAdminError(reply, "ADMIN_REQUEST_INVALID", correlation);

    const link = await liveLinkForClass(req.params.classId, principal.pseudonym);
    if (!link) return sendAdminError(reply, "CLASSROOM_COURSE_LINK_NOT_FOUND", correlation);

    // Replay before validating the new body, matching the class-assignment route: a retry carrying a
    // since-retired object must not fail a request that already succeeded.
    const replayed = await adminDbPool().query(
      `select classroom_coursework_id, object_id, assignment_id, google_coursework_id, launch_url
         from classroom_coursework where course_link_id = $1 and idempotency_key = $2`,
      [link.course_link_id, idempotencyKey],
    );
    if (replayed.rows[0]) {
      return reply.code(201).send({ ...replayed.rows[0], replayed: true, class_id: req.params.classId, correlation_id: correlation });
    }

    const object = await ctx.catalogue.learningObject(parsed.data.object_id);
    if (!object) return sendAdminError(reply, "LEARNING_OBJECT_NOT_FOUND", correlation);
    if (object.status !== "PUBLISHED") return sendAdminError(reply, "LEARNING_OBJECT_NOT_PUBLISHED", correlation);

    // The link a learner clicks. The object id only: no token, no attempt, no learner. The learner
    // portal resolves it against whoever is signed in, which is what keeps a learner's evidence on
    // the pseudonym their record already uses.
    const launchUrl = `${ctx.learnerPortalUrl.replace(/\/$/, "")}/launch/${encodeURIComponent(object.object_id)}`;

    let assignmentId: string;
    let courseworkRowId: string;
    try {
      const prepared = await withAdminTransaction(async (client) => {
        const learners = await client.query("select learner_ref from class_learner where class_id = $1", [req.params.classId]);
        if (!learners.rowCount) throw new AdminAuthError("CLASS_EMPTY");
        const newAssignmentId = randomUUID();
        await client.query(
          `insert into class_assignment (assignment_id, class_id, object_id, assigned_by_pseudonym, idempotency_key, learner_count)
           values ($1,$2,$3,$4,$5,$6)`,
          [newAssignmentId, req.params.classId, parsed.data.object_id, principal.pseudonym, `classroom:${idempotencyKey}`, learners.rowCount],
        );
        for (const row of learners.rows as Array<{ learner_ref: string }>) {
          await client.query("insert into class_assignment_learner (assignment_id, learner_ref) values ($1,$2)", [newAssignmentId, row.learner_ref]);
        }
        const newCourseworkRowId = randomUUID();
        return { assignmentId: newAssignmentId, courseworkRowId: newCourseworkRowId, learnerCount: learners.rowCount };
      });
      assignmentId = prepared.assignmentId;
      courseworkRowId = prepared.courseworkRowId;

      const accessToken = await ctx.credentials.accessTokenFor(principal.pseudonym);
      const created = await ctx.client.createCourseWork({
        accessToken,
        courseId: link.google_course_id,
        title: parsed.data.title ?? object.title,
        ...(parsed.data.description ? { description: parsed.data.description } : {}),
        launchUrl,
        ...(parsed.data.max_points !== undefined ? { maxPoints: parsed.data.max_points } : {}),
      });

      await withAdminTransaction(async (client) => {
        await client.query(
          `insert into classroom_coursework
             (classroom_coursework_id, course_link_id, object_id, assignment_id, google_coursework_id,
              launch_url, created_by_pseudonym, idempotency_key, max_points)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [courseworkRowId, link.course_link_id, parsed.data.object_id, assignmentId, created.id, launchUrl, principal.pseudonym, idempotencyKey, parsed.data.max_points ?? null],
        );
        await writeAudit(client, {
          actorPseudonym: principal.pseudonym, actorRole: principal.role, actionType: "classroom.assign",
          targetType: "class", targetId: req.params.classId,
          resultingState: {
            object_id: parsed.data.object_id, assignment_id: assignmentId,
            google_course_id: link.google_course_id, google_coursework_id: created.id,
            learner_count: prepared.learnerCount, launch_url: launchUrl,
          },
          outcome: "ALLOWED", correlationId: correlation,
        });
      });

      return reply.code(201).send({
        classroom_coursework_id: courseworkRowId,
        assignment_id: assignmentId,
        object_id: parsed.data.object_id,
        class_id: req.params.classId,
        google_coursework_id: created.id,
        ...(created.alternateLink ? { classroom_link: created.alternateLink } : {}),
        launch_url: launchUrl,
        learner_count: prepared.learnerCount,
        replayed: false,
        correlation_id: correlation,
      });
    } catch (error) {
      if (error instanceof AdminAuthError) return sendAdminError(reply, error.code, correlation);
      return upstream(reply, error, correlation);
    }
  });

  /**
   * Writes LORB marks back to Google.
   *
   * The pseudonym is recomputed from each learner's identifier here and used only within this
   * request, exactly as the class results read model does. Nothing persists the pairing: the mark
   * log records which Google student was written to and how it went, and never which pseudonym that
   * was.
   */
  app.post<{ Params: { courseworkId: string } }>("/api/v1/admin/classroom/coursework/:courseworkId/marks", async (req, reply) => {
    const principal = await requireAdmin(req, reply, ctx.admin, "classroom.marks.write", "classroom");
    if (!principal) return;
    const correlation = correlationOf(req);
    if (!configured(reply, correlation)) return;

    const found = await adminDbPool().query(
      `select w.classroom_coursework_id, w.google_coursework_id, w.object_id, w.assignment_id,
              w.max_points, l.google_course_id, l.course_link_id, l.class_id,
              a.created_at as assigned_at
         from classroom_coursework w
         join classroom_course_link l on l.course_link_id = w.course_link_id
         join class c on c.class_id = l.class_id
         join class_assignment a on a.assignment_id = w.assignment_id
        where w.classroom_coursework_id = $1 and c.created_by_pseudonym = $2`,
      [req.params.courseworkId, principal.pseudonym],
    );
    const coursework = found.rows[0] as undefined | {
      classroom_coursework_id: string; google_coursework_id: string; object_id: string;
      assignment_id: string; google_course_id: string; course_link_id: string; class_id: string;
      max_points: number | null; assigned_at: Date;
    };
    if (!coursework) return sendAdminError(reply, "CLASSROOM_COURSE_LINK_NOT_FOUND", correlation);
    // An ungraded assignment has nothing to express a mark in. Saying so beats inventing a total.
    if (coursework.max_points === null) return sendAdminError(reply, "CLASSROOM_COURSEWORK_UNGRADED", correlation);

    const mappings = (await adminDbPool().query(
      "select google_student_id, learner_ref from classroom_roster_map where course_link_id = $1",
      [coursework.course_link_id],
    )).rows as Array<{ google_student_id: string; learner_ref: string }>;
    if (mappings.length === 0) return sendAdminError(reply, "CLASSROOM_ROSTER_NOT_MAPPED", correlation);

    try {
      const accessToken = await ctx.credentials.accessTokenFor(principal.pseudonym);
      const submissions = await ctx.client.listSubmissions(accessToken, coursework.google_course_id, coursework.google_coursework_id);
      const submissionFor = new Map(submissions.map((submission) => [submission.userId, submission.id]));
      // Bounded to this assignment's own window, for the reason resultsByPseudonym documents: an
      // unbounded read reports completions from before the assignment existed, so re-assigning the
      // same object would write the same marks again.
      const results = await resultsByPseudonym(coursework.object_id, coursework.assigned_at.toISOString(), ctx.store);
      const maxPoints = coursework.max_points;

      const outcomes: Array<{ google_student_id: string; outcome: string; detail?: string }> = [];
      for (const mapping of mappings) {
        const submissionId = submissionFor.get(mapping.google_student_id);
        if (!submissionId) {
          outcomes.push({ google_student_id: mapping.google_student_id, outcome: "SKIPPED_NO_MAPPING", detail: "no Google submission exists for this student" });
          continue;
        }
        // Recomputed here and discarded with the request. This is the only moment the identifier and
        // the pseudonym are both in memory, and they are never written down together.
        const pseudonym = computePseudonym(ctx.tenantSecret, ctx.identityIssuer, mapping.learner_ref, "launch");
        const result = results.get(pseudonym);
        if (!result?.completed || result.scaled === null) {
          outcomes.push({ google_student_id: mapping.google_student_id, outcome: "SKIPPED_NO_ATTEMPT", detail: "this learner has not completed the activity" });
          continue;
        }
        // LORB scores are scaled 0..1; Google wants a number out of the coursework's own total.
        const score = Math.round(result.scaled * maxPoints);
        try {
          await ctx.client.writeMark({
            accessToken, courseId: coursework.google_course_id,
            courseWorkId: coursework.google_coursework_id, submissionId, assignedGrade: score,
          });
          outcomes.push({ google_student_id: mapping.google_student_id, outcome: "WRITTEN" });
        } catch (error) {
          outcomes.push({
            google_student_id: mapping.google_student_id, outcome: "FAILED",
            detail: error instanceof Error ? error.message : "the mark could not be written",
          });
        }
      }

      await withAdminTransaction(async (client) => {
        for (const outcome of outcomes) {
          await client.query(
            `insert into classroom_mark_write (classroom_mark_write_id, classroom_coursework_id, google_student_id, outcome, detail)
             values ($1,$2,$3,$4,$5)`,
            [randomUUID(), coursework.classroom_coursework_id, outcome.google_student_id, outcome.outcome, outcome.detail ?? ""],
          );
        }
        await writeAudit(client, {
          actorPseudonym: principal.pseudonym, actorRole: principal.role, actionType: "classroom.marks.write",
          targetType: "class", targetId: coursework.class_id,
          resultingState: {
            classroom_coursework_id: coursework.classroom_coursework_id,
            written: outcomes.filter((entry) => entry.outcome === "WRITTEN").length,
            skipped: outcomes.filter((entry) => entry.outcome.startsWith("SKIPPED")).length,
            failed: outcomes.filter((entry) => entry.outcome === "FAILED").length,
          },
          outcome: "ALLOWED", correlationId: correlation,
        });
      });

      return {
        classroom_coursework_id: coursework.classroom_coursework_id,
        written: outcomes.filter((entry) => entry.outcome === "WRITTEN").length,
        skipped: outcomes.filter((entry) => entry.outcome.startsWith("SKIPPED")).length,
        failed: outcomes.filter((entry) => entry.outcome === "FAILED").length,
        outcomes,
        correlation_id: correlation,
      };
    } catch (error) {
      return upstream(reply, error, correlation);
    }
  });

  // ---------------------------------------------------------------------------

  async function ownedLink(courseLinkId: string, teacherPseudonym: string) {
    const found = await adminDbPool().query(
      `select l.course_link_id, l.class_id, l.google_course_id, l.google_course_name
         from classroom_course_link l
         join class c on c.class_id = l.class_id
        where l.course_link_id = $1 and l.unlinked_at is null and c.created_by_pseudonym = $2`,
      [courseLinkId, teacherPseudonym],
    );
    return found.rows[0] as undefined | { course_link_id: string; class_id: string; google_course_id: string; google_course_name: string };
  }

  async function liveLinkForClass(classId: string, teacherPseudonym: string) {
    const found = await adminDbPool().query(
      `select l.course_link_id, l.class_id, l.google_course_id, l.google_course_name
         from classroom_course_link l
         join class c on c.class_id = l.class_id
        where l.class_id = $1 and l.unlinked_at is null and c.status = 'ACTIVE' and c.created_by_pseudonym = $2`,
      [classId, teacherPseudonym],
    );
    return found.rows[0] as undefined | { course_link_id: string; class_id: string; google_course_id: string; google_course_name: string };
  }
}
