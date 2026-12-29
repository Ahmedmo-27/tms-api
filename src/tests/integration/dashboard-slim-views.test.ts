/**
 * The dashboard asks for smaller versions of its busiest responses. The slim
 * versions must keep every field the dashboard reads, the default versions must
 * stay as they were, and none may carry a credential.
 */
import mongoose, { Types } from "mongoose";
import { api, bearer, clearDb, startHarness, stopHarness } from "./harness";
import User from "../../models/user";
import { clearResponseCache } from "../../cache/response-cache";

// The real logger, so a log line that would crash in production fails here too.
jest.unmock("../../config/logger");

jest.setTimeout(180000);

const PASSWORD = "SlimViewSuite123!";
const DATE = "2026-11-10";
const at = (time: string) => new Date(`${DATE}T${time}:00.000Z`);
const db = () => mongoose.connection.db!;
const SECRETS = ["password", "tokens", "resetCode", "fcmTokens"];

let seq = 0;
async function staff(role: string, extra: Record<string, unknown> = {}) {
  const phoneNumber = `0118${String(1000000 + ++seq)}`;
  const user = await User.create({ name: role, phoneNumber, password: PASSWORD, role, ...extra });
  const login = await api().post("/auth/login").send({ phoneNumber, password: PASSWORD });
  if (login.status !== 200) throw new Error(`login ${role}: ${login.text}`);
  return { id: String(user._id), auth: bearer(login.body.data.token) };
}

const get = async (path: string, auth: Record<string, string>) => {
  const res = await api().get(path).set(auth);
  expect(res.status).toBe(200);
  return res.body.data;
};

beforeAll(async () => {
  const app = await startHarness();
  app.set("io", { emit: () => {} });
});
afterAll(stopHarness);
beforeEach(async () => {
  await clearDb();
  clearResponseCache();
});

describe("schedule and daily attendance", () => {
  const branch = new Types.ObjectId();
  const cid = new Types.ObjectId();
  const coach = new Types.ObjectId();
  const first = new Types.ObjectId();
  const second = new Types.ObjectId();
  let auth: Record<string, string>;
  let memberId: string;

  beforeEach(async () => {
    auth = (await staff("management")).auth;
    const member = await User.create({
      name: "Nour",
      phoneNumber: "01190000001",
      password: PASSWORD,
      role: "member",
      nationalId: "29901010000000",
      tokens: [{ token: "secret-token", device: "mobile" }],
    });
    memberId = String(member._id);
    await db().collection("locations").insertOne({ _id: branch, branchName: "Cairo", location: "Cairo" });
    await db().collection("classes").insertOne({
      _id: cid, title: "Mat Pilates", category: "MAT_PILATES", price: 400, locations: [branch],
    });
    await db().collection("coaches").insertOne({ _id: coach, coachName: "Salma", phoneNumber: "0100" });
    const session = {
      cid, coachId: [coach], availableSlots: 9, waitlistedMembers: [],
      bookedMembers: [{ uid: member._id }],
      scans: [{ _id: new Types.ObjectId(), uid: member._id, status: true, scanTime: at("10:01") }],
    };
    await db().collection("scheduledclasses").insertMany([
      { _id: first, ...session, locationId: branch, startTime: at("10:00"), endTime: at("11:00") },
      // An older session without a branch of its own: named after its class's only branch.
      { _id: second, ...session, startTime: at("12:00"), endTime: at("13:00") },
    ]);
    const row = { _id: new Types.ObjectId(), uid: member._id, status: "SUCCESS", time: at("09:00"), locationId: branch };
    await db().collection("dailyattendances").insertOne({
      date: new Date(`${DATE}T00:00:00.000Z`), ptAttendance: [row], openGymAttendance: [row],
    });
  });

  it("slim schedule keeps what the dashboard reads and drops the rest", async () => {
    const full = await get(`/admin/schedule?date=${DATE}`, auth);
    const slim = await get(`/admin/schedule?date=${DATE}&view=slim`, auth);
    expect(slim.map((c: any) => c._id)).toEqual(full.map((c: any) => c._id));
    slim.forEach((cls: any, i: number) => {
      expect(cls.cid).toEqual({ _id: String(cid), title: "Mat Pilates", category: "MAT_PILATES", price: 400 });
      expect(cls.coachId.map((c: any) => c.coachName)).toEqual(["Salma"]);
      expect(cls.locationId).toEqual(full[i].locationId);
      expect(cls.locationId.branchName).toBe("Cairo");
      expect(cls.bookedMembers).toEqual(full[i].bookedMembers);
      expect(cls.shadowCoaches).toEqual(full[i].shadowCoaches);
      expect(cls.scans[0].uid).toEqual({ _id: memberId, name: "Nour", phoneNumber: "01190000001" });
      expect(cls.scans[0].scanTime).toBe(full[i].scans[0].scanTime);
    });
    expect(full[0].cid.locations).toHaveLength(1);
    expect(full[0].scans[0].uid.nationalId).toBe("29901010000000");
  });

  it("scid returns only that class", async () => {
    const one = await get(`/admin/schedule?date=${DATE}&view=slim&scid=${second}`, auth);
    expect(one.map((c: any) => c._id)).toEqual([String(second)]);
    expect(await get(`/admin/schedule?date=2026-11-11&view=slim&scid=${second}`, auth)).toEqual([]);
    const bad = await api().get(`/admin/schedule?date=${DATE}&scid=nope`).set(auth);
    expect(bad.status).toBe(400);
  });

  it("daily attendance never carries credentials, and slim keeps name and phone", async () => {
    const [full] = await get(`/admin/daily-attendance?date=${DATE}`, auth);
    const [slim] = await get(`/admin/daily-attendance?date=${DATE}&view=slim`, auth);
    for (const list of ["ptAttendance", "openGymAttendance"]) {
      for (const secret of SECRETS) expect(full[list][0].uid).not.toHaveProperty(secret);
      expect(full[list][0].uid.nationalId).toBe("29901010000000");
      expect(slim[list][0].uid).toEqual({ _id: memberId, name: "Nour", phoneNumber: "01190000001" });
      expect(slim[list][0].locationId.branchName).toBe("Cairo");
    }
  });
});

