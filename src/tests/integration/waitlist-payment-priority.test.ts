/**
 * Waitlist priority and paid purchases, through the real app and database.
 * Only Geidea's HTTP client is faked.
 */
import { Types } from "mongoose";
import { api, bearer, clearDb, startHarness, stopHarness } from "./harness";

jest.setTimeout(180000);

/* eslint-disable @typescript-eslint/no-require-imports */
const User = require("../../models/user").default;
const Package = require("../../models/package").default;
const Location = require("../../models/location").default;
const Class = require("../../models/class").default;
const Member = require("../../models/member").default;
const Payment = require("../../models/payment").default;
const Reservation = require("../../models/reservation").default;
const WaitlistEntry = require("../../models/waitlistEntry").default;
const ScheduledClass = require("../../models/scheduledClass").default;
const { PaymentsService } = require("../../services/payments-service");
const { WaitlistService } = require("../../services/waitlist-service");
const { BookingsService } = require("../../services/bookings-service");
const erp = require("../../services/egygap-erp-service");
/* eslint-enable @typescript-eslint/no-require-imports */

const PASSWORD = "Waitlist123!";
const HOUR = 60 * 60 * 1000;
const PRICE = 450;
let seq = 0;
let cid: string;
let locationId: string;
let orders: Record<string, any[]>;

type Person = { id: string; token: string };

async function person(role = "member"): Promise<Person> {
  seq += 1;
  const phoneNumber = `0114${1000000 + seq}`;
  const user = await User.create({
    name: `P${seq}`, email: `${phoneNumber}@wait.local`, phoneNumber, password: PASSWORD, role,
  });
  await Member.create({ uid: user._id, packages: [] });
  const login = await api().post("/auth/login").send({ phoneNumber, password: PASSWORD });
  return { id: String(user._id), token: login.body.data.token };
}

async function session(availableSlots: number, hoursAway = 24, booked: string[] = []) {
  const startTime = new Date(Date.now() + hoursAway * HOUR);
  const doc = await ScheduledClass.create({
    cid, locationId, availableSlots, startTime,
    endTime: new Date(startTime.getTime() + HOUR),
    bookedMembers: booked.map((uid) => ({ uid, method: "Drop In" })),
  });
  return String(doc._id);
}

async function bookedBy(p: Person, scid: string) {
  await Member.updateOne({ uid: p.id }, {
    $push: { bookings: { scid, bookingTime: new Date(), isDropIn: true } },
  });
}

const ref = (scid: string, p: Person) => `${scid}${p.id.slice(-4)}`;
function pay(mref: string, amount = PRICE) {
  const orderId = new Types.ObjectId().toString();
  (orders[mref] ||= []).push({ orderId, currency: "EGP", totalAmount: amount, status: "Success" });
  return orderId;
}
const join = (p: Person, scid: string) =>
  api().post("/member/subToWaitingList").set(bearer(p.token)).send({ scid, fcmToken: "" });
const dropIn = (p: Person, scid: string, merchantReferenceId: unknown = ref(scid, p)) =>
  api().post("/member/dropIn").set(bearer(p.token)).send({ scid, merchantReferenceId });
const check = (p: Person, scid: string) =>
  api().get(`/member/dropIn/${scid}/check`).set(bearer(p.token));
async function shownSlots(p: Person, scid: string, hoursAway = 24) {
  const date = new Date(Date.now() + hoursAway * HOUR).toISOString();
  const res = await api().get("/member/schedule").query({ date }).set(bearer(p.token));
  expect(res.status).toBe(200);
  return res.body.data.find((c: any) => c._id === scid).availableSlots;
}

beforeAll(async () => {
  await startHarness();
  await Promise.all([Reservation.init(), WaitlistEntry.init()]);
});
afterAll(stopHarness);

