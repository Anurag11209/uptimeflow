import { describe, expect, it } from "vitest";
import {
  EVENT_HEADER,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  WebhookMessageBuilder,
  WebhookNotifier,
  signPayload,
  verifySignature,
  type FetchLike,
  type IntegrationEvent,
} from "../src/index.js";

const event: IntegrationEvent = {
  event: "incident.opened",
  title: "Acme API is down",
  summary: "connect ECONNREFUSED",
  monitorName: "Acme API",
  status: "DOWN",
  url: "https://app.uptimeflow.dev/incidents/inc_1",
  timestamp: "2026-06-17T00:00:00Z",
};

const SECRET = "whsec_test_secret_value_123456";

describe("webhook signer", () => {
  it("produces a sha256= signature that round-trips through verifySignature", () => {
    const body = JSON.stringify({ hello: "world" });
    const sig = signPayload(SECRET, "2026-06-17T00:00:00Z", body);
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifySignature(SECRET, "2026-06-17T00:00:00Z", body, sig)).toBe(true);
  });

  it("rejects a tampered body, timestamp, or secret", () => {
    const body = JSON.stringify({ hello: "world" });
    const sig = signPayload(SECRET, "2026-06-17T00:00:00Z", body);
    expect(verifySignature(SECRET, "2026-06-17T00:00:00Z", body + "x", sig)).toBe(false);
    expect(verifySignature(SECRET, "2026-06-17T00:00:01Z", body, sig)).toBe(false);
    expect(verifySignature("other_secret", "2026-06-17T00:00:00Z", body, sig)).toBe(false);
  });
});

describe("WebhookMessageBuilder", () => {
  it("wraps the event into a stable envelope", () => {
    const payload = WebhookMessageBuilder.build(event);
    expect(payload.event).toBe("incident.opened");
    expect(payload.timestamp).toBe("2026-06-17T00:00:00Z");
    expect(payload.data).toMatchObject({ title: "Acme API is down", status: "DOWN" });
  });
});

describe("WebhookNotifier", () => {
  it("sends the signed body with the three X-UptimeFlow-* headers", async () => {
    let captured: { headers: Record<string, string>; body: string } | null = null;
    const fetchImpl: FetchLike = async (_url, init) => {
      captured = { headers: init.headers, body: init.body };
      return { status: 200, ok: true, text: async () => "" };
    };

    const result = await WebhookNotifier.send("https://customer.example.com/hook", SECRET, event, { fetchImpl });
    expect(result.ok).toBe(true);
    expect(captured).not.toBeNull();
    const { headers, body } = captured!;
    expect(headers[EVENT_HEADER]).toBe("incident.opened");
    expect(headers[TIMESTAMP_HEADER]).toBe("2026-06-17T00:00:00Z");
    // The signature header must verify against the exact bytes sent.
    expect(verifySignature(SECRET, headers[TIMESTAMP_HEADER]!, body, headers[SIGNATURE_HEADER]!)).toBe(true);
  });

  it("returns a failure result on a non-2xx response", async () => {
    const fetchImpl: FetchLike = async () => ({ status: 500, ok: false, text: async () => "server error" });
    const result = await WebhookNotifier.send("https://customer.example.com/hook", SECRET, event, { fetchImpl });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(500);
  });
});

// ─── sendRaw + x-message-id ───────────────────────────────────────────────────

/**
 * `sendRaw` exists for alert channels that store a raw endpoint rather than
 * referencing a WebhookIntegration. Those predate the integration model, carry
 * no secret, and their receivers were built against an unsigned, un-enveloped
 * body — so this path must send the caller's bytes untouched while still going
 * through the shared `postRaw` protections.
 */
describe("WebhookNotifier.sendRaw", () => {
  function stub(opts: { messageId?: string | null; status?: number } = {}) {
    const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, headers: init.headers, body: init.body });
      const status = opts.status ?? 200;
      return {
        ok: status >= 200 && status < 300,
        status,
        text: async () => "",
        headers: {
          get: (name: string) =>
            name.toLowerCase() === "x-message-id" ? (opts.messageId ?? null) : null,
        },
      };
    };
    return { calls, fetchImpl };
  }

  it("sends the caller's bytes verbatim with no signature or event headers", async () => {
    const { calls, fetchImpl } = stub();
    const body = JSON.stringify({ kind: "opened", title: "Acme API is down" });

    const result = await WebhookNotifier.sendRaw("https://legacy.test/hook", body, { fetchImpl });

    expect(result.ok).toBe(true);
    expect(calls[0]!.body).toBe(body);
    expect(calls[0]!.headers[SIGNATURE_HEADER]).toBeUndefined();
    expect(calls[0]!.headers[EVENT_HEADER]).toBeUndefined();
    expect(calls[0]!.headers[TIMESTAMP_HEADER]).toBeUndefined();
    // Still announced as JSON by the shared helper.
    expect(calls[0]!.headers["content-type"]).toBe("application/json");
  });

  it("surfaces the receiver's x-message-id", async () => {
    const { fetchImpl } = stub({ messageId: "rcv-42" });
    const result = await WebhookNotifier.sendRaw("https://legacy.test/hook", "{}", { fetchImpl });
    expect(result.messageId).toBe("rcv-42");
  });

  it("reports no message id when the receiver sends none, or sends it empty", async () => {
    const absent = stub();
    expect(
      (await WebhookNotifier.sendRaw("https://legacy.test/hook", "{}", { fetchImpl: absent.fetchImpl }))
        .messageId,
    ).toBeNull();

    const blank = stub({ messageId: "" });
    expect(
      (await WebhookNotifier.sendRaw("https://legacy.test/hook", "{}", { fetchImpl: blank.fetchImpl }))
        .messageId,
    ).toBeNull();
  });

  it("does not report a message id on a failed delivery", async () => {
    const { fetchImpl } = stub({ messageId: "rcv-42", status: 500 });
    const result = await WebhookNotifier.sendRaw("https://legacy.test/hook", "{}", { fetchImpl });
    expect(result.ok).toBe(false);
    expect(result.messageId).toBeUndefined();
  });

  it("still applies the shared SSRF guard before any request", async () => {
    const { calls, fetchImpl } = stub();
    const result = await WebhookNotifier.sendRaw("file:///etc/passwd", "{}", { fetchImpl });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("signed sends also surface the receiver's x-message-id", async () => {
    const { fetchImpl } = stub({ messageId: "rcv-signed" });
    const result = await WebhookNotifier.send("https://acme.test/hook", SECRET, event, { fetchImpl });
    expect(result.messageId).toBe("rcv-signed");
  });
});
