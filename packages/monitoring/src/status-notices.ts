import type { Prisma, PrismaClient } from "@backend-uptime/db";
import { emailJobId, enqueueEmail, type EmailJob, type EmailQueue } from "@backend-uptime/notifications";
import { openedWhileFlapping } from "./flapping.js";
import { downFingerprint } from "./incident-fingerprint.js";

/**
 * Automatic written incident notices (opt-in per status page).
 *
 * A status page that sets `autoIncidentNotices` gets one public notice per
 * monitor incident behind any of its components, and the monitor's recovery
 * resolves that same notice. Everything here is idempotent, because the
 * events that drive it are not exactly-once: a check job is retried after an
 * infrastructure error, two probe regions can report the same transition at the
 * same moment, and the open and the recovery of a short outage can be processed
 * concurrently. The guarantees come from the database, not from timing:
 *
 *   - one notice per (page, monitor incident): unique (statusPageId,
 *     sourceIncidentId), so a second publisher loses on the index;
 *   - one automatic opening and one automatic resolution per notice: unique
 *     (incidentId, automation) on the updates;
 *   - resolution claims the notice with a conditional UPDATE (status is not
 *     RESOLVED yet) inside the same transaction as its update row, so two
 *     concurrent recoveries serialize on the row lock and the second sees it
 *     already resolved.
 *
 * Manual work is never overwritten. Automation only ever creates a notice and
 * appends updates; it never rewrites a title or an update body. A notice
 * somebody already resolved by hand gets no second resolution, and one somebody
 * reopened after the automatic resolution stays open.
 *
 * Opening is durable. The check that opens the incident publishes best-effort
 * (a failure there never fails a check), and no later check opens the same
 * incident again. So every check that finds the monitor still down calls
 * `monitorStillDown` (pipeline.ts), which publishes what the open incident
 * still lacks: the opening check's notice if its publish failed, or the notice
 * of a page that opted in during the outage. In the usual case nothing is
 * missing and that costs one indexed read. An incident opened while its
 * monitor was flapping publishes nothing.
 *
 * Resolution is durable. The recovery resolves its notices best-effort (a
 * failure there never fails a check), and a retried or later check reloads a
 * monitor that is already up, so it never sees the recovery again. A notice
 * whose resolution was lost that way is completed by the reconciler
 * (`createStatusNoticeReconciler`, run periodically by the worker), which uses
 * the same claim, unique index and email job ids — so across both paths a
 * notice is resolved, and its subscribers told, exactly once.
 *
 * Public copy is built from the components' public names and fixed wording. The
 * monitor's own name, its target URL, the raw probe error and any internal
 * incident notes never reach these strings.
 */

/** What a notice says. Only public component names go in. */
export interface AutoNoticeCopy {
  title: string;
  openedBody: string;
  resolvedBody: string;
}

const MAX_NAMES_SHOWN = 3;
const MAX_NAME_LENGTH = 80;

function clip(name: string): string {
  const trimmed = name.replace(/\s+/g, " ").trim();
  return trimmed.length > MAX_NAME_LENGTH ? `${trimmed.slice(0, MAX_NAME_LENGTH - 1).trimEnd()}…` : trimmed;
}

/** "A", "A and B", "A, B and C", "A, B, C and 2 more". */
export function joinComponentNames(names: string[]): string {
  const unique = [...new Set(names.map(clip).filter(Boolean))];
  if (unique.length === 0) return "a service";
  if (unique.length === 1) return unique[0]!;
  if (unique.length <= MAX_NAMES_SHOWN) {
    return `${unique.slice(0, -1).join(", ")} and ${unique[unique.length - 1]}`;
  }
  return `${unique.slice(0, MAX_NAMES_SHOWN).join(", ")} and ${unique.length - MAX_NAMES_SHOWN} more`;
}

const TITLE_PREFIX = "Service disruption: ";

/**
 * Fixed, number-neutral wording around one subject (the joined component
 * names), so "Search and Discovery" reads right whether it is one component or
 * two.
 */
function copyFor(subject: string): AutoNoticeCopy {
  return {
    title: `${TITLE_PREFIX}${subject}`,
    openedBody:
      `We are investigating a disruption affecting ${subject}. ` +
      "This notice was posted automatically by our monitoring, and we will update it when service is restored.",
    resolvedBody:
      `Service has been restored for ${subject}. ` +
      "This notice was resolved automatically when our monitoring confirmed the recovery.",
  };
}

