/**
 * Database index verification against a real mongod replica set.
 *
 * Ensures every Mongoose model syncs without index option conflicts,
 * verifies critical unique/compound/sparse indexes exist in MongoDB,
 * confirms Member timestamps are active, and asserts IXSCAN query plans
 * (no COLLSCAN) on hot-path queries via explain("executionStats").
 */
import { Types } from "mongoose";
import { clearDb, startHarness, stopHarness } from "./harness";
import { ALL_MODELS, syncModelIndexes } from "../../scripts/sync-indexes";
import User from "../../models/user";
import Member from "../../models/member";
import ScheduledClass from "../../models/scheduledClass";
import DailyAttendance from "../../models/dailyAttendance";
import WaitlistEntry from "../../models/waitlistEntry";
import Reservation from "../../models/reservation";
import Payment from "../../models/payment";
import Refund from "../../models/refund";
import Order from "../../models/order";
import DeductionLog from "../../models/deductionLog";
import NonUserBooking from "../../models/nonUserBookings";
import NonUserPackage from "../../models/nonUserPackage";
import Ticket from "../../models/ticket";

jest.setTimeout(180000);

function collectStages(plan: any): string[] {
  if (!plan || typeof plan !== "object") return [];
  const stages: string[] = [];
  if (typeof plan.stage === "string") {
    stages.push(plan.stage);
  }
  if (plan.inputStage) {
    stages.push(...collectStages(plan.inputStage));
  }
  if (Array.isArray(plan.inputStages)) {
    for (const child of plan.inputStages) {
      stages.push(...collectStages(child));
    }
  }
  return stages;
}

function assertUsesIndexScan(explanation: any, label: string) {
  const winningPlan =
    explanation?.queryPlanner?.winningPlan ??
    explanation?.stages?.[0]?.$cursor?.queryPlanner?.winningPlan;
  const stages = collectStages(winningPlan);
  expect({ label, stages }).toEqual(
    expect.objectContaining({
      label,
      stages: expect.arrayContaining(["IXSCAN"]),
    }),
  );
  expect(stages).not.toContain("COLLSCAN");
}

