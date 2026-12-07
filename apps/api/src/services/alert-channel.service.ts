import { AppError, buildPage, type Page } from "@backend-uptime/shared";
import type {
  AlertChannelType,
  NotificationStatus,
  Prisma,
  PrismaClient,
} from "@backend-uptime/db";
import {
  ALERT_TEST_JOB_NAME,
  recordChannelVerified,
  resolveSlackWebhookUrl,
  resolveDiscordWebhookUrl,
  resolveMsTeamsWebhookUrl,
  resolveTelegramCredentials,
  type AlertEnqueuer,
} from "@backend-uptime/monitoring";
import {
  DiscordNotifier,
  MsTeamsNotifier,
  SlackNotifier,
  TelegramNotifier,
  type DeliveryResult,
  type FetchLike,
  type IntegrationEvent,
} from "@backend-uptime/notifications";
import { parseCursor } from "./cursor.js";
import { afterCursorDesc } from "./cursor.js";
import type { AuditLogService } from "./audit-log.service.js";
import type { PlanLimitsService } from "./plan-limits.service.js";

// ─── Input types ──────────────────────────────────────────────────────────────

export interface CreateAlertChannelInput {
  type: AlertChannelType;
  name: string;
  /** Provider-specific config. Callers are responsible for not storing raw secrets. */
  config: Record<string, unknown>;
}

export type UpdateAlertChannelInput = Partial<CreateAlertChannelInput>;

export interface AlertChannelActor {
  userId: string | null;
  actorType: "user" | "api_key";
}

// ─── Query types ──────────────────────────────────────────────────────────────

export interface AlertChannelListQuery {
  limit: number;
  cursor?: string;
  type?: AlertChannelType;
}

// ─── Output types ─────────────────────────────────────────────────────────────