export function autoNoticeCopy(componentNames: string[]): AutoNoticeCopy {
  return copyFor(joinComponentNames(componentNames));
}

/**
 * The subject an automatic notice opened with, read back from its title, so the
 * resolution names exactly what the opening named even if a component was
 * renamed or unlinked in between.
 */
function subjectOfTitle(title: string): string | null {
  return title.startsWith(TITLE_PREFIX) ? title.slice(TITLE_PREFIX.length) : null;
}

export interface StatusNoticeEvent {
  statusPageId: string;
  pageSlug: string;
  pageName: string;
  noticeId: string;
  updateId: string;
  title: string;
  phase: "opened" | "resolved";
  statusLabel: "INVESTIGATING" | "RESOLVED";
  body: string;
}

/** Tells the page's subscribers. Best-effort: a failure never undoes a notice. */
export interface StatusNoticeNotifier {
  notify(event: StatusNoticeEvent): Promise<void>;
}

export interface StatusNoticeLogger {
  info(payload: Record<string, unknown>, message: string): void;
  warn(payload: Record<string, unknown>, message: string): void;
}

export interface StatusNoticeResult {
  /** Notices this call created. */
  published: number;
  /** Notices this call resolved. */
  resolved: number;
  /** Notices another publisher (or a person) had already created/resolved. */
  alreadyDone: number;
}

export interface StatusNoticePublisher {
  /**
   * A monitor incident is open: publish its notice on each opted-in page that
   * lacks one. Called by the check that opened it; idempotent and, when
   * nothing is missing, reads only. Publishes nothing for an incident that is
   * resolved or that was opened while its monitor was flapping.
   */
  incidentOpened(incidentId: string): Promise<StatusNoticeResult>;
  /**
   * A check found the monitor still down, or down again during a recovery:
   * publish its open incident's notice on any opted-in page that still lacks
   * it, as incidentOpened would. One read when no page does, which is every
   * check of an ongoing outage in the usual case.
   */
  monitorStillDown(monitor: { id: string; organizationId: string }): Promise<StatusNoticeResult>;
  /** A monitor incident resolved: resolve the notices it published. */
  incidentResolved(incidentId: string): Promise<StatusNoticeResult>;
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "P2002";
}

const empty = (): StatusNoticeResult => ({ published: 0, resolved: 0, alreadyDone: 0 });

/** An automatic notice as the resolvers read it. */
interface ResolvableNotice {
  id: string;
  title: string;
  statusPage: { id: string; slug: string; name: string };
}

/**
 * Resolving a notice, shared by the publisher (at the recovery) and the
 * reconciler (afterwards), so both write the same resolution, claim it the same
 * way and email subscribers under the same job ids.
 */
