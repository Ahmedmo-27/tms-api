import { ClientSession, Types } from "mongoose";
import ScheduledClass from "../models/scheduledClass";
import WaitlistEntry from "../models/waitlistEntry";
import Reservation from "../models/reservation";
import User from "../models/user";
import Package from "../models/package";
import Member from "../models/member";
import { NotificationsService } from "./notifications-service";
import {
  NotFoundError,
  ConflictError,
  BadRequestError,
  ForbiddenError,
} from "../core/ApiError";
import logger from "../config/logger";
import { runInTransaction } from "../utils/transaction";
import {
  assertMatchaSessionForPendingUser,
  isPendingMember,
} from "../utils/matcha-branch";
import { getIO } from "../config/socket";
import {
  selectEligiblePackage,
  type EligibilityPackage,
} from "../utils/package-eligibility";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

export interface SpotAccess {
  /** Spots anyone may take, after holding one for each waitlisted member. */
  publicSlots: number;
  /** It is this user's turn: they hold the active reservation. */
  hasTurn: boolean;
}

export class WaitlistService {
  /**
   * Every freed spot belongs to the waitlist until 1 hour before class, whether
   * or not it has been offered yet. After that only a live offer holds a spot.
   */
  static async getSpotAccess(
    classes: { _id: any; availableSlots: number; startTime: Date }[],
    uid: string,
  ): Promise<Map<string, SpotAccess>> {
    const sessionId = { $in: classes.map((c) => c._id) };
    const entries = await WaitlistEntry.find({
      sessionId,
      status: { $in: ["WAITING", "NOTIFIED"] },
    });
    const reservations = await Reservation.find({ sessionId, status: "ACTIVE" });

    const access = new Map<string, SpotAccess>();
    for (const cls of classes) {
      const id = cls._id.toString();
      const forClass = (doc: { sessionId: Types.ObjectId }) =>
        doc.sessionId.toString() === id;
      const offers = reservations.filter(forClass);
      const beforeCutoff = cls.startTime.getTime() - Date.now() > HOUR;
      const held = beforeCutoff
        ? Math.max(entries.filter(forClass).length, offers.length)
        : offers.length;
      access.set(id, {
        publicSlots: cls.availableSlots - held,
        hasTurn: offers.some((r) => r.userId.toString() === uid.toString()),
      });
    }
    return access;
  }

  /** Throws unless a public spot is open or it is this user's turn. */
  static async assertCanTakeSpot(
    scheduledClass: { _id: any; availableSlots: number; startTime: Date },
    uid: string,
  ): Promise<void> {
    const access = await WaitlistService.getSpotAccess([scheduledClass], uid);
    const { publicSlots, hasTurn } = access.get(scheduledClass._id.toString())!;
    if (hasTurn || publicSlots > 0) return;

    const mine = { sessionId: scheduledClass._id, userId: new Types.ObjectId(uid) };
    if (await WaitlistEntry.findOne({ ...mine, status: "WAITING" })) {
      throw new ForbiddenError("STILL_WAITING", "You are currently on the waitlist. We will notify you when it is your turn.");
    }
    if (await Reservation.findOne({ ...mine, status: "EXPIRED" })) {
      throw new ForbiddenError("RESERVATION_EXPIRED", "Your reservation window has expired. The spot has been passed to the next person.");
    }
    if (scheduledClass.availableSlots <= 0) {
      throw new ConflictError("CLASS_FULLY_BOOKED", "Class is fully booked. Please join the waitlist.");
    }
    throw new ForbiddenError("SPOT_RESERVED", "Available spots are currently reserved for waitlisted members. Please join the waitlist.");
  }

  /** Not a count: people leaving the list would give two members one position. */
  static async nextPosition(scid: string): Promise<number> {
    const last = await WaitlistEntry.findOne({
      sessionId: new Types.ObjectId(scid),
    }).sort({ position: -1 });
    return (last?.position ?? 0) + 1;
  }

