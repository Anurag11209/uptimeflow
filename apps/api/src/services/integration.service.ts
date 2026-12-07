import { buildPage, type Page } from "@backend-uptime/shared";
import { afterCursorDesc, parseCursor } from "./cursor.js";
import type { AuditLogService } from "./audit-log.service.js";

export interface IntegrationActor {
  userId: string | null;
  actorType: "user" | "api_key";
  ipAddress?: string | null;
  userAgent?: string | null;
}

type Row = Record<string, unknown> & { id: string; createdAt: Date };

/**
 * Structural slice of a Prisma model delegate (slackIntegration, etc.). The
 * concrete delegates are passed in cast to this shape so one service body
 * drives CRUD for every provider table.
 */
export interface IntegrationDelegate {
  findMany(args: unknown): Promise<Row[]>;
  findFirst(args: unknown): Promise<Row | null>;
  create(args: unknown): Promise<Row>;
  update(args: unknown): Promise<Row>;
}

/**
 * The two writes that have to agree, bound to one transaction.
 *
 * Moving an integration's endpoint and invalidating the verification of every
 * channel pointing at it are a single fact about the system. Committed
 * separately there is a window — however brief — in which the new endpoint is
 * live while channels still advertise a verification earned against the old
 * one. An operator reading the dashboard in that window is told a destination
 * is proven when nothing has ever been delivered to it.
 */
export interface IntegrationTransactionScope {
  /** The integration delegate bound to the transaction. */
  delegate: IntegrationDelegate;
  /**
   * Invalidates referencing channels through the TRANSACTION-SCOPED client, so
   * it commits with the endpoint change or not at all.
   */
  invalidate: (organizationId: string, integrationId: string) => Promise<number>;
}

export type IntegrationTransactionRunner = <T>(
  fn: (scope: IntegrationTransactionScope) => Promise<T>,
) => Promise<T>;

export interface IntegrationListQuery {
  limit: number;
  cursor?: string;
}

export interface IntegrationServiceConfig<TSummary, TCreate, TUpdate> {
  auditLogs?: AuditLogService;
  delegate: IntegrationDelegate;
  /** Prisma select for read queries (must include id + createdAt for paging). */
  select: Record<string, true>;
  /** Audit + RBAC resource label, e.g. "slack_integration". */
  resourceLabel: string;
  toSummary: (row: Row) => TSummary;
  createData: (input: TCreate, ctx: { organizationId: string; actor: IntegrationActor }) => Record<string, unknown>;
  updateData: (input: TUpdate, actor: IntegrationActor) => Record<string, unknown>;
  /**
   * Fields whose change moves where messages actually land — the webhook URL,
   * the bot token, the signing secret. `name` and `enabled` are not among them:
   * neither changes the destination, and treating them as such would throw away
   * a channel's verification for a rename.
   */
  destinationFields?: string[];
  /**
   * Runs a destination-moving write together with its invalidation in ONE
   * transaction.
   *
   * Required whenever `destinationFields` is declared — enforced at
   * construction, because a provider that declared the fields and forgot the
   * runner would silently reintroduce the split-commit window rather than fail
   * loudly. An integration's endpoint IS the destination of every channel
   * referencing it, and those rows cannot notice on their own.
   */
  runInTransaction?: IntegrationTransactionRunner;
}

export interface IntegrationService<TSummary, TCreate, TUpdate> {
  list(organizationId: string, query: IntegrationListQuery): Promise<Page<TSummary>>;
  get(organizationId: string, id: string): Promise<TSummary | null>;
  create(organizationId: string, input: TCreate, actor: IntegrationActor): Promise<TSummary>;
  update(organizationId: string, id: string, input: TUpdate, actor: IntegrationActor): Promise<TSummary | null>;
  remove(organizationId: string, id: string, actor: IntegrationActor): Promise<boolean>;
  /** Bare existence check (org-scoped, not soft-deleted) for the test endpoint. */
  exists(organizationId: string, id: string): Promise<boolean>;
}

/**
 * Generic CRUD for an outbound integration provider table. Tenant-scoped on
 * every query (organizationId in the where-clause), soft-deleting, with one
 * audit entry per mutation. Reused by the Slack/Discord/Webhook routers.
 */
