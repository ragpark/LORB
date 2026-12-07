// Administration route helpers: authentication, authorisation, audit and the error contract.
import { randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { AdminAuthError, authenticateAdmin, type AdminPrincipal } from "../../services/admin-authz.js";
import { writeAudit, type QueryableClient } from "../../services/audit-writer.js";
import { withAdminTransaction } from "../../db/pool.js";

export interface AdminRouteContext {
  /** Key material for the configured identity provider: a remote JWKS, or an injected key in tests. */
  iesKey: unknown;
  iesIssuer: string;
  tenantSecret: Buffer;
  playerModuleOriginAllowlist: string[];
  /** The audience the provider mints Runtime tokens for. Defaults to lorb-runtime. */
  audience?: string;
  /** Signature algorithms accepted from the provider. */
  algorithms?: string[];
}

const ADMIN_ERROR_STATUS: Record<string, number> = {
  AUTHENTICATION_EXPIRED: 401,
  SESSION_EXPIRED: 401,
  ADMIN_AUDIT_DENIED: 403,
  MEMBERSHIP_NOT_PERMITTED: 403,
  SEPARATION_OF_DUTIES_REQUIRED: 409,
  APPROVAL_REQUIRED: 409,
  APPROVAL_NOT_FOUND: 404,
  REPOSITORY_SLUG_INVALID: 400,
  REPOSITORY_SLUG_TAKEN: 409,
  REPOSITORY_NOT_FOUND: 404,
  REPOSITORY_STATE_INVALID: 409,
  PLAYER_NOT_FOUND: 404,
  PLAYER_VERSION_IMMUTABLE: 409,
  PLAYER_ORIGIN_NOT_ALLOWED: 403,
  PLAYER_INTEGRITY_WEAK: 400,
  LAUNCH_POLICY_NOT_FOUND: 404,
  LAUNCH_POLICY_VERSION_IMMUTABLE: 409,
  LAUNCH_POLICY_RULES_INVALID: 400,
  ADMIN_REQUEST_INVALID: 400,
  IDEMPOTENCY_KEY_REQUIRED: 400,
  IDEMPOTENCY_KEY_REUSED: 409,
  IDEMPOTENCY_KEY_IN_FLIGHT: 409,
  LEARNING_OBJECT_NOT_FOUND: 404,
  LEARNING_OBJECT_NOT_PUBLISHED: 409,
  LEARNING_OBJECT_STATE_INVALID: 409,
  LEARNING_OBJECT_IN_USE: 409,
  LEARNING_OBJECT_DELIVERABLE: 409,
  LEARNING_OBJECT_CONTENT_UNSUPPORTED: 409,
  LEARNING_OBJECT_CONTENT_NOT_FOUND: 404,
  SMART_LINK_NOT_FOUND: 404,
  CLASS_NOT_FOUND: 404,
  CLASS_REQUEST_INVALID: 400,
  CLASS_EMPTY: 409,
  LEARNER_REF_INVALID: 400,
  LEARNER_NOT_FOUND: 404,
  AGENT_LINK_INVALID: 400,
  AGENT_LINK_TAKEN: 409,
  AGENT_LINK_NOT_FOUND: 404,
  DOCUMENT_CONVERTER_NOT_CONFIGURED: 503,
  DOCUMENT_CONVERSION_FAILED: 502,
  LTI_SIGNING_KEY_NOT_CONFIGURED: 503,
  EXTERNAL_EMBED_ORIGIN_NOT_ALLOWED: 403,
  CLASSROOM_NOT_CONFIGURED: 503,
  CLASSROOM_NOT_CONNECTED: 409,
  CLASSROOM_REAUTHORISATION_REQUIRED: 409,
  CLASSROOM_CREDENTIAL_UNREADABLE: 503,
  CLASSROOM_SCOPE_NOT_GRANTED: 403,
  CLASSROOM_NO_REFRESH_TOKEN: 409,
  CLASSROOM_STATE_INVALID: 400,
  CLASSROOM_COURSE_NOT_FOUND: 404,
  CLASSROOM_COURSE_LINK_NOT_FOUND: 404,
  CLASSROOM_COURSE_ALREADY_LINKED: 409,
  CLASSROOM_CLASS_ALREADY_LINKED: 409,
  CLASSROOM_ROSTER_MAP_INVALID: 400,
  CLASSROOM_ROSTER_NOT_MAPPED: 409,
  CLASSROOM_UPSTREAM_FAILED: 502,
  CLASSROOM_COURSEWORK_UNGRADED: 409,
};

const ADMIN_ERROR_TITLE: Record<string, string> = {
  IDEMPOTENCY_KEY_REUSED: "That idempotency key was used for a different request",
  IDEMPOTENCY_KEY_IN_FLIGHT: "That idempotency key is still being processed",
  AUTHENTICATION_EXPIRED: "Your session has expired",
  ADMIN_AUDIT_DENIED: "Administrator access is required",
  MEMBERSHIP_NOT_PERMITTED: "You do not have the required repository membership",
  SEPARATION_OF_DUTIES_REQUIRED: "A different administrator must approve this request",
  APPROVAL_REQUIRED: "This action requires an approved request first",
  APPROVAL_NOT_FOUND: "Approval request not found",
  PLAYER_VERSION_IMMUTABLE: "This player version is immutable",
  LAUNCH_POLICY_VERSION_IMMUTABLE: "This launch policy version is immutable",
  LEARNING_OBJECT_NOT_FOUND: "Learning object not found",
  LEARNING_OBJECT_NOT_PUBLISHED: "Only published learning objects can have a smart link",
  LEARNING_OBJECT_STATE_INVALID: "This learning object is not in a state that allows that change",
  LEARNING_OBJECT_IN_USE: "This learning object has been launched or assigned, so it can be retired but not deleted",
  LEARNING_OBJECT_DELIVERABLE: "Suspend or retire this learning object before deleting it, so no launch can resolve it while it is removed",
  LEARNING_OBJECT_CONTENT_UNSUPPORTED: "This learning object's content is not editable here — publish a new package version instead",
  LEARNING_OBJECT_CONTENT_NOT_FOUND: "This learning object has no authored content",
  SMART_LINK_NOT_FOUND: "Smart link not found",
  CLASS_NOT_FOUND: "Class not found",
  CLASS_EMPTY: "Add at least one learner to the class before assigning work",
  LEARNER_REF_INVALID: "One or more learner identifiers are not in a supported shape",
  LEARNER_NOT_FOUND: "That learner is not in this class",
  AGENT_LINK_TAKEN: "That assistant is already linked to another account",
  AGENT_LINK_NOT_FOUND: "That assistant is not linked to your account",
  DOCUMENT_CONVERTER_NOT_CONFIGURED: "This deployment has no document converter configured, so a PowerPoint or Word file cannot be converted here",
  LTI_SIGNING_KEY_NOT_CONFIGURED: "This production deployment has no persistent LTI signing key configured (LTI_PRIVATE_KEY_PATH/LTI_PRIVATE_KEY_PEM or LTI_SIGNING_KEYS), so an LTI tool cannot be registered here",
  EXTERNAL_EMBED_ORIGIN_NOT_ALLOWED: "embed_url's origin is not on this deployment's ALLOWED_EXTERNAL_EMBED_ORIGINS allow-list",
  DOCUMENT_CONVERSION_FAILED: "The document could not be converted — check that the file is a valid PowerPoint or Word file and try again",
  CLASSROOM_NOT_CONFIGURED: "This deployment has no Google Classroom client configured (GOOGLE_CLASSROOM_CLIENT_ID/GOOGLE_CLASSROOM_CLIENT_SECRET and GOOGLE_CLASSROOM_TOKEN_KEYS), so a course cannot be reached from here",
  CLASSROOM_NOT_CONNECTED: "Connect Google Classroom to your account before assigning work to a course",
  CLASSROOM_REAUTHORISATION_REQUIRED: "Google has rejected the stored authorisation — connect Google Classroom again",
  CLASSROOM_CREDENTIAL_UNREADABLE: "The stored Google authorisation cannot be read by this deployment, so it must be granted again",
  CLASSROOM_SCOPE_NOT_GRANTED: "Google did not grant the permission this action needs — connect again and accept it",
  CLASSROOM_NO_REFRESH_TOKEN: "Google returned no long-lived authorisation, so consent has to be granted again",
  CLASSROOM_STATE_INVALID: "That Google sign-in could not be matched to a request from this workspace",
  CLASSROOM_COURSE_NOT_FOUND: "That course is not one you teach in Google Classroom",
  CLASSROOM_COURSE_LINK_NOT_FOUND: "That class is not linked to a Google Classroom course",
  CLASSROOM_COURSE_ALREADY_LINKED: "That Google Classroom course is already linked to another class",
  CLASSROOM_CLASS_ALREADY_LINKED: "That class is already linked to a Google Classroom course",
  CLASSROOM_ROSTER_MAP_INVALID: "One or more roster matches name a learner who is not in this class",
  CLASSROOM_ROSTER_NOT_MAPPED: "Match the Google Classroom roster to this class before marks can be written back",
  CLASSROOM_UPSTREAM_FAILED: "Google Classroom could not complete that request",
  CLASSROOM_COURSEWORK_UNGRADED: "This coursework was created without a points total, so there is nothing for a mark to be out of",
};

export function adminProblem(code: string, correlation_id: string, status = ADMIN_ERROR_STATUS[code] ?? 400) {
  return {
    type: `https://lorb.example/errors/${code}`,
    title: ADMIN_ERROR_TITLE[code] ?? "We could not complete that request",
    status,
    code,
    detail: ADMIN_ERROR_TITLE[code] ?? "Please check the request and try again",
    correlation_id,
    retryable: status >= 500,
    field_errors: [] as unknown[],
  };
}

export function correlationOf(req: FastifyRequest): string {
  const header = req.headers["x-correlation-id"];
  return typeof header === "string" && header.length > 0 ? header : randomUUID();
}

export function sendAdminError(reply: FastifyReply, code: string, correlation: string): void {
  const status = ADMIN_ERROR_STATUS[code] ?? 400;
  reply.code(status).type("application/problem+json").send(adminProblem(code, correlation, status));
}

/** Authenticates the caller as an admin. On failure, writes a DENIED audit record (actor unknown) and replies with the error. */
export async function requireAdmin(req: FastifyRequest, reply: FastifyReply, ctx: AdminRouteContext, actionType: string, targetType: string): Promise<AdminPrincipal | undefined> {
  const correlation = correlationOf(req);
  try {
    return await authenticateAdmin(req.headers.authorization, ctx.iesKey, ctx.iesIssuer, ctx.tenantSecret, { audience: ctx.audience, algorithms: ctx.algorithms });
  } catch (error) {
    const code = error instanceof AdminAuthError ? error.code : "AUTHENTICATION_EXPIRED";
    await withAdminTransaction((client) =>
      writeAudit(client, { actorPseudonym: "anonymous", actorRole: "unknown", actionType, targetType, outcome: "DENIED", reason: code, correlationId: correlation }),
    ).catch(() => undefined);
    sendAdminError(reply, code, correlation);
    return undefined;
  }
}

/** Runs a membership/authorisation check; on failure writes a DENIED audit with the known actor and replies with the error. */
export async function requireAuthorised(
  req: FastifyRequest,
  reply: FastifyReply,
  principal: AdminPrincipal,
  actionType: string,
  targetType: string,
  targetId: string | undefined,
  check: () => Promise<void>,
): Promise<boolean> {
  const correlation = correlationOf(req);
  try {
    await check();
    return true;
  } catch (error) {
    const code = error instanceof AdminAuthError ? error.code : "MEMBERSHIP_NOT_PERMITTED";
    await withAdminTransaction((client) =>
      writeAudit(client, { actorPseudonym: principal.pseudonym, actorRole: principal.role, actionType, targetType, targetId, outcome: "DENIED", reason: code, correlationId: correlation }),
    ).catch(() => undefined);
    sendAdminError(reply, code, correlation);
    return false;
  }
}

export function requireIdempotencyKey(req: FastifyRequest, reply: FastifyReply): string | undefined {
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || key.length === 0) {
    sendAdminError(reply, "IDEMPOTENCY_KEY_REQUIRED", correlationOf(req));
    return undefined;
  }
  return key;
}

export type { AdminPrincipal, QueryableClient };
export { withAdminTransaction, writeAudit, AdminAuthError };
