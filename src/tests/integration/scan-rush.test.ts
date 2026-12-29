/**
 * Many people act on one class in the same moment. Their writes clash in the
 * database and are retried: nobody may get a server error, be charged twice, or
 * be missing from the screens that watch the class.
 */
import mongoose, { Types } from "mongoose";
import { api, bearer, clearDb, startHarness, stopHarness } from "./harness";
import User from "../../models/user";
import { clearResponseCache } from "../../cache/response-cache";

jest.unmock("../../config/logger");
jest.setTimeout(180000);

const PASSWORD = "ScanRush123!";
const HOUR = 60 * 60 * 1000;
const PEOPLE = 8;
const db = () => mongoose.connection.db!;
const announced: string[] = [];
let onAnnounce: ((event: string) => void) | undefined;

const [cid, pkgId, locationId] = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()];
let people: { id: Types.ObjectId; auth: Record<string, string> }[];
let staffAuth: Record<string, string>;

async function person(role: string, n: number) {
  const phoneNumber = `0119${1000000 + n}`;
  const user = await User.create({ name: `${role} ${n}`, phoneNumber, password: PASSWORD, role });
  const login = await api().post("/auth/login").send({ phoneNumber, password: PASSWORD });
  return { id: user._id as Types.ObjectId, auth: bearer(login.body.data.token) };
}

async function session(startsIn: number, places: number, booked: Types.ObjectId[] = []) {
  const _id = new Types.ObjectId();
  await db().collection("scheduledclasses").insertOne({
    _id, cid, locationId, coachId: [], availableSlots: places, waitlistedMembers: [], scans: [],
    bookedMembers: booked.map((uid) => ({ uid, method: "Studio" })),
    startTime: new Date(Date.now() + startsIn), endTime: new Date(Date.now() + startsIn + HOUR),
  });
  return _id;
}
const load = (id: Types.ObjectId) => db().collection("scheduledclasses").findOne({ _id: id });

beforeAll(async () => {
  const app = await startHarness();
  const io = { emit: (event: string) => { announced.push(event); onAnnounce?.(event); }, to: () => io };
  app.set("io", io);
});
afterAll(stopHarness);
beforeEach(async () => {
  await clearDb();
  clearResponseCache();
  announced.length = 0;
  onAnnounce = undefined;
  await db().collection("locations").insertOne({ _id: locationId, branchName: "Cairo", location: "Cairo" });
  await db().collection("classes").insertOne({ _id: cid, title: "Mat", category: "STUDIO", price: 400, points: 1, locations: [locationId] });
  await db().collection("packages").insertOne({ _id: pkgId, name: "10 Studio", category: "STUDIO", price: 3000, numberOfSessions: 10, expiryPeriod: 60, opensClasses: [cid] });
  staffAuth = (await person("management", 0)).auth;
  people = await Promise.all(Array.from({ length: PEOPLE }, (_, i) => person("member", i + 1)));
  await db().collection("members").insertMany(people.map(({ id }) => ({
    uid: id, isActive: true, bookings: [], attendance: [],
    packages: [{
      _id: new Types.ObjectId(), pkgId, locationId, name: "10 Studio", status: "ACTIVE", remainingClasses: 9,
      pkgStartDate: new Date(Date.now() - 24 * HOUR), pkgEndDate: new Date(Date.now() + 720 * HOUR),
    }],
  })));
});

it("checks everyone in once when they all scan twice together", async () => {
  const scid = await session(5 * 60 * 1000, 0, people.map((p) => p.id));
  const answers = await Promise.all(
    people.flatMap((p) => [0, 1].map(() => api().post(`/member/attend/${scid}`).set(p.auth).send({}))),
  );
  expect(answers.map((r) => r.status)).toEqual(Array(PEOPLE * 2).fill(200));
  const scans = (await load(scid))!.scans;
  expect(scans).toHaveLength(PEOPLE);
  expect(new Set(scans.map((s: any) => String(s.uid))).size).toBe(PEOPLE);
});

it("fills exactly the last places and charges only those who got one", async () => {
  const scid = await session(24 * HOUR, 4);
  const answers = await Promise.all(people.map((p) => api().post(`/member/book/${scid}`).set(p.auth).send({})));
  expect(answers.filter((r) => r.status === 200)).toHaveLength(4);
  expect(answers.filter((r) => r.status >= 500)).toHaveLength(0);
  const cls = (await load(scid))!;
  expect([cls.bookedMembers.length, cls.availableSlots]).toEqual([4, 0]);
  const booked = new Set(cls.bookedMembers.map((b: any) => String(b.uid)));
  for (const m of await db().collection("members").find({}).toArray()) {
    expect(m.packages[0].remainingClasses).toBe(booked.has(String(m.uid)) ? 8 : 9);
  }
});

it("has already saved a refused scan when the screens are told to reload", async () => {
  const scid = await session(5 * 60 * 1000, 5);
  let savedWhenAnnounced: Promise<number> | undefined;
  onAnnounce = (event) => {
    if (event === "FAILED-SCAN") savedWhenAnnounced = load(scid).then((c) => c!.scans.length);
  };
  const res = await api().post(`/member/attend/${scid}`).set(people[0].auth).send({});
  expect(res.status).toBe(404);
  expect(announced).toEqual(["FAILED-SCAN"]);
  expect(await savedWhenAnnounced).toBe(1);

  // Removing that row shows on the monitor at once, not when its cache runs out.
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format((await load(scid))!.startTime);
  const rows = async () =>
    (await api().get(`/admin/schedule?date=${day}`).set(staffAuth)).body.data[0].scans.length;
  expect(await rows()).toBe(1);
  const removed = await api().delete("/admin/attendance/failed-scan").set(staffAuth)
    .send({ uid: String(people[0].id), scid: String(scid) });
  expect(removed.status).toBe(200);
  expect(await rows()).toBe(0);
});
