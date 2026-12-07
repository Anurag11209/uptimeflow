import type { AlertChannelType } from "@backend-uptime/db";
import type { AlertJobKind } from "./queue.js";

export interface AlertPayload {
  /**
   * Which of the three a transport is rendering. "test" reaching here is the
   * whole point: the processor knew a send was a test from the job name, but
   * the payload did not carry it, so every transport rendered it as an outage.
   */
  kind: AlertJobKind;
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