export function createIntegrationService<TSummary, TCreate, TUpdate>(
  prismaAudit: { auditLogs?: AuditLogService },
  config: IntegrationServiceConfig<TSummary, TCreate, TUpdate>,
): IntegrationService<TSummary, TCreate, TUpdate> {
  const { delegate, select, resourceLabel, toSummary } = config;
  const auditLogs = config.auditLogs ?? prismaAudit.auditLogs;

  // Fail at wiring time, not at the first endpoint edit in production.
  if (config.destinationFields?.length && !config.runInTransaction) {
    throw new Error(
      `${resourceLabel}: destinationFields declared without runInTransaction — ` +
        "a destination change and its invalidation must commit together.",
    );
  }

  async function audit(action: string, organizationId: string, id: string, actor: IntegrationActor): Promise<void> {
    await auditLogs?.log({
      organizationId,
      actorId: actor.userId,
      actorType: actor.actorType,
      action: `${resourceLabel}.${action}`,
      resourceType: "alertChannel",
      resourceId: id,
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    });
  }

  return {
    async list(organizationId, query) {
      const cursor = parseCursor(query.cursor);
      const where: Record<string, unknown> = { organizationId, deletedAt: null };
      const rows = await delegate.findMany({
        where: cursor ? { AND: [where, afterCursorDesc(cursor)] } : where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: query.limit + 1,
        select,
      });
      return buildPageSummaries(rows, query.limit, toSummary);
    },

    async get(organizationId, id) {
      const row = await delegate.findFirst({ where: { id, organizationId, deletedAt: null }, select });
      return row ? toSummary(row) : null;
    },

    async create(organizationId, input, actor) {
      const row = await delegate.create({ data: config.createData(input, { organizationId, actor }), select });
      await audit("created", organizationId, row.id, actor);
      return toSummary(row);
    },

    async update(organizationId, id, input, actor) {
      const existing = await delegate.findFirst({ where: { id, organizationId, deletedAt: null }, select: { id: true } });
      if (!existing) return null;
      const data = config.updateData(input, actor);

      // A PATCH that re-sends an identical endpoint still counts as a move. We
      // cannot tell without reading the old value, and erring toward one extra
      // re-test is far cheaper than leaving a stale verification standing.
      const destinationMoved = config.destinationFields?.some((f) => data[f] !== undefined) ?? false;

      const row =
        destinationMoved && config.runInTransaction
          ? await config.runInTransaction(async (scope) => {
              const updated = await scope.delegate.update({ where: { id }, data, select });
              // Same transaction. If this throws, the endpoint change rolls
              // back with it — there is no committed state in which the new
              // endpoint is live and the old verification still stands.
              await scope.invalidate(organizationId, id);
              return updated;
            })
          : await delegate.update({ where: { id }, data, select });

      // Audited only after the transaction has committed, for two reasons. An
      // audit row now means the change really happened. And the audit write can
      // no longer land BETWEEN the endpoint change and the invalidation, which
      // is exactly where it used to open the window this closes.
      await audit("updated", organizationId, id, actor);
      return toSummary(row);
    },

    async remove(organizationId, id, actor) {
      const existing = await delegate.findFirst({ where: { id, organizationId, deletedAt: null }, select: { id: true } });
      if (!existing) return false;
      const softDelete = { deletedAt: new Date(), deletedById: actor.userId };

      // Deletion removes the destination outright, so every channel pointing
      // here becomes unverifiable — and must stop claiming otherwise in the
      // same commit that removes it.
      if (config.runInTransaction) {
        await config.runInTransaction(async (scope) => {
          await scope.delegate.update({ where: { id }, data: softDelete, select: { id: true } });
          await scope.invalidate(organizationId, id);
          return undefined;
        });
      } else {
        await delegate.update({ where: { id }, data: softDelete, select: { id: true } });
      }

      await audit("deleted", organizationId, id, actor);
      return true;
    },

    async exists(organizationId, id) {
      const row = await delegate.findFirst({ where: { id, organizationId, deletedAt: null }, select: { id: true } });
      return row !== null;
    },
  };
}

/** buildPage wants `{id, createdAt}`; map rows to summaries while keeping the cursor keys. */
function buildPageSummaries<TSummary>(
  rows: Row[],
  limit: number,
  toSummary: (row: Row) => TSummary,
): Page<TSummary> {
  const page = buildPage(
    rows.map((r) => ({ id: r.id, createdAt: r.createdAt, summary: toSummary(r) })),
    limit,
  );
  return { items: page.items.map((p) => p.summary), nextCursor: page.nextCursor };
}
