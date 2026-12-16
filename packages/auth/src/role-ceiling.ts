import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { assignableRoles } from "@backend-uptime/shared";

/**
 * Role ceiling for the organization plugin.
 *
 * Better Auth decides who may change roles by permission only: anyone holding
 * `member:update` may set any non-owner role on any non-owner member, and
 * anyone holding `invitation:create` may invite at any non-owner role. Managers
 * hold both, so without this a manager could promote themselves to admin,
 * demote an admin, or invite a second account as admin.
 *
 * The product rule lives in `assignableRoles` (shared with the members UI): a
 * role may only hand out roles at or below its own authority. This hook
 * enforces that rule on the two endpoints through which a caller picks a role.
 * There is no third one — `add-member` is server-only, accepting an invitation
 * uses the role stored on it, and teams / dynamic roles are not enabled.
 *
 * It only ever adds a refusal. Whenever it cannot identify the actor or the
 * target it stays out of the way, because the endpoint itself then rejects the
 * request (no session, not a member, unknown member).
 */

export const INVITE_MEMBER_PATH = "/organization/invite-member";
export const UPDATE_MEMBER_ROLE_PATH = "/organization/update-member-role";

interface MemberRow {
  id: string;
  organizationId: string;
  role: string;
}

/** Better Auth accepts a role as a string, a list, or a comma-joined string. */
export function splitRoles(value: unknown): string[] {
  const parts = Array.isArray(value) ? value : [value];
  return parts
    .flatMap((part) => (typeof part === "string" ? part.split(",") : []))
    .map((role) => role.trim())
    .filter(Boolean);
}

/** Every role that any of the actor's roles may hand out. */
export function grantableRoles(actorRole: string): Set<string> {
  return new Set<string>(splitRoles(actorRole).flatMap((role) => assignableRoles(role)));
}

export type RoleCeilingViolation =
  /** The request asks for roles the actor may not hand out. */
  | { kind: "grant"; roles: string[] }
  /** The member being changed currently holds roles above the actor's reach. */
  | { kind: "target"; roles: string[] };

/**
 * The rule itself, free of I/O. `targetRole` is the current role of the member
 * being changed; omit it for an invitation.
 */
export function roleCeilingViolation(input: {
  actorRole: string;
  requestedRoles: readonly string[];
  targetRole?: string;
}): RoleCeilingViolation | null {
  const allowed = grantableRoles(input.actorRole);

  const beyond = input.requestedRoles.filter((role) => !allowed.has(role));
  if (beyond.length > 0) return { kind: "grant", roles: beyond };

  if (input.targetRole !== undefined) {
    const above = splitRoles(input.targetRole).filter((role) => !allowed.has(role));
    if (above.length > 0) return { kind: "target", roles: above };
  }
  return null;
}

function refuse(violation: RoleCeilingViolation): never {
  throw new APIError("FORBIDDEN", {
    code: "ROLE_NOT_ASSIGNABLE",
    message:
      violation.kind === "grant"
        ? `Your role cannot assign: ${violation.roles.join(", ")}.`
        : "You cannot change the role of a member whose role is above the roles you can assign.",
  });
}

/** Global `hooks.before` handler; a no-op for every other endpoint. */
export const roleCeilingHook = createAuthMiddleware(async (ctx) => {
  if (ctx.path !== INVITE_MEMBER_PATH && ctx.path !== UPDATE_MEMBER_ROLE_PATH) return;

  const body = (ctx.body ?? {}) as Record<string, unknown>;
  const requestedRoles = splitRoles(body.role);
  if (requestedRoles.length === 0) return;

  const session = await getSessionFromCtx(ctx);
  if (!session) return;

  // Same resolution the endpoints use.
  const activeOrganizationId = (session.session as { activeOrganizationId?: string | null })
    .activeOrganizationId;
  const organizationId =
    typeof body.organizationId === "string" && body.organizationId
      ? body.organizationId
      : activeOrganizationId;
  if (!organizationId) return;

  const actor = await ctx.context.adapter.findOne<MemberRow>({
    model: "member",
    where: [
      { field: "userId", value: session.user.id },
      { field: "organizationId", value: organizationId },
    ],
  });
  if (!actor) return;

  if (ctx.path === INVITE_MEMBER_PATH) {
    const violation = roleCeilingViolation({ actorRole: actor.role, requestedRoles });
    if (violation) refuse(violation);
    return;
  }

  const memberId = typeof body.memberId === "string" ? body.memberId : "";
  const target =
    memberId === actor.id
      ? actor
      : memberId
        ? await ctx.context.adapter.findOne<MemberRow>({
            model: "member",
            where: [{ field: "id", value: memberId }],
          })
        : null;

  const violation = roleCeilingViolation({
    actorRole: actor.role,
    requestedRoles,
    // A member of another organization is the endpoint's refusal to make.
    targetRole: target && target.organizationId === organizationId ? target.role : undefined,
  });
  if (violation) refuse(violation);
});
