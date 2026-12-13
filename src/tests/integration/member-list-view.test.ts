/**
 * GET /admin/member?view=list serves the Our Members table. It must return the
 * same rows, order, total and package fields as the full response, without the
 * class / booking / attendance history, and it must still persist the
 * package-status fixes the full response persists.
 */
import { Types } from "mongoose";
import mongoose from "mongoose";
import { api, bearer, clearDb, startHarness, stopHarness } from "./harness";
import User from "../../models/user";
import Member from "../../models/member";
import { PackageStatusService } from "../../services/package-status-service";

jest.setTimeout(180000);

const PASSWORD = "ListViewSuite123!";
const DAY = 24 * 60 * 60 * 1000;
let seq = 0;

async function staffToken(role: string): Promise<string> {
  const phoneNumber = `0116${String(1000000 + ++seq)}`;
  await User.create({ name: `${role} lister`, phoneNumber, password: PASSWORD, role });
  const login = await api().post("/auth/login").send({ phoneNumber, password: PASSWORD });
  if (login.status !== 200) throw new Error(`login ${role}: ${login.text}`);
  return login.body.data.token;
}

const db = () => mongoose.connection.db!;

async function seed() {
  const now = Date.now();
  const classId = new Types.ObjectId();
  const pkgGroup = new Types.ObjectId();
  const pkgSpace = new Types.ObjectId();
  await db().collection("classes").insertOne({ _id: classId, title: "Mat Pilates", category: "MAT_PILATES" });
  await db().collection("packages").insertMany([
    { _id: pkgGroup, name: "Mat 8", category: "MAT_PILATES", price: 1200, numberOfClasses: 8 },
    { _id: pkgSpace, name: "Spacer Mix", category: "MIXED", price: 3000, numberOfClasses: 4 },
  ]);

  const scids: Types.ObjectId[] = [];
  for (let i = 0; i < 6; i++) {
    const scid = new Types.ObjectId();
    scids.push(scid);
    await db().collection("scheduledclasses").insertOne({
      _id: scid,
      cid: classId,
      startTime: new Date(now - (i + 1) * DAY),
      endTime: new Date(now - (i + 1) * DAY + 3600000),
      availableSlots: 10,
      bookedMembers: [],
      scans: [],
    });
  }

  const uids: string[] = [];
  for (let i = 0; i < 7; i++) {
    const user = await User.create({
      name: i % 2 ? `Nour Member ${i}` : `Omar Member ${i}`,
      phoneNumber: `0117${String(1000000 + i)}`,
      password: PASSWORD,
      role: "member",
      nationalId: `2990101${i}`,
    });
    uids.push(String(user._id));
    await db().collection("members").insertOne({
      uid: user._id,
      isActive: true,
      createdAt: new Date(now - i * 1000),
      packages: [
        {
          _id: new Types.ObjectId(),
          pkgId: pkgGroup,
          status: "ACTIVE",
          pkgStartDate: new Date(now - 10 * DAY),
          // Member 3 ended long ago but is still marked ACTIVE: both views must
          // report it EXPIRED, and the fix must be saved.
          pkgEndDate: new Date(now + (i === 3 ? -20 : 20) * DAY),
          remainingClasses: i === 5 ? 0 : 5,
          adjustmentHistory: [{ date: new Date(now - DAY), amount: 1, type: "DEDUCT", source: "BOOKING" }],
        },
        {
          _id: new Types.ObjectId(),
          pkgId: pkgSpace,
          status: "ACTIVE",
          pkgStartDate: new Date(now - 5 * DAY),
          pkgEndDate: new Date(now + 25 * DAY),
          remainingClasses: 0,
          openGymInvitations: [],
        },
      ],
      bookings: scids.map((scid) => ({ scid, bookingTime: new Date(now - 8 * DAY), isDropIn: false })),
      attendance: scids.map((scid) => ({ scid, attendanceTime: new Date(now - 7 * DAY) })),
      ptAttendance: [{ pkgId: pkgGroup, attendanceTime: new Date(now - 2 * DAY), status: "SUCCESS" }],
    });
  }
  return { uids, pkgGroup: String(pkgGroup) };
}

type ApiPackage = Record<string, unknown>;
type ApiMember = { _id: unknown; uid: unknown; salesRep?: unknown; soldBy?: unknown; packages?: ApiPackage[] };

