import { runInTransaction } from "../utils/transaction";
import {
  NotFoundError,
  ConflictError,
  BadRequestError,
  ForbiddenError,
} from "../core/ApiError";
import Class from "../models/class";
import Location from "../models/location";
import Coach, { ICoach } from "../models/coach";
import Schedule from "../models/schedule";
import ScheduledClass from "../models/scheduledClass";
import NonUserBooking from "../models/nonUserBookings";
import DailyAttendance from "../models/dailyAttendance";
import { IScheduledClass } from "../models/scheduledClass";
import { ClientSession, Types } from "mongoose";
import Member, { IMember } from "../models/member";
import Package from "../models/package";
import logger from "../config/logger";
import Payment from "../models/payment";
import { PaymentsService } from "./payments-service";
import { NotificationsService } from "./notifications-service";
import { WaitlistService } from "./waitlist-service";
import { ShadowCoachService } from "./shadow-coach-service";
import {
  DEFAULT_SHADOW_CATEGORY,
  getShadowCategoryLabel,
  isValidShadowCategory,
  normalizeClassCategoryToShadowCategory,
} from "../utils/shadowCoachCategories";
import WaitlistEntry from "../models/waitlistEntry";
import { CAIRO_TZ, startOfDateCairo, endOfDateCairo } from "../utils/timezone";
import { formatInTimeZone } from "date-fns-tz";

const escapeRegex = (str: string) => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Mobile clients sometimes send coachId as {"0":"..."} instead of an array. */
const normalizeCoachIds = (
  coachId: string | string[] | Record<string, string> | undefined,
): string[] => {
  if (!coachId) return [];
  if (Array.isArray(coachId)) return coachId.map(String);
  if (typeof coachId === "object") return Object.values(coachId).map(String);
  return [String(coachId)];
};

const normalizeShadowCoachIds = (raw: string | string[] | null | undefined): string[] => [
  ...new Set(normalizeCoachIds(raw ?? undefined).filter((id) => id && id !== "none")),
];

/** Everything on a user except credentials; these rows are sent to staff browsers. */
const NO_USER_SECRETS = "-password -tokens -resetCode -fcmTokens";
/** What the dashboard's Scans Monitor and Schedule actually show for a person. */
const SLIM_USER_FIELDS = "name phoneNumber";

type DayViewOptions = {
  /** Only the fields the dashboard reads. */
  slim?: boolean;
  /** Only this class, for refreshing one card after a scan. */
  scid?: string;
};

export class SchedulerService {
  private static toLocationObjectId(
    locationId?: string | Types.ObjectId | null,
  ): Types.ObjectId | undefined {
    if (!locationId) return undefined;
    const raw =
      typeof locationId === "string" ? locationId : locationId.toString();
    if (!Types.ObjectId.isValid(raw)) return undefined;
    return new Types.ObjectId(raw);
  }

  private static applyLocationFilter(
    query: Record<string, unknown>,
    locationId?: string | Types.ObjectId | null,
  ) {
    const resolved = this.toLocationObjectId(locationId);
    if (resolved) query.locationId = resolved;
    return query;
  }

  static async assertSessionAtLocation(
    scid: string,
    locationId?: string | Types.ObjectId | null,
  ) {
    if (!scid || !Types.ObjectId.isValid(scid))
      throw new NotFoundError("CLASS_NOT_FOUND", "Class not found", { scid });

    const resolved = this.toLocationObjectId(locationId);
    if (!resolved) return;

    const session = await ScheduledClass.findById(scid).select("locationId");
    if (!session)
      throw new NotFoundError("CLASS_NOT_FOUND", "Class not found", { scid });
    if (session.locationId?.toString() !== resolved.toString())
      throw new ForbiddenError(
        "LOCATION_FORBIDDEN",
        "Session does not belong to your location",
      );
  }

