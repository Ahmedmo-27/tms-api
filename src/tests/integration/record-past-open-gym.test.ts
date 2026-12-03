/**
 * Packages that bundle classes with open gym (Spacer Mix), once the classes are
 * used up: staff can still record a past open gym visit and the member can still
 * scan in, without touching the class balance. Classes stay blocked at zero.
 */
import mongoose, { Types } from "mongoose";
import { api, bearer, clearDb, startHarness, stopHarness } from "./harness";

jest.setTimeout(180000);

/* eslint-disable @typescript-eslint/no-require-imports */
const User = require("../../models/user").default;
const Package = require("../../models/package").default;
const Location = require("../../models/location").default;
const Class = require("../../models/class").default;
const Member = require("../../models/member").default;
const DailyAttendance = require("../../models/dailyAttendance").default;
/* eslint-enable @typescript-eslint/no-require-imports */

const PASSWORD = "PastOpenGym123!";
const DAY = 24 * 60 * 60 * 1000;
const start = new Date(Date.now() - 20 * DAY);
const yesterday = new Date(Date.now() - DAY).toISOString().slice(0, 10);

let phoneSeq = 0;
let staffToken: string;
let locationId: string;
let classId: string;

async function account(role: string): Promise<{ id: string; token: string }> {
  phoneSeq += 1;
  const phoneNumber = `0112${1000000 + phoneSeq}`;
  const user = await User.create({
    name: `${role} tester`,
    email: `${phoneNumber}@past.local`,
    phoneNumber,
    password: PASSWORD,
    role,
  });
  const login = await api().post("/auth/login").send({ phoneNumber, password: PASSWORD });
  return { id: String(user._id), token: login.body.data.token };
}

async function holder(
  category: string,
  name: string,
  opts: { remaining?: number; status?: string; classes?: boolean; endsIn?: number } = {},
) {
  const { remaining = 0, status = "ACTIVE", classes = true, endsIn = 20 } = opts;
  const pkg = await Package.create({
    name,
    category,
    numberOfSessions: 10,
    price: 1000,
    expiryPeriod: 45,
    opensClasses: classes ? [new Types.ObjectId(classId)] : [],
  });
  const member = await account("member");
  // Raw insert, so legacy status casing is stored exactly as given.
  await mongoose.connection.db!.collection("members").insertOne({
    uid: new Types.ObjectId(member.id),
    packages: [
      {
        _id: new Types.ObjectId(),
        pkgId: pkg._id,
        name,
        pkgStartDate: start,
        pkgEndDate: new Date(Date.now() + endsIn * DAY),
        status,
        locationId: new Types.ObjectId(locationId),
        remainingClasses: remaining,
        adjustmentHistory: [],
      },
    ],
    bookings: [],
    attendance: [],
    ptAttendance: [],
    isActive: true,
  });
  return { ...member, pkgId: String(pkg._id) };
}

type Holder = Awaited<ReturnType<typeof holder>>;

const openGym = { date: yesterday, classId: "OPEN_GYM", className: "Open Gym", isOpenGym: true };
const aClass = () => ({ date: yesterday, classId, className: "Flow Yoga" });

const record = (m: Holder, sessions: unknown[]) =>
  api()
    .post("/admin/member-packages/previous-sessions")
    .set(bearer(staffToken))
    .send({
      uid: m.id,
      pkgId: m.pkgId,
      pkgStartDate: start.toISOString(),
      previousSessionDates: sessions,
    });

const scan = (m: Holder) =>
  api().post(`/member/attend/opengym:${locationId}`).set(bearer(m.token)).send({});

const heldPackage = async (m: Holder) =>
  (await Member.findOne({ uid: m.id }).lean()).packages[0];

async function openGymRows(m: Holder): Promise<any[]> {
  const days = await DailyAttendance.find({}).lean();
  return days
    .flatMap((d: any) => d.openGymAttendance)
    .filter((r: any) => String(r.uid) === m.id && r.status === "SUCCESS");
}

