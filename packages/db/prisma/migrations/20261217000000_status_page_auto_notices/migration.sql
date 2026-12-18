-- Automatic written incident notices, opt-in per status page.
--
-- When a page opts in, a monitor incident behind one of its components
-- publishes one public notice, and the monitor's recovery resolves that same
-- notice. Manual publishing is unchanged.
--
-- Existing pages: the opt-in defaults to false, so no page starts publishing on
-- its own after this migration.

-- CreateEnum
CREATE TYPE "StatusNoticeAutomation" AS ENUM ('OPENED', 'RESOLVED');

-- AlterTable
ALTER TABLE "status_pages" ADD COLUMN "autoIncidentNotices" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable: the monitor incident an automatic notice was published for.
-- NULL on every existing (manual) notice.
ALTER TABLE "status_page_incidents" ADD COLUMN "sourceIncidentId" UUID;

-- AlterTable: which automatic step wrote an update. NULL on every existing
-- update, and on every update a person writes.
ALTER TABLE "status_page_incident_updates" ADD COLUMN "automation" "StatusNoticeAutomation";

-- One automatic notice per (page, monitor incident): a retried or concurrent
-- event loses on this index instead of publishing a second notice. NULLs are
-- distinct, so manual notices are unaffected.
CREATE UNIQUE INDEX "status_page_incidents_statusPageId_sourceIncidentId_key" ON "status_page_incidents"("statusPageId", "sourceIncidentId");

-- Recovery looks notices up by their monitor incident.
CREATE INDEX "status_page_incidents_sourceIncidentId_idx" ON "status_page_incidents"("sourceIncidentId");

-- At most one automatic opening and one automatic resolution per notice.
CREATE UNIQUE INDEX "status_page_incident_updates_incidentId_automation_key" ON "status_page_incident_updates"("incidentId", "automation");

-- AddForeignKey
ALTER TABLE "status_page_incidents" ADD CONSTRAINT "status_page_incidents_sourceIncidentId_fkey" FOREIGN KEY ("sourceIncidentId") REFERENCES "incidents"("id") ON DELETE SET NULL ON UPDATE CASCADE;