  private static async resolveLocationId(
    locationRaw: string | undefined,
  ): Promise<Types.ObjectId> {
    if (!locationRaw)
      throw new BadRequestError("LOCATION_REQUIRED", "Location is required");

    let resolvedId: Types.ObjectId;
    if (Types.ObjectId.isValid(locationRaw)) {
      resolvedId = new Types.ObjectId(locationRaw);
    } else {
      const escaped = escapeRegex(locationRaw.trim());
      const foundLoc = await Location.findOne({
        $or: [
          { branchName: { $regex: new RegExp(`^${escaped}$`, "i") } },
          { location: { $regex: new RegExp(`^${escaped}$`, "i") } },
        ],
      });
      if (!foundLoc)
        throw new BadRequestError(
          "INVALID_LOCATION",
          `Location "${locationRaw}" not found`,
        );
      resolvedId = foundLoc._id as Types.ObjectId;
    }

    const locationDoc = await Location.findById(resolvedId);
    if (!locationDoc)
      throw new NotFoundError("LOCATION_NOT_FOUND", "Location not found", {
        locationId: resolvedId,
      });

    return resolvedId;
  }

  private static shapeLocationId(
    loc: unknown,
  ): { branchName?: string; location?: string } {
    if (!loc) return {};
    const obj =
      typeof (loc as { toObject?: () => Record<string, unknown> }).toObject ===
      "function"
        ? (loc as { toObject: () => Record<string, unknown> }).toObject()
        : (loc as Record<string, unknown>);
    const branchName =
      typeof obj.branchName === "string" ? obj.branchName.trim() : "";
    const location =
      typeof obj.location === "string" ? obj.location.trim() : "";
    if (!branchName && !location) return {};
    return {
      ...(branchName && { branchName }),
      ...(location && { location }),
    };
  }

  /** Prefer session locationId; fall back only when the class has one unambiguous branch. */
  private static resolveSessionLocation(cls: any) {
    if (cls.locationId) return cls.locationId;
    const classLocations = cls.cid?.locations;
    if (Array.isArray(classLocations) && classLocations.length === 1) {
      return classLocations[0];
    }
    return null;
  }

  /**
   * Mobile app reads locationId on each scheduled session (not cid.locations[]).
   * Shape the response with this session's branch and keep cid.locations scoped to it.
   */
  private static shapeSessionForLegacyClients(cls: any, isClientOrMobile: boolean = false) {
    const doc = typeof cls.toObject === "function" ? cls.toObject() : { ...cls };

    if (isClientOrMobile) {
      delete doc.shadowCoachId;
      delete doc.shadowCoachName;
      delete doc.shadowCoach;
      delete doc.shadowCoachAttendance;
      delete doc.shadowCoachAttendances;
    } else {
      doc.shadowCoaches = ShadowCoachService.getClassShadowCoachRefs(doc);
      // First coach only, for dashboards that predate multi-assignment.
      doc.shadowCoach = doc.shadowCoaches[0];
    }

    const sessionLocation = this.resolveSessionLocation(cls);
    const locationId = this.shapeLocationId(sessionLocation);
    const availableSlots =
      typeof doc.availableSlots === "number"
        ? Math.max(0, doc.availableSlots)
        : doc.availableSlots;

    if (!sessionLocation) {
      return {
        ...doc,
        availableSlots,
        locationId,
        locations: doc.cid?.locations ?? [],
      };
    }

    const sessionLocObj =
      typeof sessionLocation.toObject === "function"
        ? sessionLocation.toObject()
        : sessionLocation;
    const sessionLocations = [sessionLocObj];
    const cid = doc.cid
      ? { ...doc.cid, locations: sessionLocations }
      : doc.cid;

    return {
      ...doc,
      availableSlots,
      cid,
      locationId,
      locations: sessionLocations,
      sessionBranchName: sessionLocObj.branchName,
      sessionLocationCity: sessionLocObj.location,
      waitlist: cls.waitlist || doc.waitlist || [],
      waitlistedMembers: cls.waitlist || doc.waitlist || doc.waitlistedMembers || [],
    };
  }

