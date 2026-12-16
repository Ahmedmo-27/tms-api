import { ClientSession, Types } from "mongoose";
import User from "../models/user";
import Member, { IMember } from "../models/member";
import ScheduledClass from "../models/scheduledClass";
import Class from "../models/class";
import Package from "../models/package";
import Coach from "../models/coach";
import PromoCode from "../models/promoCode";
import { PaymentsService } from "./payments-service";
import {
  NotFoundError,
  ConflictError,
  ForbiddenError,
  BadRequestError,
} from "../core/ApiError";
import { runInTransaction } from "../utils/transaction";
import { Server } from "http";
import DailyAttendance from "../models/dailyAttendance";
import Location from "../models/location";
import logger from "../config/logger";
import {
  isValidOpenGymLocationId,
  LEGACY_OPEN_GYM_PAYLOAD,
  type ScanPayload,
} from "../utils/scan-payload";
import { resolveLegacyOpenGymLocationId } from "../utils/open-gym-location";
import { SCAN_ERROR_MESSAGES } from "../utils/error-messages";
import { BOOKING_ERROR_MESSAGES } from "../utils/booking-package-errors";
import NonUserBooking, { INonUserBooking } from "../models/nonUserBookings";
import OwedPtSession from "../models/owedPtSession";
import { normalizePhoneNumber } from "../utils/phone";
import { sendPaymentToRentalSystem } from "./egygap-erp-service";
import { NotificationsService } from "./notifications-service";
import { WaitlistService } from "./waitlist-service";
import Reservation from "../models/reservation";
import WaitlistEntry from "../models/waitlistEntry";
import ChallengeRecord from "../models/challengeRecord";
import {
  ensureMemberForPendingPurchase,
  isPendingMember,
} from "../utils/matcha-branch";
import { resolveSessionPaymentLocationId } from "../utils/app-package-location";
import Payment from "../models/payment";
import { locationIdScalarQuery, locationIdsArrayQuery } from "../utils/location-scope";
import { startOfDateCairo, endOfDateCairo } from "../utils/timezone";
import {
  CancelledBy,
  getCancellationDeadline,
  resolveCancellation,
} from "../utils/cancellation-policy";

export interface AddBookingResult {
  /** true when a session was taken from a package (paid, non-workspace class) */
  usesPackageSession: boolean;
  /** last moment the member can cancel and get the session back */
  cancellationDeadline: Date;
}

export interface CancelBookingResult {
  lateCancellation: boolean;
  sessionReturned: boolean;
}

export const DEFAULT_PT_DROP_IN_PRICE = 750;

/**
 * How long after a PT or open gym check-in another scan counts as the same one.
 * The app re-reads the QR as soon as the result dialog closes, and members
 * rescan when the first response is lost on a slow connection.
 */
export const REPEAT_SCAN_WINDOW_MS = 5 * 60 * 1000;

function isAlreadyRecordedError(err: unknown): boolean {
  return (
    err instanceof ConflictError && err.code === "ATTENDANCE_ALREADY_RECORDED"
  );
}

/** Records a failed scan; duplicate failed-scan entries are ignored. */
async function recordFailedClassScan(scid: string, uid: string): Promise<void> {
  try {
    await ScheduledClass.addMemberScan(scid, uid, false);
  } catch (err) {
    if (err instanceof ConflictError && err.code === "CLASS_ALREADY_SCANNED") {
      return;
    }
    throw err;
  }
}

/**
 * Members may book until halfway through the session duration.
 * After the midpoint, booking is blocked (admins bypass via isAdminOverride).
 */
function assertMemberBookingWindow(
  scheduledClass: {
    startTime: Date;
    endTime: Date;
  },
  className?: string,
): void {
  const durationMs =
    scheduledClass.endTime.getTime() - scheduledClass.startTime.getTime();
  const midpoint = new Date(
    scheduledClass.startTime.getTime() + durationMs / 2,
  );
  if (new Date() > midpoint) {
    const classLabel = className ? `"${className}"` : "this class";
    throw new ConflictError(
      "CLASS_ALREADY_STARTED",
      `Booking is closed because ${classLabel} has already started.`,
    );
  }
}
export class BookingsService {
  static async addBooking(
    uid: string,
    scid: string,
    isAdminOverride: boolean = false,
    audience: "member" | "admin" = "member",
  ): Promise<AddBookingResult> {
    if (!scid || !Types.ObjectId.isValid(scid))
      throw new NotFoundError("CLASS_NOT_FOUND", "Class not found");

    const scheduledClass = await ScheduledClass.findById(scid).populate({
      path: "cid",
      populate: { path: "locations" },
    }).populate({ path: "locationId" });
    if (!scheduledClass)
      throw new NotFoundError("CLASS_NOT_FOUND", "Class not found");

    if (await isPendingMember(uid)) {
      throw new ForbiddenError(
        "MEMBERSHIP_REQUIRED",
        "Booking classes with packages requires membership",
      );
    }

    let member = await Member.findOne({ uid });
    if (!member) {
      await ensureMemberForPendingPurchase(uid);
      member = await Member.findOne({ uid });
    }
    if (!member)
      throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found");

    // Enforce Waitlist Reservations
    if (!isAdminOverride) {
      const activeReservationsCount = await Reservation.countDocuments({
        sessionId: scheduledClass._id,
        status: "ACTIVE"
      });
      const userHasReservation = await Reservation.findOne({
        sessionId: scheduledClass._id,
        userId: new Types.ObjectId(uid),
        status: "ACTIVE"
      });
      
      const publicSlots = scheduledClass.availableSlots - activeReservationsCount;
      if (publicSlots <= 0 && !userHasReservation) {
        const expiredReservation = await Reservation.findOne({
          sessionId: scheduledClass._id,
          userId: new Types.ObjectId(uid),
          status: "EXPIRED"
        });
        if (expiredReservation) {
          throw new ForbiddenError("RESERVATION_EXPIRED", "Your reservation window has expired. The spot has been passed to the next person.");
        }

        const waitingEntry = await WaitlistEntry.findOne({
          sessionId: scheduledClass._id,
          userId: new Types.ObjectId(uid),
          status: "WAITING"
        });
        if (waitingEntry) {
          throw new ForbiddenError("STILL_WAITING", "You are currently on the waitlist. We will notify you when it is your turn.");
        }

        throw new ForbiddenError("SPOT_RESERVED", "Available spots are currently reserved for waitlisted members. Please join the waitlist.");
      }
    }

    // Members may book until halfway through the session; admins can override
    if (!isAdminOverride && (scheduledClass.cid as any).category !== "WORKSPACE") {
      assertMemberBookingWindow(scheduledClass, (scheduledClass.cid as any)?.title);
    }

    // get location and class specific data
    const scheduledLocation = (scheduledClass as any).locationId;
    const location =
      scheduledLocation?.branchName ??
      scheduledLocation?.location ??
      (scheduledClass as any).cid.locations[0]?.branchName;
    if (!location)
      throw new BadRequestError(
        "LOCATION_REQUIRED",
        "Scheduled class has no location assigned",
      );
    const isFree = (scheduledClass.cid as any).price === 0;
    const isWorkSpace = (scheduledClass.cid as any).category === "WORKSPACE";

    // get monthString to check restrictions record
    const month = scheduledClass.startTime.getMonth() + 1;
    const year = scheduledClass.startTime.getFullYear();
    const monthString = month.toString() + year.toString();

    // get valid packages and check if member has no packages
    const classTitle = (scheduledClass.cid as any).title as string | undefined;
    const validPkgs: string[] = await Package.getClassPackages(
      scheduledClass.cid._id.toString(),
      location,
    );
    if (!validPkgs || validPkgs.length === 0)
      throw new NotFoundError(
        "NO_CLASS_PACKAGES_CONFIGURED",
        BOOKING_ERROR_MESSAGES.NO_CLASS_PACKAGES_CONFIGURED(classTitle),
        { className: classTitle },
      );

    // get class points for deduction
    const points = (scheduledClass as any).cid.points
      ? (scheduledClass as any).cid.points
      : 1;

    // Start booking db transaction
    await runInTransaction(async (session: ClientSession) => {
      // save booking on member doc
      const usedPkgId = await Member.saveBooking(
        uid,
        validPkgs,
        scid,
        isFree,
        isWorkSpace,
        scheduledClass.cid._id.toString(),
        monthString,
        points,
        session,
        (scheduledClass.cid as any).title,
        scheduledClass.startTime,
        audience,
        isAdminOverride,
      );

      // get pkg used for booking
      const pkg = await Package.findById(usedPkgId);
      if (!pkg)
        throw new NotFoundError("PACKAGE_NOT_FOUND", "Invalid package used");

      const allowOverbooking = isAdminOverride || audience === "admin";

      // add member to scheduled class booked members
      await ScheduledClass.bookMember(scid, uid, pkg.name, session, allowOverbooking);

      // check if user has challenge record
      const record = await ChallengeRecord.findOne({ uid });

      if (record && record.workoutChallenge) {
        // 🔥 Hardcoded challenge start date (18 Feb 2026)
        const challengeStart = new Date(2026, 1, 18); // Month is 0-indexed
        const classDate = scheduledClass.startTime;

        // Calculate which week this class belongs to
        const diffInDays = Math.floor(
          (classDate.getTime() - challengeStart.getTime()) /
            (1000 * 60 * 60 * 24),
        );
        const weekNumber = Math.floor(diffInDays / 7) + 1;

        if (weekNumber < 1 || weekNumber > 4) {
        } else {
          // Get the week object
          let workoutWeek = record.workoutChallenge.weeks?.find(
            (w) => w.weekNumber === weekNumber,
          );

          // If week does not exist yet, initialize it
          if (!workoutWeek) {
            workoutWeek = {
              weekNumber,
              days: [
                { dayNumber: 1, completed: false },
                { dayNumber: 2, completed: false },
                { dayNumber: 3, completed: false },
                { dayNumber: 4, completed: false },
              ],
              weekComplete: false,
            };
            record.workoutChallenge.weeks.push(workoutWeek);
          }

          // Find the first incomplete day
          const nextDay = workoutWeek.days.find((d) => !d.completed);

          if (nextDay) {
            // Mark it as completed
            nextDay.completed = true;
            nextDay.scid = scheduledClass._id as Types.ObjectId;

            // Check if the week is now complete
            workoutWeek.weekComplete = workoutWeek.days.every(
              (d) => d.completed,
            );

            // Use the outer booking session — nested transactions cause WriteConflicts
            await ChallengeRecord.updateWorkoutDay(
              uid,
              weekNumber,
              nextDay.dayNumber,
              true,
              (scheduledClass._id as Types.ObjectId).toString(),
              session,
            );
          } else {
          }
        }
      }

      // If user had a reservation, mark it COMPLETED
      const userReservation = await Reservation.findOne({
        sessionId: scheduledClass._id,
        userId: new Types.ObjectId(uid),
        status: "ACTIVE"
      }).session(session);
      
      if (userReservation) {
        userReservation.status = "COMPLETED";
        await userReservation.save({ session });
        await WaitlistEntry.updateOne(
          { sessionId: scheduledClass._id, userId: new Types.ObjectId(uid), status: "NOTIFIED" },
          { status: "BOOKED" },
          { session }
        );
      }
    });

    return {
      usesPackageSession: !isFree && !isWorkSpace,
      cancellationDeadline: getCancellationDeadline(scheduledClass.startTime),
    };
  }

