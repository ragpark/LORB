/**
 * The Google side of the Classroom integration: OAuth token exchange and the four Classroom calls
 * this platform makes.
 *
 * Written against the REST endpoints with `fetch` rather than through `googleapis`. The dependency
 * carries a very large transitive surface and its own ambient auth discovery — application default
 * credentials, metadata-server lookups — none of which should be reachable from a service that is
 * only ever acting on one explicitly stored per-teacher grant. Four endpoints is less code than the
 * configuration needed to switch all of that off.
 *
 * Nothing here reads configuration or the database. The caller supplies an access token and the
 * endpoints; that keeps the credential store, which decides *whose* token this is, as the only place
 * authorisation is decided.
 */

/** The scopes this platform asks for, and what each one is actually needed for. */
export const CLASSROOM_SCOPES = {
  /** Read the teacher's course list, to populate the course picker. */
  courses: "https://www.googleapis.com/auth/classroom.courses.readonly",
  /** Create and update the coursework that delivers a LORB object. */
  coursework: "https://www.googleapis.com/auth/classroom.coursework.students",
  /** Read the course roster, so a Google student can be matched to a LORB learner. */
  roster: "https://www.googleapis.com/auth/classroom.rosters.readonly",
  /**
   * Read the student profile email. Needed only to *propose* a roster match to the teacher; the
   * match is not applied until the teacher confirms it, and the email is never stored.
   */
  profileEmails: "https://www.googleapis.com/auth/classroom.profile.emails",
} as const;

export const REQUESTED_SCOPES = Object.values(CLASSROOM_SCOPES);

export interface GoogleEndpoints {
  apiBaseUrl: string;
  oauthTokenUrl: string;
  oauthRevokeUrl: string;
}

export interface GoogleCourse {
  id: string;
  name: string;
  section?: string;
  /** Google's own lifecycle state. Only ACTIVE courses can take new coursework. */
  courseState: string;
  enrollmentCode?: string;
}

export interface GoogleStudent {
  /** Google's stable identifier for the student within this course. */
  userId: string;
  fullName: string;
  /** Present only when the profile-emails scope was granted. */
  emailAddress?: string;
}

export interface CreatedCourseWork {
  id: string;
  alternateLink?: string;
}

export interface TokenResponse {
  accessToken: string;
  /** Google returns a refresh token only on the first consent, or when consent is re-prompted. */
  refreshToken?: string;
  expiresInSeconds: number;
  grantedScopes: string[];
  /** The `sub` of the authorising Google account, read from the id_token when one is returned. */
  googleSubject?: string;
}

export class GoogleApiError extends Error {
  readonly status: number;
  /** Google's own `error.status` string, e.g. PERMISSION_DENIED, when it sent one. */
  readonly googleStatus: string | undefined;
  constructor(message: string, status: number, googleStatus?: string) {
    super(message);
    this.name = "GoogleApiError";
    this.status = status;
    this.googleStatus = googleStatus;
  }
  /** True when reauthorisation is the fix, rather than a retry. */
  get needsReauthorisation(): boolean {
    return this.status === 401 || this.googleStatus === "UNAUTHENTICATED";
  }
}

export type FetchLike = (url: string, init: Record<string, unknown>) => Promise<{
  ok: boolean;
  status: number;
  text: () => Promise<string>;
}>;