export interface AlertChannelItem {
  id: string;
  type: AlertChannelType;
  name: string;
  config: Record<string, unknown>;
  enabled: boolean;
  verifiedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AlertChannelDetail extends AlertChannelItem {
  /** IDs of monitors currently bound to this channel. */
  boundMonitorIds: string[];
}

/**
 * Outcome of asking for a test send.
 *
 * Two shapes because the two channel families answer on different timescales.
 * Integration-backed channels (Slack, Discord, Telegram, Teams) have a
 * synchronous provider right here in the API, so the answer is immediate.
 * Queue-backed channels (EMAIL, WEBHOOK) have their sender in the worker, so
 * the API can only confirm the test was accepted onto the alert queue — the
 * provider's verdict arrives later and is polled via `getTestStatus`.
 */
export type TestSendResult =
  | {
      outcome: "accepted";
      /**
       * When the channel was marked verified. Null means the provider accepted
       * the message but the channel was edited while it was in flight, so the
       * configuration now in the row was never tested and is not vouched for.
       */
      verifiedAt: Date | null;
    }
  | { outcome: "queued"; deliveryId: string; queuedAt: Date };

export type TestSendState = "queued" | "sending" | "accepted" | "failed";

export interface TestSendStatus {
  deliveryId: string;
  state: TestSendState;
  /** Provider error, already credential-redacted by the worker. */
  error: string | null;
  providerMessageId: string | null;
  attempts: number;
  queuedAt: Date;
  sentAt: Date | null;
}

/**
 * Channel types whose transport lives in the worker, not in the API. A test for
 * these goes on the real alert queue so it exercises the path a genuine outage
 * takes — including the worker. If the worker is down the test stays "queued",
 * which is the honest answer and exactly what an operator needs to know.
 */
const QUEUED_TEST_TYPES: AlertChannelType[] = ["EMAIL", "WEBHOOK"];

// ─── Service interface ────────────────────────────────────────────────────────

export interface AlertChannelService {
  list(organizationId: string, query: AlertChannelListQuery): Promise<Page<AlertChannelItem>>;
  get(organizationId: string, channelId: string): Promise<AlertChannelDetail | null>;
  create(
    organizationId: string,
    input: CreateAlertChannelInput,
    actor: AlertChannelActor,
  ): Promise<AlertChannelDetail>;
  update(
    organizationId: string,
    channelId: string,
    input: UpdateAlertChannelInput,
    actor: AlertChannelActor,
  ): Promise<AlertChannelDetail | null>;
  enable(
    organizationId: string,
    channelId: string,
    actor: AlertChannelActor,
  ): Promise<AlertChannelDetail | null>;
  disable(
    organizationId: string,
    channelId: string,
    actor: AlertChannelActor,
  ): Promise<AlertChannelDetail | null>;
  remove(organizationId: string, channelId: string, actor: AlertChannelActor): Promise<boolean>;
  /** Send a real test notification now. Null when the channel doesn't exist. */
  test(
    organizationId: string,
    channelId: string,
    actor: AlertChannelActor,
  ): Promise<TestSendResult | null>;
  /**
   * Poll the outcome of a queued test send. Null when the delivery does not
   * exist or belongs to another organization.
   */
  getTestStatus(organizationId: string, deliveryId: string): Promise<TestSendStatus | null>;
}

// ─── Prisma select shapes ─────────────────────────────────────────────────────

const LIST_SELECT = {
  id: true,
  type: true,
  name: true,
  config: true,
  enabled: true,
  verifiedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.AlertChannelSelect;

const DETAIL_SELECT = {
  id: true,
  type: true,
  name: true,
  config: true,
  enabled: true,
  verifiedAt: true,
  createdAt: true,
  updatedAt: true,
  monitorBindings: { select: { monitorId: true } },
} satisfies Prisma.AlertChannelSelect;

type ListRow = Prisma.AlertChannelGetPayload<{ select: typeof LIST_SELECT }>;
type DetailRow = Prisma.AlertChannelGetPayload<{ select: typeof DETAIL_SELECT }>;

// ─── Row → DTO mappers ────────────────────────────────────────────────────────

function toItem(row: ListRow): AlertChannelItem {
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    config: row.config as Record<string, unknown>,
    enabled: row.enabled,
    verifiedAt: row.verifiedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toDetail(row: DetailRow): AlertChannelDetail {
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    config: row.config as Record<string, unknown>,
    enabled: row.enabled,
    verifiedAt: row.verifiedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    boundMonitorIds: row.monitorBindings.map((b) => b.monitorId),
  };
}

/** Channel types that require a paid plan capability. */
const GATED_TYPES: Partial<Record<AlertChannelType, "sms" | "voice">> = {
  SMS: "sms",
  VOICE: "voice",
};

/**
 * Integration-backed channel types: each stores `{ integrationId }` pointing at
 * a per-provider integration row, and each has a real transport in the worker.
 *
 * One registry drives three things that must never disagree: which configs are
 * validated at write time, which channels the test endpoint can exercise, and
 * which types the UI offers a test button for. `validate` and `send` share the
 * same resolver the worker's transport uses, so "saved successfully" and
 * "delivers" cannot drift apart.
 *
 * Kept in sync with the worker's transport map (apps/worker/src/index.ts). A
 * type absent here records a FAILED delivery rather than a phantom success.
 */
interface ChannelProvider {
  label: string;
  /** Resolve the credential, throwing if the config cannot deliver. */
  resolve(prisma: PrismaClient, organizationId: string, config: unknown): Promise<unknown>;
  send(
    prisma: PrismaClient,
    organizationId: string,
    config: unknown,
    event: IntegrationEvent,
    fetchImpl?: FetchLike,
  ): Promise<DeliveryResult>;
}

const INTEGRATION_CHANNELS: Partial<Record<AlertChannelType, ChannelProvider>> = {
  SLACK: {
    label: "Slack",
    resolve: resolveSlackWebhookUrl,
    async send(prisma, organizationId, config, event, fetchImpl) {
      const url = await resolveSlackWebhookUrl(prisma, organizationId, config);
      return SlackNotifier.send(url, event, { fetchImpl });
    },
  },
  DISCORD: {
    label: "Discord",
    resolve: resolveDiscordWebhookUrl,
    async send(prisma, organizationId, config, event, fetchImpl) {
      const url = await resolveDiscordWebhookUrl(prisma, organizationId, config);
      return DiscordNotifier.send(url, event, { fetchImpl });
    },
  },
  TELEGRAM: {
    label: "Telegram",
    resolve: resolveTelegramCredentials,
    async send(prisma, organizationId, config, event, fetchImpl) {
      const { botToken, chatId } = await resolveTelegramCredentials(prisma, organizationId, config);
      return TelegramNotifier.send(botToken, chatId, event, { fetchImpl });
    },
  },
  MICROSOFT_TEAMS: {
    label: "Microsoft Teams",
    resolve: resolveMsTeamsWebhookUrl,
    async send(prisma, organizationId, config, event, fetchImpl) {
      const url = await resolveMsTeamsWebhookUrl(prisma, organizationId, config);
      return MsTeamsNotifier.send(url, event, { fetchImpl });
    },
  },
};

const TESTABLE_TYPES = Object.keys(INTEGRATION_CHANNELS) as AlertChannelType[];

// ─── Factory ──────────────────────────────────────────────────────────────────

export function createAlertChannelService(deps: {
  prisma: PrismaClient;
  auditLogs: AuditLogService;
  planLimits: PlanLimitsService;
  /** Injected in tests; defaults to the notifier's own hardened HTTP path. */
  fetchImpl?: FetchLike;
  /**
   * The real monitor-alert queue. Absent in tests that never exercise a
   * queue-backed test send, and absent if Redis is unconfigured — in which
   * case a test for EMAIL/WEBHOOK answers 503 rather than pretending.
   */
  alertQueue?: AlertEnqueuer;
}): AlertChannelService {
  const { prisma, auditLogs, planLimits } = deps;

  /**
   * Validate provider-specific config before it is persisted.
   *
   * Deliberately narrow: only types with a real transport are checked. Applying
   * new rules to EMAIL/WEBHOOK/etc. would reject existing rows on an unrelated
   * edit (a rename would fail on config saved before the rule existed), so
   * those stay permissive until each gets a transport of its own.
   *
   * Each provider reuses the exact resolver its transport calls at send time,
   * so "valid at write time" and "deliverable at send time" cannot drift apart.
   */
  async function assertValidConfig(
    organizationId: string,
    type: AlertChannelType,
    config: Record<string, unknown>,
  ): Promise<void> {
    const provider = INTEGRATION_CHANNELS[type];
    if (!provider) return;
    try {
      await provider.resolve(prisma, organizationId, config);
    } catch (err) {
      throw new AppError(
        "validation_failed",
        err instanceof Error ? err.message : `Invalid ${provider.label} channel configuration.`,
      );
    }
  }

  async function loadDetail(
    organizationId: string,
    channelId: string,
  ): Promise<AlertChannelDetail | null> {
    const row = await prisma.alertChannel.findFirst({
      where: { id: channelId, organizationId, deletedAt: null },
      select: DETAIL_SELECT,
    });
    return row ? toDetail(row) : null;
  }

  return {
    async list(organizationId, query) {
      const cursor = parseCursor(query.cursor);

      const conditions: Prisma.AlertChannelWhereInput[] = [{ organizationId, deletedAt: null }];
      if (query.type) conditions.push({ type: query.type });
      if (cursor) conditions.push(afterCursorDesc(cursor));

      const rows = await prisma.alertChannel.findMany({
        where: { AND: conditions },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: query.limit + 1,
        select: LIST_SELECT,
      });

      return buildPage(rows.map(toItem), query.limit);
    },

    get: (organizationId, channelId) => loadDetail(organizationId, channelId),

    async create(organizationId, input, actor) {
      // Check plan capability for gated channel types.
      const requiredCapability = GATED_TYPES[input.type];
      if (requiredCapability) {
        await planLimits.assertCapability(organizationId, requiredCapability);
      }
      await assertValidConfig(organizationId, input.type, input.config);

      const channel = await prisma.alertChannel.create({
        data: {
          organizationId,
          type: input.type,
          name: input.name,
          config: input.config as Prisma.JsonObject,
          createdById: actor.userId ?? undefined,
        },
        select: DETAIL_SELECT,
      });

      await auditLogs.log({
        organizationId,
        actorId: actor.userId,
        actorType: actor.actorType,
        action: "alert_channel.created",
        resourceType: "alertChannel",
        resourceId: channel.id,
      });

      return toDetail(channel);
    },

    async update(organizationId, channelId, input, actor) {
      const existing = await prisma.alertChannel.findFirst({
        where: { id: channelId, organizationId, deletedAt: null },
        select: { id: true, type: true, config: true },
      });
      if (!existing) return null;

      // If changing type, check capability for the new type.
      if (input.type && input.type !== existing.type) {
        const requiredCapability = GATED_TYPES[input.type];
        if (requiredCapability) {
          await planLimits.assertCapability(organizationId, requiredCapability);
        }
      }

      // Validate against the post-update shape, not just the supplied fields:
      // switching type onto a config written for the old type must fail too.
      if (input.type !== undefined || input.config !== undefined) {
        await assertValidConfig(
          organizationId,
          input.type ?? existing.type,
          input.config ?? (existing.config as Record<string, unknown>),
        );
      }

      const data: Prisma.AlertChannelUpdateInput = { updatedById: actor.userId ?? undefined };
      if (input.name !== undefined) data.name = input.name;
      if (input.type !== undefined) data.type = input.type;
      if (input.config !== undefined) data.config = input.config as Prisma.JsonObject;

      // Moving the destination invalidates any verification of the old one, in
      // the SAME statement that moves it — so there is no instant where the row
      // advertises a verified destination it has never tested. A rename does
      // not qualify, and neither does a PATCH that re-sends an identical
      // config: both would cost the operator a re-test for nothing.
      const destinationMoved =
        (input.type !== undefined && input.type !== existing.type) ||
        (input.config !== undefined &&
          !sameDestination(existing.config, input.config as Record<string, unknown>));
      if (destinationMoved) {
        data.verifiedAt = null;
        data.destinationRevision = { increment: 1 };
      }

      await prisma.alertChannel.update({ where: { id: channelId }, data });

      await auditLogs.log({
        organizationId,
        actorId: actor.userId,
        actorType: actor.actorType,
        action: "alert_channel.updated",
        resourceType: "alertChannel",
        resourceId: channelId,
      });

      return loadDetail(organizationId, channelId);
    },

    async enable(organizationId, channelId, actor) {
      const existing = await prisma.alertChannel.findFirst({
        where: { id: channelId, organizationId, deletedAt: null },
        select: { id: true, enabled: true },
      });
      if (!existing) return null;

      if (!existing.enabled) {
        await prisma.alertChannel.update({
          where: { id: channelId },
          data: { enabled: true, updatedById: actor.userId ?? undefined },
        });
        await auditLogs.log({
          organizationId,
          actorId: actor.userId,
          actorType: actor.actorType,
          action: "alert_channel.enabled",
          resourceType: "alertChannel",
          resourceId: channelId,
        });
      }

      return loadDetail(organizationId, channelId);
    },

    async disable(organizationId, channelId, actor) {
      const existing = await prisma.alertChannel.findFirst({
        where: { id: channelId, organizationId, deletedAt: null },
        select: { id: true, enabled: true },
      });
      if (!existing) return null;

      if (existing.enabled) {
        await prisma.alertChannel.update({
          where: { id: channelId },
          data: { enabled: false, updatedById: actor.userId ?? undefined },
        });
        await auditLogs.log({
          organizationId,
          actorId: actor.userId,
          actorType: actor.actorType,
          action: "alert_channel.disabled",
          resourceType: "alertChannel",
          resourceId: channelId,
        });
      }

      return loadDetail(organizationId, channelId);
    },

    async remove(organizationId, channelId, actor) {
      const result = await prisma.alertChannel.updateMany({
        where: { id: channelId, organizationId, deletedAt: null },
        data: { deletedAt: new Date(), deletedById: actor.userId ?? undefined },
      });
      if (result.count === 0) return false;

      await auditLogs.log({
        organizationId,
        actorId: actor.userId,
        actorType: actor.actorType,
        action: "alert_channel.deleted",
        resourceType: "alertChannel",
        resourceId: channelId,
      });
      return true;
    },

    /**
     * Send a real test notification and report the outcome synchronously.
     *
     * A deliberate exception to the queue-first rule (ADR-003): the whole point
     * of a test button is to answer "did that work?" while the operator is
     * looking at it. Enqueueing would return 202 and leave them guessing, since
     * NotificationDelivery has no UI to check. The send is bounded by the
     * notifier's own timeout, and nothing is written until Slack answers.
     */
    async test(organizationId, channelId, actor) {
      const channel = await prisma.alertChannel.findFirst({
        where: { id: channelId, organizationId, deletedAt: null },
        // destinationRevision identifies the destination about to be tested.
        select: { id: true, type: true, name: true, config: true, destinationRevision: true },
      });
      if (!channel) return null;

      const provider = INTEGRATION_CHANNELS[channel.type];
      if (!provider) {
        // Queue-backed types (EMAIL, WEBHOOK) have no synchronous provider here
        // because their transport lives in the worker. Put the test on the real
        // alert queue instead of refusing it.
        if (QUEUED_TEST_TYPES.includes(channel.type)) {
          return queueTestSend(organizationId, channel.id, actor);
        }
        throw new AppError(
          "bad_request",
          `${channel.type} channels cannot deliver yet, so there is nothing to test. ` +
            `Only ${[...TESTABLE_TYPES, ...QUEUED_TEST_TYPES].join(", ")} channels send real ` +
            `notifications in this build.`,
        );
      }

      const event: IntegrationEvent = {
        event: "test",
        title: `Test alert from ${channel.name}`,
        summary: "If you can read this, this channel can page you. No incident was created.",
        timestamp: new Date().toISOString(),
      };

      const result = await provider
        .send(prisma, organizationId, channel.config, event, deps.fetchImpl)
        .catch((err: unknown) => {
          // A resolve failure (missing/unknown integration) is a config problem,
          // not a provider outage — report it as such rather than as a send error.
          throw new AppError(
            "validation_failed",
            err instanceof Error ? err.message : `Invalid ${provider.label} channel configuration.`,
          );
        });

      if (!result.ok) {
        // Surface what the provider actually said — a revoked webhook and a
        // malformed payload need very different fixes from the operator.
        // Telegram errors are token-scrubbed by TelegramNotifier before here.
        throw new AppError(
          "bad_request",
          `${provider.label} rejected the test message (HTTP ${result.status}): ${result.error ?? "unknown error"}`,
        );
      }

      // Same guard as the queued path: the send took real time, during which
      // the channel could have been pointed somewhere else. An unconditional
      // update here would mark the new destination verified on the strength of
      // a message delivered to the old one.
      const at = new Date();
      const verified = await recordChannelVerified(
        prisma,
        { channelId, organizationId, destinationRevision: channel.destinationRevision },
        at,
      );

      await auditLogs.log({
        organizationId,
        actorId: actor.userId,
        actorType: actor.actorType,
        action: "alert_channel.tested",
        resourceType: "alertChannel",
        resourceId: channelId,
        metadata: { verified },
      });

      return { outcome: "accepted", verifiedAt: verified ? at : null };
    },

    async getTestStatus(organizationId, deliveryId) {
      const row = await prisma.notificationDelivery.findFirst({
        // Scoped by organizationId, not just id: the delivery id arrives from
        // the client, so an unscoped read would expose another tenant's send.
        where: { id: deliveryId, organizationId },
        select: {
          id: true,
          status: true,
          lastError: true,
          providerMessageId: true,
          attempts: true,
          createdAt: true,
          sentAt: true,
          channelId: true,
        },
      });
      if (!row) return null;

      // Strictly read-only.
      //
      // An earlier version stamped verifiedAt here, on first observation of
      // acceptance. Two things were wrong with that. A GET mutated state, so
      // whether a channel ended up verified depended on someone keeping the
      // dashboard open long enough to poll. And the stamp was unconditional, so
      // a result arriving for address A would verify whatever the channel held
      // by then — including a replacement address B that had never been tested.
      // The worker records acceptance now, against the exact configuration it
      // sent to (recordChannelVerified).
      const state = TEST_STATE_BY_STATUS[row.status];

      return {
        deliveryId: row.id,
        state,
        error: state === "failed" ? row.lastError : null,
        providerMessageId: row.providerMessageId,
        attempts: row.attempts,
        queuedAt: row.createdAt,
        sentAt: row.sentAt,
      };
    },
  };

  /**
   * Record a durable delivery row, then enqueue it on the real alert queue.
   *
   * Row first, job second — the same ordering the incident dispatcher uses, so
   * a crash between the two leaves a visible PENDING row rather than a silent
   * loss. `attempts: 1` because an operator pressing "test" wants one answer,
   * not five retries spread over minutes.
   */
  async function queueTestSend(
    organizationId: string,
    channelId: string,
    actor: AlertChannelActor,
  ): Promise<TestSendResult> {
    if (!deps.alertQueue) {
      throw new AppError(
        "service_unavailable",
        "Test sends are unavailable right now because the alert queue is not configured.",
      );
    }

    const delivery = await prisma.notificationDelivery.create({
      data: { organizationId, channelId, incidentId: null, status: "PENDING", attempts: 0 },
      select: { id: true, createdAt: true },
    });

    await deps.alertQueue.add(
      ALERT_TEST_JOB_NAME,
      {
        deliveryId: delivery.id,
        incidentId: null,
        channelId,
        organizationId,
        // Not "opened": the job on the queue says what it actually is.
        kind: "test" as const,
      },
      { attempts: 1 },
    );

    await auditLogs.log({
      organizationId,
      actorId: actor.userId,
      actorType: actor.actorType,
      action: "alert_channel.test_queued",
      resourceType: "alertChannel",
      resourceId: channelId,
      metadata: { deliveryId: delivery.id },
    });

    return { outcome: "queued", deliveryId: delivery.id, queuedAt: delivery.createdAt };
  }
}

/**
 * Whether two channel configs describe the same destination.
 *
 * Key order is not meaningful in JSON, and PATCHing an unchanged config is
 * common (the edit form submits every field), so a naive inequality check would
 * unverify channels on edits that moved nothing.
 */
function sameDestination(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/**
 * NotificationDelivery status → the four states a test send is shown as.
 * Keyed by the enum (not `string`) so adding a status is a compile error here
 * rather than an `undefined` state in the UI.
 */
const TEST_STATE_BY_STATUS: Record<NotificationStatus, TestSendState> = {
  PENDING: "queued",
  SENDING: "sending",
  // Both mean "the provider took it". DELIVERED additionally implies provider
  // feedback confirmed handoff, which nothing observes yet — so for display
  // purposes they collapse, and neither is shown as "received".
  SENT: "accepted",
  DELIVERED: "accepted",
  FAILED: "failed",
  BOUNCED: "failed",
  // Unreachable for a test send: SUPPRESSED is only written by the per-incident
  // channel dispatch, and a test send never goes through it (queueTestSend
  // writes its own row). Mapped to "failed" rather than "accepted" so that if
  // it ever did appear, the UI would not claim a send that did not happen.
  SUPPRESSED: "failed",
};
