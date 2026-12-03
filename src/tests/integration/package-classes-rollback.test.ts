/**
 * Changing a member's class balance and logging why happen together: when any
 * later step fails, the balance must go back to what it was.
 */
import mongoose, { Types } from "mongoose";
import { api, bearer, clearDb, startHarness, stopHarness } from "./harness";

jest.setTimeout(180000);

/* eslint-disable @typescript-eslint/no-require-imports */
const User = require("../../models/user").default;
const Package = require("../../models/package").default;
const Location = require("../../models/location").default;
const Member = require("../../models/member").default;
const DailyAttendance = require("../../models/dailyAttendance").default;
/* eslint-enable @typescript-eslint/no-require-imports */

const PASSWORD = "RollbackSuite123!";
const DAY = 24 * 60 * 60 * 1000;
const start = new Date(Date.now() - 20 * DAY);
const yesterday = new Date(Date.now() - DAY).toISOString().slice(0, 10);

let staffToken: string;

/** Seeds a member holding one package with 1 class left. */
async function holder(category: string, locationId?: Types.ObjectId) {
  const classId = new Types.ObjectId();
  const pkg = await Package.create({
    name: `${category} pack`,
    category,
    numberOfSessions: 10,
    price: 1000,
    expiryPeriod: 45,
    opensClasses: category === "STUDIO" ? [classId] : [],
  });
  const uid = new Types.ObjectId();
  await Member.create({
    uid,
    packages: [
      {
        pkgId: pkg._id,
        name: pkg.name,
        pkgStartDate: start,
        pkgEndDate: new Date(Date.now() + 20 * DAY),
        status: "ACTIVE",
        remainingClasses: 1,
        ...(locationId ? { locationId } : {}),
      },
    ],
  });
  return {
    classId: String(classId),
    ids: { uid: String(uid), pkgId: String(pkg._id), pkgStartDate: start.toISOString() },
    held: async () => (await Member.findOne({ uid }).lean()).packages[0],
  };
}

type Holder = Awaited<ReturnType<typeof holder>>;

const record = (m: Holder) =>
  api()
    .post("/admin/member-packages/previous-sessions")
    .set(bearer(staffToken))
    .send({
      ...m.ids,
      previousSessionDates: [{ date: yesterday, classId: m.classId, className: "Flow Yoga" }],
    });

const adjust = (m: Holder) =>
  api()
    .patch("/admin/member-packages/adjust")
    .set(bearer(staffToken))
    .send({ ...m.ids, amount: 1, type: "DEDUCT", reason: "Completed session" });

async function expectUntouched(m: Holder) {
  const held = await m.held();
  expect(held.remainingClasses).toBe(1);
  expect(held.status).toBe("ACTIVE");
  expect(held.adjustmentHistory ?? []).toHaveLength(0);
}

async function expectOneClassUsed(m: Holder) {
  const held = await m.held();
  expect(held.remainingClasses).toBe(0);
  expect(held.status).toBe("COMPLETED");
  expect(held.adjustmentHistory).toHaveLength(1);
}

beforeAll(async () => {
  const app = await startHarness();
  const io = { emit: jest.fn(), to: () => io };
  app.set("io", io);
});
afterAll(stopHarness);
afterEach(() => jest.restoreAllMocks());

beforeEach(async () => {
  await clearDb();
  const phoneNumber = "01130000001";
  await User.create({
    name: "Manager",
    email: "manager@rollback.local",
    phoneNumber,
    password: PASSWORD,
    role: "management",
  });
  const login = await api().post("/auth/login").send({ phoneNumber, password: PASSWORD });
  staffToken = login.body.data.token;
});

describe("recording past sessions", () => {
  it("gives the class back when the session cannot be saved", async () => {
    // No branch on the package, the member or the request: the backdated class
    // session cannot be created.
    const m = await holder("STUDIO");
    expect((await record(m)).status).toBeGreaterThanOrEqual(400);
    await expectUntouched(m);
    expect(await mongoose.connection.db!.collection("scheduledclasses").countDocuments()).toBe(0);
  });

  it("uses one class when it succeeds", async () => {
    const location = await Location.create({
      branchName: "Cairo",
      location: "Cairo",
      locationUrl: "https://example.test",
    });
    const m = await holder("STUDIO", location._id);
    expect((await record(m)).status).toBe(200);
    await expectOneClassUsed(m);
  });
});

describe("adjusting classes", () => {
  it("gives the class back when the attendance cannot be saved", async () => {
    const m = await holder("PERSONAL_TRAINING");
    jest.spyOn(DailyAttendance, "recordPtAttendance").mockRejectedValue(new Error("boom"));
    expect((await adjust(m)).status).toBeGreaterThanOrEqual(400);
    await expectUntouched(m);
  });

  it("uses one class when it succeeds", async () => {
    const m = await holder("PERSONAL_TRAINING");
    expect((await adjust(m)).status).toBe(200);
    await expectOneClassUsed(m);
  });
});
