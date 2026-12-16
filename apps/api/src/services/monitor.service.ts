import { AppError, buildPage, encodeCursor, type Page } from "@backend-uptime/shared";
import { Prisma } from "@backend-uptime/db";
import type {
  AlertChannelType,
  AssertionComparator,
  AssertionSource,
  CheckStatus,
  HttpMethod,
  IntegrationType,
  MonitorHealth,
  MonitorState,
  MonitorType,
  PrismaClient,
  ProbeRegion,
} from "@backend-uptime/db";
// The same helper the alert dispatcher uses to decide whether a channel goes
// through an integration. Shared on purpose: if coverage and routing disagreed
// about what counts as integration-backed, the badge would be wrong again.
import { channelIntegrationRef, integrationKey } from "@backend-uptime/monitoring";
import { SsrfError, validateHost } from "@backend-uptime/notifications";
import { parseCursor } from "./cursor.js";
import type { AuditLogService } from "./audit-log.service.js";
import type { PlanLimitsService } from "./plan-limits.service.js";

// ─── Input types ──────────────────────────────────────────────────────────────

export interface AssertionInput {
  source: AssertionSource;
  comparator: AssertionComparator;
  property?: string;
  expected: string;
}

export interface CreateMonitorInput {
  name: string;
  type: MonitorType;
  groupId?: string;
  // Target
  url?: string;
  host?: string;
  port?: number;
  httpMethod?: HttpMethod;
  requestHeaders?: Record<string, string>;
  requestBody?: string;
  expectedStatus?: number;
  keyword?: string;
  keywordInverted?: boolean;
  followRedirects?: boolean;
  verifySsl?: boolean;
  // Scheduling
  intervalSeconds?: number;
  timeoutSeconds?: number;
  retries?: number;
  regions?: ProbeRegion[];
  // Thresholds
  failureThreshold?: number;
  successThreshold?: number;
  // Routing
  escalationPolicyId?: string;
  // Nested (replace-all on update when provided)
  assertions?: AssertionInput[];
  channelIds?: string[];
}

export type UpdateMonitorInput = Partial<CreateMonitorInput>;

export interface MonitorActor {
  userId: string | null;
  actorType: "user" | "api_key";
}

// ─── Query types ──────────────────────────────────────────────────────────────

export interface MonitorListQuery {
  limit: number;
  cursor?: string;
  groupId?: string;
  health?: MonitorHealth;
  state?: MonitorState;
}

export interface CheckResultListQuery {
  limit: number;
  cursor?: string;
  region?: ProbeRegion;
}

// ─── Output types ─────────────────────────────────────────────────────────────

export interface AssertionView {
  id: string;
  source: AssertionSource;
  comparator: AssertionComparator;
  property: string | null;
  expected: string;
}

/** Minimal per-check snapshot for the list-view heartbeat strip. */
export interface RecentCheckPoint {
  status: CheckStatus;
  checkedAt: Date;
}

export interface MonitorListItem {
  id: string;
  name: string;
  type: MonitorType;
  state: MonitorState;
  health: MonitorHealth;
  url: string | null;
  host: string | null;
  port: number | null;
  intervalSeconds: number;
  groupId: string | null;
  groupName: string | null;
  lastCheckedAt: Date | null;
  lastResponseMs: number | null;
  lastStatusCode: number | null;
  lastError: string | null;
  escalationPolicyId: string | null;
  createdAt: Date;
  updatedAt: Date;
  /**
   * Most recent checks (newest last), bounded and index-backed via
   * [monitorId, checkedAt desc]. Powers the heartbeat strip in the monitor
   * list without a second round-trip per row. Not populated on
   * MonitorDetail — the detail page already has full history via
   * `listCheckResults`/`useCheckResults`.
   */
  recentChecks: RecentCheckPoint[];
  /** Whether an outage here would reach anyone. Drives "Notifications off". */
  notificationRoute: MonitorNotificationRoute;
}

export interface MonitorDetail extends Omit<MonitorListItem, "recentChecks"> {
  httpMethod: HttpMethod | null;
  requestHeaders: Record<string, string> | null;
  requestBody: string | null;
  expectedStatus: number | null;
  keyword: string | null;
  keywordInverted: boolean;
  followRedirects: boolean;
  verifySsl: boolean;
  timeoutSeconds: number;
  retries: number;
  regions: ProbeRegion[];
  failureThreshold: number;
  successThreshold: number;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  assertions: AssertionView[];
  boundChannelIds: string[];
  /** Whether an outage here would reach anyone. Drives "Notifications off". */
  notificationRoute: MonitorNotificationRoute;
}

