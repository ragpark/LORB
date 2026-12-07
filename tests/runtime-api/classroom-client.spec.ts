/**
 * The Google side of the Classroom integration, against a stub that answers like Google does.
 *
 * The behaviours pinned here are the ones whose absence would be invisible until a real course was
 * involved: that the course list is scoped to courses the teacher *teaches*, that the coursework
 * link carries no credential, that a mark is made visible to the learner and not left as a draft,
 * and that a failure says whether reauthorisation is the fix.
 */
import { describe, expect, it } from "vitest";
import {
  createClassroomClient,
  GoogleApiError,
  REQUESTED_SCOPES,
  type FetchLike,
} from "../../packages/runtime-api/src/services/classroom-client.js";

const endpoints = {
  apiBaseUrl: "https://classroom.test",
  oauthTokenUrl: "https://oauth.test/token",
  oauthRevokeUrl: "https://oauth.test/revoke",
};

interface Call { url: string; init: Record<string, unknown> }

/** A stub that records what was sent and replays queued answers. */
function stub(answers: Array<{ status?: number; body: unknown }>) {
  const calls: Call[] = [];
  const queue = [...answers];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const next = queue.shift() ?? { status: 200, body: {} };
    const text = typeof next.body === "string" ? next.body : JSON.stringify(next.body);
    const status = next.status ?? 200;
    return { ok: status >= 200 && status < 300, status, text: async () => text };
  };
  return { calls, client: createClassroomClient({ endpoints, fetchImpl }) };
}

const idToken = (sub: string) =>
  `h.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.s`;

/** Asserts the call failed, and narrows to the error. A resolved promise is the test's own bug. */
async function failureOf(work: Promise<unknown>): Promise<GoogleApiError> {
  try {
    await work;
  } catch (error) {
    if (error instanceof GoogleApiError) return error;
    throw new Error(`expected a GoogleApiError, got ${String(error)}`);
  }
  throw new Error("expected the call to fail, but it succeeded");
}