beforeAll(async () => {
  const app = await startHarness();
  const io = { emit: jest.fn(), to: () => io };
  app.set("io", io);
});
afterAll(stopHarness);

beforeEach(async () => {
  await clearDb();
  staffToken = (await account("management")).token;
  const location = await Location.create({
    branchName: "Cairo",
    location: "Cairo",
    locationUrl: "https://example.test",
  });
  locationId = String(location._id);
  const cls = await mongoose.connection.db!
    .collection(Class.collection.name)
    .insertOne({ title: "Flow Yoga", category: "STUDIO", price: 300, points: 1 });
  classId = String(cls.insertedId);
});

describe("recording past sessions at zero classes left", () => {
  it.each([
    ["MIXED", "Spacer Mix (Studio + Space)"],
    ["OPEN_GYM", "Monthly plus ten"],
  ])("records an open gym visit on a %s package with classes", async (category, name) => {
    const m = await holder(category, name);

    const res = await record(m, [openGym]);

    expect(res.status).toBe(200);
    const held = await heldPackage(m);
    expect(held.remainingClasses).toBe(0);
    expect(held.status).toBe("ACTIVE");
    expect(held.adjustmentHistory).toHaveLength(1);
    expect(held.adjustmentHistory[0]).toMatchObject({ source: "SPACE_WALK", amount: 0 });
    expect(await openGymRows(m)).toHaveLength(1);
  });

  it("refuses a class on the same mix package, alone or next to open gym", async () => {
    const m = await holder("MIXED", "Spacer Mix (Studio + Space)");

    for (const sessions of [[aClass()], [openGym, aClass()]]) {
      const res = await record(m, sessions);
      expect(res.status).toBe(400);
      expect(res.text).toContain("Only 0 classes remaining");
    }

    const held = await heldPackage(m);
    expect(held.remainingClasses).toBe(0);
    expect(held.adjustmentHistory).toHaveLength(0);
    expect(await openGymRows(m)).toHaveLength(0);
  });

  it("refuses a class-only package, even when the request says open gym", async () => {
    const m = await holder("STUDIO", "Studio 10");

    for (const sessions of [[aClass()], [openGym]]) {
      expect((await record(m, sessions)).status).toBe(400);
    }
    expect((await heldPackage(m)).remainingClasses).toBe(0);
    expect(await openGymRows(m)).toHaveLength(0);
  });

  it("does not log the same open gym day twice", async () => {
    const m = await holder("MIXED", "Spacer Mix (Studio + Space)");
    await record(m, [openGym]);
    expect((await record(m, [openGym])).status).toBe(200);
    expect((await heldPackage(m)).adjustmentHistory).toHaveLength(1);
    expect(await openGymRows(m)).toHaveLength(1);
  });
});

it("with classes left, only the class is deducted", async () => {
  const m = await holder("MIXED", "Spacer Mix (Studio + Space)", { remaining: 3 });
  expect((await record(m, [openGym, aClass()])).status).toBe(200);
  expect((await heldPackage(m)).remainingClasses).toBe(2);
});

describe("live open gym scan at zero classes left", () => {
  it.each(["ACTIVE", "Active", "COMPLETED", "Completed"])(
    "lets a mix member in when the stored status is %s",
    async (status) => {
      const m = await holder("MIXED", "Spacer Mix (Studio + Space)", { status });
      const res = await scan(m);
      expect(res.status).toBe(200);
      expect((await heldPackage(m)).remainingClasses).toBe(0);
      expect(await openGymRows(m)).toHaveLength(1);
    },
  );

  it.each([
    ["an expired mix package", "MIXED", "Spacer Mix (Studio + Space)", -3],
    ["a class-only package", "STUDIO", "Studio 10", 20],
  ])("still refuses %s", async (_label, category, name, endsIn) => {
    // Someone else's mix package, so the branch does have open gym packages.
    await holder("MIXED", "Spacer Mix (Studio + Space)");
    const m = await holder(category, name, { status: "COMPLETED", endsIn });
    expect((await scan(m)).status).toBe(403);
    expect(await openGymRows(m)).toHaveLength(0);
  });
});
