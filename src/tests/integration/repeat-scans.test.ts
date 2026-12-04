/**
 * The app re-reads the QR code as soon as the result dialog closes, so one
 * visit often arrives twice. The repeat must succeed, charge nothing and leave
 * no failed row behind.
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
const ScheduledClass = require("../../models/scheduledClass").default;
const DailyAttendance = require("../../models/dailyAttendance").default;
/* eslint-enable @typescript-eslint/no-require-imports */

const PASSWORD = "RepeatScan123!";
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
let seq = 0;
let locationId: string;
const io: any = { emit: jest.fn(), to: () => io };

type Held = { category: string; remaining: number; startedDaysAgo?: number };

async function member(...held: Held[]) {
  seq += 1;
  const phoneNumber = `0113${1000000 + seq}`;
  const user = await User.create({
    name: "Scanner",
    email: `${phoneNumber}@scan.local`,
    phoneNumber,
    password: PASSWORD,
    role: "member",
  });
  const packages = [];
  for (const { category, remaining, startedDaysAgo = 10 } of held) {
    const pkg = await Package.create({
      name: `${category} ${startedDaysAgo}`,
      category,
      numberOfSessions: 10,
      price: 1000,
      expiryPeriod: 45,
    });
    packages.push({
      pkgId: pkg._id,
      name: pkg.name,
      pkgStartDate: new Date(Date.now() - startedDaysAgo * DAY),
      pkgEndDate: new Date(Date.now() + 20 * DAY),
      status: "ACTIVE",
      remainingClasses: remaining,
    });
  }
  await Member.create({ uid: user._id, packages });
  const login = await api().post("/auth/login").send({ phoneNumber, password: PASSWORD });
  return { id: String(user._id), token: login.body.data.token as string };
}
type M = Awaited<ReturnType<typeof member>>;

const scan = (m: M, code: string) =>
  api().post(`/member/attend/${code}`).set(bearer(m.token)).send({});
const left = async (m: M) =>
  (await Member.findOne({ uid: m.id }).lean()).packages.map((p: any) => p.remainingClasses);
const statuses = async (source: "ptAttendance" | "openGymAttendance") =>
  (await DailyAttendance.find({}).lean()).flatMap((d: any) =>
    d[source].map((r: any) => r.status),
  );
/** Makes the recorded visit look `ms` older. */
async function age(source: "ptAttendance" | "openGymAttendance", ms: number) {
  await DailyAttendance.updateMany(
    {},
    { $set: { [`${source}.$[].time`]: new Date(Date.now() - ms) } },
  );
}

beforeAll(async () => {
  const app = await startHarness();
  app.set("io", io);
});
afterAll(stopHarness);
beforeEach(async () => {
  await clearDb();
  io.emit.mockClear();
  const location = await Location.create({
    branchName: "Cairo",
    location: "Cairo",
    locationUrl: "https://example.test",
  });
  locationId = String(location._id);
});

describe("PT", () => {
  it.each(["pt", "branch"])("accepts a repeat of a %s scan and charges once", async (kind) => {
    const m = await member({ category: "PERSONAL_TRAINING", remaining: 5 });
    const code = kind === "pt" ? "pt" : `pt:${locationId}`;
    for (let i = 0; i < 3; i++) expect((await scan(m, code)).status).toBe(200);
    expect(await left(m)).toEqual([4]);
    expect(await statuses("ptAttendance")).toEqual(["SUCCESS"]);
    expect(io.emit).not.toHaveBeenCalledWith("FAILED-SCAN", expect.anything());
  });

  it("does not move on to the next package when the first scan used the last session", async () => {
    const m = await member(
      { category: "PERSONAL_TRAINING", remaining: 1, startedDaysAgo: 15 },
      { category: "PERSONAL_TRAINING", remaining: 8, startedDaysAgo: 2 },
    );
    await scan(m, "pt");
    expect((await scan(m, "pt")).status).toBe(200);
    expect(await left(m)).toEqual([0, 8]);
  });

  it.each([5, 1])(
    "says already recorded later the same day (%i sessions before the visit)",
    async (remaining) => {
      const m = await member({ category: "PERSONAL_TRAINING", remaining });
      await scan(m, "pt");
      await age("ptAttendance", 10 * MIN);
      const res = await scan(m, "pt");
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("ATTENDANCE_ALREADY_RECORDED");
      expect(await left(m)).toEqual([remaining - 1]);
      expect(await statuses("ptAttendance")).toEqual(["SUCCESS"]);
    },
  );

  it("still refuses a member without a PT package", async () => {
    await member({ category: "PERSONAL_TRAINING", remaining: 5 });
    const m = await member({ category: "OPEN_GYM", remaining: 5 });
    for (let i = 0; i < 2; i++) expect((await scan(m, "pt")).status).toBe(403);
    expect(await statuses("ptAttendance")).toEqual(["FAILED", "FAILED"]);
  });
});

