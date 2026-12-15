import {
  cardCodeLookupValues,
  generateAccessCardCode,
  normalizeCardCode,
  classesInCheckInWindow,
} from "./access-card";
import { parseScanPayload } from "./scan-payload";

const MIN = 60 * 1000;

describe("access card codes", () => {
  it("generates prefixed, unambiguous codes", () => {
    expect(generateAccessCardCode()).toMatch(/^AC-[0-9A-HJKMNP-TV-Z]{10}$/);
  });

  it("never collides with the posted QR payloads", () => {
    for (let i = 0; i < 200; i++) {
      expect(parseScanPayload(generateAccessCardCode()).type).toBe("invalid");
    }
  });

  it("cleans reader input", () => {
    expect(normalizeCardCode("  0012 345678\r\n")).toBe("0012345678");
    expect(normalizeCardCode(305419896)).toBe("305419896");
    expect(normalizeCardCode(undefined)).toBe("");
    expect(cardCodeLookupValues("ac-abc")).toEqual(["ac-abc", "AC-ABC"]);
    expect(cardCodeLookupValues("123")).toEqual(["123"]);
  });
});

describe("classesInCheckInWindow", () => {
  const now = new Date("2026-12-07T10:00:00Z");
  const at = (offsetMin: number, scid = `c${offsetMin}`) => ({
    scid,
    startTime: new Date(now.getTime() + offsetMin * MIN),
  });

  it.each([
    [60, true], // starts in 60 min: window just opened
    [61, false], // starts in 61 min: too early
    [-30, true], // started 30 min ago: last moment
    [-31, false], // started 31 min ago: too late
  ])("class starting at %i min is in window: %s", (offset, inWindow) => {
    expect(classesInCheckInWindow([at(offset)], now).classes.length > 0).toBe(
      inWindow,
    );
  });

  it("explains why no class fits", () => {
    expect(classesInCheckInWindow([], now)).toEqual({
      classes: [],
      reason: "NO_BOOKING",
    });
    expect(classesInCheckInWindow([at(90)], now).reason).toBe("TOO_EARLY");
    expect(classesInCheckInWindow([at(-45)], now).reason).toBe("TOO_LATE");
  });

  it("returns every class in the window, earliest first", () => {
    expect(
      classesInCheckInWindow([at(45, "b"), at(-10, "a"), at(120, "x")], now),
    ).toEqual({ classes: [at(-10, "a"), at(45, "b")] });
  });
});