export interface CheckResultItem {
  id: string;
  region: ProbeRegion;
  status: CheckStatus;
  statusCode: number | null;
  responseMs: number | null;
  errorType: string | null;
  errorMessage: string | null;
  checkedAt: Date;
}

export interface CheckResultPage {
  items: CheckResultItem[];
  nextCursor: string | null;
}

export interface MaintenanceWindowView {
  id: string;
  title: string;
  description: string | null;
  startsAt: Date;
  endsAt: Date;
  suppressAlerts: boolean;
  createdAt: Date;
}

// ─── Service interface ────────────────────────────────────────────────────────

export interface MonitorService {
  list(organizationId: string, query: MonitorListQuery): Promise<Page<MonitorListItem>>;
  get(organizationId: string, monitorId: string): Promise<MonitorDetail | null>;
  create(
    organizationId: string,
    input: CreateMonitorInput,
    actor: MonitorActor,
  ): Promise<MonitorDetail>;
  update(
    organizationId: string,
    monitorId: string,
    input: UpdateMonitorInput,
    actor: MonitorActor,
  ): Promise<MonitorDetail | null>;
  remove(organizationId: string, monitorId: string, actor: MonitorActor): Promise<boolean>;
  pause(
    organizationId: string,
    monitorId: string,
    actor: MonitorActor,
  ): Promise<MonitorDetail | null>;
  resume(
    organizationId: string,
    monitorId: string,
    actor: MonitorActor,
  ): Promise<MonitorDetail | null>;
  listCheckResults(
    organizationId: string,
    monitorId: string,
    query: CheckResultListQuery,
  ): Promise<CheckResultPage | null>;
  listMaintenanceWindows(
    organizationId: string,
    monitorId: string,
  ): Promise<MaintenanceWindowView[]>;
  setChannels(organizationId: string, monitorId: string, channelIds: string[]): Promise<string[]>;
}

/**
 * Whether anything would actually notify a human if this monitor went down.
 *
 * Two independent routes count, and a monitor needs only one of them:
 *   - a directly bound alert channel that is enabled and not soft-deleted
 *     (the dispatcher filters on exactly that — alerting/dispatcher.ts), or
 *   - an escalation policy that is live and has at least one target to page
 *     (an empty policy, or one whose steps have no targets, reaches nobody).
 *
 * Computed from the same conditions the delivery path uses, so the badge cannot
 * claim coverage the dispatcher would not honour.
 */
export interface MonitorNotificationRoute {
  activeChannelCount: number;
  hasEscalationRoute: boolean;
  /** False means an outage on this monitor notifies nobody. */
  active: boolean;
}

/** Relation selection the notification-route computation needs. */
const NOTIFICATION_ROUTE_SELECT = {
  // Every binding, with just enough of the channel to tell live from dormant.
  // Deliberately unfiltered so `boundChannelIds` still lists what the edit form
  // has selected, including channels the operator has temporarily disabled.
  channels: {
    // `type` and `config` are what say whether this channel delivers through an
    // integration, and which one. Without them a channel bound to a disabled
    // integration counts as coverage the monitor does not have.
    select: {
      channelId: true,
      channel: { select: { enabled: true, deletedAt: true, type: true, config: true } },
    },
  },
  escalationPolicy: {
    select: { deletedAt: true, steps: { select: { targets: { select: { id: true } } } } },
  },
} satisfies Prisma.MonitorSelect;

/**
 * Relations are optional here on purpose. Callers that use a narrower select
 * (and every hand-rolled Prisma fake in the test suite) will not have them, and
 * the rule for missing data is deliberate: **never warn on what we did not
 * load**. A false "Notifications off" on a monitor that is in fact wired up
 * destroys trust in the badge; a missing badge merely fails to help.
 */
type NotificationRouteRow = {
  channels?: {
    channelId: string;
    channel?: {
      enabled: boolean;
      deletedAt: Date | null;
      // Optional for the same reason as `channel` itself: a narrower select, or
      // a hand-rolled fake, will not have them, and a channel whose integration
      // we never looked up must not be reported as reaching nobody.
      type?: AlertChannelType;
      config?: unknown;
    };
  }[];
  escalationPolicy?: { deletedAt: Date | null; steps: { targets: { id: string }[] }[] } | null;
};

