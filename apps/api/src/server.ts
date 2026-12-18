import express, { Router, type Express } from "express";
import { toNodeHandler } from "better-auth/node";
import { withCloneableRequest } from "./middleware/cloneable-auth-request.js";
import type { PrismaClient } from "@backend-uptime/db";
import type { AlertEnqueuer } from "@backend-uptime/monitoring";
import {
  createStatusNoticePublisher,
  type StatusNoticeNotifier,
  type StatusNoticePublisher,
} from "@backend-uptime/monitoring";
import type { AuthHandler, GetSession } from "./context.js";
import type { Env } from "./env.js";
import { boundedAuthBody } from "./middleware/auth-request-body.js";
import { authenticate } from "./middleware/authenticate.js";
import { trustedClientIp } from "./middleware/client-ip.js";
import { errorHandler, notFoundHandler } from "./middleware/error-handler.js";
import { httpLogger } from "./middleware/http-logger.js";
import { rateLimit, type RateLimiterLike } from "./middleware/rate-limit.js";
import { requestId } from "./middleware/request-id.js";
import { requireSession } from "./middleware/require-session.js";
import { corsPolicy, securityHeaders } from "./middleware/security.js";
import { LoggingEmailProvider, type EmailProvider } from "@backend-uptime/notifications";
import { apiKeysRouter } from "./routes/api-keys.js";
import { emailHealthRouter } from "./routes/email-health.js";
import { escalationPoliciesRouter } from "./routes/escalation-policies.js";
import { healthRouter } from "./routes/health.js";
import { heartbeatsRouter } from "./routes/heartbeats.js";
import { incidentsRouter } from "./routes/incidents.js";
import { meRouter } from "./routes/me.js";
import { metricsRouter } from "./routes/metrics.js";
import { onCallSchedulesRouter } from "./routes/oncall-schedules.js";
import { organizationsRouter } from "./routes/organizations.js";
import { slackIntegrationRouter } from "./routes/integrations/slack.js";
import { discordIntegrationRouter } from "./routes/integrations/discord.js";
import { telegramIntegrationRouter } from "./routes/integrations/telegram.js";
import { msTeamsIntegrationRouter } from "./routes/integrations/msteams.js";
import { webhookIntegrationRouter } from "./routes/integrations/webhook.js";
import { integrationDeliveriesRouter } from "./routes/integrations/deliveries.js";
import { stripeWebhookRouter } from "./routes/billing/webhooks.js";
import { billingRouter } from "./routes/billing/router.js";
import type { IntegrationDispatcher } from "@backend-uptime/monitoring";
import type { BillingProvider } from "@backend-uptime/billing";
import { createBillingWebhookService } from "./services/billing-webhook.service.js";
import { createPlanLimitsService, type PlanLimitsService } from "./services/plan-limits.service.js";
import { createBillingService, type BillingService } from "./services/billing.service.js";
import { createApiKeyService, type ApiKeyService } from "./services/api-key.service.js";
import { createAuditLogService, type AuditLogService } from "./services/audit-log.service.js";
import {
  createEscalationPolicyService,
  type EscalationPolicyService,
} from "./services/escalation-policy.service.js";
import { createIncidentService, type IncidentService } from "./services/incident.service.js";
import { createMemberService, type MemberService } from "./services/member.service.js";
import {
  createOnCallScheduleService,
  type OnCallScheduleService,
} from "./services/oncall.service.js";
import { createOrgStatsService, type OrgStatsService } from "./services/org-stats.service.js";
import type { BillingWebhookService } from "./services/billing-webhook.service.js";
import { customDomainsRouter } from "./routes/custom-domains.js";
import { domainResolutionRouter } from "./routes/domain-resolution.js";
import {
  createCustomDomainService,
  type CustomDomainService,
} from "./services/custom-domain.service.js";
import { statusPagesRouter } from "./routes/status-pages.js";
import { withPublicReadCache } from "./services/public-status-cache.js";
import { statusPagesAuthedRouter } from "./routes/status-pages.authed.js";
import {
  createStatusPageService,
  type StatusPageService,
  type StatusNotifier,
} from "./services/status-page.service.js";
import { metricsMiddleware, type Logger, type Metrics } from "./telemetry.js";
import { maintenanceWindowsRouter } from "./routes/maintenance.js";
import {
  createMaintenanceWindowService,
  type MaintenanceWindowService,
} from "./services/maintenance-window.service.js";
import { createMonitorService, type MonitorService } from "./services/monitor.service.js";
import {
  createAlertChannelService,
  type AlertChannelService,
} from "./services/alert-channel.service.js";
import { createAnalyticsService, type AnalyticsService } from "./services/analytics.service.js";
import {
  createOrgSettingsService,
  type OrgSettingsService,
} from "./services/organization-settings.service.js";
import { monitorsRouter } from "./routes/monitors.js";
import { alertChannelsRouter } from "./routes/alert-channels.js";
import { analyticsRouter } from "./routes/analytics.js";
import { organizationSettingsRouter } from "./routes/organization-settings.js";
/**
 * Automatic notices email a page's subscribers through the same notifier (and
 * so the same templates and job ids) as a manually published notice.
 */
