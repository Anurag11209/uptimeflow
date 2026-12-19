import { describe, expect, it } from "vitest";
import { emailJobId } from "../src/queues.js";

/**
 * BullMQ 5's rule for custom job ids (Job.validateOptions): an id containing
 * ":" must split into exactly three parts, or add() throws "Custom Id cannot
 * contain :". Status-page emails used five- and two-part ":" ids, so every
 * confirmation and notice email was rejected — and the rejection was swallowed
 * by the best-effort enqueue (checked against bullmq 5.78.1, 2026-12-17).
 */
function bullmqAccepts(id: string): boolean {
  return !id.includes(":") || id.split(":").length === 3;
}

describe("emailJobId", () => {
  it("joins parts into an id BullMQ accepts", () => {
    const id = emailJobId("status-incident", "opened", "0193-a", "0193-b", "sub-1");
    expect(id).toBe("status-incident.opened.0193-a.0193-b.sub-1");
    expect(bullmqAccepts(id)).toBe(true);
  });

  it("never lets a ':' inside a part through", () => {
    const id = emailJobId("status-confirm", "tok:en:with:colons");
    expect(id).not.toContain(":");
    expect(bullmqAccepts(id)).toBe(true);
  });

  it("is deterministic, so a replayed event maps to the same job", () => {
    expect(emailJobId("a", "b")).toBe(emailJobId("a", "b"));
    expect(emailJobId("a", "b", "c")).not.toBe(emailJobId("a", "bc"));
  });
});