describe("Database indexes & query plans", () => {
  beforeAll(async () => {
    await startHarness();
  });

  afterAll(async () => {
    await stopHarness();
  });

  beforeEach(async () => {
    await clearDb();
  });

  it("syncs all Mongoose model indexes with zero errors or leftover drift", async () => {
    const applyReports = await syncModelIndexes(ALL_MODELS, {
      apply: true,
      dropExtra: true,
    });

    const errors = applyReports.filter((r) => r.error);
    expect(errors).toEqual([]);

    const verifyReports = await syncModelIndexes(ALL_MODELS, {
      apply: false,
      dropExtra: false,
    });

    const remainingDrift = verifyReports.filter(
      (r) => r.toCreateCount > 0 || r.toDropCount > 0 || r.error,
    );
    expect(remainingDrift).toEqual([]);
  });

  it("enforces unique DailyAttendance.date and populates Member timestamps", async () => {
    await DailyAttendance.createIndexes();
    await Member.createIndexes();

    const dayIndexes = await DailyAttendance.collection.indexes();
    const dateIdx = dayIndexes.find((idx) => idx.name === "date_1");
    expect(dateIdx).toBeDefined();
    expect(dateIdx?.unique).toBe(true);

    const day = new Date("2026-11-27T00:00:00.000Z");
    await DailyAttendance.create({ date: day });
    await expect(DailyAttendance.create({ date: day })).rejects.toThrow(/duplicate key/i);

    const uid = new Types.ObjectId();
    const member = await Member.create({
      uid,
      packages: [],
      bookings: [],
      attendance: [],
    });
    expect(member.createdAt).toBeInstanceOf(Date);
    expect(member.updatedAt).toBeInstanceOf(Date);
  });

  it("executes hot-path queries with IXSCAN instead of COLLSCAN", async () => {
    await syncModelIndexes(ALL_MODELS, { apply: true, dropExtra: true });

    const now = new Date("2026-11-27T10:00:00.000Z");
    const uid = new Types.ObjectId();
    const locationId = new Types.ObjectId();
    const cid = new Types.ObjectId();
    const coachId = new Types.ObjectId();
    const pkgId = new Types.ObjectId();
    const scid = new Types.ObjectId();

    await User.create({
      _id: uid,
      name: "Index Test Member",
      email: "index-member@example.test",
      tmsEmail: "staff-index@the-mind-space.com",
      phoneNumber: "01012345678",
      role: "member",
      locationId,
      tokens: [{ token: "sample-jwt-token", device: "mobile" }],
    });

    await Member.create({
      uid,
      packages: [
        {
          pkgId,
          name: "Test Package",
          pkgStartDate: new Date("2026-11-01T10:00:00.000Z"),
          pkgEndDate: new Date("2026-12-31T10:00:00.000Z"),
          status: "ACTIVE",
          remainingClasses: 8,
          locationId,
        },
      ],
      bookings: [{ scid, isDropIn: false }],
    });

    await ScheduledClass.create({
      _id: scid,
      cid,
      locationId,
      startTime: now,
      endTime: new Date(now.getTime() + 60 * 60 * 1000),
      availableSlots: 10,
      bookedMembers: [{ uid, method: "PACKAGE" }],
      coachId: [coachId],
    });

    await DailyAttendance.create({
      date: new Date("2026-11-27T00:00:00.000Z"),
    });

    await WaitlistEntry.create({
      sessionId: scid,
      userId: uid,
      position: 1,
      status: "WAITING",
      joinedAt: now,
    });

    await Reservation.create({
      sessionId: scid,
      userId: uid,
      status: "ACTIVE",
      expiresAt: new Date(now.getTime() - 1000),
    });

    await Payment.create({
      uid,
      amount: 500,
      paymentMethod: "CASH",
      paymentTime: now,
      purpose: "PACKAGE",
      pkgId,
      locationId,
    });

    await Refund.create({
      type: "REFUND",
      reason: "Test",
      amount: 100,
      recordedBy: uid,
      locationId,
      createdAt: now,
    });

    await Order.create({
      cart: [{ barcode: "123456", quantity: 1 }],
      total: 50,
      locationId,
    });

    await DeductionLog.create({
      coachId,
      memberId: uid,
      pkgId,
      memberPackageStartDate: now,
      reason: "PT session",
      sessionDate: now,
      classesRemainingAfter: 7,
    });

    await NonUserBooking.create({
      scid,
      name: "Walk In",
      phoneNumber: "01099999999",
      bookingTime: now,
      status: "BOOKED",
    });

    await NonUserPackage.create({
      name: "Guest",
      phoneNumber: "01088888888",
      pkgId,
      pkgStartDate: now,
      pkgEndDate: new Date(now.getTime() + 30 * 86400 * 1000),
      remainingClasses: 4,
      added: false,
    });

    await Ticket.create({
      name: "Ticket User",
      phone: "01077777777",
      email: "ticket@example.test",
      category: "Facility",
      description: "Test issue",
      status: "pending",
      locationId,
    });

    const checks: Array<[string, Promise<any>]> = [
      [
        "User token lookup",
        User.find({ "tokens.token": "sample-jwt-token" }).explain("executionStats"),
      ],
      [
        "User role + createdAt",
        User.find({ role: "member" }).sort({ createdAt: -1 }).explain("executionStats"),
      ],
      [
        "Member active package filter",
        Member.find({
          "packages.pkgId": pkgId,
          "packages.status": "ACTIVE",
          "packages.pkgEndDate": { $gte: now },
        }).explain("executionStats"),
      ],
      [
        "ScheduledClass calendar",
        ScheduledClass.find({
          locationId,
          startTime: { $gte: new Date("2026-11-27T00:00:00.000Z"), $lte: new Date("2026-11-27T23:59:59.999Z") },
        })
          .sort({ startTime: 1 })
          .explain("executionStats"),
      ],
      [
        "ScheduledClass missed session lookback",
        ScheduledClass.find({ endTime: { $lte: new Date(now.getTime() + 120 * 60 * 1000) } }).explain(
          "executionStats",
        ),
      ],
      [
        "DailyAttendance date range",
        DailyAttendance.find({
          date: {
            $gte: new Date("2026-11-27T00:00:00.000Z"),
            $lte: new Date("2026-11-27T23:59:59.999Z"),
          },
        }).explain("executionStats"),
      ],
      [
        "WaitlistEntry session queue",
        WaitlistEntry.find({
          sessionId: scid,
          status: { $in: ["WAITING", "NOTIFIED"] },
        })
          .sort({ position: 1, joinedAt: 1 })
          .explain("executionStats"),
      ],
      [
        "Reservation expiration cron",
        Reservation.find({
          status: "ACTIVE",
          expiresAt: { $lte: now },
        }).explain("executionStats"),
      ],
      [
        "Payment branch ledger",
        Payment.find({
          locationId,
          paymentTime: { $gte: new Date("2026-11-01T00:00:00.000Z"), $lt: new Date("2026-12-01T00:00:00.000Z") },
        })
          .sort({ paymentTime: -1 })
          .explain("executionStats"),
      ],
      [
        "Refund branch + type filter",
        Refund.find({
          locationId,
          type: "REFUND",
          createdAt: { $gte: new Date("2026-11-01T00:00:00.000Z"), $lte: new Date("2026-12-01T00:00:00.000Z") },
        })
          .sort({ createdAt: -1 })
          .explain("executionStats"),
      ],
      [
        "Order branch list",
        Order.find({ locationId }).sort({ createdAt: -1 }).explain("executionStats"),
      ],
      [
        "DeductionLog coach + member",
        DeductionLog.find({ coachId, memberId: uid })
          .sort({ sessionDate: -1, createdAt: -1 })
          .explain("executionStats"),
      ],
      [
        "NonUserBooking class walk-ins",
        NonUserBooking.find({ scid, status: { $ne: "CANCELLED" } }).explain("executionStats"),
      ],
      [
        "NonUserPackage pending transfer",
        NonUserPackage.find({ phoneNumber: "01088888888", added: false })
          .sort({ createdAt: 1 })
          .explain("executionStats"),
      ],
      [
        "Ticket support queue",
        Ticket.find({ status: "pending" }).sort({ createdAt: -1 }).explain("executionStats"),
      ],
    ];

    for (const [label, queryPromise] of checks) {
      const explanation = await queryPromise;
      assertUsesIndexScan(explanation, label);
    }
  });
});
