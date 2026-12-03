import { Types } from "mongoose";
import ScheduledClass from "../models/scheduledClass";
import NonUserBooking from "../models/nonUserBookings";
import { CoachService } from "./coach-service";
import { SchedulerService } from "./scheduler-service";
import { BadRequestError, ForbiddenError, NotFoundError } from "../core/ApiError";

jest.mock("../models/scheduledClass");
jest.mock("../models/nonUserBookings");

describe("Attendance Confirmation & Missing Place", () => {
  const mockCoachDocId = new Types.ObjectId();
  const mockOtherCoachDocId = new Types.ObjectId();
  const mockScid = new Types.ObjectId().toString();

  /**
   * Create a mock ScheduledClass with a given number of booked members and
   * scans. The `scansSuccessCount` controls how many scans have status=true
   * (SUCCESS), which is what hasMissingPlace now compares against.
   */
  const createMockSession = (opts: {
    startTime: Date;
    endTime: Date;
    bookedCount: number;
    scansSuccessCount?: number;
    coachIds?: Types.ObjectId[];
  }) => {
    const bookedMembers = Array.from({ length: opts.bookedCount }, () => ({
      uid: new Types.ObjectId(),
      method: "Test Package",
    }));

    const successCount = opts.scansSuccessCount ?? opts.bookedCount;
    const scans = Array.from({ length: successCount }, () => ({
      uid: new Types.ObjectId(),
      scanTime: new Date(),
      method: "QR",
      status: true, // SUCCESS
    }));

    return {
      _id: new Types.ObjectId(mockScid),
      startTime: opts.startTime,
      endTime: opts.endTime,
      bookedMembers,
      scans,
      coachId: opts.coachIds ?? [mockCoachDocId],
      attendanceConfirmation: undefined as any,
      save: jest.fn().mockResolvedValue(true),
    };
  };

  beforeEach(() => {
    jest.spyOn(CoachService, "getCoachLookupIds").mockImplementation(async (coachDocId) => ({
      objectIds: [coachDocId],
      stringIds: [coachDocId.toString()],
    }));
    jest.spyOn(CoachService, "getCoachExtraScansCategories").mockResolvedValue([]);
    (NonUserBooking.countDocuments as jest.Mock).mockResolvedValue(0);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe("CoachService.confirmAttendance", () => {
    it("rejects confirmation before halfway point with SESSION_NOT_HALFWAY", async () => {
      const now = Date.now();
      // Class starts now, ends in 60 mins -> midpoint is +30 mins
      const startTime = new Date(now);
      const endTime = new Date(now + 60 * 60 * 1000);

      const mockSession = createMockSession({ startTime, endTime, bookedCount: 5 });
      (ScheduledClass.findById as jest.Mock).mockResolvedValue(mockSession);

      await expect(
        CoachService.confirmAttendance(mockCoachDocId, mockScid, { confirmedCount: 5 })
      ).rejects.toThrow(BadRequestError);
    });

    it("rejects confirmation if coach is not assigned to the class with COACH_NOT_ASSIGNED", async () => {
      const now = Date.now();
      // Class started 45 mins ago, ends in 15 mins -> past halfway
      const startTime = new Date(now - 45 * 60 * 1000);
      const endTime = new Date(now + 15 * 60 * 1000);

      const mockSession = createMockSession({
        startTime,
        endTime,
        bookedCount: 5,
        coachIds: [mockOtherCoachDocId],
      });
      (ScheduledClass.findById as jest.Mock).mockResolvedValue(mockSession);

      await expect(
        CoachService.confirmAttendance(mockCoachDocId, mockScid, { confirmedCount: 5 })
      ).rejects.toThrow(ForbiddenError);
    });

    it("detects missing place when confirmed count is less than scanned-in count", async () => {
      const now = Date.now();
      // Class started 40 mins ago, ends in 20 mins -> halfway was 10 mins ago
      const startTime = new Date(now - 40 * 60 * 1000);
      const endTime = new Date(now + 20 * 60 * 1000);

      // 5 booked, 5 scanned in, but coach counts only 4 physically present
      const mockSession = createMockSession({ startTime, endTime, bookedCount: 5, scansSuccessCount: 5 });
      (ScheduledClass.findById as jest.Mock).mockResolvedValue(mockSession);

      const mockIo = { emit: jest.fn() };
      await CoachService.confirmAttendance(
        mockCoachDocId,
        mockScid,
        { confirmedCount: 4, notes: "One member absent" },
        mockIo
      );

      expect(mockSession.save).toHaveBeenCalled();
      expect(mockSession.attendanceConfirmation.confirmed).toBe(true);
      expect(mockSession.attendanceConfirmation.confirmedCount).toBe(4);
      expect(mockSession.attendanceConfirmation.hasMissingPlace).toBe(true); // 4 < 5 (scans)
      expect(mockSession.attendanceConfirmation.notes).toBe("One member absent");

      expect(mockIo.emit).toHaveBeenCalledWith(
        "ATTENDANCE-CONFIRMED",
        expect.objectContaining({ scheduledClassId: mockScid })
      );
      expect(mockIo.emit).toHaveBeenCalledWith("SUCCESS-SCAN");
    });

    it("marks hasMissingPlace false when confirmed count matches scanned-in count", async () => {
      const now = Date.now();
      const startTime = new Date(now - 40 * 60 * 1000);
      const endTime = new Date(now + 20 * 60 * 1000);

      // 5 booked, 5 scanned in, 5 confirmed physically
      const mockSession = createMockSession({ startTime, endTime, bookedCount: 5, scansSuccessCount: 5 });
      (ScheduledClass.findById as jest.Mock).mockResolvedValue(mockSession);

      await CoachService.confirmAttendance(
        mockCoachDocId,
        mockScid,
        { confirmedCount: 5 }
      );

      expect(mockSession.attendanceConfirmation.hasMissingPlace).toBe(false);
    });

    it("includes attended/paid walk-in NonUserBookings in scanned-in count", async () => {
      const now = Date.now();
      const startTime = new Date(now - 40 * 60 * 1000);
      const endTime = new Date(now + 20 * 60 * 1000);

      // 5 member scans + 1 walk-in attended = 6 total scanned in
      const mockSession = createMockSession({ startTime, endTime, bookedCount: 5, scansSuccessCount: 5 });
      (ScheduledClass.findById as jest.Mock).mockResolvedValue(mockSession);
      (NonUserBooking.countDocuments as jest.Mock).mockResolvedValue(1);

      await CoachService.confirmAttendance(
        mockCoachDocId,
        mockScid,
        { confirmedCount: 5 }
      );
      expect(mockSession.attendanceConfirmation.hasMissingPlace).toBe(true); // 5 < 6

      await CoachService.confirmAttendance(
        mockCoachDocId,
        mockScid,
        { confirmedCount: 6 }
      );
      expect(mockSession.attendanceConfirmation.hasMissingPlace).toBe(false); // 6 === 6
    });

    it("does NOT flag missing place when headcount matches scans even if fewer than bookings", async () => {
      const now = Date.now();
      const startTime = new Date(now - 40 * 60 * 1000);
      const endTime = new Date(now + 20 * 60 * 1000);

      // 5 booked, only 3 actually scanned in, coach counts 3 physically -> no discrepancy
      const mockSession = createMockSession({ startTime, endTime, bookedCount: 5, scansSuccessCount: 3 });
      (ScheduledClass.findById as jest.Mock).mockResolvedValue(mockSession);

      await CoachService.confirmAttendance(
        mockCoachDocId,
        mockScid,
        { confirmedCount: 3 }
      );

      expect(mockSession.attendanceConfirmation.hasMissingPlace).toBe(false);
    });

    it("allows explicit override of hasMissingPlace", async () => {
      const now = Date.now();
      const startTime = new Date(now - 40 * 60 * 1000);
      const endTime = new Date(now + 20 * 60 * 1000);

      const mockSession = createMockSession({ startTime, endTime, bookedCount: 5, scansSuccessCount: 5 });
      (ScheduledClass.findById as jest.Mock).mockResolvedValue(mockSession);

      await CoachService.confirmAttendance(
        mockCoachDocId,
        mockScid,
        { confirmedCount: 5, hasMissingPlace: true }
      );

      expect(mockSession.attendanceConfirmation.hasMissingPlace).toBe(true);
    });

    it("flags discrepancy (hasMissingPlace true) when confirmed count is greater than scanned-in count (unscanned attendee)", async () => {
      const now = Date.now();
      const startTime = new Date(now - 40 * 60 * 1000);
      const endTime = new Date(now + 20 * 60 * 1000);

      // 5 scanned in, but coach counts 6 physically present in the room
      const mockSession = createMockSession({ startTime, endTime, bookedCount: 5, scansSuccessCount: 5 });
      (ScheduledClass.findById as jest.Mock).mockResolvedValue(mockSession);

      await CoachService.confirmAttendance(
        mockCoachDocId,
        mockScid,
        { confirmedCount: 6 }
      );

      expect(mockSession.attendanceConfirmation.hasMissingPlace).toBe(true); // 6 > 5 (over-attendance / discrepancy)
      expect(mockSession.attendanceConfirmation.confirmedCount).toBe(6);
    });
  });

  describe("SchedulerService.confirmAttendance", () => {
    it("detects missing place when confirmed count is less than scanned-in count", async () => {
      // 3 scanned in, admin confirms only 2 physically present -> missing place
      const mockSession = createMockSession({
        startTime: new Date(),
        endTime: new Date(),
        bookedCount: 3,
        scansSuccessCount: 3,
      });
      (ScheduledClass.findById as jest.Mock).mockResolvedValue(mockSession);
      jest.spyOn(SchedulerService, "assertSessionAtLocation").mockResolvedValue(undefined as any);

      const mockIo = { emit: jest.fn() };
      await SchedulerService.confirmAttendance(
        mockScid,
        { confirmedCount: 2 },
        mockIo
      );

      expect(mockSession.save).toHaveBeenCalled();
      expect(mockSession.attendanceConfirmation.confirmed).toBe(true);
      expect(mockSession.attendanceConfirmation.confirmedCount).toBe(2);
      expect(mockSession.attendanceConfirmation.hasMissingPlace).toBe(true); // 2 < 3 (scans)
    });

    it("detects discrepancy when confirmed count is greater than scanned-in count", async () => {
      // 3 scanned in, admin confirms 4 physically present -> discrepancy
      const mockSession = createMockSession({
        startTime: new Date(),
        endTime: new Date(),
        bookedCount: 3,
        scansSuccessCount: 3,
      });
      (ScheduledClass.findById as jest.Mock).mockResolvedValue(mockSession);
      jest.spyOn(SchedulerService, "assertSessionAtLocation").mockResolvedValue(undefined as any);

      await SchedulerService.confirmAttendance(
        mockScid,
        { confirmedCount: 4 }
      );

      expect(mockSession.attendanceConfirmation.confirmedCount).toBe(4);
      expect(mockSession.attendanceConfirmation.hasMissingPlace).toBe(true); // 4 > 3 (scans)
    });
  });

  describe("CoachService.getScans & NonUserBooking walk-ins", () => {
    it("merges ATTENDED (WILL_PAY) and PAID (SUCCESS) walk-ins and adjusts bookedCount and capacity", async () => {
      const ClassModel = require("../models/class").default;
      const CoachModel = require("../models/coach").default;
      const cid = new Types.ObjectId();
      const scidObj = new Types.ObjectId(mockScid);
      const startTime = new Date("2026-09-30T10:00:00.000Z");
      const endTime = new Date("2026-09-30T11:00:00.000Z");

      jest.spyOn(CoachModel, "findById").mockResolvedValue({
        _id: mockCoachDocId,
        coachName: "Coach A",
      } as any);

      jest.spyOn(ClassModel, "find").mockResolvedValue([
        { _id: cid, title: "Reformer Pilates", category: "PILATES" },
      ] as any);

      const mockQuery = {
        populate: jest.fn().mockReturnThis(),
        sort: jest.fn().mockResolvedValue([
          {
            _id: scidObj,
            cid,
            startTime,
            endTime,
            availableSlots: 3, // 10 capacity - 5 members - 2 walk-ins = 3 availableSlots
            bookedMembers: Array.from({ length: 5 }, () => ({ uid: new Types.ObjectId() })),
            scans: [
              {
                uid: { _id: new Types.ObjectId(), name: "Member One", phoneNumber: "01000000001" },
                scanTime: startTime,
                method: "Package",
                status: true,
              },
            ],
            coachId: [
              { _id: mockCoachDocId, coachName: "Coach A" },
              { _id: mockOtherCoachDocId, coachName: "Coach B" },
            ],
            locationId: { branchName: "New Cairo" },
          },
        ]),
      };
      (ScheduledClass.find as jest.Mock).mockReturnValue(mockQuery);

      (NonUserBooking.find as jest.Mock).mockResolvedValue([
        {
          _id: new Types.ObjectId(),
          scid: scidObj,
          name: "WalkIn Attended",
          phoneNumber: "01200000001",
          status: "ATTENDED",
          attendanceTime: startTime,
          bookingTime: startTime,
        },
        {
          _id: new Types.ObjectId(),
          scid: scidObj,
          name: "WalkIn Paid",
          phoneNumber: "01200000002",
          status: "PAID",
          attendanceTime: startTime,
          bookingTime: startTime,
        },
        {
          _id: new Types.ObjectId(),
          scid: scidObj,
          name: "WalkIn FOC",
          phoneNumber: "01200000003",
          status: "FOC",
          attendanceTime: startTime,
          bookingTime: startTime,
        },
      ]);

      const result = await CoachService.getScans(mockCoachDocId, startTime);
      expect(result).toHaveLength(1);
      const session = result[0];
      expect(session.bookedCount).toBe(8); // 5 members + 3 walk-ins
      expect(session.capacity).toBe(11); // 3 available + 8 booked
      expect(session.coachNames).toBe("Coach A, Coach B");
      expect(session.scans).toHaveLength(4);
      expect(session.scans.map((s: any) => s.status)).toEqual(["SUCCESS", "WILL_PAY", "SUCCESS", "FOC"]);
      expect(session.scans[1].method).toBe("Walk In");
      expect(session.scans[2].method).toBe("Walk In");
      expect(session.scans[3].method).toBe("FOC");
    });
  });
});
