/**
 * A PT scan tidies stale package statuses on its way to the usable package.
 * Those writes must share the scan's transaction: one outside it waits on the
 * member document the transaction has locked, and the scan hangs for a minute.
 */
import { Types } from "mongoose";
import { clearDb, startHarness, stopHarness } from "./harness";

jest.setTimeout(180000);

/* eslint-disable @typescript-eslint/no-require-imports */
const User = require("../../models/user").default;
const Package = require("../../models/package").default;
const Member = require("../../models/member").default;
const { BookingsService } = require("../../services/bookings-service");
/* eslint-enable @typescript-eslint/no-require-imports */

const DAY = 24 * 60 * 60 * 1000;
const io = { emit: jest.fn() };

beforeAll(startHarness);
afterAll(stopHarness);
beforeEach(clearDb);

/** A member whose PT packages are all still flagged ACTIVE. */
async function memberWith(rows: { start: number; end: number; left: number }[]) {
  const user = await User.create({
    name: "PT Member",
    email: "pt@stale.local",
    phoneNumber: "01130000003",
    password: "StaleSuite123!",
    role: "member",
  });
  const packages = [];
  for (const { start, end, left } of rows) {
    const pkg = await Package.create({
      name: `PT from ${start}`,
      category: "PERSONAL_TRAINING",
      numberOfSessions: 12,
      price: 6800,
      expiryPeriod: 45,
      coachId: new Types.ObjectId(),
    });
    packages.push({
      pkgId: pkg._id,
      name: pkg.name,
      pkgStartDate: new Date(Date.now() + start * DAY),
      pkgEndDate: new Date(Date.now() + end * DAY),
      status: "ACTIVE",
      remainingClasses: left,
    });
  }
  await Member.create({ uid: user._id, packages });
  return String(user._id);
}

const held = async (uid: string) =>
  (await Member.findOne({ uid }).lean()).packages.map(
    (p: { status: string; remainingClasses: number }) => [p.status, p.remainingClasses]
  );

const usedUp = { start: -70, end: 5, left: 0 };
const expired = { start: -60, end: -5, left: 3 };
const valid = { start: -4, end: 30, left: 5 };

it("charges the valid package without waiting on its own lock", async () => {
  const uid = await memberWith([usedUp, expired, valid]);
  const startedAt = Date.now();
  await BookingsService.recordPtAttendance(uid, io);
  expect(Date.now() - startedAt).toBeLessThan(15000);
  expect(await held(uid)).toEqual([["COMPLETED", 0], ["EXPIRED", 3], ["ACTIVE", 4]]);
});

it("refuses promptly when no package is usable, and charges nothing", async () => {
  const uid = await memberWith([usedUp, expired]);
  const startedAt = Date.now();
  await expect(BookingsService.recordPtAttendance(uid, io)).rejects.toMatchObject({
    code: "NO_ACTIVE_PACKAGE_FOUND",
  });
  expect(Date.now() - startedAt).toBeLessThan(15000);
  expect(await held(uid)).toEqual([["COMPLETED", 0], ["EXPIRED", 3]]);
});
