/**
 * Front-desk package edits with logging switched on, as in production.
 *
 * The shared setup stubs the logger, so no log line is ever formatted. These
 * requests once failed only in production, because a log line inside the
 * transaction tried to serialise the database client.
 */
import { Types } from "mongoose";
import { Writable } from "stream";
import { transports } from "winston";
import logger from "../../config/logger";
import { api, bearer, clearDb, startHarness, stopHarness } from "./harness";

// The real logger, not the stub from src/tests/setup.ts.
jest.unmock("../../config/logger");

jest.setTimeout(180000);

/* eslint-disable @typescript-eslint/no-require-imports */
const User = require("../../models/user").default;
const Package = require("../../models/package").default;
const Location = require("../../models/location").default;
const Member = require("../../models/member").default;
const DailyAttendance = require("../../models/dailyAttendance").default;
/* eslint-enable @typescript-eslint/no-require-imports */

const PASSWORD = "LoggingSuite123!";
const DAY = 24 * 60 * 60 * 1000;
const start = new Date(Date.now() - 20 * DAY);
const day = (offset: number) =>
  new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);

let staffToken: string;
let logged = "";
const sink = new transports.Stream({
  stream: new Writable({
    write(chunk, _enc, done) {
      logged += chunk;
      done();
    },
  }),
});

beforeAll(async () => {
  const app = await startHarness();
  const io = { emit: jest.fn(), to: () => io };
  app.set("io", io);
  logger.clear().add(sink);
});
afterAll(async () => {
  await stopHarness();
});

beforeEach(async () => {
  await clearDb();
  logged = "";
  const phoneNumber = "01130000002";
  await User.create({
    name: "Manager",
    email: "manager@logging.local",
    phoneNumber,
    password: PASSWORD,
    role: "management",
  });
  const login = await api().post("/auth/login").send({ phoneNumber, password: PASSWORD });
  staffToken = login.body.data.token;
});

/** A member holding one package with 5 classes left. */
async function holder(category: "PERSONAL_TRAINING" | "STUDIO" | "OPEN_GYM" | "MIXED") {
  const location = await Location.create({
    branchName: "Cairo",
    location: "Cairo",
    locationUrl: "https://example.test",
  });
  const classId = new Types.ObjectId();
  const hasClasses = category === "STUDIO" || category === "MIXED";
  const pkg = await Package.create({
    name: `${category} pack`,
    category,
    numberOfSessions: 12,
    price: 6800,
    expiryPeriod: 45,
    opensClasses: hasClasses ? [classId] : [],
    ...(category === "PERSONAL_TRAINING" ? { coachId: new Types.ObjectId() } : {}),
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
        remainingClasses: 5,
        locationId: location._id,
      },
    ],
  });
  return {
    uid,
    classId: String(classId),
    ids: { uid: String(uid), pkgId: String(pkg._id), pkgStartDate: start.toISOString() },
    held: async () => (await Member.findOne({ uid }).lean()).packages[0],
  };
}

const send = (method: "post" | "patch", path: string, body: object) =>
  api()[method](`/admin/member-packages/${path}`).set(bearer(staffToken)).send(body);

const record = (ids: object, sessions: object[]) =>
  send("post", "previous-sessions", { ...ids, previousSessionDates: sessions });

describe.each(["PERSONAL_TRAINING", "STUDIO", "OPEN_GYM", "MIXED"] as const)(
  "%s package",
  (category) => {
    it("deducts a class", async () => {
      const m = await holder(category);
      const res = await send("patch", "adjust", {
        ...m.ids, amount: 1, type: "DEDUCT", reason: "Completed session",
      });
      expect([res.status, res.body.message]).toEqual([200, "Package updated!"]);
      expect((await m.held()).remainingClasses).toBe(4);
      expect((await m.held()).adjustmentHistory).toHaveLength(1);
    });

    it("adds a class", async () => {
      const m = await holder(category);
      const res = await send("patch", "adjust", {
        ...m.ids, amount: 1, type: "ADD", reason: "Goodwill",
      });
      expect([res.status, res.body.message]).toEqual([200, "Package updated!"]);
      expect((await m.held()).remainingClasses).toBe(6);
    });

    it("records past sessions", async () => {
      const m = await holder(category);
      const extra = category === "STUDIO" || category === "MIXED"
        ? { classId: m.classId, className: "Flow Yoga" }
        : {};
      const res = await record(m.ids, [
        { date: day(-3), ...extra },
        { date: day(-1), ...extra },
      ]);
      expect([res.status, res.body.message]).toEqual([
        200, "Previous sessions recorded successfully!",
      ]);
      expect((await m.held()).remainingClasses).toBe(3);
      expect((await m.held()).adjustmentHistory).toHaveLength(2);
    });

    it("changes the end date", async () => {
      const m = await holder(category);
      const res = await send("patch", "edit", { ...m.ids, pkgEndDate: day(30) });
      expect([res.status, res.body.message]).toEqual([200, expect.any(String)]);
    });
  }
);

it("shows a past PT session on the scans monitor", async () => {
  const m = await holder("PERSONAL_TRAINING");
  expect((await record(m.ids, [{ date: day(-1) }])).status).toBe(200);
  const days = await DailyAttendance.find({ "ptAttendance.uid": m.uid }).lean();
  expect(days).toHaveLength(1);
  expect(days[0].ptAttendance[0].status).toBe("SUCCESS");
});

it("keeps database internals out of the log", async () => {
  const m = await holder("PERSONAL_TRAINING");
  await send("patch", "adjust", {
    ...m.ids, amount: 1, type: "DEDUCT", reason: "Completed session",
  });
  expect(logged).toContain("Package Matched");
  expect(logged).not.toMatch(/credentials|sessionPool|mongodb:\/\//i);
});

it("does not fail the caller when the metadata cannot be serialised", () => {
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  expect(() => logger.info("Looping", loop)).not.toThrow();
  expect(logged).toContain("Looping [metadata not loggable: TypeError]");
});