beforeEach(async () => {
  await clearDb();
  orders = {};
  jest.restoreAllMocks();
  jest.spyOn(PaymentsService.geidea, "get").mockImplementation(async (_url: any, cfg: any) => ({
    data: { orders: orders[cfg.params.MerchantReferenceId] ?? [] },
  }));
  jest.spyOn(erp, "sendPaymentToRentalSystem").mockResolvedValue(undefined);
  const location = await Location.create({
    branchName: "The Mind Space", location: "New Cairo", locationUrl: "https://example.test",
  });
  locationId = String(location._id);
  const cls = await Class.create({
    title: "Mat Pilates", category: "STUDIO", price: PRICE, points: 1,
    locations: [locationId], description: "d", allowDropIn: true,
  });
  cid = String(cls._id);
});

describe("a freed spot belongs to the waitlist", () => {
  it("goes cancel -> first waiter -> second waiter, and blocks everyone else", async () => {
    const [owner, first, second, outsider] = [await person(), await person(), await person(), await person()];
    const scid = await session(0, 24, [owner.id]);
    await bookedBy(owner, scid);
    expect((await join(first, scid)).status).toBe(200);
    expect((await join(second, scid)).status).toBe(200);

    const cancel = await api().delete(`/member/cancel/${scid}`).set(bearer(owner.token));
    expect(cancel.status).toBe(200);

    expect(await shownSlots(first, scid)).toBe(1);
    expect(await shownSlots(second, scid)).toBe(0);
    expect(await shownSlots(outsider, scid)).toBe(0);

    expect((await check(first, scid)).body.data).toEqual({ price: PRICE });
    expect((await check(second, scid)).body.code).toBe("STILL_WAITING");
    expect((await check(outsider, scid)).body.code).toBe("SPOT_RESERVED");
    // The message says to join the waitlist, so joining has to work
    expect((await join(outsider, scid)).status).toBe(200);

    pay(ref(scid, first));
    expect((await dropIn(first, scid)).status).toBe(200);
    expect(await WaitlistEntry.findOne({ userId: first.id })).toMatchObject({ status: "BOOKED" });

    // Another spot opens some other way (refund, scan edit): the sweep finds it
    await ScheduledClass.updateOne({ _id: scid }, { $inc: { availableSlots: 1 } });
    await WaitlistService.expireReservations();
    expect((await check(second, scid)).status).toBe(200);
    expect((await check(outsider, scid)).body.code).toBe("STILL_WAITING");
  });

  it("holds every freed spot, not only the one on offer", async () => {
    const [a, b, outsider] = [await person(), await person(), await person("user")];
    const scid = await session(0);
    await join(a, scid);
    await join(b, scid);
    await ScheduledClass.updateOne({ _id: scid }, { availableSlots: 2 });
    await WaitlistService.expireReservations();
    expect(await shownSlots(outsider, scid)).toBe(0);
    await ScheduledClass.updateOne({ _id: scid }, { availableSlots: 3 });
    expect(await shownSlots(outsider, scid)).toBe(1);
  });

  it("passes an expired offer on, and a leaver's offer too", async () => {
    const [a, b, c] = [await person(), await person(), await person()];
    const scid = await session(0);
    for (const p of [a, b, c]) await join(p, scid);
    await ScheduledClass.updateOne({ _id: scid }, { availableSlots: 1 });
    await WaitlistService.expireReservations();
    await Reservation.updateOne({ userId: a.id }, { expiresAt: new Date(0) });
    await WaitlistService.expireReservations();
    expect((await check(a, scid)).body.code).toBe("RESERVATION_EXPIRED");
    expect((await check(b, scid)).status).toBe(200);
    await WaitlistService.leaveWaitlist(b.id, scid);
    expect((await check(c, scid)).status).toBe(200);
  });

  it("does not let a booked member wait for their own class", async () => {
    const a = await person();
    const scid = await session(0, 24, [a.id]);
    expect((await join(a, scid)).body.code).toBe("ALREADY_BOOKED");
  });

  it("opens to everyone in the last hour", async () => {
    const [a, outsider] = [await person(), await person("user")];
    const scid = await session(0, 0.75);
    await join(a, scid);
    await ScheduledClass.updateOne({ _id: scid }, { availableSlots: 1 });
    expect((await check(outsider, scid)).status).toBe(200);
  });

  it("keeps the installed app away from the gateway, and tells newer builds why", async () => {
    const [a, outsider] = [await person(), await person()];
    const scid = await session(0);
    await join(a, scid);
    await ScheduledClass.updateOne({ _id: scid }, { availableSlots: 1 });
    const book = (version: string) =>
      api().post(`/member/book/${scid}`).set({ ...bearer(outsider.token), "x-app-version": version });
    expect((await book("1.0.13")).body).toMatchObject({
      code: "CLASS_NOT_FOUND", message: expect.stringContaining("reserved for waitlisted"),
    });
    expect((await book("1.0.14")).body.code).toBe("SPOT_RESERVED");
  });

  it("shows a non-member's own class as full so it is not paid for twice", async () => {
    const guest = await person("user");
    const scid = await session(5, 24, [guest.id]);
    expect(await shownSlots(guest, scid)).toBe(0);
    expect((await check(guest, scid)).body.code).toBe("CLASS_ALREADY_BOOKED");
  });
});

