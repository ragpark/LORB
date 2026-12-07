/**
 * The Google Classroom administration surface, end to end against Postgres and a stub Google.
 *
 * Google is a real HTTP server here rather than an injected double, so the paths, query strings and
 * bodies this platform actually puts on the wire are what get asserted. The journey under test is
 * the one the feature exists for: a teacher connects Google, links a course to a LORB class, assigns
 * a published object, and marks come back.
 *
 * Needs Postgres with the migrations applied (`pnpm db:setup`).
 */
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { AddressInfo } from "node:net";
import { generateKeyPair } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import { buildRuntime } from "../../packages/runtime-api/src/app.js";
import { loadConfig } from "../../packages/runtime-api/src/config/index.js";
import { issueIesToken } from "../../packages/dev-identity/src/issuer.js";
import { MemoryCatalogueStore } from "../../packages/runtime-api/src/catalogue/index.js";
import { MemoryRuntimeStore } from "../../packages/runtime-api/src/store/index.js";
import { computePseudonym } from "../../packages/runtime-api/src/services/pseudonym-service.js";
import { parseEncryptionKeys } from "../../packages/runtime-api/src/services/secret-box.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://lorb:lorb@localhost:5432/lorb";
process.env.DATABASE_URL = DATABASE_URL;
process.env.ADMIN_ALLOWED_ROLES = "admin";

/** What the stub Google was asked, so the wire format can be asserted. */
interface Recorded { method: string; path: string; body: string }

