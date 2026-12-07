import { describe, it, expect } from "vitest";
import {
  notificationRouteBadge,
  monitorsWithoutNotificationRoute,
  type MonitorNotificationRoute,
} from "../lib/monitors";
import {
  testSendLabel,
  TEST_DELAYED_AFTER_MS,
  OFFERED_CHANNEL_TYPES,
  UNDELIVERABLE_TYPES,
  TESTABLE_TYPES,
  type TestSendStatus,
} from "../lib/alert-channels";

const covered: MonitorNotificationRoute = {
  activeChannelCount: 1,
  hasEscalationRoute: false,
  active: true,
};
const uncovered: MonitorNotificationRoute = {
  activeChannelCount: 0,
  hasEscalationRoute: false,
  active: false,
};

describe("notificationRouteBadge", () => {
  it("shows nothing for a covered monitor", () => {
    // The common case must add no visual noise.
    expect(notificationRouteBadge(covered)).toBeNull();
  });

  it("shows 'Notifications off' for a monitor that reaches nobody", () => {
    const badge = notificationRouteBadge(uncovered);
    expect(badge).not.toBeNull();
    expect(badge!.label).toBe("Notifications off");
    expect(badge!.tone).toBe("down");
    expect(badge!.hint).toMatch(/notify nobody/i);
  });

  it("shows nothing when the field is absent", () => {
    // An older client reading a newer payload must not cry wolf on every row.
    expect(notificationRouteBadge(undefined)).toBeNull();
  });

  it("treats an escalation-only route as covered", () => {
    expect(
      notificationRouteBadge({
        activeChannelCount: 0,
        hasEscalationRoute: true,
        active: true,
      }),
    ).toBeNull();
  });
});

describe("monitorsWithoutNotificationRoute", () => {
  it("counts only uncovered monitors", () => {
    expect(
      monitorsWithoutNotificationRoute([
        { notificationRoute: covered },
        { notificationRoute: uncovered },
        { notificationRoute: uncovered },
      ]),
    ).toBe(2);
  });

  it("ignores rows with no route field rather than counting them as broken", () => {
    expect(monitorsWithoutNotificationRoute([{}, { notificationRoute: covered }])).toBe(0);
  });

  it("is zero for an empty page", () => {
    expect(monitorsWithoutNotificationRoute([])).toBe(0);
  });
});

describe("testSendLabel", () => {
  const queuedAt = 1_000_000;
  function status(partial: Partial<TestSendStatus>): TestSendStatus {
    return {
      deliveryId: "del_1",
      state: "queued",
      error: null,
      providerMessageId: null,
      attempts: 0,
      queuedAt: new Date(queuedAt).toISOString(),
      sentAt: null,
      ...partial,
    };
  }

  it("shows 'Queued' before the first poll returns", () => {
    expect(testSendLabel(undefined, queuedAt + 500, queuedAt)).toMatchObject({ label: "Queued" });
  });

  it("shows 'Queued' while the wait is still short", () => {
    expect(testSendLabel(status({ state: "queued" }), queuedAt + 2_000, queuedAt)).toMatchObject({
      label: "Queued",
    });
  });

  it("escalates to 'Delayed' once the queue has not drained", () => {
    // This is the worker-offline signal: the test is stuck exactly the way a
    // real alert would be, and saying so is the point of the feature.
    const view = testSendLabel(
      status({ state: "queued" }),
      queuedAt + TEST_DELAYED_AFTER_MS + 1,
      queuedAt,
    );
    expect(view.label).toBe("Delayed");
    expect(view.detail).toMatch(/worker may be offline/i);
  });

  it("shows 'Sending' while the provider is being called", () => {
    expect(testSendLabel(status({ state: "sending" }), queuedAt + 1, queuedAt)).toMatchObject({
      label: "Sending",
    });
  });

  it("distinguishes provider acceptance from inbox receipt", () => {
    const view = testSendLabel(status({ state: "accepted" }), queuedAt + 1, queuedAt);
    expect(view.label).toBe("Provider accepted");
    expect(view.tone).toBe("up");
    // Must not claim the message arrived — that is unobservable here.
    expect(view.detail).toMatch(/confirm it arrived/i);
    expect(view.detail).not.toMatch(/delivered to/i);
  });

  it("surfaces the provider's own error on failure", () => {
    const view = testSendLabel(
      status({ state: "failed", error: "MessageRejected: Email address is not verified" }),
      queuedAt + 1,
      queuedAt,
    );
    expect(view.label).toBe("Failed");
    expect(view.tone).toBe("down");
    expect(view.detail).toContain("not verified");
  });

  it("falls back to a generic message when the error is missing", () => {
    expect(
      testSendLabel(status({ state: "failed", error: null }), queuedAt + 1, queuedAt).detail,
    ).toMatch(/rejected/i);
  });

  it("stops caring about elapsed time once the outcome is terminal", () => {
    // A long-finished test must not age into "Delayed".
    expect(
      testSendLabel(status({ state: "accepted" }), queuedAt + 10 * TEST_DELAYED_AFTER_MS, queuedAt)
        .label,
    ).toBe("Provider accepted");
  });
});

describe("offered channel types", () => {
  it("never offers a type the worker has no transport for", () => {
    // Guard against re-adding SMS/VOICE to the picker: they record FAILED
    // deliveries and page nobody.
    expect(OFFERED_CHANNEL_TYPES).not.toContain("SMS");
    expect(OFFERED_CHANNEL_TYPES).not.toContain("VOICE");
    for (const type of OFFERED_CHANNEL_TYPES) {
      expect(UNDELIVERABLE_TYPES).not.toContain(type);
    }
  });

  it("still allows every offered type to be tested", () => {
    for (const type of OFFERED_CHANNEL_TYPES) {
      expect(TESTABLE_TYPES).toContain(type);
    }
  });
});