export interface ClassroomClientOptions {
  endpoints: GoogleEndpoints;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

/**
 * Reads the `sub` out of an id_token without verifying it.
 *
 * Safe here, and only here: this token came back over TLS on a request we originated to Google's own
 * token endpoint, so its provenance is already established by the channel. The value is used solely
 * to notice that a teacher reauthorised with a *different* Google account; it is never used to
 * authenticate anyone, and it never contributes to a pseudonym.
 */
function googleSubjectFromIdToken(idToken: unknown): string | undefined {
  if (typeof idToken !== "string") return undefined;
  const parts = idToken.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
    return typeof claims.sub === "string" ? claims.sub : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Google reports an error as `{ error: { code, status, message } }` on the API and as
 * `{ error, error_description }` on the token endpoint. Both are flattened, and the raw body is
 * never put in the message: a token-endpoint error body can echo the credential that was sent.
 */
function describeFailure(status: number, body: string): GoogleApiError {
  let googleStatus: string | undefined;
  let message = `Google returned ${status}`;
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const nested = parsed.error;
    if (nested && typeof nested === "object") {
      const detail = nested as Record<string, unknown>;
      if (typeof detail.status === "string") googleStatus = detail.status;
      if (typeof detail.message === "string") message = detail.message;
    } else if (typeof nested === "string") {
      googleStatus = nested;
      message = typeof parsed.error_description === "string" ? parsed.error_description : nested;
    }
  } catch {
    // A non-JSON body is a proxy or an outage page, not something to quote back.
  }
  return new GoogleApiError(message, status, googleStatus);
}

export function createClassroomClient(options: ClassroomClientOptions) {
  const doFetch: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init as RequestInit) as never);
  const timeoutMs = options.timeoutMs ?? 10000;

  async function send(url: string, init: Record<string, unknown>): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await doFetch(url, { ...init, signal: controller.signal });
    } catch (error) {
      // An abort and a DNS failure are both "Google did not answer"; 503 is the honest shape for a
      // caller deciding whether to retry.
      throw new GoogleApiError((error as Error).message || "Google could not be reached", 503);
    } finally {
      clearTimeout(timer);
    }
    const body = await response.text();
    if (!response.ok) throw describeFailure(response.status, body);
    if (!body) return {};
    try {
      return JSON.parse(body) as unknown;
    } catch {
      throw new GoogleApiError("Google returned a response that was not JSON", 502);
    }
  }

  const authorised = (accessToken: string) => ({
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
  });

  async function tokenRequest(form: Record<string, string>): Promise<TokenResponse> {
    const body = await send(options.endpoints.oauthTokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams(form).toString(),
    }) as Record<string, unknown>;
    const accessToken = body.access_token;
    if (typeof accessToken !== "string" || !accessToken) {
      throw new GoogleApiError("Google's token response carried no access token", 502);
    }
    return {
      accessToken,
      refreshToken: typeof body.refresh_token === "string" ? body.refresh_token : undefined,
      expiresInSeconds: typeof body.expires_in === "number" ? body.expires_in : 3600,
      // `scope` is the authoritative list of what was actually granted, which can be narrower than
      // what was asked for. Absent means Google granted exactly the request.
      grantedScopes: typeof body.scope === "string" && body.scope.length > 0 ? body.scope.split(" ") : [],
      googleSubject: googleSubjectFromIdToken(body.id_token),
    };
  }

  return {
    /** Exchanges the one-time code from the consent redirect for tokens. */
    exchangeCode: (args: { code: string; clientId: string; clientSecret: string; redirectUri: string; codeVerifier: string }) =>
      tokenRequest({
        grant_type: "authorization_code",
        code: args.code,
        client_id: args.clientId,
        client_secret: args.clientSecret,
        redirect_uri: args.redirectUri,
        code_verifier: args.codeVerifier,
      }),

    /** Trades a stored refresh token for a short-lived access token. */
    refreshAccessToken: (args: { refreshToken: string; clientId: string; clientSecret: string }) =>
      tokenRequest({
        grant_type: "refresh_token",
        refresh_token: args.refreshToken,
        client_id: args.clientId,
        client_secret: args.clientSecret,
      }),

    /**
     * Withdraws the grant at Google.
     *
     * Deleting our copy alone would leave the teacher's Google account still showing this platform
     * as authorised, which is a worse outcome than the one they asked for.
     */
    async revoke(token: string): Promise<void> {
      await send(options.endpoints.oauthRevokeUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token }).toString(),
      });
    },

    /**
     * Courses the teacher can post coursework to.
     *
     * `teacherId=me` is what scopes this to courses they teach: without it the call returns courses
     * they are only enrolled in, which they cannot assign to, and the picker would offer
     * destinations that fail at the point of use.
     */
    async listTeachingCourses(accessToken: string): Promise<GoogleCourse[]> {
      const courses: GoogleCourse[] = [];
      let pageToken: string | undefined;
      // Bounded: a teacher with more than a thousand courses is a service account, and an unbounded
      // follow-the-cursor loop against a third party is a way to hang this request forever.
      for (let page = 0; page < 10; page += 1) {
        const query = new URLSearchParams({ teacherId: "me", courseStates: "ACTIVE", pageSize: "100" });
        if (pageToken) query.set("pageToken", pageToken);
        const body = await send(`${options.endpoints.apiBaseUrl}/v1/courses?${query.toString()}`, {
          method: "GET",
          headers: authorised(accessToken),
        }) as Record<string, unknown>;
        for (const entry of Array.isArray(body.courses) ? body.courses : []) {
          const course = entry as Record<string, unknown>;
          if (typeof course.id === "string" && typeof course.name === "string") {
            courses.push({
              id: course.id,
              name: course.name,
              section: typeof course.section === "string" ? course.section : undefined,
              courseState: typeof course.courseState === "string" ? course.courseState : "UNKNOWN",
              enrollmentCode: typeof course.enrollmentCode === "string" ? course.enrollmentCode : undefined,
            });
          }
        }
        pageToken = typeof body.nextPageToken === "string" ? body.nextPageToken : undefined;
        if (!pageToken) break;
      }
      return courses;
    },

    /** The course roster, used to propose matches against a LORB class. */
    async listStudents(accessToken: string, courseId: string): Promise<GoogleStudent[]> {
      const students: GoogleStudent[] = [];
      let pageToken: string | undefined;
      for (let page = 0; page < 10; page += 1) {
        const query = new URLSearchParams({ pageSize: "100" });
        if (pageToken) query.set("pageToken", pageToken);
        const body = await send(
          `${options.endpoints.apiBaseUrl}/v1/courses/${encodeURIComponent(courseId)}/students?${query.toString()}`,
          { method: "GET", headers: authorised(accessToken) },
        ) as Record<string, unknown>;
        for (const entry of Array.isArray(body.students) ? body.students : []) {
          const student = entry as Record<string, unknown>;
          const profile = (student.profile ?? {}) as Record<string, unknown>;
          const name = (profile.name ?? {}) as Record<string, unknown>;
          if (typeof student.userId === "string") {
            students.push({
              userId: student.userId,
              fullName: typeof name.fullName === "string" ? name.fullName : "",
              emailAddress: typeof profile.emailAddress === "string" ? profile.emailAddress : undefined,
            });
          }
        }
        pageToken = typeof body.nextPageToken === "string" ? body.nextPageToken : undefined;
        if (!pageToken) break;
      }
      return students;
    },

    /**
     * Creates the coursework that delivers a LORB object.
     *
     * `workType: "ASSIGNMENT"` with a `link` material, published immediately. The link is the
     * object's ordinary launch URL and carries no token of any kind: the learner's own sign-in
     * identifies them, which is what keeps their evidence on the same pseudonym as the rest of their
     * record. A per-learner link would be a bearer credential posted into a course feed.
     */
    createCourseWork: (args: {
      accessToken: string;
      courseId: string;
      title: string;
      description?: string;
      launchUrl: string;
      maxPoints?: number;
      dueAt?: { year: number; month: number; day: number; hours: number; minutes: number };
    }): Promise<CreatedCourseWork> =>
      send(`${options.endpoints.apiBaseUrl}/v1/courses/${encodeURIComponent(args.courseId)}/courseWork`, {
        method: "POST",
        headers: { ...authorised(args.accessToken), "Content-Type": "application/json" },
        body: JSON.stringify({
          title: args.title,
          ...(args.description ? { description: args.description } : {}),
          materials: [{ link: { url: args.launchUrl } }],
          workType: "ASSIGNMENT",
          state: "PUBLISHED",
          ...(args.maxPoints !== undefined ? { maxPoints: args.maxPoints } : {}),
          ...(args.dueAt
            ? {
                dueDate: { year: args.dueAt.year, month: args.dueAt.month, day: args.dueAt.day },
                dueTime: { hours: args.dueAt.hours, minutes: args.dueAt.minutes },
              }
            : {}),
        }),
      }).then((body) => {
        const created = body as Record<string, unknown>;
        if (typeof created.id !== "string") throw new GoogleApiError("Google created coursework without returning its id", 502);
        return { id: created.id, alternateLink: typeof created.alternateLink === "string" ? created.alternateLink : undefined };
      }),

    /** The submissions for one coursework item, which is how a student's submission id is found. */
    async listSubmissions(accessToken: string, courseId: string, courseWorkId: string): Promise<Array<{ id: string; userId: string; state: string }>> {
      const body = await send(
        `${options.endpoints.apiBaseUrl}/v1/courses/${encodeURIComponent(courseId)}/courseWork/${encodeURIComponent(courseWorkId)}/studentSubmissions?pageSize=100`,
        { method: "GET", headers: authorised(accessToken) },
      ) as Record<string, unknown>;
      const submissions: Array<{ id: string; userId: string; state: string }> = [];
      for (const entry of Array.isArray(body.studentSubmissions) ? body.studentSubmissions : []) {
        const submission = entry as Record<string, unknown>;
        if (typeof submission.id === "string" && typeof submission.userId === "string") {
          submissions.push({ id: submission.id, userId: submission.userId, state: typeof submission.state === "string" ? submission.state : "NEW" });
        }
      }
      return submissions;
    },

    /**
     * Writes a mark and returns it to the student.
     *
     * Two calls, deliberately in this order. `patch` sets `assignedGrade`, which is the mark the
     * student sees, and `draftGrade`, which is what the teacher sees in the grading tool; setting
     * only the draft leaves the mark invisible to the learner. `turnIn` is not used — the platform
     * does not submit on a learner's behalf.
     */
    async writeMark(args: {
      accessToken: string;
      courseId: string;
      courseWorkId: string;
      submissionId: string;
      assignedGrade: number;
      draftGrade?: number;
    }): Promise<void> {
      const base = `${options.endpoints.apiBaseUrl}/v1/courses/${encodeURIComponent(args.courseId)}/courseWork/${encodeURIComponent(args.courseWorkId)}/studentSubmissions/${encodeURIComponent(args.submissionId)}`;
      await send(`${base}?updateMask=assignedGrade,draftGrade`, {
        method: "PATCH",
        headers: { ...authorised(args.accessToken), "Content-Type": "application/json" },
        body: JSON.stringify({ assignedGrade: args.assignedGrade, draftGrade: args.draftGrade ?? args.assignedGrade }),
      });
      await send(`${base}:return`, {
        method: "POST",
        headers: { ...authorised(args.accessToken), "Content-Type": "application/json" },
        body: "{}",
      });
    },
  };
}

export type ClassroomClient = ReturnType<typeof createClassroomClient>;
