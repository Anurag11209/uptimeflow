import { describe, expect, it } from "vitest";
import { hasPermission, type Resource } from "@backend-uptime/shared";
import { ALL_SCOPE_STRINGS, canGrantFullAccess, grantableScopeGroups } from "@/lib/api-keys";

/**
 * The create-key form must only offer scopes the API will accept: a key can
 * never carry authority its creator lacks.
 */
describe("grantableScopeGroups", () => {
  it("offers a role exactly the scopes it holds", () => {
    for (const role of ["owner", "admin", "manager", "developer", "viewer"]) {
      const offered = grantableScopeGroups(role).flatMap((g) => g.scopes);
      const expected = ALL_SCOPE_STRINGS.filter((scope) => {
        const [resource, action] = scope.split(":") as [Resource, string];
        return hasPermission(role, resource, [action as never]);
      });
      expect(offered).toEqual(expected);
    }
  });

  it("never offers a developer billing, people, or audit scopes", () => {
    const offered = grantableScopeGroups("developer").flatMap((g) => g.scopes);
    expect(offered).toContain("monitor:create");
    expect(offered).toContain("apiKey:create");
    for (const scope of ["billing:read", "billing:manage", "auditLog:read", "member:read", "organization:update"]) {
      expect(offered).not.toContain(scope);
    }
  });

  it("drops groups with nothing grantable and offers nothing without a role", () => {
    expect(grantableScopeGroups("developer").some((g) => g.resource === "billing")).toBe(false);
    expect(grantableScopeGroups("developer").every((g) => g.scopes.length > 0)).toBe(true);
    expect(grantableScopeGroups(undefined)).toEqual([]);
    expect(grantableScopeGroups("not-a-role")).toEqual([]);
  });
});

describe("canGrantFullAccess", () => {
  it("is reserved for the owner", () => {
    expect(canGrantFullAccess("owner")).toBe(true);
    for (const role of ["admin", "manager", "developer", "viewer", "not-a-role", undefined]) {
      expect(canGrantFullAccess(role)).toBe(false);
    }
  });
});