it("the payments list never carries a member's credentials", async () => {
  const { auth } = await staff("management");
  const member = await User.create({
    name: "Nour", phoneNumber: "01190000001", password: PASSWORD, role: "member",
    tokens: [{ token: "secret-token", device: "mobile" }],
  });
  await db().collection("payments").insertOne({
    uid: member._id, amount: 500, paymentMethod: "CASH", purpose: "PACKAGE", paymentTime: at("10:00"),
  });
  const res = await api().get(`/admin/payments?startDate=${DATE}&endDate=${DATE}`).set(auth);
  expect(res.status).toBe(200);
  expect(res.text).toContain("01190000001");
  expect(res.text).not.toMatch(/secret-token|\$2[aby]\$|"password"|"tokens"/);
});

it("the member and payments screens show a saved drop-in at once", async () => {
  const { auth } = await staff("management");
  const member = await User.create({ name: "Nour", phoneNumber: "01190000001", password: PASSWORD, role: "member" });
  const [branch, coach] = [new Types.ObjectId(), new Types.ObjectId()];
  await db().collection("members").insertOne({ uid: member._id, isActive: true, packages: [], bookings: [], attendance: [] });
  await db().collection("locations").insertOne({ _id: branch, branchName: "Cairo", location: "Cairo" });
  await db().collection("coaches").insertOne({ _id: coach, coachName: "Salma", phoneNumber: "0100" });
  const today = new Date().toISOString().slice(0, 10);
  const screens = async () => ({
    member: JSON.stringify(await get(`/admin/member?page=1&limit=1&uid=${member._id}`, auth)),
    payments: JSON.stringify(await get(`/admin/payments?startDate=${today}&endDate=${today}`, auth)),
  });
  const save = async (paymentMethod: string) => {
    const res = await api().post("/admin/pt/memberDropIn").set(auth).send({
      uid: String(member._id), locationId: String(branch), coachId: String(coach), coachName: "Salma",
      amount: 750, paymentMethod,
    });
    expect([res.status, res.text]).toEqual([200, expect.any(String)]);
  };
  const before = await screens(); // now held in the response cache
  await save("WILL_PAY");
  expect((await screens()).member).not.toBe(before.member);
  await save("CASH");
  expect((await screens()).payments).not.toBe(before.payments);
});

describe("inbox", () => {
  it("lists snippets, opens the full message, and only for its owner", async () => {
    const owner = await staff("mailer");
    const other = await staff("mailer");
    const id = new Types.ObjectId();
    await db().collection("receivedemails").insertOne({
      _id: id, from: "a@example.test", subject: "Hi", text: `Hello\n\n  there ${"x".repeat(5000)}`,
      html: "<p>Hello</p>", date: at("10:00"), messageId: "m1", isRead: false,
      recipientUser: new Types.ObjectId(owner.id),
    });

    const list = await get("/admin/mail/inbox?view=list", owner.auth);
    expect(list.total).toBe(1);
    expect(list.emails[0].snippet).toHaveLength(160);
    expect(list.emails[0].snippet.startsWith("Hello there x")).toBe(true);
    expect(list.emails[0]).not.toHaveProperty("html");
    expect(list.emails[0]).not.toHaveProperty("text");

    const full = await get("/admin/mail/inbox", owner.auth);
    expect(full.emails[0].html).toBe("<p>Hello</p>");

    expect((await get(`/admin/mail/${id}`, owner.auth)).html).toBe("<p>Hello</p>");
    expect((await api().get(`/admin/mail/${id}`).set(other.auth)).status).toBe(404);
    expect((await api().get("/admin/mail/not-an-id").set(owner.auth)).status).toBe(400);
    expect((await get("/admin/mail/unread-count", owner.auth)).unreadCount).toBe(1);
  });
});

it("lets browsers reuse a preflight answer", async () => {
  const res = await api().options("/admin/schedule")
    .set({ Origin: "https://the-mind-space.com", "Access-Control-Request-Method": "GET" });
  expect(res.headers["access-control-max-age"]).toBe("7200");
});