  private static async populateWaitlistsForClasses(classes: any[]) {
    if (!classes || classes.length === 0) return;
    try {
      const scids = classes.map((c) => c._id).filter(Boolean);
      if (scids.length === 0) return;

      let waitlistDocs: any[] = [];
      try {
        waitlistDocs = await WaitlistEntry.find({
          sessionId: { $in: scids },
          status: { $in: ["WAITING", "NOTIFIED"] },
        })
          .populate({ path: "userId", select: "name phoneNumber phone" })
          .sort({ position: 1, joinedAt: 1 })
          .lean();
      } catch {
        waitlistDocs = [];
      }

      const waitlistMap = new Map<string, any[]>();
      if (Array.isArray(waitlistDocs)) {
        for (const entry of waitlistDocs) {
          const sid = entry.sessionId?.toString();
          if (!sid) continue;
          if (!waitlistMap.has(sid)) {
            waitlistMap.set(sid, []);
          }
          const u = entry.userId as any;
          const uidStr = u?._id ? u._id.toString() : (entry.userId ? entry.userId.toString() : "");
          waitlistMap.get(sid)!.push({
            _id: entry._id ? entry._id.toString() : uidStr,
            uid: uidStr,
            name: u?.name || "Unknown Member",
            phone: u?.phoneNumber || u?.phone || "",
            phoneNumber: u?.phoneNumber || u?.phone || "",
            status: entry.status || "WAITING",
            position: entry.position ?? (waitlistMap.get(sid)!.length + 1),
            addedAt: entry.joinedAt,
            isManual: Boolean(entry.isManual),
            reservationExpiresAt: entry.reservationExpiresAt,
            notifiedAt: entry.notifiedAt,
          });
        }
      }

      for (const cls of classes) {
        const sid = cls._id?.toString();
        const list = sid && waitlistMap.has(sid) ? [...waitlistMap.get(sid)!] : [];
        const seenUids = new Set(list.map((item: any) => item.uid));

        if (Array.isArray(cls.waitlistedMembers)) {
          cls.waitlistedMembers.forEach((m: any, idx: number) => {
            const u = m.uid;
            const uidStr = u?._id ? u._id.toString() : (typeof u === "string" ? u : m.uid?.toString?.() || "");
            if (uidStr && !seenUids.has(uidStr)) {
              seenUids.add(uidStr);
              list.push({
                _id: m._id ? m._id.toString() : `${uidStr}-${idx}`,
                uid: uidStr,
                name: u?.name || "Unknown Member",
                phone: u?.phoneNumber || u?.phone || "",
                phoneNumber: u?.phoneNumber || u?.phone || "",
                status: "WAITING",
                position: list.length + 1,
                addedAt: m.addedAt,
                isManual: Boolean(m.isManual ?? true),
              });
            }
          });
        }

        cls.waitlist = list;
        cls.waitlistedMembers = list;
      }
    } catch (err) {
      logger.warn("Failed to populate waitlists for classes (non-fatal):", err);
    }
  }

  static async getSchedule(
    date: string,
    locationId?: string,
    isClientOrMobile: boolean = false,
    options: DayViewOptions = {},
  ): Promise<IScheduledClass[]> {
    const { slim = false, scid } = options;
    const startOfDay = startOfDateCairo(date);
    const endOfDay = endOfDateCairo(date);
    const scanUserFields = slim ? SLIM_USER_FIELDS : NO_USER_SECRETS;
    const classPopulate = slim
      ? {
          path: "cid",
          select: "title category price locations",
          // Needed to name the branch of older sessions that have no locationId.
          populate: { path: "locations", select: "branchName location" },
        }
      : { path: "cid", populate: { path: "locations" } };
    const coachPopulate = slim
      ? { path: "coachId", select: "coachName" }
      : { path: "coachId" };

    let query = this.applyLocationFilter(
      {
        startTime: { $gte: startOfDay, $lte: endOfDay },
        ...(scid ? { _id: new Types.ObjectId(scid) } : {}),
      },
      locationId,
    );

    let scheduledClasses = await ScheduledClass.find(query)
      .populate({ path: "scans.uid", select: scanUserFields })
      .populate(classPopulate)
      .populate({ path: "locationId", select: "branchName location locationUrl" })
      .populate(coachPopulate)
      .populate({ path: "shadowCoachId", select: "coachName phoneNumber currentPhase shadowCategory" })
      .populate({ path: "bookedMembers.uid", select: "name phoneNumber" })
      .populate({ path: "waitlistedMembers.uid", select: "name phoneNumber phone" })
      .sort({ startTime: 1 })
      .lean();

    // If direct date range didn't find anything, check legacy Schedule collection as fallback
    if (scheduledClasses.length === 0 && !scid) {
      const scheduledClassesIds = await Schedule.getClasses(date as string);
      if (scheduledClassesIds && scheduledClassesIds.length > 0) {
        query = this.applyLocationFilter(
          { _id: { $in: scheduledClassesIds } },
          locationId,
        );
        scheduledClasses = await ScheduledClass.find(query)
          .populate({ path: "scans.uid", select: scanUserFields })
          .populate(classPopulate)
          .populate({ path: "locationId", select: "branchName location locationUrl" })
          .populate(coachPopulate)
          .populate({ path: "shadowCoachId", select: "coachName phoneNumber currentPhase shadowCategory" })
          .populate({ path: "bookedMembers.uid", select: "name phoneNumber" })
          .populate({ path: "waitlistedMembers.uid", select: "name phoneNumber phone" })
          .sort({ startTime: 1 })
          .lean();
      }
    }

    await this.populateWaitlistsForClasses(scheduledClasses);

    const sessions = scheduledClasses.map((cls) =>
      this.shapeSessionForLegacyClients(cls, isClientOrMobile),
    );
    if (!slim) return sessions;
    return sessions.map(({ locations: _locations, shadowCoach: _first, cid, ...session }) => ({
      ...session,
      cid: cid && { _id: cid._id, title: cid.title, category: cid.category, price: cid.price },
    })) as unknown as IScheduledClass[];
  }