  // Cancellation policy (see utils/cancellation-policy.ts)
  // - more than 3h before class: session returned to package
  // - member cancels within 3h: booking removed, session NOT returned
  // - staff cancellations always return the session
  static async cancelBooking(
    uid: string,
    scid: string,
    cancelledBy: CancelledBy = "member",
  ): Promise<CancelBookingResult> {
    if (!scid || !Types.ObjectId.isValid(scid))
      throw new NotFoundError("CLASS_NOT_FOUND", "Class not found");
    const member = await Member.findOne({ uid });
    if (!member)
      throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found");
    const scheduledClass = await ScheduledClass.findById(scid).populate({
      path: "cid",
    });
    if (!scheduledClass)
      throw new NotFoundError("CLASS_NOT_FOUND", "Class not found");
    const booking = member.bookings.find((b) => b.scid.toString() === scid);
    if (!booking)
      throw new NotFoundError("BOOKING_NOT_FOUND", "Booking not found");
    const usesPackageSession =
      (scheduledClass.cid as any).category !== "WORKSPACE" &&
      (scheduledClass.cid as any).price != 0 &&
      !booking.isDropIn;

    const decision = resolveCancellation({
      startTime: scheduledClass.startTime,
      now: new Date(),
      cancelledBy,
      usesPackageSession,
      isDropIn: !!booking.isDropIn,
    });
    if (!decision.allowed)
      throw new ForbiddenError(decision.code, decision.message);

    const pkgs = await Package.find({ opensClasses: scheduledClass.cid });
    const pkgIds = pkgs.map((p) => p._id.toString());

    // get monthString to check restrictions record
    const month = scheduledClass.startTime.getMonth() + 1;
    const year = scheduledClass.startTime.getFullYear();
    const monthString = month.toString() + year.toString();
    const className = (scheduledClass.cid as any).title as string | undefined;
    const source =
      cancelledBy === "staff" ? "FRONTDESK_CANCELLATION" : "MEMBER_CANCELLATION";
    const points = (scheduledClass.cid as any)?.points ?? 1;

    await runInTransaction(async (session: ClientSession) => {
      await Member.removeBooking(
        uid,
        scid,
        pkgIds,
        decision.returnSession,
        session,
        scheduledClass.cid._id.toString(),
        monthString,
        source,
        className,
        points,
        scheduledClass.startTime,
      );
      if (decision.lateCancellation) {
        await BookingsService.recordLateCancellation(
          member,
          pkgIds,
          scheduledClass.startTime,
          className,
          session,
        );
      }
      await ScheduledClass.removeBookedMember(scid, uid, session);
    });

    // Trigger waitlist processing after transaction succeeds
    await WaitlistService.processWaitlist(scid);

    return {
      lateCancellation: decision.lateCancellation,
      sessionReturned: decision.returnSession,
    };
  }

  /**
   * Adds a 0-amount history note to the package the booking was charged to,
   * so staff can see why the session was not returned. The package is found
   * via the BOOKING deduction record written by Member.saveBooking.
   */
  private static async recordLateCancellation(
    member: IMember,
    pkgIds: string[],
    startTime: Date,
    className: string | undefined,
    session: ClientSession,
  ): Promise<void> {
    // Most recent matching BOOKING deduction wins (handles cancel + rebook)
    let chargedPkg: IMember["packages"][number] | undefined;
    let latest = -Infinity;
    for (const p of member.packages) {
      if (!pkgIds.includes(p.pkgId.toString())) continue;
      for (const r of p.adjustmentHistory ?? []) {
        const matches =
          r.source === "BOOKING" &&
          r.type === "DEDUCT" &&
          r.attendanceDate != null &&
          new Date(r.attendanceDate).getTime() === startTime.getTime() &&
          (!className || r.className === className);
        const recordedAt = new Date(r.date).getTime();
        if (matches && recordedAt > latest) {
          latest = recordedAt;
          chargedPkg = p;
        }
      }
    }
    if (!chargedPkg) {
      logger.warn("Late cancellation: charged package not found for history note", {
        uid: member.uid,
        startTime,
        className,
      });
      return;
    }
    const reason = className
      ? `Late cancellation (within 3h): ${className} — session not returned`
      : "Late cancellation (within 3h) — session not returned";
    await Member.pushAdjustmentRecord(
      member.uid.toString(),
      chargedPkg.pkgId.toString(),
      chargedPkg.pkgStartDate,
      {
        date: new Date(),
        source: "MEMBER_CANCELLATION",
        type: "DEDUCT",
        amount: 0,
        reason,
        className,
        attendanceDate: startTime,
      },
      session,
    );
  }

  static async cancelDropIn(uid: string, scid: string): Promise<void> {
    if (!scid || !Types.ObjectId.isValid(scid))
      throw new NotFoundError(
        "CLASS_NOT_FOUND",
        SCAN_ERROR_MESSAGES.CLASS_NOT_FOUND,
      );
    const member = await Member.findOne({ uid });
    if (!member)
      throw new NotFoundError(
        "MEMBER_NOT_FOUND",
        SCAN_ERROR_MESSAGES.MEMBER_NOT_FOUND,
      );
    const scheduledClass = await ScheduledClass.findById(scid);
    if (!scheduledClass)
      throw new NotFoundError(
        "CLASS_NOT_FOUND",
        SCAN_ERROR_MESSAGES.CLASS_NOT_FOUND,
      );
    const cancellationDeadline = new Date(
      scheduledClass.startTime.getTime() - 3 * 60 * 60 * 1000,
    );
    if (new Date() > cancellationDeadline)
      throw new ForbiddenError(
        "PAST_CANCELLATION_DEADLINE",
        "Must cancel 3 hours before class start time",
      );
    const booking = member.bookings.find((b) => b.scid.toString() === scid);
    const paymentId = booking?.paymentId;
    if (!booking)
      throw new NotFoundError("CLASS_NOT_BOOKED", "Class not booked");
    if (!booking.isDropIn)
      throw new BadRequestError("NOT_A_DROPIN", "Not a dropin booking");
    if (!paymentId)
      throw new NotFoundError("PAYMENT_NOT_FOUND", "Payment not found");
    const classTitle = (scheduledClass as { className?: string }).className;
    const refundReason = classTitle
      ? `Drop-in cancellation: ${classTitle}`
      : "Drop-in cancellation";
    await runInTransaction(async (session: ClientSession) => {
      await PaymentsService.refundPayment(
        paymentId.toString(),
        session,
        refundReason
      );
      await Member.removeBooking(uid, scid, [], false, session);
      const waitingList = await ScheduledClass.removeBookedMember(
        scid,
        uid,
        session,
      );
    });

    // Trigger waitlist processing after transaction succeeds
    await WaitlistService.processWaitlist(scid);
  }

  /**
   * Runs a member's own QR scan, treating a repeat of a check-in that already
   * went through as a success instead of an error. Nothing is charged twice.
   */
  static async runMemberScan(
    uid: string,
    payload: ScanPayload,
    io: Server,
    record: () => Promise<void>,
  ): Promise<void> {
    if (!(await BookingsService.isRepeatScan(uid, payload))) {
      try {
        await record();
        return;
      } catch (err) {
        // Two copies of the same scan can pass the check above together.
        if (
          !isAlreadyRecordedError(err) ||
          !(await BookingsService.isRepeatScan(uid, payload))
        ) {
          throw err;
        }
      }
    }
    io.emit("SUCCESS-SCAN", { code: "REPEAT_SCAN", message: "Success" });
  }

  private static async isRepeatScan(
    uid: string,
    payload: ScanPayload,
  ): Promise<boolean> {
    const since = new Date(Date.now() - REPEAT_SCAN_WINDOW_MS);
    switch (payload.type) {
      case "scheduled_class":
        // A class is attended once, so any later scan of it is a repeat.
        return Boolean(
          await Member.exists({
            uid,
            "attendance.scid": new Types.ObjectId(payload.scheduledClassId),
          }),
        );
      case "pt":
      case "branch_pt":
        return DailyAttendance.hasSuccessfulRowSince(uid, "ptAttendance", since);
      case "legacy_open_gym":
        return DailyAttendance.hasSuccessfulRowSince(
          uid,
          "openGymAttendance",
          since,
        );
      case "branch_open_gym":
        return (
          isValidOpenGymLocationId(payload.locationId) &&
          DailyAttendance.hasSuccessfulRowSince(
            uid,
            "openGymAttendance",
            since,
            payload.locationId,
          )
        );
      default:
        return false;
    }
  }

