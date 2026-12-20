import { Types } from "mongoose";

/**
 * App 1.0.13 builds its Geidea reference from the package id and gets 43 characters,
 * which Geidea refuses when it charges the card. A 16-character id makes it 35, which
 * it accepts. Letters and digits only: other characters are untested there.
 */
export const shortPackageIdsEnabled = () => process.env.SHORT_PACKAGE_IDS === "true";

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BASE = BigInt(62);

// shortcut: 16 base-62 digits hold ids created until about 2051, use 17 after that
export function toShortId(id: unknown): string {
  let short = "";
  for (let n = BigInt(`0x${id}`); n > BigInt(0); n /= BASE) short = DIGITS[Number(n % BASE)] + short;
  return short.padStart(16, "0");
}

/** Full id from either form; anything else is returned unchanged. */
export function toFullId<T>(id: T): T | string {
  if (typeof id !== "string" || !/^[0-9A-Za-z]{16}$/.test(id)) return id;
  const n = [...id].reduce((sum, c) => sum * BASE + BigInt(DIGITS.indexOf(c)), BigInt(0));
  return new Types.ObjectId(n.toString(16).padStart(24, "0")).toString();
}