describe("Classroom client", () => {
  describe("token exchange", () => {
    it("exchanges a code and reports the scopes Google actually granted", async () => {
      const { client, calls } = stub([{ body: {
        access_token: "at", refresh_token: "rt", expires_in: 3599,
        scope: "https://www.googleapis.com/auth/classroom.courses.readonly", id_token: idToken("google-123"),
      } }]);
      const result = await client.exchangeCode({
        code: "c", clientId: "cid", clientSecret: "secret", redirectUri: "https://lorb.test/cb", codeVerifier: "v",
      });
      expect(result.accessToken).toBe("at");
      expect(result.refreshToken).toBe("rt");
      expect(result.googleSubject).toBe("google-123");
      // Narrower than REQUESTED_SCOPES: a teacher can decline the roster scope, and the caller has
      // to be able to see that rather than discovering it at the first roster read.
      expect(result.grantedScopes).toEqual(["https://www.googleapis.com/auth/classroom.courses.readonly"]);
      expect(result.grantedScopes.length).toBeLessThan(REQUESTED_SCOPES.length);
      expect(calls[0]?.init.body).toContain("code_verifier=v");
      expect(calls[0]?.init.body).toContain("grant_type=authorization_code");
    });

    it("treats a token response with no access token as a bad gateway, not a success", async () => {
      const { client } = stub([{ body: { refresh_token: "rt" } }]);
      await expect(client.exchangeCode({
        code: "c", clientId: "cid", clientSecret: "s", redirectUri: "r", codeVerifier: "v",
      })).rejects.toThrow(/carried no access token/);
    });

    it("refreshes without sending a redirect or verifier", async () => {
      const { client, calls } = stub([{ body: { access_token: "at2", expires_in: 3600 } }]);
      const result = await client.refreshAccessToken({ refreshToken: "rt", clientId: "cid", clientSecret: "s" });
      expect(result.accessToken).toBe("at2");
      expect(result.refreshToken).toBeUndefined();
      expect(calls[0]?.init.body).toContain("grant_type=refresh_token");
      expect(calls[0]?.init.body).not.toContain("redirect_uri");
    });

    it("does not echo a token-endpoint error body, which can carry the credential that was sent", async () => {
      const { client } = stub([{ status: 400, body: { error: "invalid_grant", error_description: "Token has been expired or revoked." } }]);
      const error = await failureOf(client.exchangeCode({
        code: "c", clientId: "cid", clientSecret: "super-secret", redirectUri: "r", codeVerifier: "v",
      }));
      expect(error.message).toBe("Token has been expired or revoked.");
      expect(error.googleStatus).toBe("invalid_grant");
      expect(JSON.stringify(error)).not.toContain("super-secret");
    });
  });

  describe("courses", () => {
    it("asks only for courses the teacher teaches, and only active ones", async () => {
      const { client, calls } = stub([{ body: { courses: [{ id: "c1", name: "Biology", courseState: "ACTIVE" }] } }]);
      const courses = await client.listTeachingCourses("at");
      expect(courses).toEqual([{ id: "c1", name: "Biology", section: undefined, courseState: "ACTIVE", enrollmentCode: undefined }]);
      // Without teacherId=me the picker would offer courses the teacher is only enrolled in and
      // cannot post to, so this is the difference between a working picker and one that fails at use.
      expect(calls[0]?.url).toContain("teacherId=me");
      expect(calls[0]?.url).toContain("courseStates=ACTIVE");
    });

    it("follows paging but stops rather than looping forever", async () => {
      const page = (n: number) => ({ body: { courses: [{ id: `c${n}`, name: `Course ${n}`, courseState: "ACTIVE" }], nextPageToken: "more" } });
      const { client, calls } = stub(Array.from({ length: 20 }, (_, i) => page(i)));
      const courses = await client.listTeachingCourses("at");
      expect(calls.length).toBe(10);
      expect(courses.length).toBe(10);
    });

    it("skips a malformed course rather than failing the whole picker", async () => {
      const { client } = stub([{ body: { courses: [{ id: "c1", name: "Biology", courseState: "ACTIVE" }, { name: "no id" }, { id: "c3" }] } }]);
      expect((await client.listTeachingCourses("at")).map((c) => c.id)).toEqual(["c1"]);
    });
  });

  describe("roster", () => {
    it("reads userId, name and email where the scope allowed it", async () => {
      const { client } = stub([{ body: { students: [
        { userId: "g1", profile: { name: { fullName: "A Learner" }, emailAddress: "a@school.test" } },
        { userId: "g2", profile: { name: { fullName: "B Learner" } } },
      ] } }]);
      const students = await client.listStudents("at", "c1");
      expect(students).toEqual([
        { userId: "g1", fullName: "A Learner", emailAddress: "a@school.test" },
        { userId: "g2", fullName: "B Learner", emailAddress: undefined },
      ]);
    });

    it("encodes a course id that would otherwise alter the path", async () => {
      const { client, calls } = stub([{ body: { students: [] } }]);
      await client.listStudents("at", "../../v1/courses/other");
      expect(calls[0]?.url).not.toContain("/v1/courses/../..");
      expect(calls[0]?.url).toContain("%2F");
    });
  });

  describe("coursework", () => {
    it("posts a published assignment whose only material is the launch link", async () => {
      const { client, calls } = stub([{ body: { id: "cw1", alternateLink: "https://classroom.google.com/c/1/a/2" } }]);
      const created = await client.createCourseWork({
        accessToken: "at", courseId: "c1", title: "Cell structure quiz",
        launchUrl: "https://lorb.test/launch/obj-1", maxPoints: 10,
      });
      expect(created).toEqual({ id: "cw1", alternateLink: "https://classroom.google.com/c/1/a/2" });
      const body = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>;
      expect(body.workType).toBe("ASSIGNMENT");
      expect(body.state).toBe("PUBLISHED");
      expect(body.materials).toEqual([{ link: { url: "https://lorb.test/launch/obj-1" } }]);
      expect(body.maxPoints).toBe(10);
    });

    it("carries no credential in the link it posts into the course feed", async () => {
      // The whole reason this integration exists rather than per-learner smart links: a course feed
      // is readable by every learner in the course, so a token in the link is a token handed out.
      const { client, calls } = stub([{ body: { id: "cw1" } }]);
      await client.createCourseWork({
        accessToken: "secret-access-token", courseId: "c1", title: "Quiz",
        launchUrl: "https://lorb.test/launch/obj-1",
      });
      const body = String(calls[0]?.init.body);
      expect(body).not.toContain("secret-access-token");
      expect(body).not.toMatch(/token|bearer|smart-link/i);
    });

    it("omits due date and points when they were not given", async () => {
      const { client, calls } = stub([{ body: { id: "cw1" } }]);
      await client.createCourseWork({ accessToken: "at", courseId: "c1", title: "Quiz", launchUrl: "https://lorb.test/l" });
      const body = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>;
      expect("maxPoints" in body).toBe(false);
      expect("dueDate" in body).toBe(false);
    });

    it("treats coursework created without an id as a bad gateway", async () => {
      const { client } = stub([{ body: { alternateLink: "x" } }]);
      await expect(client.createCourseWork({
        accessToken: "at", courseId: "c1", title: "Q", launchUrl: "https://lorb.test/l",
      })).rejects.toThrow(/without returning its id/);
    });
  });

  describe("marks", () => {
    it("sets the assigned grade and returns it, so the learner can see it", async () => {
      const { client, calls } = stub([{ body: {} }, { body: {} }]);
      await client.writeMark({
        accessToken: "at", courseId: "c1", courseWorkId: "cw1", submissionId: "s1", assignedGrade: 8,
      });
      expect(calls).toHaveLength(2);
      expect(calls[0]?.init.method).toBe("PATCH");
      expect(calls[0]?.url).toContain("updateMask=assignedGrade,draftGrade");
      expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ assignedGrade: 8, draftGrade: 8 });
      // Without the return call the mark sits as a draft the learner never sees.
      expect(calls[1]?.url).toMatch(/studentSubmissions\/s1:return$/);
      expect(calls[1]?.init.method).toBe("POST");
    });

    it("never submits on the learner's behalf", async () => {
      const { client, calls } = stub([{ body: {} }, { body: {} }]);
      await client.writeMark({ accessToken: "at", courseId: "c1", courseWorkId: "cw1", submissionId: "s1", assignedGrade: 5 });
      expect(calls.map((c) => c.url).join(" ")).not.toContain(":turnIn");
    });

    it("finds a student's submission id", async () => {
      const { client } = stub([{ body: { studentSubmissions: [
        { id: "s1", userId: "g1", state: "TURNED_IN" }, { id: "s2", userId: "g2", state: "NEW" },
      ] } }]);
      expect(await client.listSubmissions("at", "c1", "cw1")).toEqual([
        { id: "s1", userId: "g1", state: "TURNED_IN" },
        { id: "s2", userId: "g2", state: "NEW" },
      ]);
    });
  });

  describe("failures", () => {
    it("says when reauthorisation is the fix rather than a retry", async () => {
      const { client } = stub([{ status: 401, body: { error: { code: 401, status: "UNAUTHENTICATED", message: "Invalid Credentials" } } }]);
      const error = await failureOf(client.listTeachingCourses("stale"));
      expect(error.needsReauthorisation).toBe(true);
      expect(error.message).toBe("Invalid Credentials");
    });

    it("does not call a permission failure a reauthorisation problem", async () => {
      // A declined scope and an expired token need different answers from the UI: re-consent in one
      // case, "this course is not yours" in the other.
      const { client } = stub([{ status: 403, body: { error: { code: 403, status: "PERMISSION_DENIED", message: "Request had insufficient authentication scopes." } } }]);
      const error = await failureOf(client.listTeachingCourses("at"));
      expect(error.status).toBe(403);
      expect(error.needsReauthorisation).toBe(false);
    });

    it("reports an unreachable Google as 503 rather than throwing a transport error", async () => {
      const client = createClassroomClient({
        endpoints,
        fetchImpl: async () => { throw new Error("getaddrinfo ENOTFOUND classroom.test"); },
      });
      const error = await failureOf(client.listTeachingCourses("at"));
      expect(error.status).toBe(503);
    });

    it("does not quote a non-JSON outage page back to the caller", async () => {
      const { client } = stub([{ status: 502, body: "<html>Server Error — upstream proxy barney-7</html>" }]);
      const error = await failureOf(client.listTeachingCourses("at"));
      expect(error.message).toBe("Google returned 502");
      expect(error.message).not.toContain("barney-7");
    });

    it("reports a 200 that is not JSON as a bad gateway", async () => {
      const { client } = stub([{ status: 200, body: "not json at all" }]);
      await expect(client.listTeachingCourses("at")).rejects.toThrow(/not JSON/);
    });

    it("revokes at Google rather than only forgetting locally", async () => {
      const { client, calls } = stub([{ body: {} }]);
      await client.revoke("rt");
      expect(calls[0]?.url).toBe("https://oauth.test/revoke");
      expect(calls[0]?.init.body).toBe("token=rt");
    });
  });
});