  static async getNextSchedule(
    locationId?: string | Types.ObjectId | null,
  ) {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const query = this.applyLocationFilter({ startTime: { $gte: today } }, locationId);

    const scheduledClasses = await ScheduledClass.find(query)
      .populate({ path: "cid", populate: { path: "locations" } })
      .populate({ path: "locationId", select: "branchName location locationUrl" })
      .populate({ path: "coachId" })
      .populate({ path: "shadowCoachId", select: "coachName phoneNumber currentPhase shadowCategory" })
      .populate({ path: "scans.uid", select: "-password -tokens -resetCode -fcmTokens" })
      .populate({ path: "bookedMembers.uid", select: "name phoneNumber" })
      .populate({ path: "waitlistedMembers.uid", select: "name phoneNumber phone" })
      .sort({ startTime: 1 })
      .lean();

    await this.populateWaitlistsForClasses(scheduledClasses);

    return scheduledClasses.map((cls) =>
      this.shapeSessionForLegacyClients(cls, false),
    );
  }

  static async getAllScheduledClasses(
    locationId?: string | Types.ObjectId | null,
  ): Promise<IScheduledClass[]> {
    const query = this.applyLocationFilter({}, locationId);

    const scheduledClasses = await ScheduledClass.find(query)
      .populate({ path: "cid", populate: { path: "locations" } })
      .populate({ path: "locationId", select: "branchName location locationUrl" })
      .populate({ path: "coachId" })
      .populate({ path: "shadowCoachId", select: "coachName phoneNumber currentPhase shadowCategory" })
      .populate({ path: "scans.uid", select: "-password -tokens -resetCode -fcmTokens" })
      .populate({ path: "bookedMembers.uid", select: "name phoneNumber" })
      .populate({ path: "waitlistedMembers.uid", select: "name phoneNumber phone" })
      .sort({ startTime: -1 })
      .limit(200)
      .lean();

    await this.populateWaitlistsForClasses(scheduledClasses);

    return scheduledClasses.map((cls) =>
      this.shapeSessionForLegacyClients(cls, false),
    );
  }