/**
 * Integration keys (`TYPE:id`) that can actually be delivered through right
 * now: present, enabled, not soft-deleted, and owned by this organization.
 *
 * `undefined` means the lookup was not performed — never that nothing is live.
 * See the note above `NotificationRouteRow`: a monitor whose integrations were
 * never checked keeps its coverage.
 */
type LiveIntegrations = ReadonlySet<string>;

/** Integration type → the Prisma delegate holding its rows. */
const INTEGRATION_DELEGATES = {
  SLACK: "slackIntegration",
  DISCORD: "discordIntegration",
  WEBHOOK: "webhookIntegration",
  TELEGRAM: "telegramIntegration",
  MICROSOFT_TEAMS: "msTeamsIntegration",
} as const satisfies Record<IntegrationType, keyof PrismaClient>;

/**
 * Which of the integrations referenced across these monitors are live.
 *
 * ONE query per integration type actually referenced — at most five — for the
 * whole page, however many monitors it holds. Resolving per monitor would be a
 * query per monitor on the busiest list in the product.
 *
 * Scoped by `organizationId`: the ids come from channel config, so an unscoped
 * read would let another tenant's integration vouch for this monitor's
 * coverage.
 */
async function resolveLiveIntegrations(
  prisma: PrismaClient,
  organizationId: string,
  rows: NotificationRouteRow[],
): Promise<LiveIntegrations> {
  const idsByType = new Map<IntegrationType, Set<string>>();
  for (const row of rows) {
    for (const binding of row.channels ?? []) {
      const channel = binding.channel;
      if (!channel || channel.type === undefined) continue;
      const ref = channelIntegrationRef(channel.type, channel.config);
      // null = EMAIL, or a legacy inline-url webhook: its own destination, with
      // no integration that could be disabled out from under it.
      if (!ref) continue;
      let ids = idsByType.get(ref.type);
      if (!ids) idsByType.set(ref.type, (ids = new Set()));
      ids.add(ref.id);
    }
  }

  const live = new Set<string>();
  await Promise.all(
    [...idsByType].map(async ([type, ids]) => {
      const delegate = prisma[INTEGRATION_DELEGATES[type]] as unknown as {
        findMany(args: unknown): Promise<{ id: string }[]>;
      };
      const found = await delegate.findMany({
        where: { organizationId, id: { in: [...ids] }, enabled: true, deletedAt: null },
        select: { id: true },
      });
      for (const r of found) live.add(integrationKey(type, r.id));
    }),
  );
  return live;
}

/**
 * Does this binding actually reach anyone?
 *
 * Every "unknown" answer is `true`, deliberately — see the note above
 * `NotificationRouteRow`. The only `false` answers are states we positively
 * established: the channel is off or deleted, or its integration is not live.
 */
function bindingCovers(
  binding: NonNullable<NotificationRouteRow["channels"]>[number],
  live: LiveIntegrations | undefined,
): boolean {
  const channel = binding.channel;
  // Channel state not selected: the operator did bind something.
  if (channel === undefined) return true;
  if (!channel.enabled || channel.deletedAt !== null) return false;
  // Type not selected — cannot tell whether an integration is involved.
  if (channel.type === undefined) return true;
  const ref = channelIntegrationRef(channel.type, channel.config);
  // Its own destination: an email address or an inline webhook URL.
  if (!ref) return true;
  // Lookup not performed.
  if (live === undefined) return true;
  // Disabled, soft-deleted, another org's, or simply gone.
  return live.has(integrationKey(ref.type, ref.id));
}

function toNotificationRoute(
  row: NotificationRouteRow,
  live?: LiveIntegrations,
): MonitorNotificationRoute {
  const bindings = row.channels ?? [];
  const activeChannelCount = bindings.filter((b) => bindingCovers(b, live)).length;
  const policy = row.escalationPolicy ?? null;
  const hasEscalationRoute =
    policy !== null &&
    policy.deletedAt === null &&
    policy.steps.some((step) => step.targets.length > 0);
  return {
    activeChannelCount,
    hasEscalationRoute,
    active: activeChannelCount > 0 || hasEscalationRoute,
  };
}

