import { describe, expect, it } from "vitest";
import { formatDuration } from "../src/duration.ts";

describe("formatDuration", () => {
  it("shows seconds with a decimal under a minute", () => {
    expect(formatDuration(0)).toBe("0.0 s");
    expect(formatDuration(12_340)).toBe("12.3 s");
  });
  it("shows minutes and seconds, then hours and minutes", () => {
    expect(formatDuration(60_000)).toBe("1 min");
    expect(formatDuration(312_400)).toBe("5 min 12 s");
    expect(formatDuration(3_600_000)).toBe("1 h");
    expect(formatDuration(3_840_000)).toBe("1 h 4 min");
  });
});