  static async recordAttendance(uid: string, scid: string, io: Server) {
    if (!scid || !Types.ObjectId.isValid(scid))
      throw new NotFoundError(
        "CLASS_NOT_FOUND",
        SCAN_ERROR_MESSAGES.CLASS_NOT_FOUND,
      );
    const memberQuery: any = Member.findOne({ uid }).populate({
      path: "uid",
      select: "name",
    });
    if (typeof memberQuery?.select === "function") {
      memberQuery.select("uid");
    }
    if (typeof memberQuery?.lean === "function") {
      memberQuery.lean();
    }
    const [member, scheduledClass] = await Promise.all([
      memberQuery,
      ScheduledClass.findById(scid),
    ]);
    const memberName = member ? (member.uid as any).name : "Guest";
    if (!scheduledClass)
      throw new NotFoundError(
        "CLASS_NOT_FOUND",
        SCAN_ERROR_MESSAGES.CLASS_NOT_FOUND,
      );
    const attendanceDeadline = new Date(
      scheduledClass.startTime.getTime() + 30 * 60 * 1000,
    );
    if (new Date() > attendanceDeadline) {
      io.emit("FAILED-SCAN", {
        code: "PAST_ATTENDANCE_DEADLINE",
        message: SCAN_ERROR_MESSAGES.PAST_ATTENDANCE_DEADLINE,
        member: memberName,
      });
      await recordFailedClassScan(scid, uid);
      throw new ForbiddenError(
        "PAST_ATTENDANCE_DEADLINE",
        SCAN_ERROR_MESSAGES.PAST_ATTENDANCE_DEADLINE,
      );
    }
    // No Member record means a non-member who never paid a drop-in (paying one
    // creates the record and the booking). They have no booking for this class,
    // so the scan fails like any unbooked scan instead of passing as a guest.
    if (!member) {
      const user = await User.findById(uid)
        .select("name")
        .lean<{ name?: string } | null>();
      io.emit("FAILED-SCAN", {
        code: "CLASS_NOT_BOOKED",
        message: "Member is not booked",
        member: user?.name ?? memberName,
      });
      await recordFailedClassScan(scid, uid);
      throw new NotFoundError(
        "CLASS_NOT_BOOKED",
        SCAN_ERROR_MESSAGES.CLASS_NOT_BOOKED,
      );
    }
    const isBooked = await scheduledClass.checkBookedMember(
      uid,
      memberName,
      io,
    );
    if (!isBooked) {
      await recordFailedClassScan(scid, uid);
      throw new NotFoundError(
        "CLASS_NOT_BOOKED",
        SCAN_ERROR_MESSAGES.CLASS_NOT_BOOKED,
      );
    }
    await runInTransaction(async (session: ClientSession) => {
      await Member.recordAttendance(
        uid,
        scid,
        session,
        memberName,
        io,
      );
      await ScheduledClass.addMemberScan(scid, uid, true, session);
    });
    io.emit("SUCCESS-SCAN", {
      code: "CLASS_ATTENDED",
      message: "Success",
      member: memberName,
    });
  }

  static async manualRecordClassAttendance(
    uid: string,
    scid: string,
    io: Server,
  ) {
    if (!scid || !Types.ObjectId.isValid(scid))
      throw new NotFoundError(
        "CLASS_NOT_FOUND",
        SCAN_ERROR_MESSAGES.CLASS_NOT_FOUND,
      );
    const member = await Member.findOne({ uid }).populate({ path: "uid" });
    if (!member)
      throw new NotFoundError(
        "MEMBER_NOT_FOUND",
        SCAN_ERROR_MESSAGES.MEMBER_NOT_FOUND,
      );
    const scheduledClass = await ScheduledClass.findById(scid);
    if (!scheduledClass)
      throw new NotFoundError(
        "CLASS_NOT_FOUND",
        SCAN_ERROR_MESSAGES.CLASS_NOT_FOUND,
      );
    const isBooked = scheduledClass.bookedMembers.some(
      (b) => b.uid.toString() === uid,
    );
    if (!isBooked) {
      await BookingsService.addBooking(uid, scid, true);
    }

    await runInTransaction(async (session: ClientSession) => {
      await Member.recordAttendance(
        uid,
        scid,
        session,
        (member.uid as any).name,
        io,
      );
      await ScheduledClass.addMemberScan(scid, uid, true, session);
    });
    io.emit("SUCCESS-SCAN", {
      code: "CLASS_ATTENDED",
      message: "Success",
      member: (member.uid as any).name,
    });
  }

  static async manualRemoveClassAttendance(uid: string, scid: string) {
    if (!scid || !Types.ObjectId.isValid(scid))
      throw new NotFoundError("CLASS_NOT_FOUND", "Class not found");
    await runInTransaction(async (session: ClientSession) => {
      await Member.removeClassAttendance(uid, scid, session);
      await ScheduledClass.removeSuccessfulMemberScan(scid, uid, session);
    });
  }

  static async removeFailedClassScan(uid: string, scid: string) {
    await ScheduledClass.removeFailedMemberScan(scid, uid);
  }

  static async recordPtAttendance(
    uid: string,
    io: Server,
    locationId?: string,
  ) {
    const memberQuery: any = Member.findOne({ uid }).populate({
      path: "uid",
      select: "name",
    });
    if (typeof memberQuery?.select === "function") {
      memberQuery.select("uid packages.pkgId");
    }
    if (typeof memberQuery?.lean === "function") {
      memberQuery.lean();
    }
    const pkgQuery: any = Package.find({ category: "PERSONAL_TRAINING" });
    if (typeof pkgQuery?.select === "function") {
      pkgQuery.select("_id name coachId");
    }
    if (typeof pkgQuery?.lean === "function") {
      pkgQuery.lean();
    }

    const [member, pkgs] = await Promise.all([memberQuery, pkgQuery]);
    if (!member)
      throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found");

    const memberName = (member.uid as any).name ?? "";

    if (locationId) {
      await BookingsService.assertOpenGymBranchExists(
        locationId,
        memberName,
        io,
      );
    }

    const pkgIds = pkgs.map((p: any) => p._id.toString());
    if (!pkgIds.length) {
      throw new NotFoundError("PACKAGE_NOT_FOUND", "Pt Package not found");
    }
    const pkgById = new Map<string, any>(
      pkgs.map((p: any) => [p._id.toString(), p]),
    );
    const pkgName = "Personal Training";
    let fallbackCoachId: string | undefined;
    if (member.packages?.length) {
      for (let i = member.packages.length - 1; i >= 0; i--) {
        const mp = member.packages[i];
        const catalogPkg = mp?.pkgId ? pkgById.get(mp.pkgId.toString()) : undefined;
        if (catalogPkg?.coachId) {
          fallbackCoachId = catalogPkg.coachId.toString();
          break;
        }
      }
    }

    let pid: string | null = null;
    let pkg: any = null;
    let scanError: any = null;

    try {
      await runInTransaction(async (session: ClientSession) => {
        pid = await Member.recordPtAttendance(uid, pkgIds, session, io, pkgName);
        if (pid) {
          pkg = await Package.findById(pid);
          if (!pkg)
            throw new NotFoundError("PACKAGE_NOT_FOUND", "Package not found");
          await DailyAttendance.recordPtAttendance(
            uid,
            pkg.name,
            session,
            "SUCCESS",
            io,
            locationId,
            pkg.coachId ? pkg.coachId.toString() : undefined,
            undefined,
            pid,
          );
        }
      });
    } catch (err) {
      scanError = err;
    }

    // The member is already checked in: not a failed visit, so no FAILED row.
    if (isAlreadyRecordedError(scanError)) throw scanError;

    if (scanError) {
      let failureMethod = "No Active Package";
      if (scanError instanceof ForbiddenError) {
        if (scanError.code === "PACKAGE_FROZEN") failureMethod = "Package Frozen";
        else if (scanError.code === "PACKAGE_EXPIRED") failureMethod = "Package Expired";
      }
      await DailyAttendance.recordPtAttendance(
        uid,
        failureMethod,
        undefined,
        "FAILED",
        io,
        locationId,
        fallbackCoachId,
      );
      throw scanError;
    }

    if (!pid) {
      await DailyAttendance.recordPtAttendance(
        uid,
        "No Active Package",
        undefined,
        "FAILED",
        io,
        locationId,
        fallbackCoachId,
      );
      throw new ForbiddenError(
        "NO_ACTIVE_PACKAGE_FOUND",
        SCAN_ERROR_MESSAGES.NO_ACTIVE_PT_PACKAGE,
      );
    }

    io.emit("SUCCESS-SCAN", {
      code: "PT_CLASS_ATTENDED",
      message: "Success",
      member: memberName,
      coach: pkg.name,
      ...(locationId ? { locationId } : {}),
    });
  }

  static async recordLegacyOpenGymAttendance(uid: string, io: Server) {
    const locationId = await resolveLegacyOpenGymLocationId();
    if (!locationId) {
      const member = await Member.findOne({ uid }).populate({ path: "uid" });
      const memberName = member ? (member.uid as any).name : "";
      io.emit("FAILED-SCAN", {
        code: "LEGACY_OPEN_GYM_UNAVAILABLE",
        message: SCAN_ERROR_MESSAGES.LEGACY_OPEN_GYM_UNAVAILABLE,
        member: memberName,
      });
      throw new BadRequestError(
        "LEGACY_OPEN_GYM_UNAVAILABLE",
        SCAN_ERROR_MESSAGES.LEGACY_OPEN_GYM_UNAVAILABLE,
      );
    }
    await BookingsService.recordOpenGymAttendance(uid, io, locationId, {
      legacyPayload: LEGACY_OPEN_GYM_PAYLOAD,
    });
  }

  private static async assertOpenGymBranchExists(
    locationId: string,
    memberName: string,
    io: Server,
  ): Promise<void> {
    if (!isValidOpenGymLocationId(locationId)) {
      io.emit("FAILED-SCAN", {
        code: "INVALID_LOCATION",
        message: SCAN_ERROR_MESSAGES.MALFORMED_LOCATION_ID,
        member: memberName,
      });
      throw new BadRequestError(
        "INVALID_LOCATION",
        SCAN_ERROR_MESSAGES.MALFORMED_LOCATION_ID,
        { locationId },
      );
    }

    const location = await Location.findById(locationId).select("_id");
    if (!location) {
      io.emit("FAILED-SCAN", {
        code: "INVALID_LOCATION",
        message: SCAN_ERROR_MESSAGES.INVALID_LOCATION,
        member: memberName,
      });
      throw new BadRequestError(
        "INVALID_LOCATION",
        SCAN_ERROR_MESSAGES.INVALID_LOCATION,
        { locationId },
      );
    }
  }

  private static async findOpenGymDropInBooking(
    uid: string,
    locationId: string,
  ): Promise<boolean> {
    const member = await Member.findOne({ uid });
    if (!member || !member.bookings?.length) {
      return false;
    }

    const dropInScids = member.bookings
      .filter(
        (booking) =>
          booking.isDropIn &&
          booking.scid &&
          Types.ObjectId.isValid(booking.scid.toString()),
      )
      .map((booking) => new Types.ObjectId(booking.scid.toString()));

    if (!dropInScids.length) {
      return false;
    }

    const scheduledClasses = await ScheduledClass.find({
      _id: { $in: dropInScids },
    })
      .populate({ path: "cid" })
      .populate({ path: "locationId" });

    return scheduledClasses.some((scheduledClass: any) => {
      const classDoc = scheduledClass.cid;
      if (!classDoc || classDoc.category !== "WORKSPACE") {
        return false;
      }
      const bookingLocationId =
        scheduledClass.locationId?._id?.toString() ??
        scheduledClass.locationId?.toString();
      return bookingLocationId === locationId;
    });
  }

