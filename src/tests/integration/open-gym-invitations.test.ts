/**
 * Open gym invitations end to end, against a real mongod replica set.
 *
 * The point of the feature is that the balance and the guest's check-in move
 * together, including when two desks act at once, and that is only provable
 * with real transactions.
 */
import { Types } from "mongoose";
import { api, bearer, clearDb, startHarness, stopHarness } from "./harness";

jest.setTimeout(180000);

/* eslint-disable @typescript-eslint/no-require-imports */
const User = require("../../models/user").default;
const Member = require("../../models/member").default;
const Package = require("../../models/package").default;
const Location = require("../../models/location").default;
const DailyAttendance = require("../../models/dailyAttendance").default;
/* eslint-enable @typescript-eslint/no-require-imports */

const PASSWORD = "InviteSuite123!";
const DAY = 86400000;

let branchA: string;
let branchB: string;
let spacePkg: string;
let token: string;
let managementToken: string;
let accountantToken: string;
let phoneSeq = 0;

const nextPhone = () => `0122${String(1000000 + ++phoneSeq)}`;

async function staff(role: string, locationId?: string): Promise<string> {
  const phoneNumber = nextPhone();
  await User.create({
    name: `${role} tester`,
    email: `${role}-${phoneNumber}@invite.local`,
    phoneNumber,
    password: PASSWORD,
    role,
    ...(locationId ? { locationId: new Types.ObjectId(locationId) } : {}),
  });
  const login = await api().post("/auth/login").send({ phoneNumber, password: PASSWORD });
  if (login.status !== 200) throw new Error(`login failed: ${login.text}`);
  return login.body.data.token;
}

/** Raw insert: existing holders have no invitation fields and mixed-case statuses. */
async function seedMember(overrides: Record<string, unknown> = {}) {
  const phoneNumber = nextPhone();
  const user = await User.create({
    name: "Nour Inviter",
    email: `${phoneNumber}@invite.local`,
    phoneNumber,
    password: PASSWORD,
    role: "member",
  });
  const memberPackageId = new Types.ObjectId();
  await Member.collection.insertOne({
    uid: user._id,
    isActive: true,
    bookings: [],
    attendance: [],
    ptAttendance: [],
    packages: [
      {
        _id: memberPackageId,
        pkgId: new Types.ObjectId(spacePkg),
        name: "Space membership",
        pkgStartDate: new Date(Date.now() - 5 * DAY),
        pkgEndDate: new Date(Date.now() + 25 * DAY),
        status: "ACTIVE",
        remainingClasses: 10000,
        ...overrides,
      },
    ],
  });
  return { uid: String(user._id), phoneNumber, memberPackageId: String(memberPackageId) };
}

type Seeded = Awaited<ReturnType<typeof seedMember>>;

const invite = (
  m: Seeded,
  body: Record<string, unknown> = {},
  auth = token,
) =>
  api()
    .post("/admin/openGym/invitation")
    .set(bearer(auth))
    .send({
      uid: m.uid,
      memberPackageId: m.memberPackageId,
      name: "Guest Person",
      phoneNumber: nextPhone(),
      ...body,
    });

const used = async (m: Seeded) =>
  (await Member.findOne({ uid: m.uid }).lean()).packages[0].openGymInvitations ?? [];

const openGymRows = async () =>
  (await DailyAttendance.find({}).lean()).flatMap((d: any) => d.openGymAttendance);

const balance = async (m: Seeded) => {
  const res = await api().get("/admin/member").query({ uid: m.uid }).set(bearer(managementToken));
  const { invitationsLeft, invitationsTotal } = res.body.data.members[0].packages[0];
  return { invitationsLeft, invitationsTotal };
};

beforeAll(async () => {
  await startHarness();
  await clearDb();
  await DailyAttendance.syncIndexes();
  branchA = String((await Location.create({ branchName: "Cairo", location: "Cairo", locationUrl: "https://a.test" }))._id);
  branchB = String((await Location.create({ branchName: "Sahel", location: "Sahel", locationUrl: "https://b.test" }))._id);
  spacePkg = String(
    (
      await Package.create({
        name: "Space membership",
        category: "OPEN_GYM",
        price: 3000,
        expiryPeriod: 30,
        locationId: branchA,
        openGymInvitations: 2,
      })
    )._id,
  );
  token = await staff("branch_admin", branchA);
  managementToken = await staff("management");
  accountantToken = await staff("accountant");
});