// ─── Prisma select shapes ─────────────────────────────────────────────────────

/** Bars shown in the list-view heartbeat strip. Keep in sync with the frontend. */
const HEARTBEAT_STRIP_SIZE = 24;

const LIST_SELECT = {
  id: true,
  name: true,
  type: true,
  state: true,
  health: true,
  url: true,
  host: true,
  port: true,
  intervalSeconds: true,
  groupId: true,
  group: { select: { name: true } },
  lastCheckedAt: true,
  lastResponseMs: true,
  lastStatusCode: true,
  lastError: true,
  escalationPolicyId: true,
  createdAt: true,
  updatedAt: true,
  checkResults: {
    select: { status: true, checkedAt: true },
    orderBy: { checkedAt: "desc" as const },
    take: HEARTBEAT_STRIP_SIZE,
  },
  // Two extra joins per page so the list can show which monitors reach nobody.
  // Bounded by the page limit (<=100) and by policy size, which is small.
  ...NOTIFICATION_ROUTE_SELECT,
} satisfies Prisma.MonitorSelect;

const DETAIL_SELECT = {
  id: true,
  name: true,
  type: true,
  state: true,
  health: true,
  url: true,
  host: true,
  port: true,
  intervalSeconds: true,
  groupId: true,
  group: { select: { name: true } },
  lastCheckedAt: true,
  lastResponseMs: true,
  lastStatusCode: true,
  lastError: true,
  escalationPolicyId: true,
  createdAt: true,
  updatedAt: true,
  httpMethod: true,
  requestHeaders: true,
  requestBody: true,
  expectedStatus: true,
  keyword: true,
  keywordInverted: true,
  followRedirects: true,
  verifySsl: true,
  timeoutSeconds: true,
  retries: true,
  regions: true,
  failureThreshold: true,
  successThreshold: true,
  consecutiveFailures: true,
  consecutiveSuccesses: true,
  assertions: {
    select: { id: true, source: true, comparator: true, property: true, expected: true },
    orderBy: { createdAt: "asc" as const },
  },
  ...NOTIFICATION_ROUTE_SELECT,
} satisfies Prisma.MonitorSelect;

type ListRow = Prisma.MonitorGetPayload<{ select: typeof LIST_SELECT }>;
type DetailRow = Prisma.MonitorGetPayload<{ select: typeof DETAIL_SELECT }>;

// ─── Row → DTO mappers ────────────────────────────────────────────────────────

function toListItem(row: ListRow, live?: LiveIntegrations): MonitorListItem {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    state: row.state,
    health: row.health,
    url: row.url,
    host: row.host,
    port: row.port,
    intervalSeconds: row.intervalSeconds,
    groupId: row.groupId,
    groupName: row.group?.name ?? null,
    lastCheckedAt: row.lastCheckedAt,
    lastResponseMs: row.lastResponseMs,
    lastStatusCode: row.lastStatusCode,
    lastError: row.lastError,
    escalationPolicyId: row.escalationPolicyId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    // Reverse to chronological order (oldest → newest) for left-to-right rendering.
    recentChecks: [...row.checkResults].reverse().map((c) => ({
      status: c.status,
      checkedAt: c.checkedAt,
    })),
    notificationRoute: toNotificationRoute(row, live),
  };
}

function toDetail(row: DetailRow, live?: LiveIntegrations): MonitorDetail {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    state: row.state,
    health: row.health,
    url: row.url,
    host: row.host,
    port: row.port,
    intervalSeconds: row.intervalSeconds,
    groupId: row.groupId,
    groupName: row.group?.name ?? null,
    lastCheckedAt: row.lastCheckedAt,
    lastResponseMs: row.lastResponseMs,
    lastStatusCode: row.lastStatusCode,
    lastError: row.lastError,
    escalationPolicyId: row.escalationPolicyId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    httpMethod: row.httpMethod,
    requestHeaders: (row.requestHeaders as Record<string, string> | null) ?? null,
    requestBody: row.requestBody,
    expectedStatus: row.expectedStatus,
    keyword: row.keyword,
    keywordInverted: row.keywordInverted,
    followRedirects: row.followRedirects,
    verifySsl: row.verifySsl,
    timeoutSeconds: row.timeoutSeconds,
    retries: row.retries,
    regions: row.regions,
    failureThreshold: row.failureThreshold,
    successThreshold: row.successThreshold,
    consecutiveFailures: row.consecutiveFailures,
    consecutiveSuccesses: row.consecutiveSuccesses,
    assertions: row.assertions.map((a) => ({
      id: a.id,
      source: a.source,
      comparator: a.comparator,
      property: a.property,
      expected: a.expected,
    })),
    boundChannelIds: row.channels.map((c) => c.channelId),
    notificationRoute: toNotificationRoute(row, live),
  };
}