const listFields = (m: ApiMember) => ({
  _id: m._id,
  uid: m.uid,
  salesRep: m.salesRep ?? null,
  soldBy: m.soldBy ?? null,
  packages: (m.packages ?? []).map((p) => ({
    _id: p._id,
    pkgId: p.pkgId,
    status: p.status,
    pkgStartDate: p.pkgStartDate,
    pkgEndDate: p.pkgEndDate,
    remainingClasses: p.remainingClasses,
    freezeInfo: p.freezeInfo,
    invitationsTotal: p.invitationsTotal,
    invitationsLeft: p.invitationsLeft,
    openGymInvitations: p.openGymInvitations,
  })),
});

beforeAll(startHarness);
afterAll(stopHarness);
beforeEach(clearDb);

describe("GET /admin/member?view=list", () => {
  let token: string;
  let seeded: Awaited<ReturnType<typeof seed>>;

  beforeEach(async () => {
    token = await staffToken("management");
    seeded = await seed();
  });

  const fetchBoth = async (query: Record<string, string>) => {
    const full = await api().get("/admin/member").query(query).set(bearer(token));
    const list = await api().get("/admin/member").query({ ...query, view: "list" }).set(bearer(token));
    return { full, list };
  };

  it.each([
    [{ page: "1", limit: "3" }],
    [{ page: "2", limit: "3" }],
    [{ page: "3", limit: "3" }],
    [{ page: "1", limit: "25", search: "Nour", name: "Nour", phone: "Nour" }],
    [{ page: "1", limit: "25", search: "zzz", name: "zzz", phone: "zzz" }],
  ])("matches the full response for %j", async (query) => {
    const { full, list } = await fetchBoth(query);
    expect(list.status).toBe(full.status);
    expect(list.body.data.total).toBe(full.body.data.total);
    expect(list.body.data.members.map(listFields)).toEqual(full.body.data.members.map(listFields));
  });

  it("matches for a package filter and a single member", async () => {
    // Either response saves status fixes in the background, which changes who
    // matches the "active in this package" filter; settle them first.
    await PackageStatusService.syncAllPackageStatuses();
    const queries: Record<string, string>[] = [
      { page: "1", limit: "25", pkgId: seeded.pkgGroup },
      { page: "1", limit: "1", uid: seeded.uids[3] },
    ];
    for (const query of queries) {
      const { full, list } = await fetchBoth(query);
      expect(list.body.data.total).toBe(full.body.data.total);
      expect(list.body.data.members.map(listFields)).toEqual(full.body.data.members.map(listFields));
    }
  });

  it("leaves out history the table does not show, and never user secrets", async () => {
    const { list } = await fetchBoth({ page: "1", limit: "25" });
    for (const m of list.body.data.members) {
      expect(m.bookings).toBeUndefined();
      expect(m.attendance).toBeUndefined();
      expect(m.ptAttendance).toBeUndefined();
      expect(m.uid.password).toBeUndefined();
      expect(m.uid.tokens).toBeUndefined();
    }
  });

  it("reports and saves the corrected package status", async () => {
    const res = await api()
      .get("/admin/member")
      .query({ page: "1", limit: "1", uid: seeded.uids[3], view: "list" })
      .set(bearer(token));
    expect(res.body.data.members[0].packages[0].status).toBe("EXPIRED");

    let saved: { packages: { status?: string }[]; bookings: unknown[]; attendance: unknown[]; ptAttendance: unknown[] } | null = null;
    for (let i = 0; i < 50; i++) {
      saved = await Member.findOne({ uid: new Types.ObjectId(seeded.uids[3]) }).lean();
      if (saved?.packages?.[0]?.status === "EXPIRED") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!saved) throw new Error("member not found");
    expect(saved.packages[0].status).toBe("EXPIRED");
    // The background save must not touch the history arrays it did not load.
    expect(saved.bookings).toHaveLength(6);
    expect(saved.attendance).toHaveLength(6);
    expect(saved.ptAttendance).toHaveLength(1);
  });

  it("is refused for roles that cannot list members", async () => {
    const coachToken = await staffToken("coach");
    const res = await api().get("/admin/member").query({ view: "list" }).set(bearer(coachToken));
    expect(res.status).toBe(403);
  });
});