  /** Validates requested shadow coaches; ones already on the class skip the category check. */
  private static async resolveShadowCoaches(
    ids: string[],
    rawClassCategory?: string | null,
    alreadyAssignedIds: string[] = [],
  ) {
    if (!ids.every((id) => Types.ObjectId.isValid(id)))
      throw new BadRequestError("INVALID_SHADOW_COACH_ID", "Invalid shadow coach ID format");

    const found = await Coach.find({ _id: { $in: ids } });
    const classCategory = normalizeClassCategoryToShadowCategory(rawClassCategory);
    return ids.map((id) => {
      const coach = found.find((c) => String(c._id) === id);
      if (!coach)
        throw new NotFoundError("SHADOW_COACH_NOT_FOUND", "Shadow coach not found", { shadowCoachId: id });
      const coachCategory = isValidShadowCategory(coach.shadowCategory)
        ? coach.shadowCategory
        : DEFAULT_SHADOW_CATEGORY;
      if (classCategory && coachCategory !== classCategory && !alreadyAssignedIds.includes(id)) {
        throw new BadRequestError(
          "SHADOW_CATEGORY_MISMATCH",
          `Shadow coach "${coach.coachName}" is classified as ${getShadowCategoryLabel(coachCategory)} and cannot be assigned to a ${getShadowCategoryLabel(classCategory)} class`,
          { coachCategory, classCategory }
        );
      }
      return coach;
    });
  }

  static async scheduleClass(
    cid: string,
    startTime: string,
    endTime: string,
    availableSlots: string,
    coachId: string | string[] | Record<string, string>,
    locationRaw?: string,
    shadowCoachId?: string | string[] | null,
    creatorRole?: string,
  ): Promise<IScheduledClass> {
    const cls = await Class.findById(cid);
    if (!cls)
      throw new NotFoundError("CLASS_NOT_FOUND", "Class not found", { cid });

    const locationId = await this.resolveLocationId(locationRaw);

    const classLocationIds = (cls.locations || []).map((id) => id.toString());
    if (!classLocationIds.includes(locationId.toString()))
      throw new BadRequestError(
        "CLASS_NOT_AT_LOCATION",
        "This class is not offered at the selected location",
        { cid, locationId },
      );

    if (await ScheduledClass.findOne({ cid, startTime, locationId }))
      throw new ConflictError(
        "CLASS_ALREADY_SCHEDULED",
        "Class already scheduled for this time at this location",
        {
          cid,
          startTime,
          locationId,
        },
      );

    const defaultDurationMinutes =
      cls.defaultDuration ?? (/reformer/i.test(cls.title || "") ? 50 : 60);
    const defaultDurationMs = defaultDurationMinutes * 60 * 1000;
    const resolvedEndTime =
      endTime ||
      new Date(new Date(startTime).getTime() + defaultDurationMs).toISOString();

    const shadowCoachIds = normalizeShadowCoachIds(shadowCoachId);
    if (shadowCoachIds.length > 0) {
      const allowedRoles = ["managing_coach", "management", "branch_admin"];
      if (!allowedRoles.includes(creatorRole || "")) {
        throw new ForbiddenError(
          "MANAGING_COACH_ONLY",
          "Only managing coaches and management staff can assign a shadow coach to a class"
        );
      }
    }
    const shadowCoaches = await this.resolveShadowCoaches(shadowCoachIds, cls.category);

    const scheduledClass = new ScheduledClass({
      cid,
      locationId,
      className: cls.title,
      startTime,
      endTime: resolvedEndTime,
      availableSlots,
      coachId: normalizeCoachIds(coachId).map((id) => new Types.ObjectId(id)),
      ...(shadowCoaches.length > 0 && {
        shadowCoachId: shadowCoaches.map((c) => c._id),
        shadowCoachName: shadowCoaches.map((c) => c.coachName).join(", "),
      }),
    });
    await scheduledClass.save();
    await Schedule.scheduleClass(scheduledClass._id as string);
    for (const coach of shadowCoaches) {
      await ShadowCoachService.notifyClassAssignment(coach._id as Types.ObjectId, scheduledClass);
    }
    return scheduledClass;
  }

