import { describe, expect, it } from "vitest";
import {
  ORG_ROLES,
  expandScope,
  hasPermission,
  permissionStatements,
  roleCanGrantScope,
  scopesCanGrantScope,
  type Resource,
} from "../src/index.js";

const ALL_PERMISSIONS = Object.entries(permissionStatements).flatMap(([resource, actions]) =>
  (actions as readonly string[]).map((action) => ({ resource, action })),
);

describe("expandScope", () => {
  it("expands the global wildcard to every permission in the matrix", () => {
    expect(expandScope("*")).toEqual(ALL_PERMISSIONS);
  });

  it("expands a resource wildcard to every action on that resource", () => {
    expect(expandScope("billing:*")).toEqual([
      { resource: "billing", action: "read" },
      { resource: "billing", action: "manage" },
    ]);
  });

  it("expands a single scope to itself", () => {
    expect(expandScope("monitor:read")).toEqual([{ resource: "monitor", action: "read" }]);
  });

  it("expands an invalid scope to nothing", () => {
    for (const scope of ["", "monitor", "monitor:teleport", "nope:read", "monitor:read:extra", "**"]) {
      expect(expandScope(scope)).toEqual([]);
    }
  });
});

describe("roleCanGrantScope", () => {
  it("grants a single scope exactly when the role holds that permission", () => {
    for (const role of ORG_ROLES) {
      for (const { resource, action } of ALL_PERMISSIONS) {
        expect(roleCanGrantScope(role, `${resource}:${action}`)).toBe(
          hasPermission(role, resource as Resource, [action as never]),
        );
      }
    }
  });

  it("reserves the global wildcard for the owner", () => {
    expect(roleCanGrantScope("owner", "*")).toBe(true);
    for (const role of ["admin", "manager", "developer", "viewer"]) {
      expect(roleCanGrantScope(role, "*")).toBe(false);
    }
  });

  it("requires every action for a resource wildcard", () => {
    // admin reads billing but cannot manage it; cannot delete the organization.
    expect(roleCanGrantScope("admin", "billing:*")).toBe(false);
    expect(roleCanGrantScope("admin", "organization:*")).toBe(false);
    expect(roleCanGrantScope("admin", "member:*")).toBe(true);
    // manager may create/update members but not delete them.
    expect(roleCanGrantScope("manager", "member:*")).toBe(false);
    expect(roleCanGrantScope("developer", "monitor:*")).toBe(true);
    expect(roleCanGrantScope("viewer", "monitor:*")).toBe(false);
  });

  it("never lets a developer grant people, billing, or audit scopes", () => {
    for (const scope of ["billing:read", "billing:manage", "auditLog:read", "member:read", "invitation:create", "organization:update"]) {
      expect(roleCanGrantScope("developer", scope)).toBe(false);
    }
  });

  it("fails closed for unknown roles and invalid scopes", () => {
    expect(roleCanGrantScope("superuser", "monitor:read")).toBe(false);
    expect(roleCanGrantScope("owner", "monitor:teleport")).toBe(false);
    expect(roleCanGrantScope("owner", "")).toBe(false);
  });
});

describe("scopesCanGrantScope", () => {
  it("allows only scopes covered by the minting key", () => {
    const holder = ["apiKey:create", "monitor:read"];
    expect(scopesCanGrantScope(holder, "monitor:read")).toBe(true);
    expect(scopesCanGrantScope(holder, "apiKey:create")).toBe(true);
    expect(scopesCanGrantScope(holder, "monitor:create")).toBe(false);
    expect(scopesCanGrantScope(holder, "monitor:*")).toBe(false);
    expect(scopesCanGrantScope(holder, "apiKey:*")).toBe(false);
    expect(scopesCanGrantScope(holder, "*")).toBe(false);
  });

  it("treats wildcards on the minting key as covering what they expand to", () => {
    expect(scopesCanGrantScope(["monitor:*"], "monitor:delete")).toBe(true);
    expect(scopesCanGrantScope(["monitor:*"], "monitor:*")).toBe(true);
    expect(scopesCanGrantScope(["monitor:*"], "statusPage:read")).toBe(false);
    expect(scopesCanGrantScope(["*"], "*")).toBe(true);
    expect(scopesCanGrantScope(["*"], "billing:manage")).toBe(true);
  });

  it("covers a resource wildcard when every action is held individually", () => {
    expect(scopesCanGrantScope(["billing:read", "billing:manage"], "billing:*")).toBe(true);
    expect(scopesCanGrantScope(["billing:read"], "billing:*")).toBe(false);
  });

  it("fails closed for an empty holder and invalid scopes", () => {
    expect(scopesCanGrantScope([], "monitor:read")).toBe(false);
    expect(scopesCanGrantScope(["*"], "monitor:teleport")).toBe(false);
  });
});
