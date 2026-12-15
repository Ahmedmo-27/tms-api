import { Types } from "mongoose";
import { Server } from "http";
import { CardCheckInService } from "./card-checkin-service";
import { BookingsService } from "./bookings-service";
import { NotificationsService } from "./notifications-service";
import AccessCard from "../models/accessCard";
import CardEntry from "../models/cardEntry";
import DailyAttendance from "../models/dailyAttendance";
import Location from "../models/location";
import Member from "../models/member";
import Package from "../models/package";
import ScheduledClass from "../models/scheduledClass";
import User from "../models/user";
import { ForbiddenError, NotFoundError } from "../core/ApiError";

jest.mock("../models/accessCard");
jest.mock("../models/cardEntry");
jest.mock("../models/dailyAttendance");
jest.mock("../models/location");
jest.mock("../models/member");
jest.mock("../models/package");
jest.mock("../models/scheduledClass");
jest.mock("../models/user");
jest.mock("./bookings-service");
jest.mock("./notifications-service");
jest.mock("../utils/transaction");
jest.mock("../config/logger", () => ({
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
}));

/** A mongoose query stand-in: chainable, and awaitable to `value`. */
function query<T>(value: T) {
  const q: any = {
    populate: jest.fn(() => q),
    select: jest.fn(() => q),
    sort: jest.fn(() => q),
    then: (resolve: (v: T) => unknown, reject: (e: unknown) => unknown) =>
      Promise.resolve(value).then(resolve, reject),
  };
  return q;
}

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

