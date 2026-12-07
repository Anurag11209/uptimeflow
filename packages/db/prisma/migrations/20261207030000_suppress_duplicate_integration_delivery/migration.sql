-- One logical delivery per (organization, integration) per incident transition.
--
-- A single org-owned integration can be reached by two independent routes: an
-- alert channel bound to the monitor, and an org-wide event subscription. When
-- both matched, both delivered, so one outage arrived at the endpoint twice and
-- a receiver that pages on incident.opened paged twice.
--
-- The losing route is now recorded rather than dropped: the operator configured
-- both and is entitled to see that both matched.

-- Adding an enum value is safe inside Prisma's migration transaction on
-- PostgreSQL 12+ as long as the new value is not also USED in that
-- transaction. Nothing below uses it.
ALTER TYPE "NotificationStatus" ADD VALUE 'SUPPRESSED';
ALTER TYPE "IntegrationDeliveryStatus" ADD VALUE 'SUPPRESSED';

-- Which delivery actually went out, for a row that was suppressed. A soft
-- reference: the two routes write different tables, so no FK.
ALTER TABLE "notification_deliveries" ADD COLUMN "supersededByDeliveryId" UUID;
ALTER TABLE "integration_deliveries" ADD COLUMN "supersededByDeliveryId" UUID;