function noticeResolution(deps: {
  prisma: PrismaClient;
  notifier?: StatusNoticeNotifier;
  logger?: StatusNoticeLogger;
  now: () => Date;
}) {
  const { prisma, notifier, logger, now } = deps;

  async function notify(event: StatusNoticeEvent): Promise<void> {
    if (!notifier) return;
    try {
      await notifier.notify(event);
    } catch (err) {
      logger?.warn(
        { noticeId: event.noticeId, phase: event.phase, err: err instanceof Error ? err.message : String(err) },
        "status notice subscriber notification failed",
      );
    }
  }

  /**
   * Public names of the page's components driven by the incident's monitor —
   * only the page's own organization's monitor counts, the same rule the
   * public page applies when it reads component health.
   */
  async function componentNamesFor(statusPageId: string, incidentId: string): Promise<string[]> {
    const incident = await prisma.incident.findUnique({
      where: { id: incidentId },
      select: { monitorId: true, organizationId: true },
    });
    if (!incident?.monitorId) return [];
    const rows = await prisma.statusPageComponent.findMany({
      where: {
        statusPageId,
        monitorId: incident.monitorId,
        monitor: { organizationId: incident.organizationId },
      },
      orderBy: [{ position: "asc" }, { createdAt: "asc" }],
      select: { name: true },
    });
    return rows.map((r) => r.name);
  }

  /**
   * Resolve one automatic notice of a resolved monitor incident, at most once.
   * Returns the id of the resolution it wrote, or null when there was nothing
   * to do (already resolved — by automation, a person or a concurrent
   * resolver — or resolved by automation once and reopened by a person).
   * Subscribers are told only by the call that wrote the resolution.
   */
  async function resolveOne(notice: ResolvableNotice, incidentId: string): Promise<string | null> {
    const subject =
      subjectOfTitle(notice.title) ?? joinComponentNames(await componentNamesFor(notice.statusPage.id, incidentId));
    const body = copyFor(subject).resolvedBody;
    const resolvedAt = now();
    let updateId: string | null;
    try {
      updateId = await prisma.$transaction(async (tx) => {
        // Claim: only a notice that is still open. A concurrent resolver blocks
        // on the row lock here and then matches nothing.
        const claimed = await tx.statusPageIncident.updateMany({
          where: { id: notice.id, status: { not: "RESOLVED" } },
          data: { status: "RESOLVED", resolvedAt },
        });
        if (claimed.count === 0) return null;
        // Unique (incidentId, automation): if automation already resolved this
        // notice once and a person reopened it, this throws and the claim
        // above rolls back — their reopening stands.
        const update = await tx.statusPageIncidentUpdate.create({
          data: { incidentId: notice.id, status: "RESOLVED", body, automation: "RESOLVED", createdAt: resolvedAt },
          select: { id: true },
        });
        return update.id;
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      updateId = null;
    }
    if (updateId) {
      await notify({
        statusPageId: notice.statusPage.id,
        pageSlug: notice.statusPage.slug,
        pageName: notice.statusPage.name,
        noticeId: notice.id,
        updateId,
        title: notice.title,
        phase: "resolved",
        statusLabel: "RESOLVED",
        body,
      });
    }
    return updateId;
  }

  return { notify, resolveOne };
}

export function createStatusNoticePublisher(deps: {
  prisma: PrismaClient;
  notifier?: StatusNoticeNotifier;
  logger?: StatusNoticeLogger;
  now?: () => Date;
}): StatusNoticePublisher {
  const { prisma, logger } = deps;
  const now = deps.now ?? (() => new Date());
  const { notify, resolveOne } = noticeResolution({ prisma, notifier: deps.notifier, logger, now });

  /** Resolve every unresolved automatic notice of a resolved monitor incident. */
  async function resolveNotices(incidentId: string): Promise<StatusNoticeResult> {
    const result = empty();
    const notices = await prisma.statusPageIncident.findMany({
      where: { sourceIncidentId: incidentId, statusPage: { deletedAt: null } },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        title: true,
        status: true,
        statusPage: { select: { id: true, slug: true, name: true } },
      },
    });

    for (const notice of notices) {
      if (notice.status !== "RESOLVED" && (await resolveOne(notice, incidentId))) result.resolved++;
      else result.alreadyDone++;
    }
    return result;
  }

  const publisher: StatusNoticePublisher = {
    async incidentOpened(incidentId) {
      const result = empty();
      const incident = await prisma.incident.findUnique({
        where: { id: incidentId },
        select: { id: true, organizationId: true, monitorId: true, status: true, startedAt: true },
      });
      // Only monitor incidents, and only while they are still open: a notice
      // for an outage that is already over would announce it and its recovery
      // in the same breath.
      if (!incident?.monitorId || incident.status === "RESOLVED") return result;

      const components = await prisma.statusPageComponent.findMany({
        where: {
          monitorId: incident.monitorId,
          // The monitor must belong to the page's organization (no cross-tenant
          // publishing), and the page must exist and have opted in.
          monitor: { organizationId: incident.organizationId },
          statusPage: { organizationId: incident.organizationId, deletedAt: null, autoIncidentNotices: true },
        },
        orderBy: [{ position: "asc" }, { createdAt: "asc" }],
        select: { name: true, statusPage: { select: { id: true, slug: true, name: true } } },
      });

      const pages = new Map<string, { id: string; slug: string; name: string; names: string[] }>();
      for (const c of components) {
        const page = pages.get(c.statusPage.id) ?? { ...c.statusPage, names: [] };
        page.names.push(c.name);
        pages.set(c.statusPage.id, page);
      }
      if (pages.size === 0) return result;

      // Pages that already carry this incident's notice: written by an earlier
      // call (the opening check, or a later check of the same outage) or by a
      // concurrent one. Skipping them keeps the call that every check of an
      // ongoing outage makes to reads only. Calls that race past this still
      // meet on the unique index below.
      const existing = await prisma.statusPageIncident.findMany({
        where: { sourceIncidentId: incident.id, statusPageId: { in: [...pages.keys()] } },
        select: { statusPageId: true },
      });
      for (const { statusPageId } of existing) {
        if (pages.delete(statusPageId)) result.alreadyDone++;
      }
      if (pages.size === 0) return result;

      // An incident opened while its monitor was flapping paged nobody, so it
      // announces nothing either, however often a later check asks.
      if (await openedWhileFlapping(prisma, incident.id)) return result;

      for (const page of pages.values()) {
        const copy = autoNoticeCopy(page.names);
        try {
          // Notice and its first update in one statement (one transaction).
          const notice = await prisma.statusPageIncident.create({
            data: {
              statusPageId: page.id,
              sourceIncidentId: incident.id,
              title: copy.title,
              status: "INVESTIGATING",
              impact: "MAJOR",
              startedAt: incident.startedAt,
              updates: {
                create: { status: "INVESTIGATING", body: copy.openedBody, automation: "OPENED" },
              },
            },
            select: { id: true, title: true, updates: { select: { id: true } } },
          });
          result.published++;
          logger?.info(
            { statusPageId: page.id, noticeId: notice.id, incidentId: incident.id },
            "status notice published automatically",
          );
          await notify({
            statusPageId: page.id,
            pageSlug: page.slug,
            pageName: page.name,
            noticeId: notice.id,
            updateId: notice.updates[0]?.id ?? notice.id,
            title: notice.title,
            phase: "opened",
            statusLabel: "INVESTIGATING",
            body: copy.openedBody,
          });
        } catch (err) {
          if (!isUniqueViolation(err)) throw err;
          result.alreadyDone++;
        }
      }

      // The recovery may have been processed while the notices above were being
      // written; it would then have found nothing to resolve. Re-read the
      // incident AFTER our inserts committed: if it is resolved now, resolve
      // here. (Either the recovery saw our notice, or we see its resolution.)
      const fresh = await prisma.incident.findUnique({ where: { id: incident.id }, select: { status: true } });
      if (fresh?.status === "RESOLVED") {
        const late = await resolveNotices(incident.id);
        result.resolved += late.resolved;
        result.alreadyDone += late.alreadyDone;
      }
      return result;
    },

    async monitorStillDown(monitor) {
      // One read decides whether anything is missing. It returns the monitor's
      // open incident only while a page incidentOpened would publish on (the
      // monitor's organization, not deleted, opted in) lacks that incident's
      // notice. Both sides find the incident by the dedupe key it holds while
      // open: one index lookup, however many incidents the monitor has had. So
      // it finds nothing when no page opted in, when every page has the notice,
      // or when no incident is open, which is every check of an ongoing outage
      // in the usual case.
      const open = {
        monitorId: monitor.id,
        fingerprint: downFingerprint(monitor.id),
        status: { not: "RESOLVED" },
      } satisfies Prisma.IncidentWhereInput;
      const incident = await prisma.incident.findFirst({
        where: {
          ...open,
          organizationId: monitor.organizationId,
          monitor: {
            organizationId: monitor.organizationId,
            statusComponents: {
              some: {
                statusPage: {
                  organizationId: monitor.organizationId,
                  deletedAt: null,
                  autoIncidentNotices: true,
                  incidents: { none: { sourceIncident: open } },
                },
              },
            },
          },
        },
        select: { id: true },
      });
      if (!incident) return empty();
      // An incident opened while flapping announces nothing. incidentOpened
      // checks that too; asking first keeps each check of such an outage at two
      // reads.
      if (await openedWhileFlapping(prisma, incident.id)) return empty();

      const result = await publisher.incidentOpened(incident.id);
      if (result.published > 0) {
        logger?.warn(
          { monitorId: monitor.id, incidentId: incident.id, published: result.published },
          "published an opening status notice for an outage already under way",
        );
      }
      return result;
    },

    async incidentResolved(incidentId) {
      return resolveNotices(incidentId);
    },
  };
  return publisher;
}

/**
 * How long after its monitor incident resolved a notice is left to the
 * recovery's own resolution before the reconciler steps in. Keeps the two
 * from racing in the normal case (they would still resolve it once), so what
 * the reconciler logs is only what the recovery really missed.
 */
export const STATUS_NOTICE_RECONCILE_GRACE_MS = 30_000;

export interface StatusNoticeReconcileResult {
  /** Notices this pass resolved: the recovery's own resolution never happened. */
  resolved: number;
  /** Candidates a concurrent resolver (or a person) settled first. */
  alreadyDone: number;
  /** Candidates a person has written on since the incident resolved: theirs to close. */
  leftToPeople: number;
  /** Candidates whose resolution failed this pass; the next pass tries again. */
  failed: number;
}

export interface StatusNoticeReconciler {
  /**
   * One pass over the automatic notices still open although their monitor
   * incident is resolved and the monitor is up. Idempotent, so it can run as
   * often as wanted, from any number of processes at once.
   */
  reconcile(options?: {
    /** Only this organization's pages (tests, or a targeted run). Default: every page. */
    organizationId?: string;
  }): Promise<StatusNoticeReconcileResult>;
}

/**
 * The durable path for resolving automatic notices.
 *
 * The recovery resolves its notices right after the incident, best-effort: a
 * failure is logged and never fails the check, and if the process stops in
 * between, nothing resumes it. A retried or later check cannot redo it either,
 * because it reloads a monitor that is already up and so never sees the
 * recovery again. The same happens when a person closes the incident by hand
 * while the monitor is still down: the eventual recovery finds no open incident
 * to resolve. Left alone, such a notice would stay open on the public page
 * indefinitely. The database still says what is true, so a periodic pass finds
 * these notices however the first attempt was lost.
 *
 * A notice is resolved only when all of these hold:
 *   - its monitor incident is resolved, longer ago than the grace period;
 *   - that incident's monitor is up now: the resolution says monitoring
 *     confirmed the recovery, and the public page shows the component from the
 *     same health, so the two can never contradict each other;
 *   - automation has never resolved it (one a person reopened after the
 *     automatic resolution stays open);
 *   - no person has written on it since the incident resolved (they have taken
 *     it over). A person's updates from during the outage are kept, and the
 *     resolution is appended after them, as at the recovery.
 * A notice a person resolved by hand is not open, so it is never touched.
 *
 * Exactly once: the claim, the unique (incidentId, automation) index and the
 * subscriber email job ids are the publisher's, so however many passes run,
 * concurrently or not, alongside a late or replayed recovery, a notice gets one
 * automatic resolution and its subscribers one email.
 */
export function createStatusNoticeReconciler(deps: {
  prisma: PrismaClient;
  notifier?: StatusNoticeNotifier;
  logger?: StatusNoticeLogger;
  now?: () => Date;
  /** Default STATUS_NOTICE_RECONCILE_GRACE_MS. */
  graceMs?: number;
  /** Candidates read per query. Default 100. */
  pageSize?: number;
  /** Bound on queries per pass; anything past it waits for a later pass. Default 10. */
  maxPages?: number;
}): StatusNoticeReconciler {
  const { prisma, logger } = deps;
  const now = deps.now ?? (() => new Date());
  const graceMs = deps.graceMs ?? STATUS_NOTICE_RECONCILE_GRACE_MS;
  const pageSize = deps.pageSize ?? 100;
  const maxPages = deps.maxPages ?? 10;
  const { resolveOne } = noticeResolution({ prisma, notifier: deps.notifier, logger, now });

  return {
    async reconcile(options = {}) {
      const result: StatusNoticeReconcileResult = { resolved: 0, alreadyDone: 0, leftToPeople: 0, failed: 0 };
      const resolvedBefore = new Date(now().getTime() - graceMs);
      let before: string | undefined; // the last id of the previous page

      for (let page = 0; page < maxPages; page++) {
        const candidates = await prisma.statusPageIncident.findMany({
          where: {
            ...(before ? { id: { lt: before } } : {}),
            status: { not: "RESOLVED" },
            statusPage: {
              deletedAt: null,
              ...(options.organizationId ? { organizationId: options.organizationId } : {}),
            },
            sourceIncident: {
              is: { status: "RESOLVED", resolvedAt: { lte: resolvedBefore }, monitor: { is: { health: "UP" } } },
            },
            updates: { none: { automation: "RESOLVED" } },
          },
          // Newest first (ids are UUIDv7): notices people took over stay candidates
          // until they close them, so they collect at the old end, behind the bound.
          orderBy: { id: "desc" },
          take: pageSize,
          select: {
            id: true,
            title: true,
            sourceIncidentId: true,
            sourceIncident: { select: { resolvedAt: true } },
            statusPage: { select: { id: true, slug: true, name: true } },
            // The latest update a person wrote: every update automation writes sets `automation`.
            updates: {
              where: { automation: null },
              orderBy: { createdAt: "desc" },
              take: 1,
              select: { createdAt: true },
            },
          },
        });

        for (const notice of candidates) {
          const incidentId = notice.sourceIncidentId;
          const incidentResolvedAt = notice.sourceIncident?.resolvedAt;
          if (!incidentId || !incidentResolvedAt) continue; // excluded by the query; keeps the types honest
          const lastByPerson = notice.updates[0]?.createdAt;
          if (lastByPerson && lastByPerson >= incidentResolvedAt) {
            result.leftToPeople++;
            continue;
          }
          try {
            if (!(await resolveOne(notice, incidentId))) {
              result.alreadyDone++;
              continue;
            }
            result.resolved++;
            logger?.info(
              {
                statusPageId: notice.statusPage.id,
                noticeId: notice.id,
                incidentId,
                lagMs: now().getTime() - incidentResolvedAt.getTime(),
              },
              "status notice resolved by reconciliation",
            );
          } catch (err) {
            result.failed++;
            logger?.warn(
              { noticeId: notice.id, incidentId, err: err instanceof Error ? err.message : String(err) },
              "status notice reconciliation failed",
            );
          }
        }

        if (candidates.length < pageSize) break;
        before = candidates[candidates.length - 1]!.id;
      }
      return result;
    },
  };
}

const PHASE_TEMPLATE = {
  opened: "status_incident_opened",
  resolved: "status_incident_resolved",
} as const;

/**
 * Subscriber email for automatic notices — the same templates, recipients and
 * per-(update, subscriber) job id as a manually published notice, so a page's
 * subscribers hear about an automatic notice exactly as they would a manual one
 * and a replayed event cannot email anyone twice.
 */
export function createStatusNoticeEmailNotifier(deps: {
  prisma: PrismaClient;
  emailQueue: EmailQueue;
  webUrl: string;
  logger?: StatusNoticeLogger;
}): StatusNoticeNotifier {
  const webUrl = deps.webUrl.replace(/\/$/, "");
  return {
    async notify(event) {
      const subscribers = await deps.prisma.statusPageSubscriber.findMany({
        where: { statusPageId: event.statusPageId, status: "ACTIVE", unsubscribeToken: { not: null } },
        select: { id: true, email: true, unsubscribeToken: true },
      });
      if (subscribers.length === 0) return;
      const publicUrl = `${webUrl}/status/${event.pageSlug}`;
      const template = PHASE_TEMPLATE[event.phase];
      const results = await Promise.allSettled(
        subscribers.map((sub) => {
          const job: EmailJob = {
            template,
            to: sub.email,
            pageName: event.pageName,
            incidentTitle: event.title,
            statusLabel: event.statusLabel,
            body: event.body,
            publicUrl,
            unsubscribeUrl: `${publicUrl}/unsubscribe?token=${sub.unsubscribeToken}`,
          };
          const jobId = emailJobId("status-incident", event.phase, event.noticeId, event.updateId, sub.id);
          return enqueueEmail(deps.emailQueue, job, { jobId });
        }),
      );
      const failed = results.filter((r) => r.status === "rejected").length;
      deps.logger?.info(
        { statusPageId: event.statusPageId, noticeId: event.noticeId, phase: event.phase, recipients: subscribers.length, failed },
        "status notice subscribers notified",
      );
    },
  };
}
