import type { PrismaClient } from "@backend-uptime/db";
import { emailJobId, enqueueEmail, type EmailJob, type EmailQueue } from "@backend-uptime/notifications";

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
  /** A monitor incident opened: publish one notice per opted-in page. */
  incidentOpened(incidentId: string): Promise<StatusNoticeResult>;
  /** A monitor incident resolved: resolve the notices it published. */
  incidentResolved(incidentId: string): Promise<StatusNoticeResult>;
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "P2002";
}

const empty = (): StatusNoticeResult => ({ published: 0, resolved: 0, alreadyDone: 0 });

export function createStatusNoticePublisher(deps: {
  prisma: PrismaClient;
  notifier?: StatusNoticeNotifier;
  logger?: StatusNoticeLogger;
  now?: () => Date;
}): StatusNoticePublisher {
  const { prisma, notifier, logger } = deps;
  const now = deps.now ?? (() => new Date());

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
      if (notice.status === "RESOLVED") {
        result.alreadyDone++;
        continue;
      }
      const subject =
        subjectOfTitle(notice.title) ?? joinComponentNames(await componentNamesFor(notice.statusPage.id, incidentId));
      const body = copyFor(subject).resolvedBody;
      const resolvedAt = now();
      let updateId: string | null = null;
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
      if (!updateId) {
        result.alreadyDone++;
        continue;
      }
      result.resolved++;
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
    return result;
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

  return {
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
      if (pages.size > 0) {
        const fresh = await prisma.incident.findUnique({ where: { id: incident.id }, select: { status: true } });
        if (fresh?.status === "RESOLVED") {
          const late = await resolveNotices(incident.id);
          result.resolved += late.resolved;
          result.alreadyDone += late.alreadyDone;
        }
      }
      return result;
    },

    async incidentResolved(incidentId) {
      return resolveNotices(incidentId);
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