describe("money taken is never lost", () => {
  it("records a payment when the spot was refused afterwards, once", async () => {
    const guest = await person("user");
    const scid = await session(0);
    const orderId = pay(ref(scid, guest));
    for (let i = 0; i < 2; i++) expect((await dropIn(guest, scid)).status).toBe(409);
    const saved = await Payment.find({ uid: guest.id });
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      orderId, amount: PRICE, note: expect.stringContaining("PAID BUT NOT FULFILLED (CLASS_FULLY_BOOKED)"),
    });
  });

  it("records nothing when the member closed the gateway without paying", async () => {
    const guest = await person("user");
    const scid = await session(3);
    expect((await dropIn(guest, scid)).body.code).toBe("INVALID_PAYMENT");
    orders[ref(scid, guest)] = [{ orderId: "x", currency: "EGP", totalAmount: PRICE, status: "Failed" }];
    expect((await dropIn(guest, scid)).body.code).toBe("PAYMENT_FAILED");
    expect(await Payment.countDocuments()).toBe(0);
    expect((await ScheduledClass.findById(scid)).availableSlots).toBe(3);
  });

  it("two buyers racing for the last spot: one booked, both payments recorded", async () => {
    const [a, b] = [await person("user"), await person("user")];
    const scid = await session(1);
    pay(ref(scid, a));
    pay(ref(scid, b));
    const statuses = (await Promise.all([dropIn(a, scid), dropIn(b, scid)])).map((r) => r.status);
    expect(statuses.sort()).toEqual([200, 409]);
    const cls = await ScheduledClass.findById(scid);
    expect(cls.availableSlots).toBe(0);
    expect(cls.bookedMembers).toHaveLength(1);
    expect(await Payment.countDocuments()).toBe(2);
    expect(await Payment.countDocuments({ note: /NOT FULFILLED/ })).toBe(1);
  });

  it("the same confirm sent twice at once books and charges once", async () => {
    const a = await person("user");
    const scid = await session(5);
    pay(ref(scid, a));
    const res = await Promise.all([dropIn(a, scid), dropIn(a, scid)]);
    expect(res.map((r) => r.status)).toEqual([200, 200]);
    expect(await Payment.countDocuments()).toBe(1);
    expect((await ScheduledClass.findById(scid)).availableSlots).toBe(4);
  });

  it("an ERP outage does not undo a paid booking", async () => {
    erp.sendPaymentToRentalSystem.mockRejectedValue(new Error("ERP down"));
    const a = await person("user");
    const scid = await session(1);
    pay(ref(scid, a));
    expect((await dropIn(a, scid)).status).toBe(200);
    expect(await Payment.countDocuments({ uid: a.id })).toBe(1);
  });

  it("a waitlist failure does not fail a finished cancellation", async () => {
    const a = await person();
    const scid = await session(0, 24, [a.id]);
    await bookedBy(a, scid);
    jest.spyOn(WaitlistService, "processWaitlist").mockRejectedValue(new Error("boom"));
    expect((await api().delete(`/member/cancel/${scid}`).set(bearer(a.token))).status).toBe(200);
  });
});

