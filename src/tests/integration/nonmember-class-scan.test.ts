/**
 * Non-members (role "user") check in to a class with a paid drop-in only.
 *
 * Paying the drop-in creates their Member record and the booking, so the scan
 * then succeeds. Without one, the scan used to return "Success" as a guest
 * while recording nothing; it must now fail like any unbooked scan.
 */
import mongoose, { Types } from "mongoose";
import { api, bearer, clearDb, startHarness, stopHarness } from "./harness";
import { PaymentsService } from "../../services/payments-service";

// The real logger, not the stub from src/tests/setup.ts: the drop-in and scan
// paths log, and only the real one shows a log line that would crash in prod.
jest.unmock("../../config/logger");

jest.setTimeout(180000);

/* eslint-disable @typescript-eslint/no-require-imports */
const User = require("../../models/user").default;
const Location = require("../../models/location").default;
const Class = require("../../models/class").default;
const Member = require("../../models/member").default;
const ScheduledClass = require("../../models/scheduledClass").default;
const Payment = require("../../models/payment").default;
/* eslint-enable @typescript-eslint/no-require-imports */

const PASSWORD = "NonMemberScan123!";
const MIN = 60 * 1000;
let seq = 0;
let locationId: string;
type FakeIo = { emit: jest.Mock; to: () => FakeIo };
const io: FakeIo = { emit: jest.fn(), to: () => io };

async function person(role: "user" | "member", name: string) {
  seq += 1;
  const phoneNumber = `0114${1000000 + seq}`;
  const user = await User.create({
    name,
    email: `${phoneNumber}@nonmember.local`,
    phoneNumber,
    password: PASSWORD,
    role,
  });
  if (role === "member") await Member.create({ uid: user._id, packages: [] });
  const login = await api().post("/auth/login").send({ phoneNumber, password: PASSWORD });
  if (login.status !== 200) throw new Error(`login failed: ${login.text}`);
  return { id: String(user._id), name, token: login.body.data.token as string };
}
type P = Awaited<ReturnType<typeof person>>;

async function scheduled(startsIn: number, ...booked: P[]) {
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
      bookedMembers: booked.map((p) => ({
        uid: new Types.ObjectId(p.id),
        method: "Studio",
      })),
      scans: [],
      waitingList: [],
    });
  return String(insertedId);
}

const scan = (p: P, scid: string) =>
  api().post(`/member/attend/${scid}`).set(bearer(p.token)).send({});
const scanRows = async (scid: string) =>
  (await ScheduledClass.findById(scid).lean()).scans.map((s: { uid: unknown; status: boolean }) => ({
    uid: String(s.uid),
    status: s.status,
  }));
const attended = async (p: P, scid: string) => {
  const m = await Member.findOne({ uid: p.id }).lean();
  return Boolean(m?.attendance?.some((a: { scid: unknown }) => String(a.scid) === scid));
};

beforeAll(async () => {
  const app = await startHarness();
  app.set("io", io);
});
afterAll(stopHarness);
beforeEach(async () => {
  await clearDb();
  io.emit.mockClear();
  jest.restoreAllMocks();
  const location = await Location.create({
    branchName: "Cairo",
    location: "Cairo",
    locationUrl: "https://example.test",
  });
  locationId = String(location._id);
});

describe("non-member class scan", () => {
  it("rejects a non-member who has not paid a drop-in and logs a failed scan", async () => {
    const guest = await person("user", "Unpaid Visitor");
    const scid = await scheduled(10 * MIN);

    const res = await scan(guest, scid);

    expect(res.status).toBe(404);
    expect(res.body.code).toBe("CLASS_NOT_BOOKED");
    expect(await scanRows(scid)).toEqual([{ uid: guest.id, status: false }]);
    expect(io.emit).toHaveBeenCalledWith(
      "FAILED-SCAN",
      expect.objectContaining({ code: "CLASS_NOT_BOOKED", member: "Unpaid Visitor" }),
    );
    expect(io.emit).not.toHaveBeenCalledWith("SUCCESS-SCAN", expect.anything());
    expect(await Member.exists({ uid: guest.id })).toBeNull();
  });

  it("checks in a non-member after they pay a class drop-in, and keeps them a non-member", async () => {
    const guest = await person("user", "Drop In Visitor");
    const scid = await scheduled(10 * MIN);
    // Stand in for Geidea: the payment is confirmed with this order id.
    jest.spyOn(PaymentsService, "checkPayment").mockResolvedValue("geidea-order-1");

    const paid = await api()
      .post("/member/dropIn")
      .set(bearer(guest.token))
      .send({ scid, merchantReferenceId: "mref-nonmember-1" });
    expect(paid.status).toBe(200);
    expect(await Payment.countDocuments({ uid: guest.id, purpose: "DROPIN" })).toBe(1);

    const res = await scan(guest, scid);

    expect(res.status).toBe(200);
    expect(await attended(guest, scid)).toBe(true);
    expect(await scanRows(scid)).toEqual([{ uid: guest.id, status: true }]);
    expect(io.emit).toHaveBeenCalledWith(
      "SUCCESS-SCAN",
      expect.objectContaining({ code: "CLASS_ATTENDED", member: "Drop In Visitor" }),
    );
    expect((await User.findById(guest.id).lean()).role).toBe("user");
  });

  it("still checks in a booked member and rejects an unbooked one", async () => {
    const booked = await person("member", "Booked Member");
    const unbooked = await person("member", "Unbooked Member");
    const scid = await scheduled(10 * MIN, booked);

    expect((await scan(booked, scid)).status).toBe(200);
    expect(await attended(booked, scid)).toBe(true);

    const res = await scan(unbooked, scid);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("CLASS_NOT_BOOKED");
    expect(await attended(unbooked, scid)).toBe(false);
  });
});