describe("CardCheckInService", () => {
  const io = { emit: jest.fn() } as unknown as Server;
  const uid = new Types.ObjectId().toString();
  const locationId = new Types.ObjectId().toString();
  const cardId = new Types.ObjectId();
  const staffId = new Types.ObjectId().toString();

  const ptPkg = new Types.ObjectId();
  const openGymPkg = new Types.ObjectId();
  const classPkg = new Types.ObjectId();

  const classAt = (offsetMin: number, title: string, category = "STUDIO") => ({
    _id: new Types.ObjectId(),
    startTime: new Date(Date.now() + offsetMin * MIN),
    cid: { title, category },
  });

  const holding = (pkgId: Types.ObjectId, remainingClasses = 5) => ({
    pkgId,
    status: "ACTIVE",
    pkgStartDate: new Date(Date.now() - 10 * DAY),
    pkgEndDate: new Date(Date.now() + 10 * DAY),
    remainingClasses,
  });

  function branchMode(mode: "ACCESS_CARD" | "QR_SCAN" = "ACCESS_CARD") {
    (Location.findById as jest.Mock).mockReturnValue(
      query({ _id: locationId, checkInMode: mode }),
    );
  }

  /** The member's packages and bookings, and what the models return for them. */
  function member(opts: {
    packages?: ReturnType<typeof holding>[];
    classes?: ReturnType<typeof classAt>[];
    attended?: Types.ObjectId[];
  }) {
    const classes = opts.classes ?? [];
    (Member.findOne as jest.Mock).mockReturnValue(
      query({
        packages: opts.packages ?? [],
        bookings: classes.map((c) => ({ scid: c._id })),
        attendance: (opts.attended ?? []).map((scid) => ({ scid })),
      }),
    );
    (ScheduledClass.find as jest.Mock).mockImplementation((filter: any) => {
      const ids: string[] = (filter._id?.$in ?? []).map((id: any) => id.toString());
      return query(classes.filter((c) => ids.includes(c._id.toString())));
    });
  }

  const tap = (door?: "ENTRANCE" | "CLASS") =>
    CardCheckInService.scanCard({ code: "12345", locationId, door, io });

  beforeEach(() => {
    jest.clearAllMocks();
    (AccessCard.find as jest.Mock).mockResolvedValue([
      { _id: cardId, uid: new Types.ObjectId(uid), status: "ACTIVE", code: "12345" },
    ]);
    (User.findById as jest.Mock).mockReturnValue(
      query({ name: "Sara", phoneNumber: "01000000000" }),
    );
    // No open question and no recent tap, unless a test says so.
    (CardEntry.findOne as jest.Mock).mockReturnValue(query(null));
    (CardEntry.create as jest.Mock).mockImplementation(async (doc: any) => ({
      _id: new Types.ObjectId(),
      ...doc,
    }));
    (Package.find as jest.Mock).mockImplementation((filter: any) => {
      if (filter.category === "PERSONAL_TRAINING") {
        const ids = (filter._id?.$in ?? []).map(String);
        return query(ids.includes(String(ptPkg)) ? [{ _id: ptPkg }] : []);
      }
      return query([{ _id: openGymPkg, locationId: undefined }]);
    });
    (Package.getSpaceWalkPackageIds as jest.Mock).mockResolvedValue([
      String(openGymPkg),
    ]);
    (DailyAttendance.hasSuccessfulOpenGymToday as jest.Mock).mockResolvedValue(
      false,
    );
    (BookingsService.runMemberScan as jest.Mock).mockImplementation(
      async (_uid, _payload, _io, record) => record(),
    );
    (BookingsService.recordAttendance as jest.Mock).mockResolvedValue(undefined);
    (BookingsService.recordPtAttendance as jest.Mock).mockResolvedValue(undefined);
    (BookingsService.recordOpenGymAttendance as jest.Mock).mockResolvedValue(
      undefined,
    );
    (NotificationsService.notifyUsers as jest.Mock).mockResolvedValue(undefined);
  });

  describe("scanCard", () => {
    it("refuses branches that don't use access cards", async () => {
      branchMode("QR_SCAN");
      await expect(tap()).rejects.toMatchObject({
        code: "CARD_CHECKIN_NOT_ENABLED",
      });
    });

    it("refuses unknown and revoked cards", async () => {
      branchMode();
      (AccessCard.find as jest.Mock).mockResolvedValue([]);
      await expect(tap()).rejects.toBeInstanceOf(NotFoundError);

      (AccessCard.find as jest.Mock).mockResolvedValue([
        { uid: new Types.ObjectId(uid), status: "REVOKED" },
      ]);
      await expect(tap()).rejects.toMatchObject({ code: "CARD_REVOKED" });
    });

    it("records open gym straight away when it's the only possibility", async () => {
      branchMode();
      member({ packages: [holding(openGymPkg)] });

      const result = await tap();

      expect(BookingsService.recordOpenGymAttendance).toHaveBeenCalledWith(
        uid,
        io,
        locationId,
      );
      expect(result).toMatchObject({
        status: "SUCCESS",
        checkedInTo: { type: "OPEN_GYM" },
        member: { uid, name: "Sara" },
      });
      expect(CardEntry.create).toHaveBeenCalledWith(
        expect.objectContaining({ status: "RECORDED", resolvedBy: "AUTO" }),
      );
      expect(NotificationsService.notifyUsers).not.toHaveBeenCalled();
    });

    it("records the booked class on a class door tap", async () => {
      branchMode();
      const yoga = classAt(20, "Yoga");
      member({ packages: [holding(classPkg)], classes: [yoga] });

      const result = await tap("CLASS");

      expect(BookingsService.recordAttendance).toHaveBeenCalledWith(
        uid,
        yoga._id.toString(),
        io,
      );
      expect(result).toMatchObject({
        status: "SUCCESS",
        checkedInTo: { type: "CLASS", title: "Yoga" },
      });
      expect(CardEntry.create).toHaveBeenCalledWith(
        expect.objectContaining({ door: "CLASS", status: "RECORDED" }),
      );
    });

    it("lets a class-sessions-only member through the entrance without charging", async () => {
      branchMode();
      member({ packages: [holding(classPkg)], classes: [classAt(120, "Yoga")] });

      const result = await tap("ENTRANCE");

      expect(result).toMatchObject({ status: "SUCCESS" });
      expect(result.checkedInTo).toBeUndefined();
      expect(BookingsService.runMemberScan).not.toHaveBeenCalled();
      expect(CardEntry.create).toHaveBeenCalledWith(
        expect.objectContaining({ door: "ENTRANCE", status: "RECORDED" }),
      );
    });

    it("holds an entrance tap with a class coming up instead of charging open gym", async () => {
      branchMode();
      const yoga = classAt(20, "Yoga");
      member({
        packages: [holding(classPkg), holding(openGymPkg)],
        classes: [yoga],
      });

      const result = await tap("ENTRANCE");

      expect(result).toMatchObject({ status: "SUCCESS" });
      expect(BookingsService.runMemberScan).not.toHaveBeenCalled();
      expect(CardEntry.create).toHaveBeenCalledWith(
        expect.objectContaining({
          door: "ENTRANCE",
          status: "PENDING_CLASS",
          // Waits until the class window closes (start + 30 min).
          expiresAt: new Date(yoga.startTime.getTime() + 30 * MIN),
          options: [expect.objectContaining({ key: "OPEN_GYM" })],
        }),
      );
    });

    it("closes the held entrance tap when the class door is tapped", async () => {
      branchMode();
      const yoga = classAt(20, "Yoga");
      member({ packages: [holding(classPkg), holding(openGymPkg)], classes: [yoga] });

      await tap("CLASS");

      expect(BookingsService.recordAttendance).toHaveBeenCalled();
      expect(BookingsService.recordOpenGymAttendance).not.toHaveBeenCalled();
      expect(CardEntry.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ door: "ENTRANCE", status: "PENDING_CLASS" }),
        {
          $set: expect.objectContaining({
            status: "RECORDED",
            chosenKey: `CLASS:${yoga._id}`,
          }),
        },
      );
    });

    it("doesn't take a class door tap for a repeat of the entrance tap", async () => {
      branchMode();
      const yoga = classAt(20, "Yoga");
      member({ packages: [holding(classPkg)], classes: [yoga] });
      // A recorded entrance tap 2 minutes ago: any lookup not limited to the
      // class door finds it.
      (CardEntry.findOne as jest.Mock).mockImplementation((filter: any) =>
        query(
          filter.door !== "CLASS"
            ? { _id: new Types.ObjectId(), options: [], chosenKey: null }
            : null,
        ),
      );

      const result = await tap("CLASS");

      expect(result).toMatchObject({
        status: "SUCCESS",
        checkedInTo: { type: "CLASS", title: "Yoga" },
      });
      expect(result.repeat).toBeUndefined();
    });

    it("refuses the entrance for a member with no package", async () => {
      branchMode();
      member({});

      const result = await tap("ENTRANCE");

      expect(result).toMatchObject({
        status: "FAILED",
        errorCode: "NOTHING_TO_CHECK_IN",
      });
    });

    it("rejects an unknown door", async () => {
      branchMode();
      await expect(
        CardCheckInService.scanCard({
          code: "12345",
          locationId,
          door: "BACK" as any,
          io,
        }),
      ).rejects.toMatchObject({ code: "INVALID_DOOR" });
    });

    it("records PT straight away for a PT-only member", async () => {
      branchMode();
      member({ packages: [holding(ptPkg)] });

      const result = await tap();

      expect(BookingsService.runMemberScan).toHaveBeenCalledWith(
        uid,
        { type: "branch_pt", locationId },
        io,
        expect.any(Function),
      );
      expect(BookingsService.recordPtAttendance).toHaveBeenCalledWith(
        uid,
        io,
        locationId,
      );
      expect(result.checkedInTo?.type).toBe("PT");
    });

    it("asks the member's phone when PT and open gym are both possible", async () => {
      branchMode();
      member({ packages: [holding(ptPkg), holding(openGymPkg)] });

      const result = await tap();

      expect(BookingsService.runMemberScan).not.toHaveBeenCalled();
      expect(result.status).toBe("AWAITING_CHOICE");
      expect(result.options?.map((o) => o.key)).toEqual(["PT", "OPEN_GYM"]);
      expect(CardEntry.create).toHaveBeenCalledWith(
        expect.objectContaining({
          status: "AWAITING_CHOICE",
          expiresAt: expect.any(Date),
        }),
      );
      expect(NotificationsService.notifyUsers).toHaveBeenCalledWith(
        [uid],
        expect.any(String),
        expect.any(String),
        { type: "CHECKIN_CHOICE", entryId: result.entryId },
      );
      expect(io.emit).toHaveBeenCalledWith(
        "CARD-ENTRY-AWAITING",
        expect.objectContaining({ entryId: result.entryId }),
      );
    });

    it("records the nearest class when several fit the class door", async () => {
      branchMode();
      const pilates = classAt(-20, "Pilates");
      const yoga = classAt(30, "Yoga");
      member({
        packages: [holding(classPkg), holding(openGymPkg)],
        classes: [yoga, pilates, classAt(240, "Evening Barre")],
      });

      const result = await tap("CLASS");

      expect(result).toMatchObject({
        status: "SUCCESS",
        checkedInTo: { type: "CLASS", title: "Pilates" },
      });
      expect(BookingsService.recordOpenGymAttendance).not.toHaveBeenCalled();
      expect(NotificationsService.notifyUsers).not.toHaveBeenCalled();
    });

    it("counts a lone entrance tap as open gym when no class is coming up", async () => {
      branchMode();
      member({
        packages: [holding(classPkg), holding(openGymPkg)],
        classes: [classAt(180, "Yoga")],
      });

      const result = await tap("ENTRANCE");

      expect(result.checkedInTo?.type).toBe("OPEN_GYM");
      expect(BookingsService.recordAttendance).not.toHaveBeenCalled();
    });

    it("treats a class door re-tap after checking in as a repeat, not a refusal", async () => {
      branchMode();
      member({ packages: [holding(classPkg)] }); // class already attended
      const earlier = {
        _id: new Types.ObjectId(),
        chosenKey: "CLASS:x",
        options: [{ key: "CLASS:x", type: "CLASS", title: "Yoga" }],
      };
      (CardEntry.findOne as jest.Mock).mockImplementation((filter: any) =>
        query(filter.door === "CLASS" && filter.status === "RECORDED" ? earlier : null),
      );

      const result = await tap("CLASS");

      expect(result).toMatchObject({ status: "SUCCESS", repeat: true });
      expect(io.emit).not.toHaveBeenCalledWith("FAILED-SCAN", expect.anything());
    });

    it("refuses a class door tap with no booked class", async () => {
      branchMode();
      member({ packages: [holding(openGymPkg)] });

      const result = await tap("CLASS");

      expect(result).toMatchObject({ status: "FAILED" });
      expect(result.message).toMatch(/no booked class/i);
      expect(BookingsService.recordOpenGymAttendance).not.toHaveBeenCalled();
    });

    it("treats a later return the same day as already checked in", async () => {
      branchMode();
      (DailyAttendance.hasSuccessfulOpenGymToday as jest.Mock).mockResolvedValue(
        true,
      );
      member({ packages: [holding(openGymPkg)] });

      const result = await tap();

      expect(result).toMatchObject({ status: "SUCCESS", repeat: true });
      expect(BookingsService.runMemberScan).not.toHaveBeenCalled();
    });

    it("skips attended classes, used-up PT and open gym 'classes'", async () => {
      branchMode();
      const done = classAt(-10, "Yoga");
      member({
        packages: [holding(ptPkg, 0)],
        classes: [done, classAt(5, "Workspace", "WORKSPACE")],
        attended: [done._id],
      });

      const result = await tap();

      // The workspace booking still gives open gym.
      expect(result.checkedInTo?.type).toBe("OPEN_GYM");
    });

    it("refuses a class door tap outside the window, saying why", async () => {
      branchMode();
      member({ classes: [classAt(120, "Pilates")] });

      const result = await tap("CLASS");

      expect(result).toMatchObject({
        status: "FAILED",
        errorCode: "NOTHING_TO_CHECK_IN",
      });
      expect(result.message).toMatch(/too early/i);
      expect(io.emit).toHaveBeenCalledWith(
        "FAILED-SCAN",
        expect.objectContaining({ code: "NOTHING_TO_CHECK_IN" }),
      );
    });

    it("returns an attendance refusal as FAILED and logs it", async () => {
      branchMode();
      member({ packages: [holding(openGymPkg)] });
      (BookingsService.recordOpenGymAttendance as jest.Mock).mockRejectedValue(
        new ForbiddenError("PACKAGE_FROZEN", "Package frozen"),
      );

      const result = await tap();

      expect(result).toMatchObject({
        status: "FAILED",
        errorCode: "PACKAGE_FROZEN",
        checkedInTo: { type: "OPEN_GYM" },
      });
      expect(CardEntry.create).toHaveBeenCalledWith(
        expect.objectContaining({ status: "FAILED", errorCode: "PACKAGE_FROZEN" }),
      );
    });

    it("returns the open question for a second tap instead of asking again", async () => {
      branchMode();
      const open = {
        _id: new Types.ObjectId(),
        options: [
          { key: "PT", type: "PT", title: "Personal Training" },
          { key: "OPEN_GYM", type: "OPEN_GYM", title: "Open Gym" },
        ],
        expiresAt: new Date(Date.now() + 10 * MIN),
      };
      (CardEntry.findOne as jest.Mock).mockReturnValueOnce(query(open));

      const result = await tap();

      expect(result).toMatchObject({
        status: "AWAITING_CHOICE",
        entryId: String(open._id),
      });
      expect(CardEntry.create).not.toHaveBeenCalled();
      expect(NotificationsService.notifyUsers).not.toHaveBeenCalled();
    });

    it("treats a tap right after a recorded one as a repeat", async () => {
      branchMode();
      const recent = {
        _id: new Types.ObjectId(),
        chosenKey: "OPEN_GYM",
        options: [{ key: "OPEN_GYM", type: "OPEN_GYM", title: "Open Gym" }],
      };
      (CardEntry.findOne as jest.Mock)
        .mockReturnValueOnce(query(null))
        .mockReturnValueOnce(query(recent));

      const result = await tap();

      expect(result).toMatchObject({ status: "SUCCESS", repeat: true });
      expect(BookingsService.runMemberScan).not.toHaveBeenCalled();
      expect(CardEntry.create).not.toHaveBeenCalled();
    });
  });

  describe("resolveEntry", () => {
    const entryId = new Types.ObjectId().toString();
    const scid = new Types.ObjectId();

    function entry(overrides: Record<string, unknown> = {}) {
      return {
        _id: new Types.ObjectId(entryId),
        uid: new Types.ObjectId(uid),
        locationId: new Types.ObjectId(locationId),
        status: "AWAITING_CHOICE",
        options: [
          { key: `CLASS:${scid}`, type: "CLASS", scid, title: "Yoga" },
          { key: "OPEN_GYM", type: "OPEN_GYM", title: "Open Gym" },
        ],
        ...overrides,
      };
    }

    it("records the member's choice and tells the desk", async () => {
      (CardEntry.findById as jest.Mock).mockResolvedValue(entry());
      (CardEntry.findOneAndUpdate as jest.Mock).mockResolvedValue(
        entry({ status: "RECORDED" }),
      );

      const result = await CardCheckInService.resolveEntry({
        entryId,
        key: `CLASS:${scid}`,
        resolvedBy: "MEMBER",
        byUid: uid,
        io,
      });

      expect(BookingsService.recordAttendance).toHaveBeenCalledWith(
        uid,
        scid.toString(),
        io,
      );
      expect(result).toMatchObject({
        status: "SUCCESS",
        checkedInTo: { type: "CLASS", title: "Yoga" },
      });
      expect(io.emit).toHaveBeenCalledWith(
        "CARD-ENTRY-RESOLVED",
        expect.objectContaining({ entryId, resolvedBy: "MEMBER" }),
      );
    });

    it("rejects a choice that wasn't offered", async () => {
      (CardEntry.findById as jest.Mock).mockResolvedValue(entry());
      await expect(
        CardCheckInService.resolveEntry({
          entryId,
          key: "PT",
          resolvedBy: "MEMBER",
          byUid: uid,
          io,
        }),
      ).rejects.toMatchObject({ code: "INVALID_CHOICE" });
    });

    it("hides other members' check-ins", async () => {
      (CardEntry.findById as jest.Mock).mockResolvedValue(entry());
      await expect(
        CardCheckInService.resolveEntry({
          entryId,
          key: "OPEN_GYM",
          resolvedBy: "MEMBER",
          byUid: new Types.ObjectId().toString(),
          io,
        }),
      ).rejects.toMatchObject({ code: "CHECKIN_NOT_FOUND" });
    });

    it("lets staff answer after it went unanswered, but not the member", async () => {
      (CardEntry.findById as jest.Mock).mockResolvedValue(
        entry({ status: "UNANSWERED" }),
      );
      await expect(
        CardCheckInService.resolveEntry({
          entryId,
          key: "OPEN_GYM",
          resolvedBy: "MEMBER",
          byUid: uid,
          io,
        }),
      ).rejects.toMatchObject({ code: "CHECKIN_CLOSED" });

      (CardEntry.findOneAndUpdate as jest.Mock).mockResolvedValue(
        entry({ status: "RECORDED" }),
      );
      await expect(
        CardCheckInService.resolveEntry({
          entryId,
          key: "OPEN_GYM",
          resolvedBy: "STAFF",
          staffId,
          io,
        }),
      ).resolves.toMatchObject({ status: "SUCCESS" });
    });

    it("reopens the question when recording fails", async () => {
      (CardEntry.findById as jest.Mock).mockResolvedValue(entry());
      (CardEntry.findOneAndUpdate as jest.Mock).mockResolvedValue(
        entry({ status: "RECORDED" }),
      );
      (BookingsService.recordAttendance as jest.Mock).mockRejectedValue(
        new ForbiddenError("PAST_ATTENDANCE_DEADLINE", "Too late"),
      );

      await expect(
        CardCheckInService.resolveEntry({
          entryId,
          key: `CLASS:${scid}`,
          resolvedBy: "MEMBER",
          byUid: uid,
          io,
        }),
      ).rejects.toMatchObject({ code: "PAST_ATTENDANCE_DEADLINE" });
      expect(CardEntry.updateOne).toHaveBeenCalledWith(
        expect.objectContaining({ status: "RECORDED" }),
        {
          $set: expect.objectContaining({
            status: "AWAITING_CHOICE",
            chosenKey: null,
          }),
        },
      );
    });

    it("refuses a second answer", async () => {
      (CardEntry.findById as jest.Mock).mockResolvedValue(
        entry({ status: "RECORDED" }),
      );
      await expect(
        CardCheckInService.resolveEntry({
          entryId,
          key: "OPEN_GYM",
          resolvedBy: "STAFF",
          io,
        }),
      ).rejects.toMatchObject({ code: "CHECKIN_CLOSED" });
    });
  });

  describe("settlePendingEntrances", () => {
    it("counts an entrance tap with no class door tap as open gym, at the tap time", async () => {
      const tappedAt = new Date(Date.now() - 60 * MIN);
      const pending = {
        _id: new Types.ObjectId(),
        uid: new Types.ObjectId(uid),
        cardId,
        locationId: new Types.ObjectId(locationId),
        tappedAt,
        expiresAt: new Date(Date.now() - MIN),
        options: [{ key: "OPEN_GYM", type: "OPEN_GYM", title: "Open Gym" }],
      };
      (CardEntry.find as jest.Mock).mockResolvedValue([pending]);
      (CardEntry.findOneAndUpdate as jest.Mock).mockResolvedValue(pending);

      const count = await CardCheckInService.settlePendingEntrances(io);

      expect(count).toBe(1);
      expect(BookingsService.recordOpenGymAttendance).toHaveBeenCalledWith(
        uid,
        io,
        locationId,
        { at: tappedAt },
      );
      expect(CardEntry.updateOne).toHaveBeenCalledWith(
        { _id: pending._id },
        { $set: expect.objectContaining({ status: "RECORDED", chosenKey: "OPEN_GYM" }) },
      );
      expect(CardEntry.create).not.toHaveBeenCalled();
    });

    it("logs a class-only member's pass with nothing charged", async () => {
      const pending = {
        _id: new Types.ObjectId(),
        uid: new Types.ObjectId(uid),
        cardId,
        locationId: new Types.ObjectId(locationId),
        tappedAt: new Date(Date.now() - 60 * MIN),
        expiresAt: new Date(Date.now() - MIN),
        options: [],
      };
      (CardEntry.find as jest.Mock).mockResolvedValue([pending]);
      (CardEntry.findOneAndUpdate as jest.Mock).mockResolvedValue(pending);

      await CardCheckInService.settlePendingEntrances(io);

      expect(BookingsService.runMemberScan).not.toHaveBeenCalled();
      expect(CardEntry.updateOne).toHaveBeenCalledWith(
        { _id: pending._id },
        { $set: expect.objectContaining({ status: "RECORDED" }) },
      );
    });
  });

  describe("markUnanswered", () => {
    it("hands unanswered questions to the desk", async () => {
      const stale = {
        _id: new Types.ObjectId(),
        uid: new Types.ObjectId(uid),
        locationId: new Types.ObjectId(locationId),
      };
      (CardEntry.find as jest.Mock).mockReturnValue(query([stale]));
      (CardEntry.updateOne as jest.Mock).mockResolvedValue({ modifiedCount: 1 });

      await expect(CardCheckInService.markUnanswered(io)).resolves.toBe(1);
      expect(io.emit).toHaveBeenCalledWith(
        "CARD-ENTRY-UNANSWERED",
        expect.objectContaining({ entryId: String(stale._id) }),
      );
    });
  });

  describe("assertQrScanAllowed", () => {
    it("blocks open gym and class QRs at access-card branches only", async () => {
      branchMode("ACCESS_CARD");
      await expect(
        CardCheckInService.assertQrScanAllowed({
          type: "branch_open_gym",
          locationId,
        }),
      ).rejects.toMatchObject({ code: "USE_ACCESS_CARD" });

      (ScheduledClass.findById as jest.Mock).mockReturnValue(
        query({ locationId: new Types.ObjectId(locationId) }),
      );
      await expect(
        CardCheckInService.assertQrScanAllowed({
          type: "scheduled_class",
          scheduledClassId: new Types.ObjectId().toString(),
        }),
      ).rejects.toMatchObject({ code: "USE_ACCESS_CARD" });

      branchMode("QR_SCAN");
      await expect(
        CardCheckInService.assertQrScanAllowed({
          type: "branch_open_gym",
          locationId,
        }),
      ).resolves.toBeUndefined();
    });
  });

  describe("issueCard", () => {
    it("refuses a card already registered to someone else", async () => {
      (User.findById as jest.Mock).mockReturnValue(query({ _id: uid }));
      (AccessCard.findOne as jest.Mock).mockResolvedValue({
        uid: new Types.ObjectId(),
        code: "1234567890",
      });
      await expect(
        CardCheckInService.issueCard({ uid, code: "1234567890", staffId }),
      ).rejects.toMatchObject({ code: "CARD_CODE_IN_USE" });
    });
  });
});