  static async recordOpenGymAttendance(
    uid: string,
    io: Server,
    locationId?: string,
    // at: when the member actually came in (card taps settled later).
    options?: { legacyPayload?: string; at?: Date },
  ) {
    const memberQuery: any = Member.findOne({ uid }).populate({
      path: "uid",
      select: "name",
    });
    if (typeof memberQuery?.select === "function") {
      memberQuery.select("uid");
    }
    if (typeof memberQuery?.lean === "function") {
      memberQuery.lean();
    }
    const [member, pkgIds] = await Promise.all([
      memberQuery,
      Package.getSpaceWalkPackageIds(),
    ]);
    if (!member)
      throw new NotFoundError(
        "MEMBER_NOT_FOUND",
        SCAN_ERROR_MESSAGES.MEMBER_NOT_FOUND,
      );

    const memberName = (member.uid as any).name;

    if (locationId) {
      await BookingsService.assertOpenGymBranchExists(
        locationId,
        memberName,
        io,
      );
    }

    if (!pkgIds.length)
      throw new NotFoundError(
        "PACKAGE_NOT_FOUND",
        SCAN_ERROR_MESSAGES.PACKAGE_NOT_FOUND,
      );

    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);
    const endOfDay = new Date();
    endOfDay.setUTCHours(23, 59, 59, 999);

    if (
      await DailyAttendance.hasSuccessfulOpenGymToday(
        uid,
        locationId,
      )
    ) {
      // Check if today's attendance was recorded as a desk Drop In
      const elemMatch: Record<string, unknown> = {
        uid: new Types.ObjectId(uid),
        status: "SUCCESS",
      };
      if (locationId) {
        elemMatch.locationId = new Types.ObjectId(locationId);
      }

      const todayAttendance = await DailyAttendance.findOne(
        {
          date: { $gte: startOfDay, $lte: endOfDay },
          openGymAttendance: { $elemMatch: elemMatch },
        },
        { "openGymAttendance.$": 1 }
      );

      const matchedRow = todayAttendance?.openGymAttendance?.[0];
      if (matchedRow && matchedRow.method === "Drop In") {
        // Front desk recorded a paid drop-in today. Allow entrance via turnstile QR scan!
        io.emit("SUCCESS-SCAN", {
          code: "OPEN_GYM_DROP_IN",
          message: "Success",
          member: memberName,
        });
        return;
      }

      io.emit("FAILED-SCAN", {
        code: "ATTENDANCE_ALREADY_RECORDED",
        message: locationId
          ? SCAN_ERROR_MESSAGES.ATTENDANCE_ALREADY_RECORDED
          : SCAN_ERROR_MESSAGES.ATTENDANCE_ALREADY_RECORDED_GENERIC,
        member: memberName,
      });
      throw new ConflictError(
        "ATTENDANCE_ALREADY_RECORDED",
        locationId
          ? SCAN_ERROR_MESSAGES.ATTENDANCE_ALREADY_RECORDED
          : SCAN_ERROR_MESSAGES.ATTENDANCE_ALREADY_RECORDED_GENERIC,
      );
    }

    const hasDropInBooking = locationId
      ? await BookingsService.findOpenGymDropInBooking(uid, locationId)
      : false;

    const hasDropInPaymentToday = locationId
      ? await Payment.exists({
          uid: new Types.ObjectId(uid),
          purpose: "DROPIN",
          locationId: new Types.ObjectId(locationId),
          paymentTime: { $gte: startOfDay, $lte: endOfDay },
          isRefunded: false,
        })
      : false;

    const hasDropIn = Boolean(hasDropInBooking || hasDropInPaymentToday);

    let pid: "NO_ACCESS_AT_LOCATION" | string | null = null;
    let pkg: any = null;
    let scanError: any = null;

    try {
      await runInTransaction(async (session: ClientSession) => {
        if (hasDropIn) {
          await DailyAttendance.recordOpenGymAttendance(
            uid,
            "Drop In",
            session,
            "SUCCESS",
            io,
            locationId,
            options?.at,
          );
          io.emit("SUCCESS-SCAN", {
            code: "OPEN_GYM_CLASS_ATTENDED",
            message: "Success",
            member: memberName,
          });
          return;
        }

        pid = await Member.recordSpaceWalkAttendance(
          uid,
          pkgIds,
          session,
          io,
          locationId,
        );

        if (pid && pid !== "NO_ACCESS_AT_LOCATION") {
          pkg = await Package.findById(pid);
          if (!pkg)
            throw new NotFoundError("PACKAGE_NOT_FOUND", "Package not found");
          await DailyAttendance.recordOpenGymAttendance(
            uid,
            pkg.name,
            session,
            "SUCCESS",
            io,
            locationId,
            options?.at,
            pid,
          );
        }
      });
    } catch (err) {
      scanError = err;
    }

    if (hasDropIn) {
      if (scanError) throw scanError;
      return;
    }

    if (isAlreadyRecordedError(scanError)) throw scanError;

    if (scanError) {
      await DailyAttendance.recordOpenGymAttendance(
        uid,
        "No Active Package",
        undefined,
        "FAILED",
        io,
        locationId,
      );
      throw scanError;
    }

    if (pid === "NO_ACCESS_AT_LOCATION") {
      await DailyAttendance.recordOpenGymAttendance(
        uid,
        "No Access At Location",
        undefined,
        "FAILED",
        io,
        locationId,
      );
      throw new ForbiddenError(
        "NO_ACCESS_AT_LOCATION",
        SCAN_ERROR_MESSAGES.NO_ACCESS_AT_LOCATION,
        { locationId },
      );
    }

    if (!pid) {
      await DailyAttendance.recordOpenGymAttendance(
        uid,
        "No Active Package",
        undefined,
        "FAILED",
        io,
        locationId,
      );
      throw new ForbiddenError(
        "NO_ACTIVE_PACKAGE_FOUND",
        SCAN_ERROR_MESSAGES.NO_ACTIVE_PACKAGE,
      );
    }

