/**
 * GET /member/profile populates bookings in its first query (one fewer
 * sequential round trip than a second populate pass), then may save stale
 * package statuses. That save must still succeed for members with old records
 * (a booking saved before bookingTime / isDropIn existed), must persist the
 * status change, and must leave the populated bookings untouched in the DB.
 */
import { Types } from "mongoose";
import { clearDb, startHarness, stopHarness } from "./harness";

jest.setTimeout(180000);

/* eslint-disable @typescript-eslint/no-require-imports */
const User = require("../../models/user").default;
const Member = require("../../models/member").default;
const ScheduledClass = require("../../models/scheduledClass").default;
const { getMemberProfile } = require("../../controllers/client/member-controller");
/* eslint-enable @typescript-eslint/no-require-imports */

const DAY = 24 * 60 * 60 * 1000;

beforeAll(startHarness);
afterAll(stopHarness);
beforeEach(clearDb);

type ProfileResult = { status: number; body: unknown; error?: unknown };

function callProfile(user: unknown): Promise<ProfileResult> {
  return new Promise((resolve) => {
    const res = {
      statusCode: 0,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(body: unknown) {
        resolve({ status: this.statusCode, body: JSON.parse(JSON.stringify(body)) });
        return this;
      },
    };
    getMemberProfile({ user, query: {} }, res, (error: unknown) =>
      resolve({ status: 500, body: null, error })
    );
  });
}

describe("GET /member/profile with legacy member data", () => {
  it("returns 200 and saves the status change when an old booking lacks required fields", async () => {
    const user = await User.create({
      name: "Legacy Member",
      email: "legacy@profile.local",
      phoneNumber: "01130000077",
      password: "LegacySuite123!",
      role: "member",
    });

    const pkgId = new Types.ObjectId();
    const memberPkgId = new Types.ObjectId();
    const scid = new Types.ObjectId();
    const legacyBookingId = new Types.ObjectId();

    // Raw inserts, so the stored documents keep the old shape found in
    // production instead of getting schema defaults filled in.
    await ScheduledClass.collection.insertOne({
      _id: scid,
      startTime: new Date(Date.now() - 10 * DAY),
      endTime: new Date(Date.now() - 10 * DAY + 60 * 60 * 1000),
      bookedMembers: [],
    });
    await Member.collection.insertOne({
      uid: user._id,
      isActive: true,
      attendance: [],
      ptAttendance: [],
      // Ended a week ago but still flagged ACTIVE, so the profile call must
      // mark it EXPIRED and save.
      packages: [
        {
          _id: memberPkgId,
          pkgId,
          name: "Legacy package",
          pkgStartDate: new Date(Date.now() - 60 * DAY),
          pkgEndDate: new Date(Date.now() - 7 * DAY),
          status: "ACTIVE",
          remainingClasses: 3,
        },
      ],
      // Booking saved before bookingTime / isDropIn were required.
      bookings: [{ _id: legacyBookingId, scid }],
    });

    const authUser = await User.findById(user._id);
    const result = await callProfile(authUser);

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(200);
    const data = (result.body as {
      data: { isMember: boolean; bookings: { scid: { _id: string } }[] };
    }).data;
    expect(data.isMember).toBe(true);
    expect(data.bookings).toHaveLength(1);
    expect(data.bookings[0].scid._id).toBe(String(scid));

    const stored = await Member.collection.findOne({ uid: user._id });
    expect(stored.packages[0].status).toBe("EXPIRED");
    // The legacy booking is left exactly as it was: not rewritten, and not
    // replaced by its populated class document.
    expect(stored.bookings).toEqual([{ _id: legacyBookingId, scid }]);
  });
});
