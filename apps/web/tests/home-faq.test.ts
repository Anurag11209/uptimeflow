import { describe, expect, it } from "vitest";
import {
  OFFERED_CHANNEL_TYPES,
  UNDELIVERABLE_TYPES,
  formatChannelType,
} from "../lib/alert-channels";
import { HOME_FAQ } from "../lib/home-faq";
import { INTERVAL_OPTIONS } from "../lib/monitor-form";
import { SUPPORTED_MONITOR_TYPES, type MonitorType } from "../lib/monitors";

/**
 * The homepage FAQ describes the product to people deciding whether to sign
 * up, so its answers are held to the code they describe: a channel or monitor
 * type that changes there fails here until the copy follows.
 */
const answer = (id: (typeof HOME_FAQ)[number]["id"]) =>
  HOME_FAQ.find((q) => q.id === id)!.answer.toLowerCase();

/** The word each supported monitor type goes by in the answer. */
const MONITOR_WORDS: Record<MonitorType, string> = {
  HTTP: "http",
  KEYWORD: "keyword",
  SSL: "ssl",
  TCP: "tcp",
  PORT: "port",
  PING: "ping",
  DNS: "dns",
  DOMAIN: "domain",
  HEARTBEAT: "heartbeat",
  GRPC: "grpc",
};

describe("the homepage FAQ", () => {
  it("names every alert channel the product offers, and none it cannot deliver", () => {
    for (const type of OFFERED_CHANNEL_TYPES) {
      expect(answer("alerts")).toContain(formatChannelType(type).toLowerCase());
    }
    for (const type of UNDELIVERABLE_TYPES) {
      expect(answer("alerts")).not.toContain(formatChannelType(type).toLowerCase());
    }
  });

  it("covers every monitor type the product runs, and no other", () => {
    for (const type of SUPPORTED_MONITOR_TYPES) {
      expect(answer("monitor")).toContain(MONITOR_WORDS[type]);
    }
    expect(SUPPORTED_MONITOR_TYPES).not.toContain("GRPC");
    expect(answer("monitor")).not.toContain(MONITOR_WORDS.GRPC);
  });

  it("states the shortest check interval the monitor form offers", () => {
    expect(answer("monitor")).toContain(`every ${Math.min(...INTERVAL_OPTIONS)} seconds`);
  });

  it("promises no escalation emails and no emailed status updates, which are not sent today", () => {
    // components/home/incident-flow.tsx explains why neither is offered.
    expect(answer("alerts")).not.toMatch(/on[- ]call|escalat/);
    expect(answer("status-page")).not.toMatch(/subscri|by email/);
    // The verified part stays: the same channels hear the recovery.
    expect(answer("alerts")).toContain("the same channels hear when the monitor recovers");
  });
});