describe("Google Classroom administration", () => {
  let runtime: Awaited<ReturnType<typeof buildRuntime>>;
  let google: Server;
  let googleBase: string;
  let pool: pg.Pool;
  let catalogue: MemoryCatalogueStore;
  let store: MemoryRuntimeStore;
  let token: string;
  let otherToken: string;
  let recorded: Recorded[] = [];
  /** Per-test overrides for the stub, keyed by "METHOD /path-prefix". */
  let answers = new Map<string, { status: number; body: unknown }>();
  const secret = Buffer.alloc(32, 7);
  const urls = { ies: "https://ies.classroom.test", player: "https://player.classroom.test", portal: "https://portal.classroom.test" };

  /** A plausible Google: token, revoke, courses, students, coursework, submissions, marks. */
  function startGoogle(): Promise<void> {
    return new Promise((resolve) => {
      google = createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", () => {
          const path = req.url ?? "";
          recorded.push({ method: req.method ?? "", path, body });
          const key = [...answers.keys()].find((candidate) => {
            const [method, prefix] = candidate.split(" ");
            return req.method === method && path.startsWith(prefix ?? "");
          });
          if (key) {
            const answer = answers.get(key)!;
            res.writeHead(answer.status, { "content-type": "application/json" });
            res.end(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body));
            return;
          }
          const send = (payload: unknown, status = 200) => {
            res.writeHead(status, { "content-type": "application/json" });
            res.end(JSON.stringify(payload));
          };
          if (path.startsWith("/token")) {
            return send({ access_token: "google-access-token", refresh_token: "1//google-refresh", expires_in: 3600, scope: REQUESTED.join(" ") });
          }
          if (path.startsWith("/revoke")) return send({});
          if (path.startsWith("/v1/courses") && path.includes("/students")) {
            return send({ students: [
              { userId: "g-alice", profile: { name: { fullName: "Alice Smith" }, emailAddress: "alice.smith@school.test" } },
              { userId: "g-bob", profile: { name: { fullName: "Bob Jones" }, emailAddress: "bob.jones@school.test" } },
            ] });
          }
          if (path.includes("/studentSubmissions") && req.method === "GET") {
            return send({ studentSubmissions: [
              { id: "sub-alice", userId: "g-alice", state: "TURNED_IN" },
              { id: "sub-bob", userId: "g-bob", state: "TURNED_IN" },
            ] });
          }
          if (path.includes("/studentSubmissions")) return send({});
          if (path.includes("/courseWork") && req.method === "POST") {
            return send({ id: "google-coursework-1", alternateLink: "https://classroom.google.com/c/x/a/y" });
          }
          if (path.startsWith("/v1/courses")) {
            return send({ courses: [
              { id: "google-course-1", name: "Year 9 Biology", section: "9B", courseState: "ACTIVE" },
              { id: "google-course-2", name: "Year 10 Biology", courseState: "ACTIVE" },
            ] });
          }
          return send({ error: { code: 404, status: "NOT_FOUND", message: "no stub" } }, 404);
        });
      }).listen(0, "127.0.0.1", () => {
        googleBase = `http://127.0.0.1:${(google.address() as AddressInfo).port}`;
        resolve();
      });
    });
  }

  const REQUESTED = [
    "https://www.googleapis.com/auth/classroom.courses.readonly",
    "https://www.googleapis.com/auth/classroom.coursework.students",
    "https://www.googleapis.com/auth/classroom.rosters.readonly",
    "https://www.googleapis.com/auth/classroom.profile.emails",
  ];

  beforeAll(async () => {
    await startGoogle();
    const keys = await generateKeyPair("ES256");
    catalogue = new MemoryCatalogueStore();
    store = new MemoryRuntimeStore();
    const base = loadConfig();
    runtime = await buildRuntime({
      iesKey: keys.publicKey, iesIssuer: urls.ies, playerOrigin: urls.player,
      secret, store, catalogue,
      config: {
        ...base,
        classroom: {
          enabled: true,
          clientId: "test-client-id",
          clientSecret: "test-client-secret",
          redirectUri: "https://runtime.classroom.test/api/v1/admin/classroom/oauth/callback",
          encryptionKeys: parseEncryptionKeys(`t1:${Buffer.alloc(32, 9).toString("base64")}`),
          learnerPortalUrl: urls.portal,
          apiBaseUrl: googleBase,
          oauthAuthorizeUrl: "https://accounts.google.test/o/oauth2/v2/auth",
          oauthTokenUrl: `${googleBase}/token`,
          oauthRevokeUrl: `${googleBase}/revoke`,
          timeoutMs: 5000,
        },
      },
    });
    pool = new pg.Pool({ connectionString: DATABASE_URL });
    token = await issueIesToken(keys.privateKey as never, `classroom-admin-${randomUUID()}`, "lorb-runtime", urls.ies, { role: "admin" });
    otherToken = await issueIesToken(keys.privateKey as never, `classroom-other-${randomUUID()}`, "lorb-runtime", urls.ies, { role: "admin" });
  });

  afterAll(async () => {
    await runtime.app.close();
    await pool.end();
    await new Promise<void>((resolve) => google.close(() => resolve()));
  });

  // Each test starts from no connection and no links. A course binds to one live class at a time,
  // so without this the second test to link a stub course would hit that constraint rather than the
  // behaviour it is testing.
  beforeEach(async () => {
    recorded = [];
    answers = new Map();
    await pool.query("truncate classroom_mark_write, classroom_coursework, classroom_roster_map, classroom_course_link, google_credential cascade");
  });

  const call = (
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    payload?: Record<string, unknown>,
    bearer: string | null = token,
    idempotencyKey = randomUUID(),
  ) => runtime.app.inject({
    method,
    url: `/api/v1/admin${path}`,
    headers: {
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(method === "POST" ? { "idempotency-key": idempotencyKey } : {}),
    },
    payload,
  });

  /** Connects Google by walking the real consent round trip. */
  async function connect(bearer = token) {
    const started = await call("POST", "/classroom/oauth/start", {}, bearer);
    expect(started.statusCode).toBe(200);
    const state = new URL(started.json().authorization_url as string).searchParams.get("state");
    const callback = await runtime.app.inject({
      method: "GET",
      url: `/api/v1/admin/classroom/oauth/callback?code=auth-code&state=${encodeURIComponent(state ?? "")}`,
    });
    if (callback.statusCode !== 200) throw new Error(`callback ${callback.statusCode}: ${callback.body.slice(0, 600)}`);
    return state;
  }

  async function makeClass(bearer = token) {
    const created = await call("POST", "/classes", { name: `Class ${randomUUID().slice(0, 6)}`, subject: "Biology" }, bearer);
    expect(created.statusCode).toBe(201);
    const classId = created.json().class_id as string;
    const added = await call("POST", `/classes/${classId}/learners`, {
      learners: [
        { learner_ref: "alice.smith", display_name: "Alice Smith" },
        { learner_ref: "bob.jones", display_name: "Bob Jones" },
      ],
    }, bearer);
    expect(added.statusCode).toBe(201);
    return classId;
  }

  async function publishedObject(): Promise<string> {
    const repository = (await catalogue.defaultRepository())!;
    const object = await catalogue.registerObject({
      repository_id: repository.repository_id,
      title: "Cell structure quiz",
      description: "A quiz about cell structure",
      module_path: "/module/quiz/index.html",
      semver: "1.0.0",
      sha256: "a".repeat(64),
    });
    return object.object_id;
  }

  async function linkedCourse(classId: string, courseId = "google-course-1") {
    const linked = await call("POST", "/classroom/course-links", { class_id: classId, google_course_id: courseId });
    expect(linked.statusCode).toBe(201);
    return linked.json().course_link_id as string;
  }

  // -------------------------------------------------------------------------

  describe("connection", () => {
    it("reports an unconnected account without erroring", async () => {
      const res = await call("GET", "/classroom/connection", undefined, otherToken);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ configured: true, connected: false, granted_scopes: [] });
    });

    it("refuses an unauthenticated caller", async () => {
      expect((await call("GET", "/classroom/connection", undefined, null)).statusCode).toBe(401);
    });

    it("asks Google for offline access with PKCE and a re-prompt", async () => {
      const res = await call("POST", "/classroom/oauth/start");
      const url = new URL(res.json().authorization_url as string);
      expect(url.searchParams.get("access_type")).toBe("offline");
      // Without prompt=consent Google re-grants silently and returns no refresh token, leaving the
      // platform with an hour of access and no way to renew it.
      expect(url.searchParams.get("prompt")).toBe("consent");
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(url.searchParams.get("code_challenge")).toMatch(/^[\w-]{43}$/);
      expect(url.searchParams.get("client_id")).toBe("test-client-id");
      for (const scope of REQUESTED) expect(url.searchParams.get("scope")).toContain(scope);
    });

    it("completes consent and stores the grant", async () => {
      await connect();
      const res = await call("GET", "/classroom/connection");
      expect(res.json()).toMatchObject({ configured: true, connected: true });
      expect(res.json().granted_scopes).toEqual(REQUESTED);
      expect(res.json().missing_scopes).toEqual([]);
    });

    it("never returns a token through the connection route", async () => {
      await connect();
      const body = JSON.stringify((await call("GET", "/classroom/connection")).json());
      expect(body).not.toContain("1//google-refresh");
      expect(body).not.toContain("google-access-token");
      expect(body).not.toContain("test-client-secret");
    });

    it("sends the PKCE verifier when redeeming the code", async () => {
      await connect();
      const exchange = recorded.find((entry) => entry.path.startsWith("/token"));
      expect(exchange?.body).toContain("code_verifier=");
      expect(exchange?.body).toContain("grant_type=authorization_code");
    });

    it("rejects a callback whose state was never issued", async () => {
      const res = await runtime.app.inject({ method: "GET", url: "/api/v1/admin/classroom/oauth/callback?code=c&state=forged" });
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain("could not be matched");
    });

    it("rejects a callback state replayed a second time", async () => {
      // A consent redirect is a URL in browser history and in the referrer of whatever it opened;
      // single use is what stops a replay binding a second grant.
      const state = await connect();
      const replay = await runtime.app.inject({
        method: "GET",
        url: `/api/v1/admin/classroom/oauth/callback?code=auth-code&state=${encodeURIComponent(state ?? "")}`,
      });
      expect(replay.statusCode).toBe(400);
    });

    it("treats a declined consent as a plain refusal, not a platform failure", async () => {
      const res = await runtime.app.inject({ method: "GET", url: "/api/v1/admin/classroom/oauth/callback?error=access_denied&state=x" });
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain("Consent was not granted");
    });

    it("reports scopes the teacher declined, so the UI can say what will not work", async () => {
      answers.set("POST /token", { status: 200, body: {
        access_token: "at", refresh_token: "1//partial", expires_in: 3600,
        scope: "https://www.googleapis.com/auth/classroom.courses.readonly",
      } });
      await connect(otherToken);
      const res = await call("GET", "/classroom/connection", undefined, otherToken);
      expect(res.json().missing_scopes).toContain("https://www.googleapis.com/auth/classroom.rosters.readonly");
    });

    it("withdraws the grant at Google, not only locally", async () => {
      await connect();
      const res = await call("DELETE", "/classroom/connection");
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ disconnected: true, revoked_at_google: true });
      expect(recorded.some((entry) => entry.path.startsWith("/revoke"))).toBe(true);
      expect((await call("GET", "/classroom/connection")).json().connected).toBe(false);
    });
  });

  describe("course linking", () => {
    beforeEach(async () => { await connect(); });

    it("lists only the courses the teacher teaches", async () => {
      const res = await call("GET", "/classroom/courses");
      expect(res.statusCode).toBe(200);
      expect(res.json().items.map((item: { google_course_id: string }) => item.google_course_id))
        .toEqual(["google-course-1", "google-course-2"]);
      const asked = recorded.find((entry) => entry.path.includes("/v1/courses"));
      expect(asked?.path).toContain("teacherId=me");
    });

    it("links a class to a course", async () => {
      const classId = await makeClass();
      const res = await call("POST", "/classroom/course-links", { class_id: classId, google_course_id: "google-course-1" });
      expect(res.statusCode).toBe(201);
      expect(res.json().google_course_name).toBe("Year 9 Biology");
      const link = await call("GET", `/classes/${classId}/classroom-link`);
      expect(link.json()).toMatchObject({ linked: true, google_course_id: "google-course-1", learner_count: 2, mapped_count: 0 });
    });

    it("refuses a course the teacher does not teach, rather than trusting the request", async () => {
      const classId = await makeClass();
      const res = await call("POST", "/classroom/course-links", { class_id: classId, google_course_id: "someone-elses-course" });
      expect(res.statusCode).toBe(404);
      expect(res.json().code).toBe("CLASSROOM_COURSE_NOT_FOUND");
    });

    it("refuses to link another administrator's class", async () => {
      const classId = await makeClass(otherToken);
      const res = await call("POST", "/classroom/course-links", { class_id: classId, google_course_id: "google-course-1" });
      expect(res.statusCode).toBe(404);
      expect(res.json().code).toBe("CLASS_NOT_FOUND");
    });

    it("refuses a second course for one class", async () => {
      const classId = await makeClass();
      await linkedCourse(classId, "google-course-1");
      const res = await call("POST", "/classroom/course-links", { class_id: classId, google_course_id: "google-course-2" });
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe("CLASSROOM_CLASS_ALREADY_LINKED");
    });

    it("refuses a course already linked to another class", async () => {
      // Two classes pointing at one course would give a mark two possible owners.
      const first = await makeClass();
      await linkedCourse(first, "google-course-1");
      const second = await makeClass();
      const res = await call("POST", "/classroom/course-links", { class_id: second, google_course_id: "google-course-1" });
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe("CLASSROOM_COURSE_ALREADY_LINKED");
    });

    it("shows a course that is already taken, so the picker does not offer it", async () => {
      const classId = await makeClass();
      await linkedCourse(classId, "google-course-1");
      const listed = (await call("GET", "/classroom/courses")).json().items as Array<Record<string, unknown>>;
      expect(listed.find((item) => item.google_course_id === "google-course-1")?.linked_class_id).toBe(classId);
      expect(listed.find((item) => item.google_course_id === "google-course-2")?.linked_class_id).toBeUndefined();
    });

    it("releases a link and allows the course to be linked again", async () => {
      const classId = await makeClass();
      const courseLinkId = await linkedCourse(classId);
      expect((await call("DELETE", `/classroom/course-links/${courseLinkId}`)).statusCode).toBe(200);
      expect((await call("GET", `/classes/${classId}/classroom-link`)).json().linked).toBe(false);
      const second = await makeClass();
      expect((await call("POST", "/classroom/course-links", { class_id: second, google_course_id: "google-course-1" })).statusCode).toBe(201);
    });
  });

  describe("roster matching", () => {
    let classId: string;
    let courseLinkId: string;
    beforeEach(async () => {
      await connect();
      classId = await makeClass();
      courseLinkId = await linkedCourse(classId);
    });

    it("proposes a match but stores nothing until the teacher confirms", async () => {
      const res = await call("GET", `/classroom/course-links/${courseLinkId}/roster`);
      expect(res.statusCode).toBe(200);
      const students = res.json().google_students as Array<Record<string, unknown>>;
      expect(students[0]).toMatchObject({ google_student_id: "g-alice", suggested_learner_ref: "alice.smith", mapped_learner_ref: null });
      // A proposal only: nothing is stored, because a silent email match is how one learner's mark
      // ends up on another learner's work.
      expect((await call("GET", `/classes/${classId}/classroom-link`)).json().mapped_count).toBe(0);
    });

    it("stores the confirmed matches", async () => {
      const res = await call("PUT", `/classroom/course-links/${courseLinkId}/roster`, {
        matches: [
          { google_student_id: "g-alice", learner_ref: "alice.smith" },
          { google_student_id: "g-bob", learner_ref: "bob.jones" },
        ],
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().mapped_count).toBe(2);
      expect((await call("GET", `/classes/${classId}/classroom-link`)).json().mapped_count).toBe(2);
    });

    it("refuses a match naming a learner who is not in the class", async () => {
      const res = await call("PUT", `/classroom/course-links/${courseLinkId}/roster`, {
        matches: [{ google_student_id: "g-alice", learner_ref: "stranger.person" }],
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("CLASSROOM_ROSTER_MAP_INVALID");
    });

    it("refuses two Google students mapped to one learner", async () => {
      const res = await call("PUT", `/classroom/course-links/${courseLinkId}/roster`, {
        matches: [
          { google_student_id: "g-alice", learner_ref: "alice.smith" },
          { google_student_id: "g-bob", learner_ref: "alice.smith" },
        ],
      });
      expect(res.statusCode).toBe(400);
    });

    it("stores no pseudonym beside a platform identifier", async () => {
      // The invariant from 004_roster.sql, checked on the table this feature adds.
      await call("PUT", `/classroom/course-links/${courseLinkId}/roster`, {
        matches: [{ google_student_id: "g-alice", learner_ref: "alice.smith" }],
      });
      const pseudonym = computePseudonym(secret, urls.ies, "alice.smith", "launch");
      const columns = (await pool.query(
        "select column_name from information_schema.columns where table_name = 'classroom_roster_map'",
      )).rows.map((row: { column_name: string }) => row.column_name);
      expect(columns).not.toContain("pseudonym");
      const rows = await pool.query("select * from classroom_roster_map where course_link_id = $1", [courseLinkId]);
      expect(JSON.stringify(rows.rows)).not.toContain(pseudonym);
    });
  });

  describe("assignment", () => {
    let classId: string;
    let objectId: string;
    beforeEach(async () => {
      await connect();
      classId = await makeClass();
      await linkedCourse(classId);
      objectId = await publishedObject();
    });

    it("creates coursework whose link is the object's launch URL and carries no credential", async () => {
      const res = await call("POST", `/classes/${classId}/classroom-assignments`, { object_id: objectId, max_points: 10 });
      expect(res.statusCode).toBe(201);
      expect(res.json().google_coursework_id).toBe("google-coursework-1");
      expect(res.json().launch_url).toBe(`${urls.portal}/launch/${objectId}`);
      const posted = recorded.find((entry) => entry.method === "POST" && entry.path.includes("/courseWork"));
      const body = JSON.parse(posted?.body ?? "{}") as Record<string, unknown>;
      expect(body.materials).toEqual([{ link: { url: `${urls.portal}/launch/${objectId}` } }]);
      expect(body.state).toBe("PUBLISHED");
      // The reason this integration exists instead of per-learner smart links: a course feed is
      // readable by the whole class, so a token in that link would be a credential handed out.
      expect(posted?.body).not.toContain("google-access-token");
      expect(posted?.body).not.toMatch(/token=|smart-link|descriptor/i);
    });

    it("records a LORB assignment over the class roster", async () => {
      const res = await call("POST", `/classes/${classId}/classroom-assignments`, { object_id: objectId, max_points: 10 });
      expect(res.json().learner_count).toBe(2);
      const assignment = await pool.query("select * from class_assignment where assignment_id = $1", [res.json().assignment_id]);
      expect(assignment.rows[0].class_id).toBe(classId);
      const cohort = await pool.query("select learner_ref from class_assignment_learner where assignment_id = $1 order by learner_ref", [res.json().assignment_id]);
      expect(cohort.rows.map((row: { learner_ref: string }) => row.learner_ref)).toEqual(["alice.smith", "bob.jones"]);
    });

    it("returns the original coursework on a retried idempotency key", async () => {
      const key = randomUUID();
      const first = await call("POST", `/classes/${classId}/classroom-assignments`, { object_id: objectId, max_points: 10 }, token, key);
      const second = await call("POST", `/classes/${classId}/classroom-assignments`, { object_id: objectId, max_points: 10 }, token, key);
      expect(second.statusCode).toBe(201);
      expect(second.json().replayed).toBe(true);
      expect(second.json().google_coursework_id).toBe(first.json().google_coursework_id);
      // One coursework item in the teacher's course, not two.
      expect(recorded.filter((entry) => entry.method === "POST" && entry.path.includes("/courseWork"))).toHaveLength(1);
    });

    it("refuses when the class has no linked course", async () => {
      const unlinked = await makeClass();
      const res = await call("POST", `/classes/${unlinked}/classroom-assignments`, { object_id: objectId });
      expect(res.statusCode).toBe(404);
      expect(res.json().code).toBe("CLASSROOM_COURSE_LINK_NOT_FOUND");
    });

    it("refuses an unpublished object", async () => {
      const draft = await publishedObject();
      await catalogue.setObjectStatus(draft, "SUSPENDED");
      const res = await call("POST", `/classes/${classId}/classroom-assignments`, { object_id: draft });
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe("LEARNING_OBJECT_NOT_PUBLISHED");
    });

    it("refuses an object that does not exist", async () => {
      const res = await call("POST", `/classes/${classId}/classroom-assignments`, { object_id: randomUUID() });
      expect(res.statusCode).toBe(404);
      expect(res.json().code).toBe("LEARNING_OBJECT_NOT_FOUND");
    });

    it("requires an idempotency key", async () => {
      const res = await runtime.app.inject({
        method: "POST", url: `/api/v1/admin/classes/${classId}/classroom-assignments`,
        headers: { authorization: `Bearer ${token}` }, payload: { object_id: objectId },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("IDEMPOTENCY_KEY_REQUIRED");
    });

    it("leaves a retryable LORB assignment when Google refuses the coursework", async () => {
      // Google first and LORB second would leave coursework in a teacher's course that LORB has no
      // record of and can never mark.
      answers.set("POST /v1/courses", { status: 403, body: { error: { code: 403, status: "PERMISSION_DENIED", message: "no" } } });
      const res = await call("POST", `/classes/${classId}/classroom-assignments`, { object_id: objectId, max_points: 10 });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe("CLASSROOM_SCOPE_NOT_GRANTED");
      const coursework = await pool.query("select 1 from classroom_coursework where object_id = $1", [objectId]);
      expect(coursework.rowCount).toBe(0);
    });
  });

  describe("marks write-back", () => {
    let classId: string;
    let objectId: string;
    let courseLinkId: string;
    let courseworkId: string;

    beforeEach(async () => {
      await connect();
      classId = await makeClass();
      courseLinkId = await linkedCourse(classId);
      objectId = await publishedObject();
      await call("PUT", `/classroom/course-links/${courseLinkId}/roster`, {
        matches: [
          { google_student_id: "g-alice", learner_ref: "alice.smith" },
          { google_student_id: "g-bob", learner_ref: "bob.jones" },
        ],
      });
      const assigned = await call("POST", `/classes/${classId}/classroom-assignments`, { object_id: objectId, max_points: 20 });
      courseworkId = assigned.json().classroom_coursework_id as string;
    });

    /** A completion statement for one learner, as the Evidence API would have stored it. */
    async function complete(learnerRef: string, scaled: number) {
      const pseudonym = computePseudonym(secret, urls.ies, learnerRef, "launch");
      const statementId = randomUUID();
      await store.enqueueStatement({
        outbox_id: randomUUID(),
        statement_id: statementId,
        repository_id: (await catalogue.defaultRepository())!.repository_id,
        attempt_id: randomUUID(),
        package_version_id: randomUUID(),
        object_id: objectId,
        actor_pseudonym: pseudonym,
        verb_id: "http://adlnet.gov/expapi/verbs/completed",
        payload: {
          actor: { account: { name: pseudonym } },
          verb: { id: "http://adlnet.gov/expapi/verbs/completed" },
          // activityObjectId() matches /objects/<uuid>; any other shape is ignored by the read model.
          object: { id: `https://lorb.example/objects/${objectId}` },
          result: { score: { scaled } },
        },
        // After the assignment, because the read model bounds results to the assignment window.
        correlation_id: randomUUID(),
        created_at: new Date(Date.now() + 1000).toISOString(),
      });
    }

    it("scales a LORB score onto the coursework's points total and returns it to the learner", async () => {
      await complete("alice.smith", 0.8);
      const res = await call("POST", `/classroom/coursework/${courseworkId}/marks`);
      expect(res.statusCode).toBe(200);
      expect(res.json().written).toBe(1);
      const patch = recorded.find((entry) => entry.method === "PATCH");
      expect(JSON.parse(patch?.body ?? "{}")).toEqual({ assignedGrade: 16, draftGrade: 16 });
      // Returned, not left as a draft the learner never sees.
      expect(recorded.some((entry) => entry.method === "POST" && entry.path.endsWith(":return"))).toBe(true);
    });

    it("skips a learner who has not completed the activity", async () => {
      await complete("alice.smith", 1);
      const res = await call("POST", `/classroom/coursework/${courseworkId}/marks`);
      expect(res.json()).toMatchObject({ written: 1, skipped: 1, failed: 0 });
      const bob = (res.json().outcomes as Array<Record<string, unknown>>).find((entry) => entry.google_student_id === "g-bob");
      expect(bob?.outcome).toBe("SKIPPED_NO_ATTEMPT");
    });

    it("refuses before the roster has been matched", async () => {
      const other = await makeClass();
      const link = await linkedCourse(other, "google-course-2");
      const assigned = await call("POST", `/classes/${other}/classroom-assignments`, { object_id: objectId, max_points: 5 });
      const res = await call("POST", `/classroom/coursework/${assigned.json().classroom_coursework_id}/marks`);
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe("CLASSROOM_ROSTER_NOT_MAPPED");
      expect(link).toBeTruthy();
    });

    it("refuses coursework created without a points total rather than inventing one", async () => {
      const other = await makeClass();
      const link = await linkedCourse(other, "google-course-2");
      await call("PUT", `/classroom/course-links/${link}/roster`, {
        matches: [{ google_student_id: "g-alice", learner_ref: "alice.smith" }],
      });
      const assigned = await call("POST", `/classes/${other}/classroom-assignments`, { object_id: objectId });
      const res = await call("POST", `/classroom/coursework/${assigned.json().classroom_coursework_id}/marks`);
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe("CLASSROOM_COURSEWORK_UNGRADED");
    });

    it("records the outcome per student without recording the pseudonym", async () => {
      await complete("alice.smith", 0.5);
      await call("POST", `/classroom/coursework/${courseworkId}/marks`);
      const rows = await pool.query("select * from classroom_mark_write where classroom_coursework_id = $1", [courseworkId]);
      expect(rows.rowCount).toBe(2);
      const pseudonym = computePseudonym(secret, urls.ies, "alice.smith", "launch");
      expect(JSON.stringify(rows.rows)).not.toContain(pseudonym);
      // The mark value is not logged either: the log says a write happened, not what it was. Asserted
      // against the column set rather than the row contents, because a row's uuids and timestamps
      // contain digits by chance and a substring check on them passes or fails at random.
      const columns = (await pool.query(
        "select column_name from information_schema.columns where table_name = 'classroom_mark_write'",
      )).rows.map((row: { column_name: string }) => row.column_name);
      expect(columns.sort()).toEqual([
        "classroom_coursework_id", "classroom_mark_write_id", "detail", "google_student_id", "outcome", "written_at",
      ]);
      expect(columns).not.toContain("pseudonym");
      // The free-text column is the one place a mark could leak into, so it is checked directly.
      for (const row of rows.rows as Array<{ detail: string }>) expect(row.detail).not.toMatch(/\d/);
    });

    it("refuses another administrator's coursework", async () => {
      const res = await call("POST", `/classroom/coursework/${courseworkId}/marks`, undefined, otherToken);
      expect(res.statusCode).toBe(404);
    });
  });

  describe("when the deployment has not configured Google", () => {
    let plain: Awaited<ReturnType<typeof buildRuntime>>;
    let plainToken: string;

    beforeAll(async () => {
      const keys = await generateKeyPair("ES256");
      plain = await buildRuntime({
        iesKey: keys.publicKey, iesIssuer: urls.ies, playerOrigin: urls.player,
        secret, store: new MemoryRuntimeStore(), catalogue: new MemoryCatalogueStore(),
      });
      plainToken = await issueIesToken(keys.privateKey as never, `plain-${randomUUID()}`, "lorb-runtime", urls.ies, { role: "admin" });
    });
    afterAll(async () => { await plain.app.close(); });

    it("renders as unavailable rather than failing the page", async () => {
      const res = await plain.app.inject({
        method: "GET", url: "/api/v1/admin/classroom/connection",
        headers: { authorization: `Bearer ${plainToken}` },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ configured: false, connected: false });
    });

    it("refuses every action that would need a credential", async () => {
      for (const [method, path] of [["POST", "/classroom/oauth/start"], ["GET", "/classroom/courses"]] as const) {
        const res = await plain.app.inject({
          method, url: `/api/v1/admin${path}`,
          headers: { authorization: `Bearer ${plainToken}`, ...(method === "POST" ? { "idempotency-key": randomUUID() } : {}) },
          payload: method === "POST" ? {} : undefined,
        });
        expect(res.statusCode).toBe(503);
        expect(res.json().code).toBe("CLASSROOM_NOT_CONFIGURED");
      }
    });
  });
});