function noticeNotifierFrom(notifier: StatusNotifier): StatusNoticeNotifier {
  return {
    notify: (event) =>
      notifier.notifyIncident({
        statusPageId: event.statusPageId,
        pageSlug: event.pageSlug,
        pageName: event.pageName,
        incidentId: event.noticeId,
        updateId: event.updateId,
        title: event.title,
        phase: event.phase,
        statusLabel: event.statusLabel,
        body: event.body,
      }),
  };
}

export interface ServerServices {
  members: MemberService;
  auditLogs: AuditLogService;
  orgStats: OrgStatsService;
  apiKeys: ApiKeyService;
  incidents: IncidentService;
  escalationPolicies: EscalationPolicyService;
  onCallSchedules: OnCallScheduleService;
  billingWebhooks: BillingWebhookService;
  planLimits: PlanLimitsService;
  billing: BillingService;
  customDomains: CustomDomainService;
  statusPages: StatusPageService;
  maintenanceWindows: MaintenanceWindowService;
  monitors: MonitorService;
  channels: AlertChannelService;
  analytics: AnalyticsService;
  orgSettings: OrgSettingsService;
}

export interface ServerDeps {
  env: Env;
  logger: Logger;
  prisma: PrismaClient;
  redis: { ping(): Promise<string> };
  /** Fetch-style handler from Better Auth (auth.handler). */
  authHandler: AuthHandler;
  /** Wrapped auth.api.getSession. */
  getSession: GetSession;
  metrics: Metrics;
  rateLimiter: RateLimiterLike | null;
  /** Email provider for the internal email health endpoint (defaults to logging). */
  emailProvider?: EmailProvider;
  /** Fans integration test/incident deliveries onto the delivery queue. */
  integrationDispatcher?: IntegrationDispatcher;
  /** Stripe provider for webhook verification; absent when billing is unconfigured. */
  billingProvider?: BillingProvider;
  /** Sends status-page subscriber emails; absent = no subscriber email (tests/dev). */
  statusNotifier?: StatusNotifier;
  /**
   * Automatic public notices. Used by the heartbeat ingest, where a ping can end
   * an outage and must resolve its notice. Defaults to one built from prisma
   * (subscriber email through statusNotifier, when present).
   */
  statusNotices?: StatusNoticePublisher;
  /**
   * Real monitor-alert queue, used to put operator test sends on the same path
   * a genuine alert takes. Absent in tests and when Redis is unconfigured.
   */
  alertQueue?: AlertEnqueuer;
  /** Override services in tests; defaults are built from prisma. */
  services?: Partial<ServerServices>;
}