describe("open gym", () => {
  it("accepts a repeat, then says already recorded later in the day", async () => {
    const m = await member({ category: "OPEN_GYM", remaining: 100 });
    const code = `opengym:${locationId}`;
    expect((await scan(m, code)).status).toBe(200);
    expect((await scan(m, code)).status).toBe(200);
    await age("openGymAttendance", 10 * MIN);
    expect((await scan(m, code)).status).toBe(409);
    expect(await statuses("openGymAttendance")).toEqual(["SUCCESS"]);
  });

  it("does not let one member's visit cover another's", async () => {
    const a = await member({ category: "OPEN_GYM", remaining: 100 });
    const b = await member({ category: "STUDIO", remaining: 5 });
    expect((await scan(a, `opengym:${locationId}`)).status).toBe(200);
    expect((await scan(b, `opengym:${locationId}`)).status).toBe(403);
  });

  it("still rejects a malformed branch code", async () => {
    const m = await member({ category: "OPEN_GYM", remaining: 100 });
    expect((await scan(m, "opengym:nope")).status).toBe(400);
  });
});

describe("simultaneous copies of one scan", () => {
  it.each([
    ["PERSONAL_TRAINING", "ptAttendance", "pt"],
    ["OPEN_GYM", "openGymAttendance", "opengym"],
  ] as const)("%s: all succeed, one is recorded", async (category, source, prefix) => {
    const m = await member({ category, remaining: 5 });
    const code = `${prefix}:${locationId}`;
    const res = await Promise.all([1, 2, 3].map(() => scan(m, code)));
    expect(res.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(await statuses(source)).toEqual(["SUCCESS"]);
    if (category === "PERSONAL_TRAINING") expect(await left(m)).toEqual([4]);
  });
});

describe("class", () => {
  async function scheduled(startsIn: number, ...booked: M[]) {
    const cls = await mongoose.connection.db!
      .collection(Class.collection.name)
      .insertOne({ title: "Flow", category: "STUDIO", price: 300, points: 1 });
    const { insertedId } = await mongoose.connection.db!
      .collection(ScheduledClass.collection.name)
      .insertOne({
        cid: cls.insertedId,
        startTime: new Date(Date.now() + startsIn),
        endTime: new Date(Date.now() + startsIn + 60 * MIN),
        locationId: new Types.ObjectId(locationId),
        availableSlots: 5,
        bookedMembers: booked.map((m) => ({
          uid: new Types.ObjectId(m.id),
          method: "Studio",
        })),
        scans: [],
        waitingList: [],
      });
    return String(insertedId);
  }
  const scans = async (scid: string) =>
    (await ScheduledClass.findById(scid).lean()).scans.map((s: any) => s.status);

  it("accepts a repeat, and one after check-in closes keeps the visit", async () => {
    const m = await member();
    const scid = await scheduled(5 * MIN, m);
    expect((await scan(m, scid)).status).toBe(200);
    expect((await scan(m, scid)).status).toBe(200);
    await ScheduledClass.updateOne(
      { _id: scid },
      { $set: { startTime: new Date(Date.now() - 40 * MIN) } },
    );
    expect((await scan(m, scid)).status).toBe(200);
    expect(await scans(scid)).toEqual([true]);
    expect((await Member.findOne({ uid: m.id }).lean()).attendance).toHaveLength(1);
  });

  it("still refuses a first scan that is late or not booked", async () => {
    const m = await member();
    expect((await scan(m, await scheduled(-40 * MIN, m))).body.code).toBe(
      "PAST_ATTENDANCE_DEADLINE",
    );
    expect((await scan(m, await scheduled(5 * MIN))).body.code).toBe("CLASS_NOT_BOOKED");
  });
});
