import { describe, expect, it } from "vitest";

import { audioDeleteAt, audioDue, effectiveRetentionDays, parseRetentionDays } from "./retention";

// Shared with test/purge-critique-audio.test.mjs, which checks the sweep's SQL against the same cases.
const NOW = new Date("2026-10-16T12:00:00Z");
const CASES: { name: string; createdAt: string; days: number | null; archived: boolean; due: boolean }[] = [
  { name: "inside its 30 days", createdAt: "2026-09-20 12:00:00", days: 30, archived: false, due: false },
  { name: "past its 30 days", createdAt: "2026-09-15 12:00:00", days: 30, archived: false, due: true },
  { name: "exactly at its 30 days", createdAt: "2026-09-16 12:00:00", days: 30, archived: false, due: true },
  { name: "kept until archived, course active", createdAt: "2025-01-01 00:00:00", days: null, archived: false, due: false },
  { name: "kept until archived, course archived", createdAt: "2026-10-15 00:00:00", days: null, archived: true, due: true },
  { name: "inside its days but the course is archived", createdAt: "2026-10-15 00:00:00", days: 90, archived: true, due: true },
];

describe("audioDue", () => {
  for (const c of CASES) {
    it(c.name, () => expect(audioDue(c.createdAt, c.days, c.archived, NOW)).toBe(c.due));
  }
});

describe("retention", () => {
  it("uses the recording's own setting only when it overrides the course's", () => {
    expect(effectiveRetentionDays({ audioRetentionOverride: 0, audioRetentionDays: 7 }, { critiqueAudioRetentionDays: 30 })).toBe(30);
    expect(effectiveRetentionDays({ audioRetentionOverride: 1, audioRetentionDays: 7 }, { critiqueAudioRetentionDays: 30 })).toBe(7);
    expect(effectiveRetentionDays({ audioRetentionOverride: 1, audioRetentionDays: null }, { critiqueAudioRetentionDays: 30 })).toBeNull();
  });

  it("dates the deletion from upload", () => {
    expect(audioDeleteAt("2026-10-15 09:30:00", 30)?.toISOString()).toBe("2026-11-14T09:30:00.000Z");
    expect(audioDeleteAt("2026-10-15 09:30:00", null)).toBeNull();
  });

  it("accepts whole days in range, or null", () => {
    expect(parseRetentionDays(14)).toBe(14);
    expect(parseRetentionDays("14")).toBe(14);
    expect(parseRetentionDays(null)).toBeNull();
    expect(() => parseRetentionDays(0)).toThrow();
    expect(() => parseRetentionDays(2.5)).toThrow();
    expect(() => parseRetentionDays("forever")).toThrow();
  });
});