// ─── Target-field validation per monitor type ─────────────────────────────────

/**
 * After merging update input with the existing row, ensure the combined target
 * config is coherent for the monitor type. Throws a string error code that the
 * route translates to a 422.
 */
function validateTargetFields(
  type: MonitorType,
  fields: {
    url?: string | null;
    host?: string | null;
    port?: number | null;
  },
): void {
  switch (type) {
    case "HTTP":
    case "KEYWORD":
    case "SSL":
      if (!fields.url) throw new Error("URL_REQUIRED");
      break;
    case "TCP":
    case "PORT":
      if (!fields.host) throw new Error("HOST_REQUIRED");
      if (!fields.port) throw new Error("PORT_REQUIRED");
      break;
    case "PING":
    case "DNS":
    case "DOMAIN":
      if (!fields.host) throw new Error("HOST_REQUIRED");
      break;
    case "HEARTBEAT":
      // Inbound ping — no outbound target needed.
      break;
    case "GRPC":
      throw new Error("UNSUPPORTED_TYPE");
  }
}

/**
 * Reject targets the probes refuse to connect to anyway: loopback, private,
 * link-local and cloud-metadata addresses. This is early feedback for the
 * caller only — the probes enforce the same guard at connect time, which is
 * the control that matters. Honors SSRF_ALLOW_PRIVATE_NETWORKS exactly as the
 * probes do. Throws a string error code that the route translates to a 422.
 */
function assertAllowedTarget(fields: { url?: string | null; host?: string | null }): void {
  if (fields.host) assertAllowedHost(fields.host, "HOST_NOT_ALLOWED");
  if (fields.url) {
    let hostname: string;
    try {
      hostname = new URL(fields.url).hostname;
    } catch {
      return; // URL shape is the route schema's job
    }
    assertAllowedHost(hostname, "URL_NOT_ALLOWED");
  }
}

function assertAllowedHost(host: string, code: string): void {
  try {
    validateHost(host);
  } catch (err) {
    if (err instanceof SsrfError) throw new Error(code);
    throw err;
  }
}

// ─── Ownership guard helpers ──────────────────────────────────────────────────

async function assertGroupOwned(
  prisma: PrismaClient,
  groupId: string,
  organizationId: string,
): Promise<void> {
  const count = await prisma.monitorGroup.count({
    where: { id: groupId, organizationId, deletedAt: null },
  });
  if (count === 0) throw new Error("INVALID_GROUP");
}

async function assertPolicyOwned(
  prisma: PrismaClient,
  policyId: string,
  organizationId: string,
): Promise<void> {
  const count = await prisma.escalationPolicy.count({
    where: { id: policyId, organizationId, deletedAt: null },
  });
  if (count === 0) throw new Error("INVALID_ESCALATION_POLICY");
}

async function assertChannelsOwned(
  prisma: PrismaClient,
  channelIds: string[],
  organizationId: string,
): Promise<void> {
  if (channelIds.length === 0) return;
  const count = await prisma.alertChannel.count({
    where: { id: { in: channelIds }, organizationId, deletedAt: null },
  });
  if (count !== channelIds.length) throw new Error("INVALID_CHANNEL");
}

// ─── Factory ──────────────────────────────────────────────────────────────────