  /** Closes the user's offer and waitlist entry once they are booked. */
  static async markBooked(
    scid: string,
    uid: string,
    session: ClientSession,
  ): Promise<void> {
    const mine = {
      sessionId: new Types.ObjectId(scid),
      userId: new Types.ObjectId(uid),
    };
    await Reservation.updateOne(
      { ...mine, status: "ACTIVE" },
      { status: "COMPLETED" },
      { session },
    );
    await WaitlistEntry.updateOne(
      { ...mine, status: { $in: ["WAITING", "NOTIFIED"] } },
      { status: "BOOKED" },
      { session },
    );
  }

  static async checkMemberPackageEligibility(
    userId: string | Types.ObjectId,
    classId: string | Types.ObjectId,
    sessionTime: Date
  ): Promise<boolean> {
    try {
      const cidStr = classId.toString();
      const allowedPkgs = await Package.find({
        opensClasses: new Types.ObjectId(cidStr),
      })
        .select("_id")
        .lean();
      const allowedPkgIds = allowedPkgs.map((p: any) => p._id.toString());

      const memberDoc = await Member.findOne({
        uid: new Types.ObjectId(userId),
      }).lean();

      if (
        !memberDoc ||
        !Array.isArray(memberDoc.packages) ||
        memberDoc.packages.length === 0
      ) {
        return false;
      }

      const eligibilityInput: EligibilityPackage[] = memberDoc.packages.map(
        (p: any) => ({
          pkgId: p.pkgId?.toString(),
          name: p.name,
          status: p.status,
          pkgStartDate: p.pkgStartDate,
          pkgEndDate: p.pkgEndDate,
          remainingClasses: p.remainingClasses ?? 0,
          classRestrictionsRecord: p.classRestrictionsRecord,
        })
      );

      const result = selectEligiblePackage({
        packages: eligibilityInput,
        allowedPkgIds,
        cid: cidStr,
        now: sessionTime,
      });

      return result.ok;
    } catch (err) {
      logger.warn("checkMemberPackageEligibility failed (non-fatal):", err);
      return false;
    }
  }

  static async joinWaitlist(uid: string, scid: string) {
    if (!scid || !Types.ObjectId.isValid(scid)) {
      throw new NotFoundError("CLASS_NOT_FOUND", "Scheduled Class not found");
    }
    const scheduledClass = await ScheduledClass.findById(scid);
    if (!scheduledClass) {
      throw new NotFoundError("CLASS_NOT_FOUND", "Scheduled Class not found");
    }

    if (await isPendingMember(uid)) {
      await assertMatchaSessionForPendingUser(scheduledClass);
    }

    if (scheduledClass.bookedMembers.some((m) => m.uid.toString() === uid.toString())) {
      throw new ConflictError(
        "ALREADY_BOOKED",
        "You have already booked this class"
      );
    }

    // Spots held for the waitlist are not available to this user
    const access = await WaitlistService.getSpotAccess([scheduledClass], uid);
    if (access.get(scid)!.publicSlots > 0) {
      throw new BadRequestError(
        "SLOTS_AVAILABLE",
        "Cannot join waitlist when slots are available"
      );
    }

    const user = await User.findById(uid);
    if (!user) throw new NotFoundError("USER_NOT_FOUND", "User not found");

    const existingEntry = await WaitlistEntry.findOne({
      sessionId: new Types.ObjectId(scid),
      userId: new Types.ObjectId(uid),
      status: { $in: ["WAITING", "NOTIFIED"] },
    });

    if (existingEntry) {
      throw new ConflictError(
        "ALREADY_IN_WAITLIST",
        "User is already in the waitlist"
      );
    }

    const entry = new WaitlistEntry({
      sessionId: new Types.ObjectId(scid),
      userId: new Types.ObjectId(uid),
      position: await WaitlistService.nextPosition(scid),
      status: "WAITING",
    });

    await entry.save();
    return entry;
  }