    io.emit("SUCCESS-SCAN", {
      code: "OPEN_GYM_CLASS_ATTENDED",
      message: "Success",
      member: memberName,
      ...(options?.legacyPayload
        ? { legacyOpenGymPayload: options.legacyPayload }
        : {}),
      ...(locationId ? { locationId } : {}),
    });
  }

  static async bookAdminDropIn(
    uid: string,
    scid: string,
    paymentMethod: string,
    locationId?: string,
    amount?: number,
    paymentDate?: string,
    note?: string,
  ) {
    const member = await Member.findOne({ uid });
    if (!member)
      throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found");
    const scheduledClass: any = await ScheduledClass.findById(scid).populate({
      path: "cid",
    });
    if (!scheduledClass)
      throw new NotFoundError("CLASS_NOT_FOUND", "Class not found");

    // Admins/FD can book drop-ins even after the session has ended and bypass capacity/drop-in restrictions
    let price = amount !== undefined ? amount : scheduledClass.cid.price;
    const scId = new Types.ObjectId(scid);
    const resolvedLocationId =
      locationId ??
      (await resolveSessionPaymentLocationId(scheduledClass as any));
    await runInTransaction(async (session: ClientSession) => {
      const payment = await PaymentsService.savePayment(
        uid,
        price,
        paymentMethod,
        "DROPIN",
        session,
        undefined,
        undefined,
        scId,
        undefined,
        paymentDate,
        note,
        undefined,
        undefined,
        resolvedLocationId
      );
      const paymentIdStr = (payment._id as Types.ObjectId).toString();
      
      await Member.saveDropIn(
        uid,
        scid,
        paymentIdStr,
        session,
      );
      await ScheduledClass.bookMember(scid, uid, "Drop In", session, true);
    });
  }

  static async resolveOpenGymDropInPrice(locationId: string): Promise<number> {
    const workspaceClass = await Class.findOne({
      category: "WORKSPACE",
      ...locationIdsArrayQuery(locationId),
    });
    if (!workspaceClass) {
      throw new NotFoundError(
        "OPEN_GYM_PRICE_NOT_CONFIGURED",
        "No open gym drop-in price configured for this branch",
      );
    }
    return workspaceClass.price;
  }

  static async setOpenGymDropInPrice(
    locationId: string,
    price: number,
  ): Promise<{ locationId: string; branchName: string; price: number }> {
    if (price < 0) {
      throw new BadRequestError("INVALID_PRICE", "Price must be zero or greater");
    }
    const location = await Location.findById(locationId);
    if (!location) {
      throw new NotFoundError("LOCATION_NOT_FOUND", "Location not found", {
        locationId,
      });
    }

    let workspaceClass = await Class.findOne({
      category: "WORKSPACE",
      ...locationIdsArrayQuery(locationId),
    });

    if (workspaceClass) {
      workspaceClass.price = price;
      await workspaceClass.save();
    } else {
      workspaceClass = await Class.create({
        title: `Open Gym Drop-In — ${location.branchName}`,
        category: "WORKSPACE",
        price,
        locations: [new Types.ObjectId(locationId)],
        allowDropIn: true,
      });
    }

    return {
      locationId,
      branchName: location.branchName,
      price: workspaceClass.price,
    };
  }

  static async listOpenGymDropInPrices(): Promise<
    Array<{
      locationId: string;
      branchName: string;
      location: string;
      price: number | null;
    }>
  > {
    const [locations, workspaceClasses] = await Promise.all([
      Location.find({}),
      Class.find({ category: "WORKSPACE" }),
    ]);

    return locations.map((loc) => {
      const locId = (loc._id as Types.ObjectId).toString();
      const workspaceClass = workspaceClasses.find((cls) =>
        cls.locations.some((branchId) => branchId.toString() === locId),
      );
      return {
        locationId: locId,
        branchName: loc.branchName,
        location: loc.location,
        price: workspaceClass?.price ?? null,
      };
    });
  }

  static async recordAdminOpenGymMemberDropIn(
    uid: string,
    paymentMethod: string,
    io: Server,
    locationId: string,
    amount?: number,
    paymentDate?: string,
    note?: string,
  ) {
    const member = await Member.findOne({ uid }).populate({ path: "uid" });
    if (!member)
      throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found");

    if (await DailyAttendance.hasSuccessfulOpenGymToday(uid, locationId)) {
      throw new ConflictError(
        "ATTENDANCE_ALREADY_RECORDED",
        "Open gym attendance already recorded today at this branch",
      );
    }

    const price = amount ?? (await this.resolveOpenGymDropInPrice(locationId));
    const parsedPaymentDate = paymentDate
      ? new Date(paymentDate).toISOString()
      : undefined;

    await runInTransaction(async (session: ClientSession) => {
      await PaymentsService.savePayment(
        uid,
        price,
        paymentMethod,
        "DROPIN",
        session,
        undefined,
        undefined,
        undefined,
        undefined,
        parsedPaymentDate,
        note ? `Open gym drop-in; ${note}` : "Open gym drop-in",
        undefined,
        undefined,
        locationId,
      );
      await DailyAttendance.recordOpenGymAttendance(
        uid,
        "Drop In",
        session,
        "SUCCESS",
        io,
        locationId,
        parsedPaymentDate ? new Date(parsedPaymentDate) : undefined,
      );
      io.emit("SUCCESS-SCAN", {
        code: "OPEN_GYM_DROP_IN",
        message: "Success",
        member: (member.uid as any).name,
      });
    });
  }

  static async recordAdminOpenGymGuestDropIn(
    name: string,
    phoneNumber: string,
    paymentMethod: string,
    io: Server,
    locationId: string,
    amount?: number,
    paymentDate?: string,
    note?: string,
  ) {
    const existingUser = await User.findOne({ phoneNumber });
    if (existingUser) {
      throw new ConflictError(
        "MEMBER_ALREADY_EXISTS",
        (existingUser._id as Types.ObjectId).toString(),
      );
    }

    if (await DailyAttendance.hasSuccessfulOpenGymGuestToday(phoneNumber, locationId)) {
      throw new ConflictError(
        "ATTENDANCE_ALREADY_RECORDED",
        "Open gym attendance already recorded today for this guest at this branch",
      );
    }

    const price = amount ?? (await this.resolveOpenGymDropInPrice(locationId));
    const parsedPaymentDate = paymentDate
      ? new Date(paymentDate).toISOString()
      : undefined;

    await runInTransaction(async (session: ClientSession) => {
      await PaymentsService.savePayment(
        undefined,
        price,
        paymentMethod,
        "DROPIN",
        session,
        undefined,
        undefined,
        undefined,
        undefined,
        parsedPaymentDate,
        note ? `Open gym guest drop-in; ${note}` : "Open gym guest drop-in",
        name,
        phoneNumber,
        locationId,
      );
      await DailyAttendance.recordOpenGymGuestAttendance(
        name,
        phoneNumber,
        "Drop In",
        session,
        "SUCCESS",
        io,
        locationId,
        parsedPaymentDate ? new Date(parsedPaymentDate) : undefined,
      );
      io.emit("SUCCESS-SCAN", {
        code: "OPEN_GYM_DROP_IN",
        message: "Success",
        member: name,
      });
    });
  }

  static async resolvePtDropInPrice(
    locationId?: string,
    coachId?: string,
  ): Promise<number> {
    if (coachId) {
      const coach = await Coach.findById(coachId);
      if (
        coach &&
        coach.ptDropInPrice !== undefined &&
        coach.ptDropInPrice !== null &&
        !Number.isNaN(Number(coach.ptDropInPrice)) &&
        Number(coach.ptDropInPrice) >= 0
      ) {
        return Number(coach.ptDropInPrice);
      }
    }
    if (!locationId) return DEFAULT_PT_DROP_IN_PRICE;
    const ptClass = await Class.findOne({
      category: "PERSONAL_TRAINING",
      ...locationIdsArrayQuery(locationId),
    });
    if (!ptClass || typeof ptClass.price !== "number") {
      return DEFAULT_PT_DROP_IN_PRICE;
    }
    return ptClass.price;
  }

  static async setPtDropInPrice(
    locationId: string,
    price: number,
  ): Promise<{ locationId: string; branchName: string; price: number }> {
    if (price < 0) {
      throw new BadRequestError("INVALID_PRICE", "Price must be zero or greater");
    }
    const location = await Location.findById(locationId);
    if (!location) {
      throw new NotFoundError("LOCATION_NOT_FOUND", "Location not found", {
        locationId,
      });
    }

    let ptClass = await Class.findOne({
      category: "PERSONAL_TRAINING",
      ...locationIdsArrayQuery(locationId),
    });

    if (ptClass) {
      ptClass.price = price;
      await ptClass.save();
    } else {
      ptClass = await Class.create({
        title: `Personal Training Drop-In — ${location.branchName}`,
        category: "PERSONAL_TRAINING",
        price,
        locations: [new Types.ObjectId(locationId)],
        allowDropIn: true,
      });
    }

    return {
      locationId,
      branchName: location.branchName,
      price: ptClass.price,
    };
  }

  static async listPtDropInPrices(): Promise<
    Array<{
      locationId: string;
      branchName: string;
      location: string;
      price: number | null;
    }>
  > {
    const [locations, ptClasses] = await Promise.all([
      Location.find({}),
      Class.find({ category: "PERSONAL_TRAINING" }),
    ]);

    return locations.map((loc) => {
      const locId = (loc._id as Types.ObjectId).toString();
      const ptClass = ptClasses.find((cls) =>
        cls.locations.some((branchId) => branchId.toString() === locId),
      );
      return {
        locationId: locId,
        branchName: loc.branchName,
        location: loc.location,
        price: ptClass?.price ?? DEFAULT_PT_DROP_IN_PRICE,
      };
    });
  }

  static async listPtCoachDropInPrices(): Promise<
    Array<{
      coachId: string;
      coachName: string;
      price: number | null;
    }>
  > {
    const coaches = await Coach.find({}).sort({ coachName: 1 });
    return coaches.map((c) => ({
      coachId: (c._id as Types.ObjectId).toString(),
      coachName: c.coachName,
      price: c.ptDropInPrice ?? null,
    }));
  }

  static async setPtCoachDropInPrice(
    coachId: string,
    price: number | null,
  ): Promise<{ coachId: string; coachName: string; price: number | null }> {
    if (
      price !== null &&
      (typeof price !== "number" || price < 0 || Number.isNaN(price))
    ) {
      throw new BadRequestError(
        "INVALID_PRICE",
        "Price must be zero or greater, or null to clear",
      );
    }
    const coach = await Coach.findById(coachId);
    if (!coach) {
      throw new NotFoundError("COACH_NOT_FOUND", "Coach not found", { coachId });
    }
    coach.ptDropInPrice = price;
    await coach.save();

    return {
      coachId: (coach._id as Types.ObjectId).toString(),
      coachName: coach.coachName,
      price: coach.ptDropInPrice ?? null,
    };
  }

  static async recordAdminPtMemberDropIn(
    uid: string,
    paymentMethod: string,
    io: Server,
    locationId: string,
    coachId?: string,
    amount?: number,
    paymentDate?: string,
    note?: string,
  ) {
    const member = await Member.findOne({ uid }).populate({ path: "uid" });
    if (!member)
      throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found");

    if (!coachId) {
      throw new BadRequestError(
        "COACH_REQUIRED",
        "Trainer is required for Personal Training drop-in",
      );
    }
    const coachDoc = await Coach.findById(coachId);
    if (!coachDoc) {
      throw new NotFoundError("COACH_NOT_FOUND", "Selected coach not found");
    }

    const price = amount !== undefined ? amount : (await this.resolvePtDropInPrice(locationId, coachId));
    const parsedPaymentDate = paymentDate
      ? new Date(paymentDate).toISOString()
      : undefined;

    const coachName = coachDoc ? coachDoc.coachName : undefined;
    const defaultNote = coachName
      ? `PT dropin with ${coachName}`
      : "PT dropin";
    const paymentNote = note ? `${defaultNote}; ${note}` : defaultNote;
    const method = coachName ? `PT dropin with ${coachName}` : "PT dropin";

    const isWillPay = paymentMethod === "WILL_PAY";
    const isFoc = paymentMethod === "FOC";
    const status: "SUCCESS" | "FAILED" | "WILL_PAY" | "FOC" = isWillPay
      ? "WILL_PAY"
      : isFoc
      ? "FOC"
      : "SUCCESS";

    await runInTransaction(async (session: ClientSession) => {
      if (!isWillPay && !isFoc) {
        await PaymentsService.savePayment(
          uid,
          price,
          paymentMethod,
          "DROPIN",
          session,
          undefined,
          undefined,
          undefined,
          undefined,
          parsedPaymentDate,
          paymentNote,
          undefined,
          undefined,
          locationId,
          coachId,
          coachName,
        );
      }
      const attRes = (await DailyAttendance.recordPtAttendance(
        uid,
        isFoc ? "FOC" : method,
        session,
        status,
        io,
        locationId,
        coachId,
        parsedPaymentDate ? new Date(parsedPaymentDate) : undefined,
      )) || { dayId: "", rowId: "" };
      const { dayId, rowId } = attRes;
      if (isWillPay) {
        const cleanPhone = normalizePhoneNumber((member.uid as any)?.phoneNumber || "");
        await OwedPtSession.create(
          [
            {
              phoneNumber: cleanPhone,
              uid: new Types.ObjectId(uid),
              clientName: (member.uid as any)?.name || "Member",
              coachId: new Types.ObjectId(coachId),
              coachName,
              locationId: locationId ? new Types.ObjectId(locationId) : undefined,
              dailyAttendanceId: new Types.ObjectId(dayId),
              attendanceRowId: new Types.ObjectId(rowId),
              attendanceDate: parsedPaymentDate ? new Date(parsedPaymentDate) : new Date(),
              amount: price,
              status: "PENDING",
              note: paymentNote,
            },
          ],
          { session }
        );
      }
      io.emit("SUCCESS-SCAN", {
        code: "PT_DROP_IN",
        message: isWillPay ? "Will Pay Recorded" : isFoc ? "FOC Recorded" : "Success",
        member: (member.uid as any).name,
        method: isFoc ? "FOC" : method,
        ...(isWillPay ? { status: "WILL_PAY" } : isFoc ? { status: "FOC" } : {}),
        ...(coachName ? { coach: coachName } : {}),
        ...(locationId ? { locationId } : {}),
      });
    });
  }

  static async recordAdminPtGuestDropIn(
    name: string,
    phoneNumber: string,
    paymentMethod: string,
    io: Server,
    locationId: string,
    coachId?: string,
    amount?: number,
    paymentDate?: string,
    note?: string,
  ) {
    const existingUser = await User.findOne({ phoneNumber });
    if (existingUser) {
      throw new ConflictError(
        "MEMBER_ALREADY_EXISTS",
        (existingUser._id as Types.ObjectId).toString(),
      );
    }

    if (!coachId) {
      throw new BadRequestError(
        "COACH_REQUIRED",
        "Trainer is required for Personal Training drop-in",
      );
    }
    const coachDoc = await Coach.findById(coachId);
    if (!coachDoc) {
      throw new NotFoundError("COACH_NOT_FOUND", "Selected coach not found");
    }

    const price = amount !== undefined ? amount : (await this.resolvePtDropInPrice(locationId, coachId));
    const parsedPaymentDate = paymentDate
      ? new Date(paymentDate).toISOString()
      : undefined;

    const coachName = coachDoc ? coachDoc.coachName : undefined;
    const defaultNote = coachName
      ? `PT dropin with ${coachName}`
      : "PT dropin";
    const paymentNote = note ? `${defaultNote}; ${note}` : defaultNote;
    const method = coachName ? `PT dropin with ${coachName}` : "PT dropin";
    const isWillPay = paymentMethod === "WILL_PAY";
    const isFoc = paymentMethod === "FOC";
    const status: "SUCCESS" | "FAILED" | "WILL_PAY" | "FOC" = isWillPay
      ? "WILL_PAY"
      : isFoc
      ? "FOC"
      : "SUCCESS";
    const cleanPhone = normalizePhoneNumber(phoneNumber);

    await runInTransaction(async (session: ClientSession) => {
      if (!isWillPay && !isFoc) {
        await PaymentsService.savePayment(
          undefined,
          price,
          paymentMethod,
          "DROPIN",
          session,
          undefined,
          undefined,
          undefined,
          undefined,
          parsedPaymentDate,
          paymentNote,
          name,
          phoneNumber,
          locationId,
          coachId,
          coachName,
        );
      }
      const attRes = (await DailyAttendance.recordPtGuestAttendance(
        name,
        phoneNumber,
        isFoc ? "FOC" : method,
        session,
        status,
        io,
        locationId,
        coachId,
        parsedPaymentDate ? new Date(parsedPaymentDate) : undefined,
      )) || { dayId: "", rowId: "" };
      const { dayId, rowId } = attRes;
      if (isWillPay) {
        await OwedPtSession.create(
          [
            {
              phoneNumber: cleanPhone,
              clientName: name,
              coachId: new Types.ObjectId(coachId),
              coachName,
              locationId: locationId ? new Types.ObjectId(locationId) : undefined,
              dailyAttendanceId: new Types.ObjectId(dayId),
              attendanceRowId: new Types.ObjectId(rowId),
              attendanceDate: parsedPaymentDate ? new Date(parsedPaymentDate) : new Date(),
              amount: price,
              status: "PENDING",
              note: paymentNote,
            },
          ],
          { session }
        );
      }
      io.emit("SUCCESS-SCAN", {
        code: "PT_DROP_IN",
        message: isWillPay ? "Will Pay Recorded" : isFoc ? "FOC Recorded" : "Success",
        member: name,
        method: isFoc ? "FOC" : method,
        ...(isWillPay ? { status: "WILL_PAY" } : isFoc ? { status: "FOC" } : {}),
        ...(coachName ? { coach: coachName } : {}),
        ...(locationId ? { locationId } : {}),
      });
    });
  }

  /**
   * Finish drop-in booking when payment is already saved (idempotent retry).
   * Does not create a new Payment or call Geidea.
   */
  private static async completeDropInFromExistingPayment(
    uid: string,
    scid: string,
    payment: { _id: Types.ObjectId | string | unknown },
    scheduledClass: { _id: Types.ObjectId },
    userHasReservation: any,
  ) {
    const member = await Member.findOne({ uid });
    const alreadyBooked = member?.bookings?.some(
      (b) => b.scid.toString() === scid,
    );
    const alreadyOnClass = (scheduledClass as any).bookedMembers?.some(
      (m: any) => m.uid?.toString() === uid,
    );

    if (alreadyBooked && alreadyOnClass) {
      return;
    }

    await runInTransaction(async (session: ClientSession) => {
      if (!alreadyBooked) {
        await Member.saveDropIn(
          uid,
          scid,
          String(payment._id),
          session,
        );
      }
      if (!alreadyOnClass) {
        await ScheduledClass.bookMember(scid, uid, "Drop In", session);
      }
      if (userHasReservation) {
        userHasReservation.status = "COMPLETED";
        await userHasReservation.save({ session });
        await WaitlistEntry.updateOne(
          {
            sessionId: scheduledClass._id,
            userId: new Types.ObjectId(uid),
            status: "NOTIFIED",
          },
          { status: "BOOKED" },
          { session },
        );
      }
    });
  }

  static async bookDropIn(
    uid: string,
    scid: string,
    merchantReferenceId: string,
    promoCode?: string,
  ) {
    if (!scid || !Types.ObjectId.isValid(scid))
      throw new NotFoundError("CLASS_NOT_FOUND", "Class not found");
    const scheduledClass: any = await ScheduledClass.findById(scid).populate({
      path: "cid",
    });
    if (!scheduledClass)
      throw new NotFoundError("CLASS_NOT_FOUND", "Class not found");

    let member = await Member.findOne({ uid });
    if (!member) {
      await ensureMemberForPendingPurchase(uid);
      member = await Member.findOne({ uid });
    }
    if (!member)
      throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found");
    if ((scheduledClass.cid as any).category === "WORKSPACE")
      throw new ConflictError(
        "DROP_IN_ADMIN_ONLY",
        "Open gym drop-ins can only be booked by staff",
      );
    if ((scheduledClass.cid as any).allowDropIn === false)
      throw new ConflictError("DROP_IN_DISABLED", "Drop-ins are not allowed for this class");

    // Members may book drop-ins until halfway through the session
    assertMemberBookingWindow(scheduledClass);
    let price = scheduledClass.cid.price;
    if (promoCode) {
      const discountedPrice = await PromoCode.getDiscountedPrice(
        promoCode,
        scheduledClass.cid.price,
        "CLASS",
      );
      if (discountedPrice === null)
        throw new NotFoundError("PROMO_CODE_NOT_FOUND", "Promo code not found");
      price = discountedPrice;
    }

    // Enforce Waitlist Reservations
    let userHasReservation = null;
    {
      const activeReservationsCount = await Reservation.countDocuments({
        sessionId: scheduledClass._id,
        status: "ACTIVE"
      });
      userHasReservation = await Reservation.findOne({
        sessionId: scheduledClass._id,
        userId: new Types.ObjectId(uid),
        status: "ACTIVE"
      });
      
      const publicSlots = scheduledClass.availableSlots - activeReservationsCount;
      if (publicSlots <= 0 && !userHasReservation) {
        const expiredReservation = await Reservation.findOne({
          sessionId: scheduledClass._id,
          userId: new Types.ObjectId(uid),
          status: "EXPIRED"
        });
        if (expiredReservation) {
          throw new ForbiddenError("RESERVATION_EXPIRED", "Your reservation window has expired. The spot has been passed to the next person.");
        }

        const waitingEntry = await WaitlistEntry.findOne({
          sessionId: scheduledClass._id,
          userId: new Types.ObjectId(uid),
          status: "WAITING"
        });
        if (waitingEntry) {
          throw new ForbiddenError("STILL_WAITING", "You are currently on the waitlist. We will notify you when it is your turn.");
        }

        throw new ForbiddenError("SPOT_RESERVED", "Available spots are currently reserved for waitlisted members. Please join the waitlist.");
      }
    }

    // Idempotent: already booked for this class → success no-op
    const alreadyBooked = member.bookings?.some(
      (b) => b.scid.toString() === scid,
    );
    if (alreadyBooked) {
      logger.info(
        `Drop-in idempotent no-op: uid=${uid} already booked scid=${scid}`,
      );
      return;
    }

    // Idempotent: payment already saved for this merchant ref → finish booking only
    const existingPayment =
      await PaymentsService.findPaymentByMerchantReference(
        merchantReferenceId,
        "DROPIN",
        30,
      );
    if (existingPayment) {
      logger.info(
        `Drop-in idempotent fulfill from existing payment ${existingPayment._id} mref=${merchantReferenceId}`,
      );
      await BookingsService.completeDropInFromExistingPayment(
        uid,
        scid,
        existingPayment,
        scheduledClass,
        userHasReservation,
      );
      return;
    }

    let orderId: string;
    try {
      orderId = await PaymentsService.checkPayment(
        merchantReferenceId,
        price,
      );
    } catch (err) {
      if (err instanceof ConflictError && err.code === "PAYMENT_ALREADY_RECORDED") {
        const recorded = await PaymentsService.findPaymentByMerchantReference(
          merchantReferenceId,
          "DROPIN",
          30,
        );
        if (recorded) {
          await BookingsService.completeDropInFromExistingPayment(
            uid,
            scid,
            recorded,
            scheduledClass,
            userHasReservation,
          );
          return;
        }
      }
      throw err;
    }

    const scId = new Types.ObjectId(scid);
    const resolvedLocationId =
      await resolveSessionPaymentLocationId(scheduledClass as any);
    await runInTransaction(async (session: ClientSession) => {
      // Re-check inside txn in case a concurrent confirm already saved payment
      const recentCutoff = new Date(Date.now() - 30 * 60 * 1000);
      const racePayment = await Payment.findOne({
        merchantReferenceId,
        purpose: "DROPIN",
        isRefunded: { $ne: true },
        paymentTime: { $gte: recentCutoff },
      }).session(session);
      if (racePayment) {
        await Member.saveDropIn(
          uid,
          scid,
          (racePayment._id as Types.ObjectId).toString(),
          session,
        );
        await ScheduledClass.bookMember(scid, uid, "Drop In", session);
        return;
      }

      const payment = await PaymentsService.savePayment(
        uid,
        price,
        "APP",
        "DROPIN",
        session,
        orderId,
        merchantReferenceId,
        scId,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        resolvedLocationId
      );
      await Member.saveDropIn(
        uid,
        scid,
        (payment._id as Types.ObjectId).toString(),
        session,
      );
      await ScheduledClass.bookMember(scid, uid, "Drop In", session);
      await sendPaymentToRentalSystem(payment);

      // If user had a reservation, mark it COMPLETED
      if (userHasReservation) {
        userHasReservation.status = "COMPLETED";
        await userHasReservation.save({ session });
        await WaitlistEntry.updateOne(
          { sessionId: scheduledClass._id, userId: new Types.ObjectId(uid), status: "NOTIFIED" },
          { status: "BOOKED" },
          { session }
        );
      }
    });
  }

  // Non user services
  static async getNonUserBookings(
    startTime?: Date,
    endTime?: Date,
    scid?: string,
    locationId?: string,
  ): Promise<INonUserBooking[]> {
    const hasDateFilter = !!(startTime || endTime);
    const hasLocationFilter = !!locationId;

    if (hasDateFilter || hasLocationFilter) {
      const classQuery: any = {};
      if (startTime && endTime) {
        classQuery.startTime = { $gte: startTime, $lte: endTime };
      } else if (startTime) {
        const start = startOfDateCairo(startTime);
        const end = endOfDateCairo(startTime);
        classQuery.startTime = { $gte: start, $lte: end };
      } else if (endTime) {
        classQuery.startTime = { $lte: endTime };
      }

      if (locationId) {
        Object.assign(classQuery, locationIdScalarQuery(locationId));
      }

      if (scid && Types.ObjectId.isValid(scid)) {
        classQuery._id = new Types.ObjectId(scid);
      }

      const scheduledClasses = await ScheduledClass.find(classQuery).select("_id").lean();
      const validScidObjectIds = scheduledClasses.map((sc) => sc._id);
      if (validScidObjectIds.length === 0) return [];

      return NonUserBooking.find({ scid: { $in: validScidObjectIds } }).lean();
    }

    const query: any = {};
    if (scid) {
      query.scid = Types.ObjectId.isValid(scid) ? new Types.ObjectId(scid) : scid;
    }
    return NonUserBooking.find(query).lean();
  }

  static async addNonUserBooking(
    name: string,
    phoneNumber: string,
    scid: string,
    session?: ClientSession,
    allowOverbooking: boolean = true,
  ): Promise<INonUserBooking> {
    if (!scid || !Types.ObjectId.isValid(scid))
      throw new NotFoundError("CLASS_NOT_FOUND", "Class not found");
    let booking;
    const scheduledClass = await ScheduledClass.findById(scid).populate<{ cid: { allowDropIn: boolean } }>("cid");
    if (!scheduledClass)
      throw new NotFoundError("CLASS_NOT_FOUND", "Class not found");
    if (!allowOverbooking && scheduledClass.cid?.allowDropIn === false)
      throw new ConflictError("DROP_IN_DISABLED", "Drop-ins are not allowed for this class");
    const run = async (s: ClientSession) => {
      booking = await NonUserBooking.addBooking(scid, name, phoneNumber, s);
      logger.info("Booking saved in booking service function: ", booking);
      await ScheduledClass.bookNonUser(scid, s, allowOverbooking);
      if (!booking)
        throw new NotFoundError("BOOKING_NOT_FOUND", "Booking not found");
      return booking;
    };
    if (session) {
      const result = await run(session);
      logger.info("Booking result: ", result);
      return result;
    }
    const result = await runInTransaction(run);
    logger.info("Booking result: ", result);
    return result;
  }

  static async adminPromoteFromWaitlist(uid: string, scid: string) {
    if (!scid || !Types.ObjectId.isValid(scid))
      throw new NotFoundError("CLASS_NOT_FOUND", "Class not found");
    const scheduledClass = await ScheduledClass.findById(scid);
    if (!scheduledClass)
      throw new NotFoundError("CLASS_NOT_FOUND", "Class not found");

    const onEmbedded =
      Array.isArray(scheduledClass.waitlistedMembers) &&
      scheduledClass.waitlistedMembers.some(
        (m) => (m.uid?._id ? m.uid._id.toString() : m.uid?.toString()) === uid,
      );
    let waitlistEntry = null;
    try {
      waitlistEntry = await WaitlistEntry.findOne({
        sessionId: new Types.ObjectId(scid),
        userId: new Types.ObjectId(uid),
        status: { $in: ["WAITING", "NOTIFIED"] },
      });
    } catch {
      waitlistEntry = null;
    }

    if (!onEmbedded && !waitlistEntry) {
      throw new NotFoundError("NOT_ON_WAITLIST", "Member is not on the waitlist");
    }

    try {
      await BookingsService.addBooking(uid, scid, true, "admin");

      // Package was successfully used. Update or record scan entry with package name.
      const updatedClass = await ScheduledClass.findById(scid);
      const memberBooking = updatedClass?.bookedMembers?.find(
        (m: any) =>
          (m.uid?._id ? m.uid._id.toString() : m.uid?.toString()) === uid,
      );
      const usedPackageName = memberBooking?.method || "Package";
      let usedPkgId: Types.ObjectId | undefined;
      try {
        const pkgDoc = await Package.findOne({ name: usedPackageName });
        if (pkgDoc) usedPkgId = pkgDoc._id as Types.ObjectId;
      } catch {
        // ignore package lookup error
      }

      const updateResult = await ScheduledClass.updateOne(
        {
          _id: new Types.ObjectId(scid),
          "scans.uid": new Types.ObjectId(uid),
        },
        {
          $set: {
            "scans.$.method": usedPackageName,
            "scans.$.status": true,
            "scans.$.scanTime": new Date(),
            ...(usedPkgId ? { "scans.$.pkgId": usedPkgId } : {}),
          },
        },
      );

      if (updateResult.matchedCount === 0) {
        await ScheduledClass.updateOne(
          { _id: new Types.ObjectId(scid) },
          {
            $push: {
              scans: {
                uid: new Types.ObjectId(uid),
                scanTime: new Date(),
                method: usedPackageName,
                status: true,
                ...(usedPkgId ? { pkgId: usedPkgId } : {}),
              },
            },
          },
        );
      }
    } catch (bookingErr: any) {
      if (
        bookingErr?.code === "ALREADY_BOOKED" ||
        bookingErr?.code === "CLASS_ALREADY_BOOKED"
      ) {
        throw bookingErr;
      }

      // Member has no available package for this class.
      // Check if there is an existing payment entry for this member and class.
      const existingPayment = await Payment.findOne({
        uid: new Types.ObjectId(uid),
        scid: new Types.ObjectId(scid),
        isRefunded: false,
      });

      await runInTransaction(async (session: ClientSession) => {
        if (existingPayment) {
          await Member.saveDropIn(
            uid,
            scid,
            String(existingPayment._id),
            session,
          );
          await ScheduledClass.bookMember(
            scid,
            uid,
            "Drop In",
            session,
            true,
          );
        } else {
          await ScheduledClass.bookMember(
            scid,
            uid,
            "Walk In",
            session,
            true,
          );
          await Member.updateOne(
            {
              uid: new Types.ObjectId(uid),
              "bookings.scid": { $ne: new Types.ObjectId(scid) },
            },
            {
              $push: {
                bookings: {
                  scid: new Types.ObjectId(scid),
                  bookingTime: new Date(),
                  isDropIn: true,
                },
              },
            },
            { session },
          );
        }

        await Reservation.updateOne(
          {
            sessionId: new Types.ObjectId(scid),
            userId: new Types.ObjectId(uid),
            status: "ACTIVE",
          },
          { status: "COMPLETED" },
          { session },
        );

        const scanMethod = existingPayment ? "Drop In" : "Walk In";
        const scanStatus = existingPayment ? true : "WILL_PAY";

        const updateResult = await ScheduledClass.updateOne(
          {
            _id: new Types.ObjectId(scid),
            "scans.uid": new Types.ObjectId(uid),
          },
          {
            $set: {
              "scans.$.method": scanMethod,
              "scans.$.status": scanStatus,
              "scans.$.scanTime": new Date(),
            },
          },
          { session },
        );

        if (updateResult.matchedCount === 0) {
          await ScheduledClass.updateOne(
            { _id: new Types.ObjectId(scid) },
            {
              $push: {
                scans: {
                  uid: new Types.ObjectId(uid),
                  scanTime: new Date(),
                  method: scanMethod,
                  status: scanStatus,
                },
              },
            },
            { session },
          );
        }
      });
    }

    if (onEmbedded) {
      await ScheduledClass.removeMemberFromWaitlist(scid, uid);
    }
    if (waitlistEntry) {
      waitlistEntry.status = "BOOKED";
      await waitlistEntry.save();
    } else {
      await WaitlistEntry.updateOne(
        {
          sessionId: new Types.ObjectId(scid),
          userId: new Types.ObjectId(uid),
          status: { $in: ["WAITING", "NOTIFIED"] },
        },
        { status: "BOOKED" },
      );
    }
  }

  static async adminAddToWaitlist(uid: string, scid: string) {
    if (!scid || !Types.ObjectId.isValid(scid))
      throw new NotFoundError("CLASS_NOT_FOUND", "Scheduled class not found");
    const userDoc = await User.findById(uid);
    const memberDoc = await Member.findOne({
      $or: [
        { uid: new Types.ObjectId(uid) },
        ...(Types.ObjectId.isValid(uid) ? [{ _id: new Types.ObjectId(uid) }] : []),
      ],
    });
    if (!userDoc && !memberDoc)
      throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found");

    const resolvedUserId = userDoc
      ? String(userDoc._id)
      : String(memberDoc!.uid);

    const scheduledClass = await ScheduledClass.findById(scid);
    if (!scheduledClass)
      throw new NotFoundError("CLASS_NOT_FOUND", "Scheduled class not found");

    const alreadyBooked = scheduledClass.bookedMembers.some(
      (m) =>
        (m.uid?._id ? m.uid._id.toString() : m.uid?.toString()) ===
        resolvedUserId,
    );
    if (alreadyBooked)
      throw new ConflictError(
        "ALREADY_BOOKED",
        "Member is already booked into this session",
      );

    const onEmbedded = scheduledClass.waitlistedMembers.some(
      (m) =>
        (m.uid?._id ? m.uid._id.toString() : m.uid?.toString()) ===
        resolvedUserId,
    );
    const existingEntry = await WaitlistEntry.findOne({
      sessionId: new Types.ObjectId(scid),
      userId: new Types.ObjectId(resolvedUserId),
      status: { $in: ["WAITING", "NOTIFIED"] },
    });
    if (onEmbedded || existingEntry) {
      throw new ConflictError(
        "ALREADY_WAITLISTED",
        "Member is already on the waitlist",
      );
    }

    await ScheduledClass.addMemberToWaitlistOverride(scid, resolvedUserId);

    const count = await WaitlistEntry.countDocuments({
      sessionId: new Types.ObjectId(scid),
      status: { $in: ["WAITING", "NOTIFIED"] },
    });
    const entry = new WaitlistEntry({
      sessionId: new Types.ObjectId(scid),
      userId: new Types.ObjectId(resolvedUserId),
      position: count + 1,
      status: "WAITING",
      isManual: true,
    });
    await entry.save();
  }

  static async adminRemoveFromWaitlist(uid: string, scid: string) {
    if (!scid || !Types.ObjectId.isValid(scid))
      throw new NotFoundError("CLASS_NOT_FOUND", "Scheduled class not found");
    const scheduledClass = await ScheduledClass.findById(scid);
    if (!scheduledClass)
      throw new NotFoundError("CLASS_NOT_FOUND", "Scheduled class not found");

    const onEmbedded =
      Array.isArray(scheduledClass.waitlistedMembers) &&
      scheduledClass.waitlistedMembers.some(
        (m) => (m.uid?._id ? m.uid._id.toString() : m.uid?.toString()) === uid,
      );
    let waitlistEntry = null;
    try {
      waitlistEntry = await WaitlistEntry.findOne({
        sessionId: new Types.ObjectId(scid),
        userId: new Types.ObjectId(uid),
        status: { $in: ["WAITING", "NOTIFIED"] },
      });
    } catch {
      waitlistEntry = null;
    }

    if (!onEmbedded && !waitlistEntry) {
      throw new NotFoundError("NOT_ON_WAITLIST", "Member is not on the waitlist");
    }

    if (onEmbedded) {
      await ScheduledClass.removeMemberFromWaitlist(scid, uid);
    }
    if (waitlistEntry) {
      const wasNotified = waitlistEntry.status === "NOTIFIED";
      waitlistEntry.status = "CANCELLED";
      await waitlistEntry.save();

      if (wasNotified) {
        await Reservation.updateMany(
          {
            sessionId: new Types.ObjectId(scid),
            userId: new Types.ObjectId(uid),
            status: "ACTIVE",
          },
          { status: "CANCELLED" }
        );
        await WaitlistService.processWaitlist(scid);
      }
    }
  }

  static async getWaitlistedMembers(scid: string) {
    if (!scid || !Types.ObjectId.isValid(scid))
      throw new NotFoundError("CLASS_NOT_FOUND", "Scheduled class not found");
    const scheduledClass = await ScheduledClass.findById(scid).populate({
      path: "waitlistedMembers.uid",
      model: "User",
      select: "name phoneNumber phone",
    });
    if (!scheduledClass)
      throw new NotFoundError("CLASS_NOT_FOUND", "Scheduled class not found");

    let waitlistEntries: any[] = [];
    try {
      waitlistEntries = await WaitlistEntry.find({
        sessionId: new Types.ObjectId(scid),
        status: { $in: ["WAITING", "NOTIFIED"] },
      })
        .populate({ path: "userId", select: "name phoneNumber phone" })
        .sort({ position: 1, joinedAt: 1 })
        .lean();
    } catch {
      waitlistEntries = [];
    }

    const seenUids = new Set<string>();
    const intermediateList: any[] = [];

    if (Array.isArray(waitlistEntries)) {
      for (const entry of waitlistEntries) {
        const u = entry.userId as any;
        const uidStr = u?._id ? u._id.toString() : (entry.userId ? entry.userId.toString() : "");
        if (uidStr) seenUids.add(uidStr);
        intermediateList.push({
          _id: entry._id ? entry._id.toString() : uidStr,
          uid: uidStr,
          name: u?.name || "Unknown Member",
          phone: u?.phoneNumber || u?.phone || "",
          phoneNumber: u?.phoneNumber || u?.phone || "",
          status: entry.status || "WAITING",
          position: entry.position ?? intermediateList.length + 1,
          addedAt: entry.joinedAt,
          isManual: Boolean(entry.isManual),
          reservationExpiresAt: entry.reservationExpiresAt,
          notifiedAt: entry.notifiedAt,
        });
      }
    }

    if (Array.isArray(scheduledClass.waitlistedMembers)) {
      for (const m of scheduledClass.waitlistedMembers) {
        const u = m.uid as any;
        const uidStr = u?._id ? u._id.toString() : (typeof m.uid === "string" ? m.uid : m.uid?.toString?.() || "");
        if (uidStr && !seenUids.has(uidStr)) {
          seenUids.add(uidStr);
          intermediateList.push({
            _id: (m as any)._id ? (m as any)._id.toString() : uidStr,
            uid: uidStr,
            name: u?.name || "Unknown Member",
            phone: u?.phoneNumber || u?.phone || "",
            phoneNumber: u?.phoneNumber || u?.phone || "",
            status: "WAITING",
            position: intermediateList.length + 1,
            addedAt: m.addedAt,
            isManual: Boolean((m as any).isManual ?? true),
            reservationExpiresAt: undefined,
            notifiedAt: undefined,
          });
        }
      }
    }

    const classId = scheduledClass.cid?._id
      ? scheduledClass.cid._id.toString()
      : scheduledClass.cid.toString();

    const result = await Promise.all(
      intermediateList.map(async (item) => {
        let hasEligiblePackage = false;
        if (item.uid) {
          hasEligiblePackage = await WaitlistService.checkMemberPackageEligibility(
            item.uid,
            classId,
            scheduledClass.startTime
          );
        }
        return {
          ...item,
          hasEligiblePackage,
        };
      })
    );

    return result;
  }

  static async addMemberToWaitingList(
    uid: string,
    fcmToken: string,
    scid: string,
  ) {
    if (!scid || !Types.ObjectId.isValid(scid))
      throw new NotFoundError("CLASS_NOT_FOUND", "Class not found");
    // Also save the FCM token to the user if not exists
    const user = await User.findById(uid);
    if (user && !user.fcmTokens.includes(fcmToken)) {
      user.fcmTokens.push(fcmToken);
      await user.save();
    }
    await WaitlistService.joinWaitlist(uid, scid);
  }

  static async recordNonUserAttendance(
    bookingId: string,
    session?: ClientSession,
  ): Promise<INonUserBooking> {
    const run = async (s: ClientSession) => {
      if (session) logger.info(`In session - ${session?.id?.toString()}`);
      const booking = await NonUserBooking.findById(bookingId).session(s);
      logger.info("Using bookingId: ", bookingId);
      if (!booking)
        throw new NotFoundError("BOOKING_NOT_FOUND", "Booking is not found");
      if (booking.status != "BOOKED") {
        throw new ConflictError(
          "ATTENDANCE_RECORDED",
          "Attendance was already recorded for this booking",
        );
      }
      const scheduledClass = await ScheduledClass.findById(booking.scid)
        .populate({ path: "cid" })
        .session(s);
      if (!scheduledClass)
        throw new NotFoundError("CLASS_NOT_FOUND", "Class not found");

      const attendedBooking = await NonUserBooking.recordAttendance(
        bookingId,
        s,
      );
      return attendedBooking;
    };

    if (session) {
      const result = await run(session);

      logger.info(
        `Using session - ${session?.id?.toString()} - for attendance`,
      );
      return result;
    }
    logger.info("Created independent session for attendance");
    const result = await runInTransaction(run);
    return result;
  }

  static async recordNonUserPayment(
    bookingId: string,
    paymentMethod: string,
    amount?: number,
    paymentDate?: string,
    session?: ClientSession,
    locationId?: string,
    note?: string,
  ): Promise<INonUserBooking> {
    const run = async (s: ClientSession) => {
      if (session) logger.info(`In session - ${session?.id?.toString()}`);
      const booking = await NonUserBooking.findById(bookingId).session(s);
      logger.info("Using bookingId: ", bookingId);
      if (!booking)
        throw new NotFoundError("BOOKING_NOT_FOUND", "Booking is not found");
      if (typeof paymentMethod === "string" && paymentMethod.trim().toUpperCase() === "FOC") {
        throw new BadRequestError(
          "INVALID_PAYMENT_METHOD",
          "FOC entries cannot record a payment",
        );
      }
      if (booking.status !== "ATTENDED")
        throw new BadRequestError(
          "USER_NOT_ATTENDED",
          "The user hasn't attended yet",
        );
      const scheduledClass = await ScheduledClass.findById(booking.scid)
        .populate({ path: "cid" })
        .session(s);
      if (!scheduledClass)
        throw new NotFoundError("CLASS_NOT_FOUND", "Class not found");
      const paymentAmount = amount !== undefined ? amount : (scheduledClass.cid as any).price;
      const resolvedLocationId =
        locationId ??
        (await resolveSessionPaymentLocationId(scheduledClass as any));
      const payment = await PaymentsService.savePayment(
        undefined,
        paymentAmount,
        paymentMethod,
        "NON_USER_BOOKING",
        s,
        undefined,
        undefined,
        scheduledClass._id as Types.ObjectId,
        undefined,
        paymentDate,
        note,
        booking.name,
        booking.phoneNumber,
        resolvedLocationId
      );
      const bookingStatus = "PAID";
      const paidBooking = await NonUserBooking.recordPayment(
        bookingId,
        (payment._id as Types.ObjectId).toString(),
        s,
        bookingStatus,
      );
      sendPaymentToRentalSystem(payment);
      return paidBooking;
    };
    if (session) {
      const result = await run(session);
      logger.info(`Using session - ${session?.id?.toString()} - for payment`);
      return result;
    }
    logger.info("Created independent session for payment");
    const result = await runInTransaction(run);
    return result;
  }

  static async recordNonUserFoc(
    bookingId: string,
    session?: ClientSession,
  ): Promise<INonUserBooking> {
    const run = async (s: ClientSession) => {
      if (session) logger.info(`In session - ${session?.id?.toString()}`);
      const booking = await NonUserBooking.findById(bookingId).session(s);
      logger.info("Using bookingId for FOC: ", bookingId);
      if (!booking)
        throw new NotFoundError("BOOKING_NOT_FOUND", "Booking is not found");
      const scheduledClass = await ScheduledClass.findById(booking.scid)
        .populate({ path: "cid" })
        .session(s);
      if (!scheduledClass)
        throw new NotFoundError("CLASS_NOT_FOUND", "Class not found");

      const focBooking = await NonUserBooking.recordFoc(bookingId, s);
      return focBooking;
    };

    if (session) {
      const result = await run(session);
      return result;
    }
    const result = await runInTransaction(run);
    return result;
  }

  static async cancelNonUserBooking(
    bookingId: string,
  ): Promise<INonUserBooking> {
    const booking = await NonUserBooking.findById(bookingId);
    if (!booking)
      throw new NotFoundError("BOOKING_NOT_FOUND", "Booking is not found");
    await runInTransaction(async (session: ClientSession) => {
      const attendedBooking = await NonUserBooking.cancelBooking(
        bookingId,
        session,
      );
      await ScheduledClass.removeBookedNonUser(
        booking.scid.toString(),
        session,
      );
      return attendedBooking;
    });
    return booking;
  }
}