export function createMonitorService(deps: {
  prisma: PrismaClient;
  auditLogs: AuditLogService;
  planLimits: PlanLimitsService;
}): MonitorService {
  const { prisma, auditLogs, planLimits } = deps;

  async function loadDetail(
    organizationId: string,
    monitorId: string,
  ): Promise<MonitorDetail | null> {
    const row = await prisma.monitor.findFirst({
      where: { id: monitorId, organizationId, deletedAt: null },
      select: DETAIL_SELECT,
    });
    if (!row) return null;
    const live = await resolveLiveIntegrations(prisma, organizationId, [row]);
    return toDetail(row, live);
  }

  return {
    async list(organizationId, query) {
      const cursor = parseCursor(query.cursor);

      const conditions: Prisma.MonitorWhereInput[] = [{ organizationId, deletedAt: null }];
      if (query.groupId) conditions.push({ groupId: query.groupId });
      if (query.health) conditions.push({ health: query.health });
      if (query.state) conditions.push({ state: query.state });
      if (cursor) {
        const ts = new Date(cursor.createdAt);
        conditions.push({
          OR: [{ createdAt: { lt: ts } }, { createdAt: ts, id: { lt: cursor.id } }],
        });
      }

      const rows = await prisma.monitor.findMany({
        where: { AND: conditions },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: query.limit + 1,
        select: LIST_SELECT,
      });

      // One lookup per integration type for the WHOLE page, not per monitor.
      const live = await resolveLiveIntegrations(prisma, organizationId, rows);

      return buildPage(
        rows.map((row) => toListItem(row, live)),
        query.limit,
      );
    },

    get: (organizationId, monitorId) => loadDetail(organizationId, monitorId),

    async create(organizationId, input, actor) {
      // Plan gate — reject before touching the DB.
      await planLimits.assertWithinLimit(organizationId, "monitor");

      // Target-field validation for the type.
      validateTargetFields(input.type, {
        url: input.url,
        host: input.host,
        port: input.port,
      });
      assertAllowedTarget({ url: input.url, host: input.host });

      // Ownership guards for foreign-key-style references.
      if (input.groupId) await assertGroupOwned(prisma, input.groupId, organizationId);
      if (input.escalationPolicyId) {
        await assertPolicyOwned(prisma, input.escalationPolicyId, organizationId);
      }
      if (input.channelIds?.length) {
        await assertChannelsOwned(prisma, input.channelIds, organizationId);
      }

      const monitor = await prisma.monitor.create({
        data: {
          organizationId,
          name: input.name,
          type: input.type,
          groupId: input.groupId ?? null,
          url: input.url ?? null,
          host: input.host ?? null,
          port: input.port ?? null,
          httpMethod: input.httpMethod ?? undefined,
          requestHeaders: (input.requestHeaders as Prisma.JsonObject | undefined) ?? undefined,
          requestBody: input.requestBody ?? null,
          expectedStatus: input.expectedStatus ?? undefined,
          keyword: input.keyword ?? null,
          keywordInverted: input.keywordInverted ?? false,
          followRedirects: input.followRedirects ?? true,
          verifySsl: input.verifySsl ?? true,
          intervalSeconds: input.intervalSeconds ?? 60,
          timeoutSeconds: input.timeoutSeconds ?? 30,
          retries: input.retries ?? 2,
          regions: input.regions ?? [],
          failureThreshold: input.failureThreshold ?? 1,
          successThreshold: input.successThreshold ?? 1,
          escalationPolicyId: input.escalationPolicyId ?? null,
          createdById: actor.userId ?? undefined,
          assertions: input.assertions?.length
            ? {
                create: input.assertions.map((a) => ({
                  source: a.source,
                  comparator: a.comparator,
                  property: a.property ?? null,
                  expected: a.expected,
                })),
              }
            : undefined,
          channels: input.channelIds?.length
            ? { create: input.channelIds.map((id) => ({ channelId: id })) }
            : undefined,
        },
        select: DETAIL_SELECT,
      });

      await auditLogs.log({
        organizationId,
        actorId: actor.userId,
        actorType: actor.actorType,
        action: "monitor.created",
        resourceType: "monitor",
        resourceId: monitor.id,
      });

      return toDetail(monitor);
    },

    async update(organizationId, monitorId, input, actor) {
      // Load existing for merge-validation.
      const existing = await prisma.monitor.findFirst({
        where: { id: monitorId, organizationId, deletedAt: null },
        select: {
          type: true,
          url: true,
          host: true,
          port: true,
          groupId: true,
          escalationPolicyId: true,
        },
      });
      if (!existing) return null;

      const type = input.type ?? existing.type;
      const url = "url" in input ? input.url : existing.url;
      const host = "host" in input ? input.host : existing.host;
      const port = "port" in input ? input.port : existing.port;

      validateTargetFields(type, { url, host, port });
      // Only re-check a target this request changes, so an unrelated edit never
      // fails on a row saved before the rule existed (the probe still refuses it).
      assertAllowedTarget({
        url: "url" in input ? input.url : undefined,
        host: "host" in input ? input.host : undefined,
      });

      if (input.groupId) await assertGroupOwned(prisma, input.groupId, organizationId);
      if (input.escalationPolicyId) {
        await assertPolicyOwned(prisma, input.escalationPolicyId, organizationId);
      }
      if (input.channelIds?.length) {
        await assertChannelsOwned(prisma, input.channelIds, organizationId);
      }

      // Build the scalar update data.
      // UncheckedUpdateInput exposes raw FK scalar fields (groupId,
      // escalationPolicyId) directly instead of requiring relation connect syntax.
      const data: Prisma.MonitorUncheckedUpdateInput = {};
      if (input.name !== undefined) data.name = input.name;
      if (input.type !== undefined) data.type = input.type;
      if ("groupId" in input) data.groupId = input.groupId ?? null;
      if ("url" in input) data.url = input.url ?? null;
      if ("host" in input) data.host = input.host ?? null;
      if ("port" in input) data.port = input.port ?? null;
      if (input.httpMethod !== undefined) data.httpMethod = input.httpMethod;
      // Nullable JSON: Prisma rejects plain `null`; Prisma.DbNull is the sentinel.
      if (input.requestHeaders !== undefined) {
        data.requestHeaders =
          input.requestHeaders == null
            ? Prisma.DbNull
            : (input.requestHeaders as Prisma.InputJsonValue);
      }
      if ("requestBody" in input) data.requestBody = input.requestBody ?? null;
      if (input.expectedStatus !== undefined) data.expectedStatus = input.expectedStatus;
      if ("keyword" in input) data.keyword = input.keyword ?? null;
      if (input.keywordInverted !== undefined) data.keywordInverted = input.keywordInverted;
      if (input.followRedirects !== undefined) data.followRedirects = input.followRedirects;
      if (input.verifySsl !== undefined) data.verifySsl = input.verifySsl;
      if (input.intervalSeconds !== undefined) data.intervalSeconds = input.intervalSeconds;
      if (input.timeoutSeconds !== undefined) data.timeoutSeconds = input.timeoutSeconds;
      if (input.retries !== undefined) data.retries = input.retries;
      if (input.regions !== undefined) data.regions = input.regions;
      if (input.failureThreshold !== undefined) data.failureThreshold = input.failureThreshold;
      if (input.successThreshold !== undefined) data.successThreshold = input.successThreshold;
      if ("escalationPolicyId" in input) data.escalationPolicyId = input.escalationPolicyId ?? null;
      data.updatedById = actor.userId ?? undefined;

      // Replace assertions if supplied.
      if (input.assertions !== undefined) {
        await prisma.monitorAssertion.deleteMany({ where: { monitorId } });
        if (input.assertions.length > 0) {
          await prisma.monitorAssertion.createMany({
            data: input.assertions.map((a) => ({
              monitorId,
              source: a.source,
              comparator: a.comparator,
              property: a.property ?? null,
              expected: a.expected,
            })),
          });
        }
      }

      // Replace channel bindings if supplied.
      if (input.channelIds !== undefined) {
        await prisma.monitorChannel.deleteMany({ where: { monitorId } });
        if (input.channelIds.length > 0) {
          await prisma.monitorChannel.createMany({
            data: input.channelIds.map((id) => ({ monitorId, channelId: id })),
            skipDuplicates: true,
          });
        }
      }

      await prisma.monitor.update({ where: { id: monitorId }, data });

      await auditLogs.log({
        organizationId,
        actorId: actor.userId,
        actorType: actor.actorType,
        action: "monitor.updated",
        resourceType: "monitor",
        resourceId: monitorId,
      });

      return loadDetail(organizationId, monitorId);
    },

    async remove(organizationId, monitorId, actor) {
      const result = await prisma.monitor.updateMany({
        where: { id: monitorId, organizationId, deletedAt: null },
        data: { deletedAt: new Date(), deletedById: actor.userId ?? undefined },
      });
      if (result.count === 0) return false;

      await auditLogs.log({
        organizationId,
        actorId: actor.userId,
        actorType: actor.actorType,
        action: "monitor.deleted",
        resourceType: "monitor",
        resourceId: monitorId,
      });
      return true;
    },

    async pause(organizationId, monitorId, actor) {
      const existing = await prisma.monitor.findFirst({
        where: { id: monitorId, organizationId, deletedAt: null },
        select: { id: true, state: true },
      });
      if (!existing) return null;

      if (existing.state !== "PAUSED") {
        await prisma.monitor.update({
          where: { id: monitorId },
          data: { state: "PAUSED", health: "PAUSED", updatedById: actor.userId ?? undefined },
        });
        await auditLogs.log({
          organizationId,
          actorId: actor.userId,
          actorType: actor.actorType,
          action: "monitor.paused",
          resourceType: "monitor",
          resourceId: monitorId,
        });
      }

      return loadDetail(organizationId, monitorId);
    },

    async resume(organizationId, monitorId, actor) {
      const existing = await prisma.monitor.findFirst({
        where: { id: monitorId, organizationId, deletedAt: null },
        select: { id: true, state: true },
      });
      if (!existing) return null;

      if (existing.state !== "ACTIVE") {
        await prisma.monitor.update({
          where: { id: monitorId },
          data: {
            state: "ACTIVE",
            health: "PENDING",
            consecutiveFailures: 0,
            consecutiveSuccesses: 0,
            updatedById: actor.userId ?? undefined,
          },
        });
        await auditLogs.log({
          organizationId,
          actorId: actor.userId,
          actorType: actor.actorType,
          action: "monitor.resumed",
          resourceType: "monitor",
          resourceId: monitorId,
        });
      }

      return loadDetail(organizationId, monitorId);
    },

    async listCheckResults(organizationId, monitorId, query) {
      // Verify the monitor belongs to this org before exposing check data.
      const monitor = await prisma.monitor.findFirst({
        where: { id: monitorId, organizationId, deletedAt: null },
        select: { id: true },
      });
      if (!monitor) return null;

      const cursor = parseCursor(query.cursor);

      const conditions: Prisma.CheckResultWhereInput[] = [{ monitorId, organizationId }];
      if (query.region) conditions.push({ region: query.region });
      if (cursor) {
        // We encode checkedAt into the cursor's `createdAt` field.
        const ts = new Date(cursor.createdAt);
        conditions.push({
          OR: [{ checkedAt: { lt: ts } }, { checkedAt: ts, id: { lt: cursor.id } }],
        });
      }

      const rows = await prisma.checkResult.findMany({
        where: { AND: conditions },
        orderBy: [{ checkedAt: "desc" }, { id: "desc" }],
        take: query.limit + 1,
        select: {
          id: true,
          region: true,
          status: true,
          statusCode: true,
          responseMs: true,
          errorType: true,
          errorMessage: true,
          checkedAt: true,
        },
      });

      const hasMore = rows.length > query.limit;
      const items = hasMore ? rows.slice(0, query.limit) : rows;
      const last = items[items.length - 1];

      return {
        items,
        nextCursor:
          hasMore && last
            ? encodeCursor({ id: last.id, createdAt: last.checkedAt.toISOString() })
            : null,
      };
    },

    async listMaintenanceWindows(organizationId, monitorId) {
      // Verify the monitor belongs to this org first.
      const monitor = await prisma.monitor.findFirst({
        where: { id: monitorId, organizationId, deletedAt: null },
        select: { id: true },
      });
      if (!monitor) throw AppError.notFound("Monitor not found.");

      const windows = await prisma.maintenanceWindow.findMany({
        where: {
          organizationId,
          deletedAt: null,
          monitors: { some: { id: monitorId } },
        },
        orderBy: { startsAt: "desc" },
        select: {
          id: true,
          title: true,
          description: true,
          startsAt: true,
          endsAt: true,
          suppressAlerts: true,
          createdAt: true,
        },
      });

      return windows;
    },

    async setChannels(organizationId, monitorId, channelIds) {
      const monitor = await prisma.monitor.findFirst({
        where: { id: monitorId, organizationId, deletedAt: null },
        select: { id: true },
      });
      if (!monitor) throw AppError.notFound("Monitor not found.");

      if (channelIds.length > 0) {
        await assertChannelsOwned(prisma, channelIds, organizationId);
      }

      await prisma.monitorChannel.deleteMany({ where: { monitorId } });

      if (channelIds.length > 0) {
        await prisma.monitorChannel.createMany({
          data: channelIds.map((id) => ({ monitorId, channelId: id })),
          skipDuplicates: true,
        });
      }

      return channelIds;
    },
  };
}
