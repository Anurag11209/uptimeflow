import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { openAPI, organization, twoFactor } from "better-auth/plugins";
import type { PrismaClient } from "@backend-uptime/db";
import { enqueueEmail, type EmailQueue } from "@backend-uptime/notifications";
import { CLIENT_IP_HEADER, type AuditEvent } from "@backend-uptime/shared";
import type { Redis } from "ioredis";
import { createAccountClaim } from "./account-claim.js";
import { ac, orgAccessRoles } from "./permissions.js";
import { roleCeilingHook } from "./role-ceiling.js";
import { createSeatEnforcementHooks, type SeatLimitGate } from "./seat-limits.js";
import { createSecondaryStorage } from "./secondary-storage.js";

export { createAccountClaim } from "./account-claim.js";
export { ac, orgAccessRoles } from "./permissions.js";
export { roleCeilingHook, roleCeilingViolation } from "./role-ceiling.js";
export { createSeatEnforcementHooks, enforceSeat, type SeatLimitGate } from "./seat-limits.js";
export { createSecondaryStorage, type SecondaryStorage } from "./secondary-storage.js";

export interface OAuthProviderCredentials {
  clientId: string;
  clientSecret: string;
}

export interface CreateAuthOptions {
  prisma: PrismaClient;
  redis: Redis;
  emailQueue: EmailQueue;
  /** 32+ byte secret used to sign tokens and cookies. */
  secret: string;
  /** Public URL of the API service, e.g. https://api.backenduptime.dev */
  baseUrl: string;
  /** Public URL of the web app — trusted origin and email link target. */
  webUrl: string;
  isProduction: boolean;
  github?: OAuthProviderCredentials;
  google?: OAuthProviderCredentials;
  /** Audit sink injected by the API service; failures must never block auth. */
  auditLog?: (event: AuditEvent) => Promise<void>;
  /**
   * Seat gate injected by the API service. Membership only ever grows through
   * Better Auth's organization endpoints, so the plan's seat limit has to be
   * enforced here — but the plan catalog lives in the API. Injecting the two
   * assertions keeps this package free of a dependency on the API, the same
   * way `auditLog` is injected rather than imported.
   *
   * Both reject with `AppError("payment_required")`, which is translated into
   * a Better Auth 402. Absent = no seat enforcement (tests, local dev).
   */
  seatLimits?: SeatLimitGate;
  /** Expose the generated OpenAPI reference at /api/auth/reference. */
  enableOpenApiReference?: boolean;
}

const HOUR = 60 * 60;
const DAY = 24 * HOUR;

