import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { organization } from "better-auth/plugins";
import { beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../src/index.js";
import { ac, orgAccessRoles } from "../src/permissions.js";
import { roleCeilingHook, roleCeilingViolation, splitRoles } from "../src/role-ceiling.js";

/**
 * Regression: the role a member may hand out was enforced only by the members
 * page. Better Auth's own checks are permission-based, so a manager (who holds
 * `member:update` and `invitation:create`) could POST straight to the auth API
 * and promote themselves to admin, demote an admin, or invite a second account
 * as admin.
 *
 * These tests drive the real Better Auth HTTP handler and organization plugin,
 * configured with this package's access-control roles, against an in-memory
 * store.
 */

const BASE_URL = "http://localhost:4000";
const ORG_ROLES = ["owner", "admin", "manager", "developer", "viewer"] as const;
type Role = (typeof ORG_ROLES)[number];

function makeAuth(withCeiling = true) {
  const db: Record<string, unknown[]> = {
    user: [],
    session: [],
    account: [],
    verification: [],
    organization: [],
    member: [],
    invitation: [],
  };
  const auth = betterAuth({
    baseURL: BASE_URL,
    secret: "s".repeat(32),
    database: memoryAdapter(db as never),
    emailAndPassword: { enabled: true },
    rateLimit: { enabled: false },
    ...(withCeiling ? { hooks: { before: roleCeilingHook } } : {}),
    plugins: [organization({ ac, roles: orgAccessRoles, creatorRole: "owner" })],
  });
  return { auth, db };
}

type Harness = ReturnType<typeof makeAuth>;

interface Actor {
  userId: string;
  memberId: string;
  cookie: string;
}

/** An organization with one member per role, each with a live session cookie. */
async function seed({ auth, db }: Harness) {
  const signUp = async (name: string) => {
    const { headers, response } = await auth.api.signUpEmail({
      body: { name, email: `${name}@example.com`, password: "correct horse battery staple" },
      returnHeaders: true,
    });
    const cookie = headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    return { userId: response.user.id, cookie };
  };

  const owner = await signUp("owner");
  const org = await auth.api.createOrganization({
    body: { name: "Acme", slug: "acme" },
    headers: new Headers({ cookie: owner.cookie }),
  });
  const organizationId = org!.id;

  const actors = {} as Record<Role, Actor>;
  const memberIdOf = (userId: string) =>
    (db.member as { id: string; userId: string }[]).find((m) => m.userId === userId)!.id;
  actors.owner = { ...owner, memberId: memberIdOf(owner.userId) };

  for (const role of ORG_ROLES.filter((r) => r !== "owner")) {
    const user = await signUp(role);
    await auth.api.addMember({ body: { userId: user.userId, role, organizationId } });
    actors[role] = { ...user, memberId: memberIdOf(user.userId) };
  }
  return { organizationId, actors };
}

/** A request exactly as a browser session (or curl with the cookie) would send it. */
async function post({ auth }: Harness, path: string, cookie: string, body: unknown) {
  const res = await auth.handler(
    new Request(`${BASE_URL}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE_URL, cookie },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

const roleOf = ({ db }: Harness, memberId: string) =>
  (db.member as { id: string; role: string }[]).find((m) => m.id === memberId)!.role;

describe("update-member-role", () => {
  let h: Harness;
  let organizationId: string;
  let actors: Record<Role, Actor>;

  beforeEach(async () => {
    h = makeAuth();
    ({ organizationId, actors } = await seed(h));
  });

  const update = (actor: Actor, target: Actor, role: unknown) =>
    post(h, "/organization/update-member-role", actor.cookie, {
      memberId: target.memberId,
      role,
      organizationId,
    });

  it("refuses a manager promoting themselves to admin", async () => {
    const res = await update(actors.manager, actors.manager, "admin");
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("ROLE_NOT_ASSIGNABLE");
    expect(roleOf(h, actors.manager.memberId)).toBe("manager");
  });

  it.each([
    ["a string", "admin"],
    ["a list", ["admin"]],
    ["a comma-joined string", "viewer,admin"],
    ["a padded string", " admin "],
  ])("refuses the promotion when the role is sent as %s", async (_label, role) => {
    const res = await update(actors.manager, actors.developer, role);
    expect(res.status).toBe(403);
    expect(roleOf(h, actors.developer.memberId)).toBe("developer");
  });

  it("refuses a manager promoting someone to their own level", async () => {
    const res = await update(actors.manager, actors.developer, "manager");
    expect(res.status).toBe(403);
    expect(roleOf(h, actors.developer.memberId)).toBe("developer");
  });

  it("refuses a manager demoting an admin", async () => {
    const res = await update(actors.manager, actors.admin, "viewer");
    expect(res.status).toBe(403);
    expect(roleOf(h, actors.admin.memberId)).toBe("admin");
  });

  it("refuses Better Auth's built-in 'member' role, which this product does not define", async () => {
    const res = await update(actors.admin, actors.developer, "member");
    expect(res.status).toBe(403);
    expect(roleOf(h, actors.developer.memberId)).toBe("developer");
  });

  it.each(["developer", "viewer"] as const)(
    "refuses a %s changing any role (no member:update at all)",
    async (role) => {
      const res = await update(actors[role], actors.viewer, "developer");
      expect(res.status).toBe(403);
      expect(roleOf(h, actors.viewer.memberId)).toBe("viewer");
    },
  );

  it("refuses an admin granting owner", async () => {
    const res = await update(actors.admin, actors.manager, "owner");
    expect(res.status).toBe(403);
    expect(roleOf(h, actors.manager.memberId)).toBe("manager");
  });

  it("lets a manager move members between the roles below them", async () => {
    const res = await update(actors.manager, actors.viewer, "developer");
    expect(res.status).toBe(200);
    expect(roleOf(h, actors.viewer.memberId)).toBe("developer");
  });

  it("lets an admin assign every role up to admin", async () => {
    expect((await update(actors.admin, actors.developer, "admin")).status).toBe(200);
    expect(roleOf(h, actors.developer.memberId)).toBe("admin");
    expect((await update(actors.admin, actors.manager, "viewer")).status).toBe(200);
    expect(roleOf(h, actors.manager.memberId)).toBe("viewer");
  });

  it("lets an owner assign any role, including owner", async () => {
    expect((await update(actors.owner, actors.manager, "admin")).status).toBe(200);
    expect((await update(actors.owner, actors.developer, "owner")).status).toBe(200);
    expect(roleOf(h, actors.developer.memberId)).toBe("owner");
  });

  it("leaves unauthenticated requests to the endpoint's own 401", async () => {
    const res = await post(h, "/organization/update-member-role", "", {
      memberId: actors.developer.memberId,
      role: "admin",
      organizationId,
    });
    expect(res.status).toBe(401);
    expect(roleOf(h, actors.developer.memberId)).toBe("developer");
  });
});

describe("invite-member", () => {
  let h: Harness;
  let organizationId: string;
  let actors: Record<Role, Actor>;

  beforeEach(async () => {
    h = makeAuth();
    ({ organizationId, actors } = await seed(h));
  });

  const invite = (actor: Actor, role: unknown, email = "second-account@example.com") =>
    post(h, "/organization/invite-member", actor.cookie, { email, role, organizationId });

  it.each(["admin", "manager", "owner", ["viewer", "admin"], "viewer,admin"])(
    "refuses a manager inviting at role %j",
    async (role) => {
      const res = await invite(actors.manager, role);
      expect(res.status).toBe(403);
      expect(h.db.invitation).toHaveLength(0);
    },
  );

  it("lets a manager invite developers and viewers", async () => {
    expect((await invite(actors.manager, "developer", "dev@example.com")).status).toBe(200);
    expect((await invite(actors.manager, "viewer", "viewer2@example.com")).status).toBe(200);
    expect(h.db.invitation).toHaveLength(2);
  });

  it("lets an admin invite up to admin but not owner", async () => {
    expect((await invite(actors.admin, "admin", "a2@example.com")).status).toBe(200);
    expect((await invite(actors.admin, "owner", "o2@example.com")).status).toBe(403);
    expect(h.db.invitation).toHaveLength(1);
  });
});

describe("without the hook (documents the gap this closes)", () => {
  it("Better Auth alone lets a manager become admin", async () => {
    const h = makeAuth(false);
    const { organizationId, actors } = await seed(h);
    const res = await post(h, "/organization/update-member-role", actors.manager.cookie, {
      memberId: actors.manager.memberId,
      role: "admin",
      organizationId,
    });
    expect(res.status).toBe(200);
    expect(roleOf(h, actors.manager.memberId)).toBe("admin");
  });
});

describe("roleCeilingViolation", () => {
  it("follows assignableRoles for every actor and requested role", () => {
    const allowed: Record<Role, Role[]> = {
      owner: [...ORG_ROLES],
      admin: ["admin", "manager", "developer", "viewer"],
      manager: ["developer", "viewer"],
      developer: [],
      viewer: [],
    };
    for (const actor of ORG_ROLES) {
      for (const requested of ORG_ROLES) {
        const violation = roleCeilingViolation({ actorRole: actor, requestedRoles: [requested] });
        expect(violation === null, `${actor} → ${requested}`).toBe(
          allowed[actor].includes(requested),
        );
      }
    }
  });

  it("refuses changing a member who is above the actor's reach, whatever the new role", () => {
    expect(
      roleCeilingViolation({ actorRole: "manager", requestedRoles: ["viewer"], targetRole: "admin" }),
    ).toEqual({ kind: "target", roles: ["admin"] });
    expect(
      roleCeilingViolation({ actorRole: "admin", requestedRoles: ["viewer"], targetRole: "owner" }),
    ).toEqual({ kind: "target", roles: ["owner"] });
  });

  it("treats an unknown actor role as able to grant nothing", () => {
    expect(roleCeilingViolation({ actorRole: "member", requestedRoles: ["viewer"] })).toEqual({
      kind: "grant",
      roles: ["viewer"],
    });
  });

  it("splits roles the way Better Auth does", () => {
    expect(splitRoles("admin")).toEqual(["admin"]);
    expect(splitRoles(" viewer , admin ")).toEqual(["viewer", "admin"]);
    expect(splitRoles(["viewer", "manager,admin"])).toEqual(["viewer", "manager", "admin"]);
    expect(splitRoles(undefined)).toEqual([]);
    expect(splitRoles(42)).toEqual([]);
  });
});

describe("createAuth", () => {
  it("installs the role ceiling", () => {
    const auth = createAuth({
      prisma: {} as never,
      redis: {} as never,
      emailQueue: {} as never,
      secret: "s".repeat(32),
      baseUrl: BASE_URL,
      webUrl: "http://localhost:3000",
      isProduction: false,
    });
    expect(auth.options.hooks?.before).toBe(roleCeilingHook);
  });
});
