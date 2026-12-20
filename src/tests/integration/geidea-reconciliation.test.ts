/** Paid Geidea orders the app never told us about. Only Geidea's HTTP client is faked. */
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
const ScheduledClass = require("../../models/scheduledClass").default;
const { PaymentsService } = require("../../services/payments-service");
const { GeideaReconciliationService } = require("../../services/geidea-reconciliation-service");
const erp = require("../../services/egygap-erp-service");
/* eslint-enable @typescript-eslint/no-require-imports */

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const PRICE = 450;
let seq = 0;
let cid: string;
let locationId: string;
let orders: any[];
let searches: any[];

async function person(_id = new Types.ObjectId()) {
  seq += 1;
  const phoneNumber = `0115${1000000 + seq}`;
  await User.create({
    _id, name: `R${seq}`, email: `${phoneNumber}@rec.local`, phoneNumber, password: "Reconcile123!", role: "member",
  });
  await Member.create({ uid: _id, packages: [] });
  return String(_id);
}
async function token(uid: string) {
  const { phoneNumber } = await User.findById(uid);
  return (await api().post("/auth/login").send({ phoneNumber, password: "Reconcile123!" })).body.data.token;
}
async function session(availableSlots = 3) {
  const startTime = new Date(Date.now() + 24 * HOUR);
  return String((await ScheduledClass.create({
    cid, locationId, availableSlots, startTime, endTime: new Date(startTime.getTime() + HOUR),
  }))._id);
}
const newPackage = async (price = 4300) =>
  String((await Package.create({ name: "Ten", category: "STUDIO", numberOfSessions: 10, price, expiryPeriod: 45 }))._id);

function paid(merchantReferenceId: string, amount: number, minutesAgo = 30, extra = {}) {
  const orderId = new Types.ObjectId().toString();
  orders.push({
    orderId, merchantReferenceId, totalAmount: amount, currency: "EGP", status: "Success", totalRefundedAmount: 0,
    // Geidea sends UTC without the Z
    createdDate: new Date(Date.now() - minutesAgo * MINUTE).toISOString().replace("Z", "0000"), ...extra,
  });
  return orderId;
}
const owned = async (uid: string) => (await Member.findOne({ uid })).packages.length;
const booked = async (scid: string) => (await ScheduledClass.findById(scid)).bookedMembers.length;

beforeAll(startHarness);
afterAll(stopHarness);
beforeEach(async () => {
  await clearDb();
  orders = [];
  searches = [];
  jest.restoreAllMocks();
  jest.spyOn(PaymentsService.geidea, "get").mockImplementation(async (_url: any, cfg: any) => {
    const { MerchantReferenceId: ref, Skip = 0, Take = 100 } = cfg.params;
    if (!ref) {
      searches.push(cfg.params);
      if (cfg.params.ToDate > new Date().toISOString().slice(0, 10)) throw new Error("400: ToDate is in the future");
    }
    const found = ref ? orders.filter((o) => o.merchantReferenceId === ref) : orders;
    const page = found.slice(Skip, Skip + Take);
    return { data: { orders: page, totalCount: page.length } }; // Geidea counts the page only
  });
  jest.spyOn(erp, "sendPaymentToRentalSystem").mockResolvedValue(undefined);
  locationId = String((await Location.create({
    branchName: "The Mind Space", location: "New Cairo", locationUrl: "https://example.test",
  }))._id);
  cid = String((await Class.create({
    title: "Mat Pilates", category: "STUDIO", price: PRICE, points: 1, locations: [locationId], description: "d", allowDropIn: true,
  }))._id);
});

it("finishes a paid drop-in and a paid package once, however often it runs", async () => {
  const uid = await person();
  const [scid, pkgId] = [await session(), await newPackage()];
  paid(`${scid}${uid.slice(-4)}`, PRICE);
  paid(`${pkgId}_${uid.slice(-4)}_1766000000000`, 4300);
  for (let i = 0; i < 2; i++) await GeideaReconciliationService.run();
  expect(await booked(scid)).toBe(1);
  expect(await owned(uid)).toBe(1);
  expect(await Payment.countDocuments({ uid })).toBe(2);
  expect(await Payment.countDocuments({ note: /NOT FULFILLED/ })).toBe(0);
});