  static async leaveWaitlist(uid: string, scid: string) {
    if (!scid || !Types.ObjectId.isValid(scid)) {
      throw new NotFoundError(
        "WAITLIST_ENTRY_NOT_FOUND",
        "Waitlist entry not found"
      );
    }
    const entry = await WaitlistEntry.findOneAndUpdate(
      {
        sessionId: new Types.ObjectId(scid),
        userId: new Types.ObjectId(uid),
        status: { $in: ["WAITING", "NOTIFIED"] },
      },
      {
        status: "CANCELLED",
      }
    );

    if (!entry) {
      throw new NotFoundError(
        "WAITLIST_ENTRY_NOT_FOUND",
        "Waitlist entry not found"
      );
    }

    // If they were NOTIFIED, they held a reservation. Expire it.
    if (entry.status === "NOTIFIED") {
      await Reservation.updateMany(
        {
          sessionId: new Types.ObjectId(scid),
          userId: new Types.ObjectId(uid),
          status: "ACTIVE",
        },
        { status: "CANCELLED" }
      );
      // Trigger processing for the next person
      await WaitlistService.processWaitlist(scid);
    }
  }

  static async processWaitlist(scid: string) {
    if (!scid || !Types.ObjectId.isValid(scid)) return;
    const scheduledClass = await ScheduledClass.findById(scid).populate({
      path: "cid",
    });
    if (!scheduledClass) return;

    if (scheduledClass.availableSlots <= 0) return;

    const now = new Date();
    const remainingTime = scheduledClass.startTime.getTime() - now.getTime();

    // 1-Hour Cutoff Rule
    if (remainingTime <= HOUR) {
      logger.info(`Waitlist cutoff reached for class ${scid}. Spot is public.`);
      return;
    }

    // Ensure only one ACTIVE reservation per session spot
    const activeReservation = await Reservation.findOne({
      sessionId: new Types.ObjectId(scid),
      status: "ACTIVE",
    });
    if (activeReservation) {
      logger.info(
        `Active reservation already exists for class ${scid}. Waitlist paused.`
      );
      return;
    }

    const waitingUsers = await WaitlistEntry.find({
      sessionId: new Types.ObjectId(scid),
      status: "WAITING",
    }).sort({ position: 1, joinedAt: 1 });

    if (waitingUsers.length === 0) return;

    const usableTime = remainingTime - HOUR;
    const minimumWindow = 5 * MINUTE;
    const maxProcessableUsers = Math.floor(usableTime / minimumWindow);

    if (maxProcessableUsers <= 0) return;

    const eligibleUsers = waitingUsers.slice(0, maxProcessableUsers);
    if (eligibleUsers.length === 0) return;

    const selectedEntry = eligibleUsers[0];
    const eligibleCount = eligibleUsers.length;

    // Calculate Dynamic Reservation Window
    let dynamicWindow = 0;
    const clamp = (val: number, min: number, max: number) =>
      Math.min(Math.max(val, min), max);

    if (remainingTime <= 6 * HOUR) {
      dynamicWindow = clamp(remainingTime * 0.15, 10 * MINUTE, 45 * MINUTE);
    } else {
      dynamicWindow = clamp(remainingTime * 0.25, 30 * MINUTE, 120 * MINUTE);
    }

    const fairShareWindow = usableTime / eligibleCount;
    let reservationWindow = Math.min(dynamicWindow, fairShareWindow);
    reservationWindow = clamp(reservationWindow, 5 * MINUTE, dynamicWindow);

    const expiresAt = new Date(now.getTime() + reservationWindow);

    await runInTransaction(async (session: ClientSession) => {
      // Create Reservation
      const reservation = new Reservation({
        sessionId: new Types.ObjectId(scid),
        userId: selectedEntry.userId,
        status: "ACTIVE",
        createdAt: now,
        expiresAt,
      });
      await reservation.save({ session });

      // Update Waitlist Entry
      selectedEntry.status = "NOTIFIED";
      selectedEntry.notifiedAt = now;
      selectedEntry.reservationExpiresAt = expiresAt;
      await selectedEntry.save({ session });
    });

    // Notify User / Branch Admin (best-effort — notification failure must not roll back the reservation)
    try {
      const user = await User.findById(selectedEntry.userId);
      const classTitle = (scheduledClass.cid as any)?.title || "Class";
      const formattedTime = scheduledClass.startTime.toLocaleTimeString("en-US", {
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      });
      const windowMinutes = Math.max(1, Math.round(reservationWindow / MINUTE));

      if (user && user.fcmTokens && user.fcmTokens.length > 0) {
        await NotificationsService.notifyWaitlistUser(
          (user._id as Types.ObjectId).toString(),
          user.fcmTokens,
          classTitle,
          scheduledClass.startTime.getDay(),
          expiresAt
        );
      }

      // If this entry was added manually, check package eligibility
      if (selectedEntry.isManual) {
        const classId = scheduledClass.cid?._id
          ? scheduledClass.cid._id.toString()
          : scheduledClass.cid.toString();

        const hasEligiblePackage =
          await WaitlistService.checkMemberPackageEligibility(
            selectedEntry.userId,
            classId,
            scheduledClass.startTime
          );

        if (!hasEligiblePackage) {
          logger.info(
            `Manual waitlist turn assigned to user ${selectedEntry.userId} without eligible package. Alerting branch admins for location ${scheduledClass.locationId}. Dynamic window: ${windowMinutes}m.`
          );

          // Find branch admins for this class location
          const branchAdmins = await User.find({
            role: "branch_admin",
            locationId: scheduledClass.locationId,
          }).select("_id");

          const branchAdminIds = branchAdmins.map((u) =>
            (u._id as Types.ObjectId).toString()
          );
          const memberName = user?.name || "Member";

          if (branchAdminIds.length > 0) {
            await NotificationsService.notifyUsers(
              branchAdminIds,
              "⚠️ Waitlist Action: Contact Member",
              `Manual waitlist member ${memberName} for ${classTitle} (${formattedTime}) has NO active package! You have ${windowMinutes} mins to contact them before the spot passes to the next person.`,
              {
                type: "WAITLIST_MANUAL_NO_PACKAGE",
                scid: scid.toString(),
                userId: selectedEntry.userId.toString(),
                memberName,
                phone: user?.phoneNumber || "",
                classTitle,
                expiresAt: expiresAt.toISOString(),
                windowMinutes: String(windowMinutes),
              }
            );
          }

          // Emit real-time Socket event to dashboard
          const io = getIO();
          if (io) {
            io.emit("waitlist:manual_action_required", {
              scid: scid.toString(),
              locationId: scheduledClass.locationId
                ? scheduledClass.locationId.toString()
                : undefined,
              userId: selectedEntry.userId.toString(),
              memberName,
              phone: user?.phoneNumber || "",
              classTitle,
              startTime: scheduledClass.startTime,
              expiresAt: expiresAt.toISOString(),
              windowMinutes,
            });
          }
        }
      }
    } catch (notifyErr) {
      logger.warn("Waitlist notification failed (non-fatal):", notifyErr);
    }
  }

