import { describe, expect, it } from "vitest";
import {
  DEMO_INCIDENTS,
  DEMO_LATENCY_MONITOR_ID,
  DEMO_MONITORS,
  buildDemoLatency,
  demoHealth,
  formatCompact,
  parseChecks,
  summarizeDemo,
  type DemoMonitor,
} from "../lib/demo-dashboard";

const monitor = (overrides: Partial<DemoMonitor>): DemoMonitor => ({
  id: "m",
  name: "m",
  type: "HTTP",
  target: "https://m.example",
  intervalSeconds: 60,
  regions: 1,
  responseMs: 100,
  uptime30dPct: 100,
  checks: parseChecks("UU"),
  ...overrides,
});

describe("parseChecks", () => {
  it("maps U/D/X to check statuses, oldest first", () => {
    expect(parseChecks("UDX")).toEqual(["UP", "DEGRADED", "DOWN"]);
  });

  it("rejects an unknown code rather than drawing a blank tick", () => {
    expect(() => parseChecks("UU?")).toThrow(/Unknown check code "\?"/);
  });
});

describe("demoHealth", () => {
  it("is the latest check", () => {
    expect(demoHealth({ checks: parseChecks("XXU") })).toBe("UP");
    expect(demoHealth({ checks: parseChecks("UUD") })).toBe("DEGRADED");
  });
});

describe("summarizeDemo", () => {
  it("derives every headline figure from the rows", () => {
    const s = summarizeDemo(
      [
        monitor({ id: "a", responseMs: 100, uptime30dPct: 100, intervalSeconds: 30, regions: 2 }),
        monitor({ id: "b", responseMs: 300, uptime30dPct: 99, checks: parseChecks("UD") }),
      ],
      [
        {
          id: "1",
          title: "",
          monitorId: "b",
          status: "ACKNOWLEDGED",
          severity: "MINOR",
          startedAgo: "",
          detail: "",
        },
        {
          id: "2",
          title: "",
          monitorId: "a",
          status: "RESOLVED",
          severity: "MAJOR",
          startedAgo: "",
          detail: "",
        },
      ],
    );
    expect(s).toEqual({
      monitorCount: 2,
      upCount: 1,
      needsAttention: 1,
      activeIncidents: 1,
      acknowledgedIncidents: 1,
      uptime30dPct: 99.5,
      avgResponseMs: 200,
      checksPerDay: 2880 * 2 + 1440,
    });
  });

  it("gives zeros, not NaN, for an empty fleet", () => {
    const s = summarizeDemo([], []);
    expect(s.avgResponseMs).toBe(0);
    expect(s.uptime30dPct).toBe(0);
  });

  it("matches what the homepage shows for the sample fleet", () => {
    const s = summarizeDemo();
    expect(s.monitorCount).toBe(8);
    expect(s.needsAttention).toBe(1);
    expect(s.activeIncidents).toBe(1);
    expect(s.uptime30dPct.toFixed(2)).toBe("99.98");
    expect(Math.round(s.avgResponseMs)).toBe(141);
    expect(s.checksPerDay).toBe(68_592);
    expect(formatCompact(s.checksPerDay)).toBe("68.6K");
  });
});

describe("sample data", () => {
  const ids = new Set(DEMO_MONITORS.map((m) => m.id));

  it("points only at reserved example hosts", () => {
    for (const m of DEMO_MONITORS) {
      const host = m.target.replace(/^https?:\/\//, "").split(/[/: ]/)[0]!;
      expect(host === "example" || host.endsWith(".example"), m.target).toBe(true);
    }
  });

  it("gives every monitor the same strip length and unique id", () => {
    expect(ids.size).toBe(DEMO_MONITORS.length);
    expect(new Set(DEMO_MONITORS.map((m) => m.checks.length))).toEqual(new Set([24]));
  });

  it("links each incident to a monitor shown in the demo", () => {
    for (const i of DEMO_INCIDENTS) expect(ids.has(i.monitorId), i.id).toBe(true);
  });

  it("has an active incident for exactly the monitors that need attention", () => {
    const unhealthy = DEMO_MONITORS.filter((m) => demoHealth(m) !== "UP").map((m) => m.id);
    const withActiveIncident = DEMO_INCIDENTS.filter((i) => i.status !== "RESOLVED").map(
      (i) => i.monitorId,
    );
    expect(new Set(withActiveIncident)).toEqual(new Set(unhealthy));
  });
});

describe("buildDemoLatency", () => {
  const points = buildDemoLatency();

  it("covers 24 hours in 30-minute buckets, oldest first", () => {
    expect(points).toHaveLength(48);
    expect(points[1]!.t - points[0]!.t).toBe(30 * 60_000);
    expect(points.every((p, i) => i === 0 || p.t > points[i - 1]!.t)).toBe(true);
  });

  it("ends on the charted monitor's latest response time", () => {
    const charted = DEMO_MONITORS.find((m) => m.id === DEMO_LATENCY_MONITOR_ID)!;
    expect(points.at(-1)!.value).toBe(charted.responseMs);
  });

  it("stays under the 500 ms threshold until the incident", () => {
    expect(points.slice(0, -2).every((p) => p.value > 0 && p.value < 500)).toBe(true);
  });

  it("is deterministic", () => {
    expect(buildDemoLatency()).toEqual(points);
  });
});