beforeEach(async () => {
  await DailyAttendance.deleteMany({});
  await Package.updateOne({ _id: spacePkg }, { openGymInvitations: 2 });
});

afterAll(stopHarness);

describe("using an invitation", () => {
  it("takes exactly one and checks the guest in under the inviting member", async () => {
    const m = await seedMember();
    expect(await balance(m)).toEqual({ invitationsLeft: 2, invitationsTotal: 2 });

    const res = await invite(m, { name: "  Laila Guest ", phoneNumber: "01099999999" });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ invitationsLeft: 1, invitationsTotal: 2 });
    expect(await balance(m)).toEqual({ invitationsLeft: 1, invitationsTotal: 2 });

    const day = await api().get("/admin/daily-attendance").set(bearer(token));
    const rows = day.body.data[0].openGymAttendance;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      guestName: "Laila Guest",
      guestPhone: "01099999999",
      method: "Invitation",
      status: "SUCCESS",
      locationId: { branchName: "Cairo" },
      invitedBy: { _id: m.uid, name: "Nour Inviter" },
    });
    expect(rows[0].uid).toBeUndefined();

    const [entry] = await used(m);
    expect(entry).toMatchObject({ guestName: "Laila Guest", guestPhone: "01099999999" });
    expect(String(entry.rowId)).toBe(rows[0]._id);
    expect(entry.usedBy).toBeTruthy();
  });

  it("refuses at zero without checking anyone in", async () => {
    const m = await seedMember();
    await invite(m);
    await invite(m);
    const res = await invite(m);
    expect(res.status).toBe(409);
    expect(res.body.message).toContain("No invitations left");
    expect(await used(m)).toHaveLength(2);
    expect(await openGymRows()).toHaveLength(2);
    expect((await balance(m)).invitationsLeft).toBe(0);
  });

  it("never overspends when desks act at the same moment", async () => {
    const m = await seedMember();
    const results = await Promise.all(Array.from({ length: 5 }, () => invite(m)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(2);
    expect(results.filter((r) => r.status === 409)).toHaveLength(3);
    expect(await used(m)).toHaveLength(2);
    expect(await openGymRows()).toHaveLength(2);
  });

  it("counts a double click once", async () => {
    const m = await seedMember();
    const phoneNumber = nextPhone();
    const results = await Promise.all([invite(m, { phoneNumber }), invite(m, { phoneNumber })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await used(m)).toHaveLength(1);
    expect(await openGymRows()).toHaveLength(1);
  });

  it("rolls the check-in back when the deduction fails", async () => {
    const m = await seedMember();
    const spy = jest.spyOn(Member, "updateOne").mockRejectedValueOnce(new Error("boom"));
    const res = await invite(m);
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(await used(m)).toHaveLength(0);
    expect(await openGymRows()).toHaveLength(0);
  });

  it.each([
    ["frozen", { status: "FROZEN", freezeInfo: { isFrozen: true, allowedFreezeDays: 7, usedFreezeDays: 0, extraFreezeDaysApproved: 0 } }, 403],
    ["expired but still marked active", { pkgEndDate: new Date(Date.now() - 2 * DAY) }, 403],
    ["cancelled", { status: "DELETED" }, 403],
    ["not started", { pkgStartDate: new Date(Date.now() + 3 * DAY) }, 403],
  ])("refuses a %s package", async (_label, overrides, status) => {
    const m = await seedMember(overrides);
    expect((await invite(m)).status).toBe(status);
    expect(await used(m)).toHaveLength(0);
    expect(await openGymRows()).toHaveLength(0);
  });

  it("accepts legacy mixed-case statuses", async () => {
    const m = await seedMember({ status: "Active" });
    expect((await invite(m)).status).toBe(200);
  });

  it("refuses packages without invitations, other branches, bad guests and self-invites", async () => {
    const m = await seedMember();
    expect((await invite(m, { locationId: branchB }, managementToken)).status).toBe(403);
    expect((await invite(m, {}, managementToken)).status).toBe(400); // no branch chosen
    expect((await invite(m, { phoneNumber: "123" })).status).toBe(400);
    expect((await invite(m, { name: " " })).status).toBe(400);
    expect((await invite(m, { phoneNumber: m.phoneNumber })).status).toBe(400);
    await Package.updateOne({ _id: spacePkg }, { openGymInvitations: 0 });
    expect((await invite(m)).status).toBe(403);
    expect(await openGymRows()).toHaveLength(0);
  });

  it("is limited to the roles that record open gym check-ins", async () => {
    const m = await seedMember();
    expect((await invite(m, {}, accountantToken)).status).toBe(403);
    expect((await invite(m, { locationId: branchA }, managementToken)).status).toBe(200);
  });
});

describe("the package setting", () => {
  const patch = (openGymInvitations: unknown) =>
    api().patch(`/admin/packages/${spacePkg}`).set(bearer(managementToken)).send({ openGymInvitations });

  it("applies to members who already hold the package", async () => {
    const m = await seedMember();
    await invite(m);
    expect((await patch("5")).status).toBe(200);
    expect(await balance(m)).toEqual({ invitationsLeft: 4, invitationsTotal: 5 });
    // Lowering below what was used never goes negative.
    await invite(m);
    expect((await patch(1)).status).toBe(200);
    expect(await balance(m)).toEqual({ invitationsLeft: 0, invitationsTotal: 1 });
    expect((await invite(m)).status).toBe(409);
  });

  it.each([-1, 1.5, "", null, "abc"])("rejects %p", async (value) => {
    expect((await patch(value)).status).toBe(400);
  });
});

describe("correcting an invited check-in", () => {
  const rowPath = (d: { dayId: string; rowId: string }) =>
    `/admin/scans/open-gym/${d.dayId}/${d.rowId}`;

  it("returns the invitation when the check-in is deleted", async () => {
    const m = await seedMember();
    const { body } = await invite(m);
    expect((await api().delete(rowPath(body.data)).set(bearer(token))).status).toBe(200);
    expect(await openGymRows()).toHaveLength(0);
    expect(await balance(m)).toEqual({ invitationsLeft: 2, invitationsTotal: 2 });
  });

  it("keeps it spent when staff choose not to return it", async () => {
    const m = await seedMember();
    const { body } = await invite(m);
    await api().delete(rowPath(body.data)).query({ restoreSession: "false" }).set(bearer(token));
    expect(await openGymRows()).toHaveLength(0);
    expect((await balance(m)).invitationsLeft).toBe(1);
  });

  it("keeps the member's record in step with a corrected guest name", async () => {
    const m = await seedMember();
    const { body } = await invite(m);
    const res = await api()
      .patch(rowPath(body.data))
      .set(bearer(token))
      .send({ guestName: "Right Name", guestPhone: "01088888888" });
    expect(res.status).toBe(200);
    expect((await used(m))[0]).toMatchObject({ guestName: "Right Name", guestPhone: "01088888888" });
  });

  it("does not let a status change detach the invitation", async () => {
    const m = await seedMember();
    const { body } = await invite(m);
    const res = await api().patch(rowPath(body.data)).set(bearer(token)).send({ status: "FAILED" });
    expect(res.status).toBe(400);
    expect(await used(m)).toHaveLength(1);
  });

  it("returns the invitation when the visit is reassigned to a member's own package", async () => {
    const m = await seedMember();
    const guest = await seedMember();
    const { body } = await invite(m);
    const res = await api()
      .patch(rowPath(body.data))
      .set(bearer(token))
      .send({ uid: guest.uid, pkgId: spacePkg });
    expect(res.status).toBe(200);
    expect(await used(m)).toHaveLength(0);
    const [row] = await openGymRows();
    expect(String(row.uid)).toBe(guest.uid);
    expect(row.invitedBy).toBeUndefined();
  });
});