  /**
   * Offers any open spot that still has people waiting. Spots are freed from
   * many places (refunds, scan edits, capacity changes), so this catches them all.
   */
  static async offerFreedSpots() {
    const open = await ScheduledClass.find({
      startTime: { $gt: new Date(Date.now() + HOUR) },
      availableSlots: { $gt: 0 },
    }).select("_id");
    const waiting = await WaitlistEntry.distinct("sessionId", {
      sessionId: { $in: open.map((c) => c._id) },
      status: "WAITING",
    });
    for (const scid of waiting) {
      try {
        await WaitlistService.processWaitlist(scid.toString());
      } catch (err) {
        logger.error(`Offering freed spot failed for class ${scid}`, err);
      }
    }
  }

  static async expireReservations() {
    try {
      const now = new Date();
      const expiredReservations = await Reservation.find({
        status: "ACTIVE",
        expiresAt: { $lte: now },
      });

      for (const res of expiredReservations) {
        await runInTransaction(async (session: ClientSession) => {
          res.status = "EXPIRED";
          await res.save({ session });

          await WaitlistEntry.updateOne(
            {
              sessionId: res.sessionId,
              userId: res.userId,
              status: "NOTIFIED",
            },
            { status: "EXPIRED" },
            { session }
          );
        });

        logger.info(
          `Expired reservation for user ${res.userId} on class ${res.sessionId}`
        );

        // Process next waitlist member
        await WaitlistService.processWaitlist(res.sessionId.toString());
      }

      await WaitlistService.offerFreedSpots();
    } catch (error) {
      logger.error("Error running expireReservations cron job:", error);
    }
  }
}
