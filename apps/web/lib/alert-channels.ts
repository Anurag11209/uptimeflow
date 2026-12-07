"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import type { Page } from "@/lib/queries";
import type { Tone } from "@/lib/monitors";

// ─── Types ────────────────────────────────────────────────────────────────────

export type AlertChannelType =
  | "EMAIL"
  | "SMS"
  | "VOICE"
  | "SLACK"
  | "DISCORD"
  | "TELEGRAM"
  | "MICROSOFT_TEAMS"
  | "WEBHOOK"
  | "PAGERDUTY"
  | "OPSGENIE";

// Config is an open record matching the backend's `Record<string, unknown>`.
// We don't narrow it here because each provider has different keys
// (email, phoneNumber, integrationId, routingKey, apiKey, chatId …)
// and narrowing would break as new providers are added.
export type AlertChannelConfig = Record<string, unknown>;

export interface AlertChannelItem {
  id: string;
  type: AlertChannelType;
  name: string;
  config: AlertChannelConfig;
  enabled: boolean;
  verifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AlertChannelDetail extends AlertChannelItem {
  boundMonitorIds: string[];
}

export interface CreateAlertChannelInput {
  type: AlertChannelType;
  name: string;
  config: AlertChannelConfig;
}

export type UpdateAlertChannelInput = Partial<CreateAlertChannelInput>;

// ─── Query Keys ───────────────────────────────────────────────────────────────

export const alertChannelKeys = {
  all: (orgId: string) => ["org", orgId, "alert-channels"] as const,
  list: (orgId: string) => [...alertChannelKeys.all(orgId), "list"] as const,
  detail: (orgId: string, id: string) => [...alertChannelKeys.all(orgId), "detail", id] as const,
  testSend: (orgId: string, channelId: string, deliveryId: string) =>
    [...alertChannelKeys.all(orgId), "test-send", channelId, deliveryId] as const,
};

function base(orgId: string): string {
  return `/v1/organizations/${orgId}/alert-channels`;
}

// ─── Hooks ────────────────────────────────────────────────────────────────────

export function useAlertChannels(orgId: string | undefined, enabled = true) {
  return useQuery<Page<AlertChannelItem>>({
    queryKey: alertChannelKeys.list(orgId ?? "none"),
    queryFn: () => api<Page<AlertChannelItem>>(`${base(orgId!)}?limit=100`),
    enabled: Boolean(orgId) && enabled,
  });
}

export function useAlertChannel(orgId: string | undefined, id: string | undefined) {
  return useQuery<AlertChannelDetail>({
    queryKey: alertChannelKeys.detail(orgId ?? "none", id ?? "none"),
    queryFn: () => api<AlertChannelDetail>(`${base(orgId!)}/${id}`),
    enabled: Boolean(orgId) && Boolean(id),
  });
}

export function useCreateAlertChannel(orgId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateAlertChannelInput) =>
      api<AlertChannelDetail>(base(orgId), {
        method: "POST",
        body: JSON.stringify(input),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: alertChannelKeys.all(orgId) });
    },
  });
}

export function useUpdateAlertChannel(orgId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: UpdateAlertChannelInput }) =>
      api<AlertChannelDetail>(`${base(orgId)}/${id}`, {
        method: "PATCH",
        body: JSON.stringify(input),
      }),
    onSuccess: (data, { id }) => {
      void qc.invalidateQueries({ queryKey: alertChannelKeys.all(orgId) });
      void qc.invalidateQueries({ queryKey: alertChannelKeys.detail(orgId, id) });
    },
  });
}