it("leaves the app time to confirm, and ignores refunded, failed and recorded orders", async () => {
  const uid = await person();
  const scid = await session();
  const ref = `${scid}${uid.slice(-4)}`;
  paid(ref, PRICE, 3);
  paid(ref, PRICE, 30, { totalRefundedAmount: PRICE });
  paid(ref, PRICE, 30, { status: "Failed" });
  const known = paid(ref, PRICE, 30);
  await Payment.create({
    uid, amount: PRICE, paymentMethod: "APP", purpose: "DROPIN", paymentTime: new Date(), orderId: known, merchantReferenceId: ref,
  });
  await GeideaReconciliationService.run();
  expect(await Payment.countDocuments()).toBe(1);
  expect(await booked(scid)).toBe(0);
});

it("flags for staff instead of guessing", async () => {
  const tail = "abcd";
  await person(new Types.ObjectId("a".repeat(20) + tail));
  await person(new Types.ObjectId("b".repeat(20) + tail));
  const solo = await person();
  const [open, full] = [await session(), await session(0)];
  const pkgId = await newPackage();
  const flagged = {
    unclear: paid(`${open}${tail}`, PRICE),
    full: paid(`${full}${solo.slice(-4)}`, PRICE),
    wrongAmount: paid(`${pkgId}${solo.slice(-4)}`, 1),
    late: paid(`${open}${solo.slice(-4)}`, PRICE, 5 * 60),
  };
  paid("payment-link", 900);
  for (let i = 0; i < 2; i++) await GeideaReconciliationService.run();

  const note = async (orderId: string) => (await Payment.findOne({ orderId })).note;
  expect(await note(flagged.unclear)).toContain("MEMBER UNCLEAR");
  expect(await note(flagged.full)).toContain("CLASS_FULLY_BOOKED");
  expect(await note(flagged.wrongAmount)).toContain("INVALID_PAYMENT_AMOUNT");
  expect(await note(flagged.late)).toContain("FOUND_LATE");
  expect(await Payment.countDocuments()).toBe(4);
  expect(await booked(open)).toBe(0);
  expect(await owned(solo)).toBe(0);
});

it("reads every page, and fails loudly on an error body", async () => {
  for (let i = 0; i < 230; i++) paid(`link-${i}`, 10);
  const range = [new Date(Date.now() - HOUR), new Date()];
  expect(await GeideaReconciliationService.listPaidOrders(...range)).toHaveLength(230);
  expect(searches.map((s) => s.Skip)).toEqual([0, 100, 200, 230]);
  PaymentsService.geidea.get.mockResolvedValue({ data: { orders: [{ orderId: "same" }] } });
  await expect(GeideaReconciliationService.listPaidOrders(...range)).rejects.toThrow("same page");
  PaymentsService.geidea.get.mockResolvedValue({ data: { responseCode: "100" } });
  await expect(GeideaReconciliationService.listPaidOrders(...range)).rejects.toThrow("order search failed");
});

describe("short package ids", () => {
  afterEach(() => { delete process.env.SHORT_PACKAGE_IDS; });

  it("turns every id into 16 letters and digits and back", () => {
    const { toShortId, toFullId } = require("../../utils/package-alias");
    const ids = ["0".repeat(24), "00000000000000000000003d", "6b2704ded48c315cd3f71a82", "7fffffffffffffffffffffff",
      ...Array.from({ length: 500 }, () => new Types.ObjectId().toString())];
    for (const id of ids) {
      expect(toShortId(id)).toMatch(/^[0-9A-Za-z]{16}$/);
      expect(toFullId(toShortId(id))).toBe(id);
      expect(toFullId(id)).toBe(id);
    }
  });

  it("buys, and reconciles, through the short id; full ids keep working", async () => {
    const uid = await person();
    const auth = bearer(await token(uid));
    const pkgId = await newPackage();
    const listed = async () => (await api().get("/member/packages").set(auth)).body.data[0]._id;
    expect(await listed()).toBe(pkgId);

    process.env.SHORT_PACKAGE_IDS = "true";
    require("../../cache/response-cache").clearResponseCache();
    const short = await listed();
    const ref = `${short}_${uid.slice(-4)}_1766000000000`;
    expect(ref).toMatch(/^[0-9A-Za-z]{16}_[0-9a-f]{4}_\d{13}$/);
    paid(ref, 4300);
    expect((await api().post("/member/packages").set(auth).send({ pkgId: short, merchantReferenceId: ref })).status).toBe(200);
    expect(String((await Payment.findOne({ uid })).pkgId)).toBe(pkgId);

    const other = await person();
    paid(`${short}_${other.slice(-4)}_1766000000001`, 4300);
    await GeideaReconciliationService.run();
    expect(await owned(other)).toBe(1);
  });
});