  static async cancelClass(
    scid: string,
    restrictToLocationId?: string | Types.ObjectId | null,
  ) {
    if (!scid || !Types.ObjectId.isValid(scid))
      throw new NotFoundError("CLASS_NOT_FOUND", "Class not found", { scid });

    await this.assertSessionAtLocation(scid, restrictToLocationId);

    const scheduledClass = await ScheduledClass.findById(scid).populate({
      path: "cid",
    });
    if (!scheduledClass)
      throw new NotFoundError("CLASS_NOT_FOUND", "Class not found", { scid });
    logger.info("Canceling", { scheduledClass });
    const pkgs = await Package.find({ opensClasses: scheduledClass.cid });
    const pkgIds = pkgs.map((p) => p._id.toString());
    logger.info("IDS: ", pkgIds);
    logger.info("ALL BOOKED MEMBERS", scheduledClass.bookedMembers);
    const isDeducted =
      (scheduledClass.cid as any).category !== "WORKSPACE" &&
      (scheduledClass.cid as any).price != 0;
    const classTitle =
      (scheduledClass as { className?: string }).className ??
      (scheduledClass.cid as { title?: string }).title;
    const points = (scheduledClass.cid as any)?.points ?? 1;
    await runInTransaction(async (session: ClientSession) => {
      for (const bookedMember of scheduledClass.bookedMembers) {
        const member = await Member.findOne({ uid: bookedMember.uid }).session(
          session,
        );
        if (!member)
          throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found", {
            uid: bookedMember.uid,
          });
        logger.info("Handling", { member });
        await Member.removeBooking(
          bookedMember.uid.toString(),
          scid,
          pkgIds,
          isDeducted,
          session,
          undefined,
          undefined,
          "FRONTDESK_CANCELLATION",
          classTitle,
          points,
          scheduledClass.startTime,
        );
      }
      await Schedule.cancelClass(scid, session);
      await ScheduledClass.deleteOne({ _id: scid }, { session });
      const refundReason = classTitle
        ? `Scheduled class cancelled: ${classTitle}`
        : "Scheduled class cancelled";
      const payments = await Payment.find({ scid }).session(session);
      for (const payment of payments) {
        if (!payment)
          throw new NotFoundError("PAYMENT_NOT_FOUND", "Payment was not found");
        await PaymentsService.refundPayment(
          (payment._id as Types.ObjectId).toString(),
          session,
          refundReason,
        );
      }
    });

    const bookedUserIds = [
      ...new Set(
        (scheduledClass.bookedMembers ?? [])
          .map((m) => m.uid?.toString())
          .filter((id): id is string => Boolean(id)),
      ),
    ];

    if (bookedUserIds.length > 0) {
      const displayClassTitle = classTitle || "Class";
      const startTime = new Date(scheduledClass.startTime);
      const dateStr = formatInTimeZone(startTime, CAIRO_TZ, "EEE, MMM d");
      const timeStr = formatInTimeZone(startTime, CAIRO_TZ, "h:mm a");

      try {
        await NotificationsService.notifyUsers(
          bookedUserIds,
          "Class Cancelled",
          `Unfortunately your ${displayClassTitle} on ${dateStr} at ${timeStr} has been cancelled. See you very soon 🙏🏻`,
          {
            type: "CLASS_CANCELLED",
            scid: scid.toString(),
            className: displayClassTitle,
            startTime: startTime.toISOString(),
          },
        );
      } catch (err) {
        logger.error("Failed to send class cancellation notifications", {
          scid,
          bookedUserIds,
          err,
        });
      }
    }
  }

  static async editClass(
    updatedClass: Record<string, any>,
    scid: string,
    restrictToLocationId?: string | Types.ObjectId | null,
    editorRole?: string,
  ): Promise<IScheduledClass | null> {
    if (!scid || !Types.ObjectId.isValid(scid))
      throw new NotFoundError("CLASS_NOT_FOUND", "Class not found", { scid });

    await this.assertSessionAtLocation(scid, restrictToLocationId);
    const validUpdates = [
      "startTime",
      "endTime",
      "availableSlots",
      "coachId",
      "locationId",
      "location",
      "shadowCoachId",
    ];
    const updates = Object.keys(updatedClass);
    const isValidUpdate = updates.every((update) =>
      validUpdates.includes(update),
    );
    let newClass = null;
    if (!isValidUpdate)
      throw new BadRequestError("INVALID_UPDATES", "Invalid updates");

    let shadowCoaches: ICoach[] = [];
    let previousShadowCoachIds: string[] = [];
    let previousStartTime: Date | undefined;
    let legacyAttendance: IScheduledClass["shadowCoachAttendance"];

    if ("shadowCoachId" in updatedClass) {
      const allowedRoles = ["managing_coach", "management", "branch_admin"];
      if (!allowedRoles.includes(editorRole || "")) {
        throw new ForbiddenError(
          "MANAGING_COACH_ONLY",
          "Only managing coaches and management staff can assign or modify a shadow coach on a class"
        );
      }
      const existing = await ScheduledClass.findById(scid).populate("cid", "category");
      previousShadowCoachIds = ShadowCoachService.getClassShadowCoachIds(existing);
      previousStartTime = existing?.startTime;
      legacyAttendance = existing?.shadowCoachAttendance;
      shadowCoaches = await this.resolveShadowCoaches(
        normalizeShadowCoachIds(updatedClass.shadowCoachId),
        (existing?.cid as any)?.category,
        previousShadowCoachIds,
      );
    }

    const {
      startTime,
      endTime,
      availableSlots,
      coachId,
      locationId: locationIdRaw,
      location: locationName,
    } = updatedClass;
    await runInTransaction(async (session: ClientSession) => {
      const scheduledClass = await ScheduledClass.findById(scid);
      logger.info("Original Class", { scheduledClass });
      if (!scheduledClass)
        throw new NotFoundError("CLASS_NOT_FOUND", "Class not found", { scid });

      let resolvedLocationId: Types.ObjectId | undefined;
      const locationInput = restrictToLocationId
        ? undefined
        : locationIdRaw ?? locationName;
      if (locationInput !== undefined) {
        resolvedLocationId = await this.resolveLocationId(
          String(locationInput),
        );
        const cls = await Class.findById(scheduledClass.cid).select("locations");
        const classLocationIds = (cls?.locations || []).map((id) =>
          id.toString(),
        );
        if (!classLocationIds.includes(resolvedLocationId.toString()))
          throw new BadRequestError(
            "CLASS_NOT_AT_LOCATION",
            "This class is not offered at the selected location",
            { cid: scheduledClass.cid, locationId: resolvedLocationId },
          );
        if (
          (startTime || scheduledClass.startTime) &&
          (await ScheduledClass.findOne({
            _id: { $ne: scid },
            cid: scheduledClass.cid,
            startTime: startTime ?? scheduledClass.startTime,
            locationId: resolvedLocationId,
          }))
        )
          throw new ConflictError(
            "CLASS_ALREADY_SCHEDULED",
            "Class already scheduled for this time at this location",
            {
              cid: scheduledClass.cid,
              startTime: startTime ?? scheduledClass.startTime,
              locationId: resolvedLocationId,
            },
          );
      } else if (startTime) {
        const effectiveLocationId = scheduledClass.locationId;
        if (
          effectiveLocationId &&
          (await ScheduledClass.findOne({
            _id: { $ne: scid },
            cid: scheduledClass.cid,
            startTime,
            locationId: effectiveLocationId,
          }))
        )
          throw new ConflictError(
            "CLASS_ALREADY_SCHEDULED",
            "Class already scheduled for this time at this location",
            {
              cid: scheduledClass.cid,
              startTime,
              locationId: effectiveLocationId,
            },
          );
      }

      newClass = await ScheduledClass.findByIdAndUpdate(
        scid,
        {
          ...(startTime !== undefined && { startTime }),
          ...(endTime !== undefined && { endTime }),
          ...(availableSlots !== undefined && { availableSlots }),
          ...(resolvedLocationId !== undefined && { locationId: resolvedLocationId }),
          ...(coachId !== undefined && {
            coachId: normalizeCoachIds(coachId).map(
              (id) => new Types.ObjectId(id),
            ),
          }),
          ...("shadowCoachId" in updatedClass && {
            shadowCoachId: shadowCoaches.map((c) => c._id),
            shadowCoachName: shadowCoaches.map((c) => c.coachName).join(", "),
            // Pin a legacy confirmation to the coach it was given to before the list changes.
            $unset: { shadowCoachAttendance: 1 },
            ...(legacyAttendance?.confirmed &&
              previousShadowCoachIds.length === 1 && {
                $push: {
                  shadowCoachAttendances: {
                    shadowCoachId: new Types.ObjectId(previousShadowCoachIds[0]),
                    confirmed: true,
                    confirmedAt: legacyAttendance.confirmedAt,
                    confirmedByCoachId: legacyAttendance.confirmedByCoachId,
                    confirmedByCoachName: legacyAttendance.confirmedByCoachName,
                    notes: legacyAttendance.notes,
                  },
                },
              }),
          }),
        },
        { new: true },
      );
      logger.info("New Class", { newClass });
      if (!newClass)
        throw new NotFoundError("CLASS_NOT_FOUND", "Class not found", { scid });
      if (startTime || endTime) {
        await Schedule.rescheduleClass(scheduledClass, newClass, session);
      }
    });

    // Trigger waitlist processing if slots were increased
    if (availableSlots !== undefined) {
      const scheduledClassOld = await ScheduledClass.findById(scid);
      if (scheduledClassOld && Number(availableSlots) > scheduledClassOld.availableSlots) {
        await WaitlistService.processWaitlist(scid);
      }
    }

    if (newClass) {
      const moved =
        previousStartTime?.getTime() !== (newClass as IScheduledClass).startTime.getTime();
      for (const coach of shadowCoaches) {
        // Coaches already on the class only hear about it again when its time changed.
        if (moved || !previousShadowCoachIds.includes(String(coach._id))) {
          await ShadowCoachService.notifyClassAssignment(coach._id as Types.ObjectId, newClass);
        }
      }
    }

    return newClass;
  }

  static async getDayAttendance(date: string, slim: boolean = false) {
    const userFields = slim ? SLIM_USER_FIELDS : NO_USER_SECRETS;
    const startOfDay = new Date(date);
    startOfDay.setUTCHours(0, 0, 0, 0);

    const endOfDay = new Date(date);
    endOfDay.setUTCHours(23, 59, 59, 999);

    const dailyAttendance = await DailyAttendance.find({
      date: { $gte: startOfDay, $lte: endOfDay },
    })
      .populate({ path: "ptAttendance.uid", select: userFields })
      .populate({
        path: "ptAttendance.locationId",
        select: "branchName location",
      })
      .populate({ path: "openGymAttendance.uid", select: userFields })
      .populate({
        path: "openGymAttendance.locationId",
        select: "branchName location",
      })
      .populate({ path: "openGymAttendance.invitedBy", select: "name phoneNumber" })
      .lean();
    return dailyAttendance;
  }

  static async confirmAttendance(
    scid: string,
    data: { confirmedCount: number; hasMissingPlace?: boolean; notes?: string },
    io?: any,
    targetLocationId?: string | null,
    confirmedByUserId?: Types.ObjectId
  ): Promise<any> {
    if (!scid || !Types.ObjectId.isValid(scid)) {
      throw new NotFoundError("CLASS_NOT_FOUND", "Scheduled class not found", { scid });
    }

    await this.assertSessionAtLocation(scid, targetLocationId);

    const scheduledClass = await ScheduledClass.findById(scid);
    if (!scheduledClass) {
      throw new NotFoundError("CLASS_NOT_FOUND", "Scheduled class not found", { scid });
    }

    const count = Math.max(0, Math.floor(Number(data.confirmedCount) || 0));
    // Compare against actual scanned-in attendees (member SUCCESS scans + attended/paid Walk-Ins)
    const memberSuccessScanCount = scheduledClass.scans.filter((s: any) => s.status === true).length;
    const walkInAttendedCount = await NonUserBooking.countDocuments({
      scid: scheduledClass._id,
      status: { $in: ["ATTENDED", "PAID", "FOC"] },
    });
    const successScanCount = memberSuccessScanCount + walkInAttendedCount;
    const hasMissingPlace =
      typeof data.hasMissingPlace === "boolean"
        ? data.hasMissingPlace
        : count !== successScanCount;

    scheduledClass.attendanceConfirmation = {
      confirmed: true,
      confirmedCount: count,
      hasMissingPlace,
      confirmedAt: new Date(),
      confirmedBy: confirmedByUserId,
      notes: data.notes?.trim() ?? "",
    };

    await scheduledClass.save();

    if (io) {
      io.emit("ATTENDANCE-CONFIRMED", {
        scheduledClassId: scid,
        attendanceConfirmation: scheduledClass.attendanceConfirmation,
      });
      io.emit("SUCCESS-SCAN");
    }

    return scheduledClass;
  }
}