export function useDeleteAlertChannel(orgId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      api<{ success: boolean }>(`${base(orgId)}/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: alertChannelKeys.all(orgId) });
    },
  });
}

export function useEnableAlertChannel(orgId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      api<AlertChannelDetail>(`${base(orgId)}/${id}/enable`, { method: "POST" }),
    onSuccess: (_, id) => {
      void qc.invalidateQueries({ queryKey: alertChannelKeys.all(orgId) });
      void qc.invalidateQueries({ queryKey: alertChannelKeys.detail(orgId, id) });
    },
  });
}

export function useDisableAlertChannel(orgId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      api<AlertChannelDetail>(`${base(orgId)}/${id}/disable`, { method: "POST" }),
    onSuccess: (_, id) => {
      void qc.invalidateQueries({ queryKey: alertChannelKeys.all(orgId) });
      void qc.invalidateQueries({ queryKey: alertChannelKeys.detail(orgId, id) });
    },
  });
}

/**
 * Two shapes, because the two channel families answer on different timescales.
 * Integration-backed channels are sent synchronously by the API. EMAIL and
 * WEBHOOK are enqueued on the real alert queue and delivered by the worker, so
 * all the API can confirm is that the test was accepted for delivery.
 */
export type TestSendResult =
  | {
      outcome: "accepted";
      /**
       * Null when the provider accepted the message but the channel was edited
       * while it was in flight — the destination now in the row was never
       * tested, so it is not marked verified.
       */
      verifiedAt: string | null;
    }
  | { outcome: "queued"; deliveryId: string; queuedAt: string };

export type TestSendState = "queued" | "sending" | "accepted" | "failed";

export interface TestSendStatus {
  deliveryId: string;
  state: TestSendState;
  /** Provider error, credential-redacted server-side. */
  error: string | null;
  providerMessageId: string | null;
  attempts: number;
  queuedAt: string;
  sentAt: string | null;
}

/**
 * Ask for a real test notification.
 *
 * Returns either a synchronous verdict (integration channels) or a delivery id
 * to poll (EMAIL/WEBHOOK). Queueing is not a worse answer — it means the test
 * is travelling the same path a real alert would, worker included.
 */
export function useTestAlertChannel(orgId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      api<TestSendResult>(`${base(orgId)}/${id}/test`, { method: "POST" }),
    onSuccess: () => {
      // An accepted test stamps verifiedAt on the channel.
      void qc.invalidateQueries({ queryKey: alertChannelKeys.all(orgId) });
    },
  });
}

/** How long a queued test may sit before we call it delayed rather than pending. */
export const TEST_DELAYED_AFTER_MS = 15_000;

/**
 * Poll a queued test send until the provider answers.
 *
 * Stops polling once the outcome is terminal. Keeps polling — rather than
 * timing out into an error — while the state is still `queued`, because a
 * stuck queue means the delivery worker is down, and showing that honestly is
 * the whole point: a test that silently "failed" would hide the real fault.
 */
export function useTestSendStatus(orgId: string, channelId: string, deliveryId: string | null) {
  return useQuery({
    queryKey: alertChannelKeys.testSend(orgId, channelId, deliveryId ?? "none"),
    enabled: Boolean(orgId) && Boolean(channelId) && Boolean(deliveryId),
    queryFn: () =>
      api<TestSendStatus>(`${base(orgId)}/${channelId}/test/${deliveryId}`),
    refetchInterval: (query) => {
      const state = query.state.data?.state;
      return state === "accepted" || state === "failed" ? false : 1_500;
    },
    staleTime: 0,
  });
}

/**
 * What to show the operator for a queued test, including the "nothing is
 * draining the queue" case. Pure so it can be unit-tested without a worker.
 */
export function testSendLabel(
  status: TestSendStatus | undefined,
  now: number,
  queuedAtMs: number,
): { tone: Tone; label: string; detail: string | null } {
  if (!status) {
    return { tone: "muted", label: "Queued", detail: "Waiting for the delivery worker…" };
  }
  switch (status.state) {
    case "accepted":
      return {
        tone: "up",
        label: "Provider accepted",
        // Acceptance is not receipt, and saying so keeps the claim honest.
        detail: "Accepted for delivery. Check the destination to confirm it arrived.",
      };
    case "failed":
      return { tone: "down", label: "Failed", detail: status.error ?? "The provider rejected it." };
    case "sending":
      return { tone: "brand", label: "Sending", detail: "Handing off to the provider…" };
    case "queued":
    default:
      return now - queuedAtMs > TEST_DELAYED_AFTER_MS
        ? {
            tone: "brand",
            label: "Delayed",
            detail:
              "Still queued. The delivery worker may be offline — real alerts would be delayed too.",
          }
        : { tone: "muted", label: "Queued", detail: "Waiting for the delivery worker…" };
  }
}

// ─── Pure display helpers (unit-tested) ───────────────────────────────────────

export function formatChannelType(type: AlertChannelType): string {
  const map: Record<AlertChannelType, string> = {
    EMAIL: "Email",
    SMS: "SMS",
    VOICE: "Voice",
    SLACK: "Slack",
    DISCORD: "Discord",
    TELEGRAM: "Telegram",
    MICROSOFT_TEAMS: "Microsoft Teams",
    WEBHOOK: "Webhook",
    PAGERDUTY: "PagerDuty",
    OPSGENIE: "OpsGenie",
  };
  return map[type] ?? type;
}

export function channelStatusMeta(enabled: boolean): { label: string; tone: Tone } {
  return enabled ? { label: "Active", tone: "up" } : { label: "Disabled", tone: "muted" };
}

/** The single config key that holds the primary value for a given channel type. */
export function configKeyFor(type: AlertChannelType): "email" | "phoneNumber" | "integrationId" {
  if (type === "EMAIL") return "email";
  if (type === "SMS" || type === "VOICE") return "phoneNumber";
  return "integrationId";
}

/** Read the primary config value for display/editing without casting everywhere. */
export function primaryConfigValue(channel: AlertChannelItem): string {
  const key = configKeyFor(channel.type);
  const val = channel.config[key];
  return typeof val === "string" ? val : "";
}

/** Build the config payload for create/update from a single input string. */
export function buildConfig(type: AlertChannelType, value: string): AlertChannelConfig {
  return { [configKeyFor(type)]: value };
}

/** Whether this channel type is linked to an existing integration (not raw credentials). */
export function isIntegrationBacked(type: AlertChannelType): boolean {
  return type === "SLACK" || type === "DISCORD" || type === "WEBHOOK";
}

/**
 * Channel types with no transport in this build. Alerts routed to them are
 * recorded as FAILED deliveries — they are not silently swallowed, and no
 * "notification sent" entry appears on the incident timeline. Mirrors the
 * worker's transport map (apps/worker/src/index.ts).
 */
export const UNDELIVERABLE_TYPES: AlertChannelType[] = ["SMS", "VOICE", "PAGERDUTY", "OPSGENIE"];

/**
 * Channel types the create form offers.
 *
 * Kept here beside UNDELIVERABLE_TYPES and TESTABLE_TYPES so the three cannot
 * drift: a unit test asserts no offered type is undeliverable, and that every
 * offered type can be tested. SMS and VOICE are absent because the worker
 * registers no transport for them — offering a destination that silently
 * reaches nobody is worse than not offering it. Existing channels of those
 * types keep working as configured; they just cannot be created any more.
 */
export const OFFERED_CHANNEL_TYPES: AlertChannelType[] = [
  "EMAIL",
  "SLACK",
  "DISCORD",
  "WEBHOOK",
];

/**
 * Channel types the test-send endpoint can exercise.
 *
 * Integration-backed types are sent inline by the API. EMAIL and WEBHOOK are
 * enqueued on the real alert queue and delivered by the worker — slower to
 * answer, but it proves the path an actual outage takes.
 */
export const TESTABLE_TYPES: AlertChannelType[] = [
  "SLACK",
  "DISCORD",
  "TELEGRAM",
  "MICROSOFT_TEAMS",
  // Queue-backed: delivered by the worker and polled, not sent inline.
  "EMAIL",
  "WEBHOOK",
];

/** Types whose test is enqueued, so the UI must poll instead of reading the POST. */
export const QUEUED_TEST_TYPES: AlertChannelType[] = ["EMAIL", "WEBHOOK"];

export function isQueuedTestType(type: AlertChannelType): boolean {
  return QUEUED_TEST_TYPES.includes(type);
}

export function canTestChannel(type: AlertChannelType): boolean {
  return TESTABLE_TYPES.includes(type);
}