describe("a payment reference only unlocks what it paid for", () => {
  const buy = (p: Person, pkgId: string, merchantReferenceId?: unknown) =>
    api().post("/member/packages").set(bearer(p.token)).send({ pkgId, merchantReferenceId });
  const pkg = async (name: string, price: number) =>
    String((await Package.create({ name, category: "STUDIO", numberOfSessions: 10, price, expiryPeriod: 45 }))._id);
  const owned = async (p: Person) => (await Member.findOne({ uid: p.id })).packages.length;

  it("gives no package without a reference, or with a query in its place", async () => {
    const a = await person();
    const id = await pkg("Ten", 4300);
    for (const bad of [undefined, "", { $ne: null }]) {
      expect((await buy(a, id, bad)).status).toBe(400);
    }
    expect(await owned(a)).toBe(0);
    expect(await Payment.countDocuments()).toBe(0);
  });

  it("does not turn a cheap package payment into an expensive package", async () => {
    const a = await person();
    const [cheap, dear] = [await pkg("One", 500), await pkg("Hundred", 20000)];
    pay("cheap-ref", 500);
    expect((await buy(a, cheap, "cheap-ref")).status).toBe(200);
    expect((await buy(a, dear, "cheap-ref")).status).toBe(400);
    expect(await owned(a)).toBe(1);
  });

  it("does not let one member book on another member's payment", async () => {
    const [payer, thief] = [await person("user"), await person("user")];
    const scid = await session(5);
    pay(ref(scid, payer));
    expect((await dropIn(payer, scid)).status).toBe(200);
    expect((await dropIn(thief, scid, ref(scid, payer))).status).toBe(409);
    expect((await dropIn(thief, scid, { $ne: null })).status).toBe(400);
    expect((await ScheduledClass.findById(scid)).bookedMembers).toHaveLength(1);
  });

  it("records a second same-day purchase of a package instead of losing it", async () => {
    const a = await person();
    const id = await pkg("Ten", 4300);
    pay("r1", 4300);
    pay("r2", 4300);
    expect((await buy(a, id, "r1")).status).toBe(200);
    expect((await buy(a, id, "r2")).body.code).toBe("PACKAGE_ALREADY_ADDED");
    expect(await Payment.countDocuments({ merchantReferenceId: "r2", note: /NOT FULFILLED/ })).toBe(1);
  });
});

it("never blocks a payment confirmation with the update gate", async () => {
  const a = await person("user");
  const scid = await session(1);
  process.env.BLOCK_MISSING_APP_VERSION = "true";
  try {
    pay(ref(scid, a));
    expect((await dropIn(a, scid)).status).toBe(200);
    expect((await check(a, scid)).body.code).toBe("APP_UPDATE_REQUIRED");
  } finally {
    delete process.env.BLOCK_MISSING_APP_VERSION;
  }
});

it("allowsDropIn is false for classes that only take packages", async () => {
  const scid = await session(1);
  expect(await BookingsService.allowsDropIn(scid)).toBe(true);
  await Class.updateOne({ _id: cid }, { allowDropIn: false });
  expect(await BookingsService.allowsDropIn(scid)).toBe(false);
});

it("never sends a scanned member's credentials in the schedule", async () => {
  const [scanned, viewer] = [await person(), await person()];
  const scid = await session(5);
  await ScheduledClass.collection.updateOne(
    { _id: new Types.ObjectId(scid) },
    { $push: { scans: { uid: new Types.ObjectId(scanned.id), scanTime: new Date() } } },
  );
  const date = new Date(Date.now() + 24 * HOUR).toISOString();
  const res = await api().get("/member/schedule").query({ date }).set(bearer(viewer.token));
  const user = res.body.data[0].scans[0].uid;
  expect(user._id).toBe(scanned.id);
  for (const secret of ["password", "tokens", "resetCode", "fcmTokens"])
    expect(user).not.toHaveProperty(secret);
});
