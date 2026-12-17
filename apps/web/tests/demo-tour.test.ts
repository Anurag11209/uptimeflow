import { describe, expect, it } from "vitest";
import {
  DEMO_CHART_MAX_MS,
  DEMO_HOURLY_MEDIAN_MS,
  DEMO_INCIDENT,
  DEMO_MONITORS,
  DEMO_OUTAGE_MINUTES,
  DEMO_STATUS_UPDATE,
  DEMO_TIMELINE,
  articleFor,
  availabilityPct,
  countWord,
  hourLabel,
  latencyStory,
  minuteOfDay,
} from "../lib/demo-tour";

/**
 * The homepage tour tells one sample incident in three views. These tests pin
 * the facts the approved design states and check that every view agrees.
 */
describe("the sample incident", () => {
  it("is detected at 10:12, acknowledged at 10:15 and recovered at 10:20 UTC", () => {
    expect(DEMO_INCIDENT).toMatchObject({
      detectedAt: "10:12",
      acknowledgedAt: "10:15",
      recoveredAt: "10:20",
    });
    expect(DEMO_OUTAGE_MINUTES).toBe(8);
  });

  it("reads the same in the incident timeline", () => {
    expect(DEMO_TIMELINE.map((s) => s.at)).toEqual(["10:12", "10:15", "10:20"]);
    const minutes = DEMO_TIMELINE.map((s) => minuteOfDay(s.at));
    expect([...minutes].sort((a, b) => a - b)).toEqual(minutes);
    expect(DEMO_TIMELINE[1].detail).toMatch(/acknowledged/);
    expect(DEMO_TIMELINE[2].detail).toBe("API checks passed again after 8 minutes.");
  });

  it("reads the same in the customer-facing recovery update", () => {
    expect(DEMO_STATUS_UPDATE.at).toBe(DEMO_INCIDENT.recoveredAt);
    expect(DEMO_STATUS_UPDATE.title).toBe(`Resolved · ${DEMO_INCIDENT.monitor}`);
    expect(DEMO_STATUS_UPDATE.body).toBe(
      "API requests are succeeding again after an 8-minute interruption.",
    );
    expect(DEMO_MONITORS).toContain(DEMO_INCIDENT.monitor);
  });

  it("reads the same in the monitoring view", () => {
    // One of three monitors down for 8 of the day's 1,440 minutes.
    expect(availabilityPct()).toBe("99.81");
    // The slowest hour is the hour of the outage.
    const story = latencyStory();
    expect(story.peakHour).toBe(Math.floor(minuteOfDay(DEMO_INCIDENT.detectedAt) / 60));
    expect(story.summary).toBe(
      "Hourly median response times peaked at 360 milliseconds at 10:00 UTC, then fell to 145 milliseconds by 12:00.",
    );
    expect(DEMO_HOURLY_MEDIAN_MS).toHaveLength(24);
    for (const ms of DEMO_HOURLY_MEDIAN_MS) expect(ms).toBeLessThanOrEqual(DEMO_CHART_MAX_MS);
  });
});

describe("wording helpers", () => {
  it("picks the article a number takes when said aloud", () => {
    expect(articleFor(8)).toBe("an");
    expect(articleFor(11)).toBe("an");
    expect(articleFor(18)).toBe("an");
    expect(articleFor(80)).toBe("an");
    for (const n of [1, 5, 10, 12, 15, 30]) expect(articleFor(n)).toBe("a");
  });

  it("spells small counts and pads hours", () => {
    expect(countWord(3)).toBe("three");
    expect(countWord(12)).toBe("12");
    expect(hourLabel(0)).toBe("00:00");
    expect(hourLabel(23)).toBe("23:00");
  });
});