export function createAuth(options: CreateAuthOptions) {
  const audit = async (event: AuditEvent): Promise<void> => {
    try {
      await options.auditLog?.(event);
    } catch {
      // Audit writes are best-effort from inside auth flows; the API layer
      // logs sink failures with full context.
    }
  };

  // A verification link only works in a browser tied to the account it names
  // (see account-claim.ts). A claim lasts as long as a link does.
  const accountClaim = createAccountClaim({
    ttlSeconds: HOUR,
    refusalUrl: new URL("/verify-email", options.webUrl).toString(),
  });

  return betterAuth({
    appName: "Backend Uptime",
    baseURL: options.baseUrl,
    secret: options.secret,
    trustedOrigins: [options.webUrl],

    database: prismaAdapter(options.prisma, { provider: "postgresql" }),

    // Session + rate-limit hot path served from Redis instead of Postgres,
    // with the atomic operations the rate limiter and single-use tokens need.
    secondaryStorage: createSecondaryStorage(options.redis),

    session: {
      expiresIn: 30 * DAY,
      updateAge: 1 * DAY,
      cookieCache: { enabled: true, maxAge: 5 * 60 },
    },

    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      minPasswordLength: 12,
      maxPasswordLength: 128,
      resetPasswordTokenExpiresIn: HOUR,
      // A reset is how an account is taken back from someone who knows the old
      // password, so every session that password ever opened has to end with it.
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, url }) => {
        await enqueueEmail(options.emailQueue, {
          template: "reset_password",
          to: user.email,
          userName: user.name,
          resetUrl: url,
        });
      },
      onPasswordReset: async ({ user }) => {
        await audit({
          actorId: user.id,
          actorType: "user",
          action: "user.password_reset",
          resourceType: "user",
          resourceId: user.id,
        });
      },
    },

    emailVerification: {
      sendOnSignUp: true,
      autoSignInAfterVerification: true,
      expiresIn: HOUR,
      // Opening the link shows who reads the mailbox, not who chose the
      // password. Refused unless this browser is already tied to the account.
      beforeEmailVerification: accountClaim.beforeEmailVerification,
      sendVerificationEmail: async ({ user, url }) => {
        await enqueueEmail(options.emailQueue, {
          template: "verify_email",
          to: user.email,
          userName: user.name,
          verifyUrl: url,
        });
      },
      afterEmailVerification: async (user) => {
        await enqueueEmail(options.emailQueue, {
          template: "welcome",
          to: user.email,
          userName: user.name,
          dashboardUrl: `${options.webUrl}/dashboard`,
        });
      },
    },

    socialProviders: {
      ...(options.github ? { github: options.github } : {}),
      ...(options.google ? { google: options.google } : {}),
    },

    // Better Auth's built-in limiter guards the auth surface itself
    // (sign-in brute force, verification spam). The API adds a second,
    // Redis-backed limiter for /v1 routes.
    rateLimit: {
      enabled: true,
      storage: "secondary-storage",
      window: 60,
      max: 100,
    },

    advanced: {
      useSecureCookies: options.isProduction,
      defaultCookieAttributes: {
        sameSite: "lax",
        httpOnly: true,
        secure: options.isProduction,
      },
      ipAddress: {
        // Only the address the API derived from its trusted proxy hops. Never
        // X-Forwarded-For or CF-Connecting-IP directly: Better Auth reads the
        // first value, which is the one the client supplies, and both the
        // rate limiter and the session record are keyed on it.
        ipAddressHeaders: [CLIENT_IP_HEADER],
      },
    },

    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            await audit({
              actorId: user.id,
              actorType: "user",
              action: "user.signed_up",
              resourceType: "user",
              resourceId: user.id,
            });
          },
        },
      },
      session: {
        create: {
          after: async (session) => {
            await audit({
              actorId: session.userId,
              actorType: "user",
              action: "user.signed_in",
              resourceType: "session",
              resourceId: session.id,
              ipAddress: session.ipAddress ?? null,
              userAgent: session.userAgent ?? null,
            });
          },
        },
      },
    },

    // Who may hand out which role. Better Auth checks the permission
    // (`member:update`, `invitation:create`) but not the role being granted.
    hooks: { before: roleCeilingHook },

    plugins: [
      organization({
        ac,
        roles: orgAccessRoles,
        creatorRole: "owner",
        invitationExpiresIn: 7 * DAY,
        // Absolute ceiling for any org, independent of plan. The per-plan seat
        // limit is enforced by organizationHooks below.
        membershipLimit: 200,
        /**
         * Plan seat enforcement. Every path that can grow an organization runs
         * through one of these three hooks — there is no other way in, since
         * the API exposes no membership mutations of its own.
         *
         * Invitations are gated against members + outstanding invitations, so
         * an org can never hold more claims than it has seats. Accepting then
         * only converts a claim it already holds, which is what makes
         * concurrent accepts safe (see assertSeatAvailableForInvite).
         */
        organizationHooks: createSeatEnforcementHooks(options.seatLimits),
        sendInvitationEmail: async (data) => {
          const acceptUrl = `${options.webUrl}/accept-invitation/${data.id}`;
          await enqueueEmail(options.emailQueue, {
            template: "org_invitation",
            to: data.email,
            inviterName: data.inviter.user.name,
            organizationName: data.organization.name,
            role: data.role ?? "viewer",
            acceptUrl,
          });
          await audit({
            organizationId: data.organization.id,
            actorId: data.inviter.user.id,
            actorType: "user",
            action: "member.invited",
            resourceType: "invitation",
            resourceId: data.id,
            metadata: { email: data.email, role: data.role ?? "viewer" },
          });
        },
        organizationCreation: {
          afterCreate: async ({
            organization: org,
            user,
          }: {
            organization: { id: string; name: string; slug: string };
            user: { id: string };
          }) => {
            await audit({
              organizationId: org.id,
              actorId: user.id,
              actorType: "user",
              action: "organization.created",
              resourceType: "organization",
              resourceId: org.id,
              metadata: { name: org.name, slug: org.slug },
            });
          },
        },
      }),
      twoFactor({
        issuer: "Backend Uptime",
        totpOptions: { digits: 6, period: 30 },
      }),
      ...(options.enableOpenApiReference ? [openAPI()] : []),
      accountClaim.plugin,
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;
export type AuthSession = Auth["$Infer"]["Session"];
