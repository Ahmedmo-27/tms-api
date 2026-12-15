import { randomBytes } from "crypto";

export const ACCESS_CARD_PREFIX = "AC-";

/** Class categories that are open gym, so a card tap never treats them as a class. */
export const OPEN_GYM_CLASS_CATEGORIES = ["WORKSPACE"];

/** A class can be checked into from 60 minutes before it starts... */
export const CLASS_CHECKIN_EARLIEST_MS = 60 * 60 * 1000;
/** ...until 30 minutes after it starts (the existing attendance deadline). */
export const CLASS_CHECKIN_LATEST_MS = 30 * 60 * 1000;

// Crockford base32: no I, L, O or U, so printed codes are hard to misread.
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** For cards that don't come with a number of their own (e.g. printed cards). */
export function generateAccessCardCode(): string {
  const bytes = randomBytes(10);
  let out = ACCESS_CARD_PREFIX;
  for (let i = 0; i < bytes.length; i++) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return out;
}

/**
 * Cleans up what a reader sent. Keyboard-style readers can add spaces or line
 * breaks, and some keyboard layouts change letter case.
 */
export function normalizeCardCode(raw: unknown): string {
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/\s+/g, "");
}

/** Card numbers are stored as linked; also try upper case for typed input. */
export function cardCodeLookupValues(code: string): string[] {
  const upper = code.toUpperCase();
  return upper === code ? [code] : [code, upper];
}

export interface CandidateClass {
  scid: string;
  startTime: Date;
}

export type ClassWindowResult = {
  /** Booked classes inside the window, earliest first. */
  classes: CandidateClass[];
  /** When none are in the window: why. */
  reason?: "NO_BOOKING" | "TOO_EARLY" | "TOO_LATE";
};

/**
 * From a member's booked, not yet attended classes at this branch, keeps the
 * ones inside the check-in window. When none are left, says why.
 */
export function classesInCheckInWindow(
  booked: CandidateClass[],
  now: Date,
): ClassWindowResult {
  if (booked.length === 0) return { classes: [], reason: "NO_BOOKING" };
  const t = now.getTime();
  const classes = booked
    .filter((c) => {
      const start = c.startTime.getTime();
      return (
        t >= start - CLASS_CHECKIN_EARLIEST_MS &&
        t <= start + CLASS_CHECKIN_LATEST_MS
      );
    })
    .sort((a, b) => a.startTime.getTime() - b.startTime.getTime());
  if (classes.length > 0) return { classes };
  const hasUpcoming = booked.some(
    (c) => c.startTime.getTime() - CLASS_CHECKIN_EARLIEST_MS > t,
  );
  return { classes: [], reason: hasUpcoming ? "TOO_EARLY" : "TOO_LATE" };
}

/** How long the member has to answer on their phone before staff take over. */
export const CHOICE_TTL_MS = 30 * 60 * 1000;

/** A second tap this soon after a recorded one is a repeat, not a new visit. */
export const REPEAT_TAP_MS = 5 * 60 * 1000;

export const OPTION_KEYS = { PT: "PT", OPEN_GYM: "OPEN_GYM" } as const;
export const classOptionKey = (scid: string) => `CLASS:${scid}`;

export const CLASS_WINDOW_MESSAGES: Record<"TOO_EARLY" | "TOO_LATE", string> = {
  TOO_EARLY: "Too early for your class: check-in opens 60 minutes before it starts.",
  TOO_LATE: "Too late for your class: check-in closes 30 minutes after it starts.",
};
