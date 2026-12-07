import type { AlertChannelType } from "@backend-uptime/db";

export interface AlertPayload {
  kind: "opened" | "resolved";
  incidentId: string;
  monitorName: string;
  title: string;
  severity: string | null;
  summary: string | null;
  occurredAt: string;
}

export interface AlertChannelView {
  id: string;
  /** Owning tenant — transports that resolve related rows MUST scope by it. */
  organizationId: string;
  type: AlertChannelType;
  name: string;
  config: unknown;
}

/** Sends one alert over a channel. Throws to trigger a delivery retry. */
export type AlertTransport = (
  channel: AlertChannelView,
  payload: AlertPayload,
) => Promise<{ providerMessageId: string | null }>;