export function createServer(deps: ServerDeps): Express {
  const auditLogs =
    deps.services?.auditLogs ?? createAuditLogService({ prisma: deps.prisma, logger: deps.logger });
  const planLimits = deps.services?.planLimits ?? createPlanLimitsService({ prisma: deps.prisma });
  const services: ServerServices = {
    members: deps.services?.members ?? createMemberService({ prisma: deps.prisma }),
    auditLogs,
    orgStats: deps.services?.orgStats ?? createOrgStatsService({ prisma: deps.prisma }),
    apiKeys: deps.services?.apiKeys ?? createApiKeyService({ prisma: deps.prisma }),
    incidents:
      deps.services?.incidents ?? createIncidentService({ prisma: deps.prisma, auditLogs }),
    escalationPolicies:
      deps.services?.escalationPolicies ??
      createEscalationPolicyService({ prisma: deps.prisma, auditLogs }),
    onCallSchedules:
      deps.services?.onCallSchedules ??
      createOnCallScheduleService({ prisma: deps.prisma, auditLogs }),
    billingWebhooks:
      deps.services?.billingWebhooks ??
      createBillingWebhookService({ prisma: deps.prisma, auditLogs, logger: deps.logger }),
    planLimits: planLimits,
    billing:
      deps.services?.billing ??
      createBillingService({
        prisma: deps.prisma,
        plans: planLimits,
        provider: deps.billingProvider,
        webUrl: deps.env.WEB_URL,
        auditLogs,
      }),
    customDomains:
      deps.services?.customDomains ??
      createCustomDomainService({
        prisma: deps.prisma,
        auditLogs,
        cnameTarget: deps.env.CUSTOM_DOMAIN_CNAME_TARGET,
        // Plan gate (Phase 11D): block over-plan creates with a typed 402,
        // reusing the Phase 10 capability mechanism (no parallel gate).
        assertCanUseCustomDomains: (orgId) => planLimits.assertCapability(orgId, "customDomains"),
      }),
    statusPages:
      deps.services?.statusPages ??
      createStatusPageService({
        prisma: deps.prisma,
        auditLogs,
        webUrl: deps.env.WEB_URL,
        notifier: deps.statusNotifier,
        planLimits,
      }),
    maintenanceWindows:
      deps.services?.maintenanceWindows ??
      createMaintenanceWindowService({ prisma: deps.prisma, auditLogs }),

    monitors:
      deps.services?.monitors ??
      createMonitorService({ prisma: deps.prisma, auditLogs, planLimits }),
    channels:
      deps.services?.channels ??
      createAlertChannelService({
        prisma: deps.prisma,
        auditLogs,
        planLimits,
        alertQueue: deps.alertQueue,
      }),
    analytics: deps.services?.analytics ?? createAnalyticsService({ prisma: deps.prisma }),
    orgSettings:
      deps.services?.orgSettings ?? createOrgSettingsService({ prisma: deps.prisma, auditLogs }),
  };

  // Public status reads go through a strict short-TTL cache (see
  // public-status-cache.ts). The authed router shares the same wrapper so an
  // operator's own write clears it at once. Off when the TTL is 0/unset.
  const publicStatusPages = withPublicReadCache(services.statusPages, {
    ttlMs: deps.env.STATUS_PAGE_CACHE_TTL_MS ?? 0,
  });
  const statusNotices =
    deps.statusNotices ??
    createStatusNoticePublisher({
      prisma: deps.prisma,
      notifier: deps.statusNotifier ? noticeNotifierFrom(deps.statusNotifier) : undefined,
      logger: deps.logger,
    });

  const app = express();

  app.disable("x-powered-by");
  // req.ip must be the client, and must not be something the client can pick.
  // Each proxy in front appends the address it saw to X-Forwarded-For, so the
  // client is exactly TRUSTED_PROXY_HOPS entries from the right. `true` would
  // read the left-most entry instead — the part the client writes itself.
  app.set("trust proxy", deps.env.trustedProxyHops ?? 0);
  // Hand that same address to the auth layer (and drop any spoofed copy).
  app.use(trustedClientIp());

  app.use(requestId());
  app.use(httpLogger(deps.logger));
  app.use(metricsMiddleware(deps.metrics));
  app.use(securityHeaders());
  app.use(corsPolicy(deps.env));

  // Better Auth owns /api/auth/* and parses its own request bodies, so it is
  // mounted before express.json() — a body parsed into an object would not
  // reach Better Auth as the bytes the client sent.
  //
  // boundedAuthBody reads the body as-is, up to a fixed size, and refuses
  // anything larger with 413 before the handler runs: this route is open to
  // unauthenticated callers and would otherwise buffer whatever they send.
  //
  // withCloneableRequest keeps the body replayable so Better Auth's sign-up
  // route can clone the request twice without the second clone throwing
  // "unusable", which silently cost the verification email. See the module.
  app.all(
    "/api/auth/{*any}",
    boundedAuthBody(),
    toNodeHandler(withCloneableRequest(deps.authHandler)),
  );

  // Stripe webhook also needs the raw body for signature verification, so it
  // too is mounted before express.json() (it brings its own raw() parser).
  app.use(
    stripeWebhookRouter({
      provider: deps.billingProvider,
      service: services.billingWebhooks,
      logger: deps.logger,
    }),
  );

  app.use(express.json({ limit: "1mb" }));

  // Infrastructure endpoints (not rate limited). /healthz and /readyz are
  // open; /metrics and /internal/* require the operations token.
  app.use(healthRouter({ prisma: deps.prisma, redis: deps.redis }));
  app.use(metricsRouter({ registry: deps.metrics.registry, env: deps.env }));
  app.use(
    emailHealthRouter({
      emailProvider: deps.emailProvider ?? new LoggingEmailProvider(deps.logger),
      env: deps.env,
    }),
  );
  // Edge hostname → status-page resolution (Caddy TLS ask + public renderer).
  // Unauthenticated and unthrottled by design: the hostname is the lookup key.
  app.use(domainResolutionRouter({ service: services.customDomains }));
  // Public status pages (/status/:slug …). Unauthenticated; the mutating
  // subscribe/verify/unsubscribe routes carry their own rate limiter.
  app.use(statusPagesRouter({ statusPages: publicStatusPages, rateLimiter: deps.rateLimiter }));

  // Versioned REST surface.
  const v1 = Router();
  v1.use(rateLimit(deps.rateLimiter));

  // Unified principal resolution: session cookie OR API key.
  const authn = authenticate({ getSession: deps.getSession, apiKeys: services.apiKeys });

  // Heartbeat ingest is unauthenticated (the monitor UUID is the secret); it is
  // still rate limited via the v1 limiter above.
  v1.use("/heartbeats", heartbeatsRouter({ prisma: deps.prisma, statusNotices }));

  // /me is about the signed-in human, so it stays cookie-session only.
  v1.use("/me", requireSession(deps.getSession), meRouter({ prisma: deps.prisma }));

  // Mounted before the general org router so the more specific prefix wins.
  v1.use(
    "/organizations/:organizationId/api-keys",
    authn,
    apiKeysRouter({ prisma: deps.prisma, apiKeys: services.apiKeys }),
  );
  v1.use(
    "/organizations/:organizationId/incidents",
    authn,
    incidentsRouter({ prisma: deps.prisma, incidents: services.incidents }),
  );
  v1.use(
    "/organizations/:organizationId/escalation-policies",
    authn,
    escalationPoliciesRouter({
      prisma: deps.prisma,
      escalationPolicies: services.escalationPolicies,
    }),
  );
  v1.use(
    "/organizations/:organizationId/oncall-schedules",
    authn,
    onCallSchedulesRouter({ prisma: deps.prisma, onCallSchedules: services.onCallSchedules }),
  );
  v1.use(
    "/organizations/:organizationId/integrations/slack",
    authn,
    slackIntegrationRouter({
      prisma: deps.prisma,
      auditLogs,
      dispatcher: deps.integrationDispatcher,
    }),
  );
  v1.use(
    "/organizations/:organizationId/integrations/discord",
    authn,
    discordIntegrationRouter({
      prisma: deps.prisma,
      auditLogs,
      dispatcher: deps.integrationDispatcher,
    }),
  );
  v1.use(
    "/organizations/:organizationId/integrations/telegram",
    authn,
    telegramIntegrationRouter({
      prisma: deps.prisma,
      auditLogs,
      dispatcher: deps.integrationDispatcher,
    }),
  );
  v1.use(
    "/organizations/:organizationId/integrations/msteams",
    authn,
    msTeamsIntegrationRouter({
      prisma: deps.prisma,
      auditLogs,
      dispatcher: deps.integrationDispatcher,
    }),
  );
  v1.use(
    "/organizations/:organizationId/integrations/webhooks",
    authn,
    webhookIntegrationRouter({
      prisma: deps.prisma,
      auditLogs,
      dispatcher: deps.integrationDispatcher,
    }),
  );
  v1.use(
    "/organizations/:organizationId/integrations/deliveries",
    authn,
    integrationDeliveriesRouter({ prisma: deps.prisma }),
  );
  v1.use(
    "/organizations/:organizationId/billing",
    authn,
    billingRouter({ prisma: deps.prisma, billing: services.billing }),
  );
  v1.use(
    "/organizations/:organizationId/custom-domains",
    authn,
    customDomainsRouter({ prisma: deps.prisma, service: services.customDomains }),
  );
  v1.use(
    "/organizations/:organizationId/status-pages",
    authn,
    statusPagesAuthedRouter({ prisma: deps.prisma, statusPages: publicStatusPages }),
  );
  v1.use(
    "/organizations/:organizationId/maintenance-windows",
    authn,
    maintenanceWindowsRouter({
      prisma: deps.prisma,
      maintenanceWindows: services.maintenanceWindows,
    }),
  );

  v1.use(
    "/organizations/:organizationId/monitors",
    authn,
    monitorsRouter({ prisma: deps.prisma, monitors: services.monitors }),
  );
  v1.use(
    "/organizations/:organizationId/alert-channels",
    authn,
    alertChannelsRouter({ prisma: deps.prisma, channels: services.channels }),
  );
  v1.use(
    "/organizations/:organizationId/analytics",
    authn,
    analyticsRouter({ prisma: deps.prisma, analytics: services.analytics }),
  );
  v1.use(
    "/organizations/:organizationId/settings",
    authn,
    organizationSettingsRouter({ prisma: deps.prisma, orgSettings: services.orgSettings }),
  );

  v1.use(
    "/organizations/:organizationId",
    authn,
    organizationsRouter({ prisma: deps.prisma, ...services }),
  );
  app.use("/v1", v1);

  app.use(notFoundHandler());
  app.use(errorHandler(deps.logger));

  return app;
}
