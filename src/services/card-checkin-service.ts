import { Types } from "mongoose";
// Same type BookingsService uses for the socket.io server it is handed.
import { Server } from "http";
import AccessCard, { IAccessCard } from "../models/accessCard";
import CardEntry, {
  CardDoor,
  ICardEntry,
  ICheckInOption,
} from "../models/cardEntry";
import DailyAttendance from "../models/dailyAttendance";
import Location from "../models/location";
import Member from "../models/member";
import Package from "../models/package";
import ScheduledClass from "../models/scheduledClass";
import User from "../models/user";
import {
  ApiError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../core/ApiError";
import { BookingsService } from "./bookings-service";
import { NotificationsService } from "./notifications-service";
import { ScanPayload } from "../utils/scan-payload";
import { runInTransaction } from "../utils/transaction";
import { memberPackageGrantsAccessAtLocation } from "../utils/open-gym-location";
import {
  cairoDayRange,
  isPackageExpired,
  isPackageNotStarted,
} from "../utils/timezone";
import {
  CandidateClass,
  CHOICE_TTL_MS,
  CLASS_CHECKIN_EARLIEST_MS,
  CLASS_CHECKIN_LATEST_MS,
  CLASS_WINDOW_MESSAGES,
  OPEN_GYM_CLASS_CATEGORIES,
  OPTION_KEYS,
  REPEAT_TAP_MS,
  cardCodeLookupValues,
  classOptionKey,
  classesInCheckInWindow,
  generateAccessCardCode,
  normalizeCardCode,
} from "../utils/access-card";
import logger from "../config/logger";

export const CHECKIN_CHOICE_PUSH_TYPE = "CHECKIN_CHOICE";

export interface CheckInMember {
  uid: string;
  name: string;
  phoneNumber?: string;
}

export interface CheckInOptionView {
  key: string;
  type: "CLASS" | "PT" | "OPEN_GYM";
  scid?: string;
  title: string;
  startTime?: Date;
}

export interface CardScanResult {
  status: "SUCCESS" | "FAILED" | "AWAITING_CHOICE";
  member: CheckInMember;
  entryId?: string;
  /** What the tap was counted as, once known. */
  checkedInTo?: CheckInOptionView;
  /** The choices sent to the member's phone (AWAITING_CHOICE). */
  options?: CheckInOptionView[];
  expiresAt?: Date;
  /** A second tap right after a recorded one: nothing new was recorded. */
  repeat?: boolean;
  errorCode?: string;
  message?: string;
}

interface HeldPackage {
  pkgId?: Types.ObjectId;
  status?: string;
  pkgStartDate?: Date;
  pkgEndDate?: Date;
  remainingClasses?: number;
  locationId?: Types.ObjectId | null;
}

interface MemberSnapshot {
  packages?: HeldPackage[];
  bookings?: { scid?: Types.ObjectId }[];
  attendance?: { scid?: Types.ObjectId }[];
}

function toView(o: ICheckInOption): CheckInOptionView {
  return {
    key: o.key,
    type: o.type,
    scid: o.scid ? o.scid.toString() : undefined,
    title: o.title,
    startTime: o.startTime ?? undefined,
  };
}

function isUsableNow(p: HeldPackage, now: Date): boolean {
  return (
    p.status === "ACTIVE" &&
    Boolean(p.pkgEndDate) &&
    !isPackageExpired(p.pkgEndDate as Date, now) &&
    !(p.pkgStartDate && isPackageNotStarted(p.pkgStartDate, now))
  );
}

async function loadCheckInMember(uid: string): Promise<CheckInMember> {
  const user = await User.findById(uid).select("name phoneNumber");
  const u = user as { name?: string; phoneNumber?: string } | null;
  return {
    uid,
    name: u?.name ?? "Unknown member",
    phoneNumber: u?.phoneNumber,
  };
}

function errorInfo(err: unknown): { errorCode: string; message: string } {
  if (err instanceof ApiError) return { errorCode: err.code, message: err.message };
  throw err;
}

export class CardCheckInService {
  // ---------------------------------------------------------------------
  // Branch mode
  // ---------------------------------------------------------------------

  static async isAccessCardLocation(
    locationId: string | Types.ObjectId | undefined | null,
  ): Promise<boolean> {
    if (!locationId || !Types.ObjectId.isValid(locationId.toString())) {
      return false;
    }
    const loc = await Location.findById(locationId).select("checkInMode");
    return (loc as { checkInMode?: string } | null)?.checkInMode === "ACCESS_CARD";
  }

  /**
   * At ACCESS_CARD branches members check in by tapping their card, so the
   * branch's open gym and class QR codes are refused. PT keeps its QR.
   */
  static async assertQrScanAllowed(payload: ScanPayload): Promise<void> {
    let locationId: string | Types.ObjectId | undefined;
    if (payload.type === "branch_open_gym") {
      locationId = payload.locationId;
    } else if (payload.type === "scheduled_class") {
      const sc = await ScheduledClass.findById(payload.scheduledClassId).select(
        "locationId",
      );
      locationId = (sc as { locationId?: Types.ObjectId } | null)?.locationId;
    } else {
      return;
    }
    if (await CardCheckInService.isAccessCardLocation(locationId)) {
      throw new ForbiddenError(
        "USE_ACCESS_CARD",
        "This branch uses access cards. Please tap your card at the entrance.",
        { locationId: locationId?.toString() },
      );
    }
  }

  private static async assertCardCheckInLocation(
    locationId: string,
  ): Promise<void> {
    if (!locationId || !Types.ObjectId.isValid(locationId)) {
      throw new BadRequestError("INVALID_LOCATION", "A valid branch is required");
    }
    const loc = await Location.findById(locationId).select("checkInMode");
    if (!loc) {
      throw new BadRequestError("INVALID_LOCATION", "Branch not found");
    }
    if ((loc as { checkInMode?: string }).checkInMode !== "ACCESS_CARD") {
      throw new ForbiddenError(
        "CARD_CHECKIN_NOT_ENABLED",
        "This branch does not use access cards.",
        { locationId },
      );
    }
  }

  // ---------------------------------------------------------------------
  // Card tap
  // ---------------------------------------------------------------------

  static async findCardByCode(rawCode: unknown): Promise<IAccessCard> {
    const code = normalizeCardCode(rawCode);
    if (!code) throw new BadRequestError("CARD_NOT_FOUND", "No card number given");
    const cards = await AccessCard.find({
      code: { $in: cardCodeLookupValues(code) },
    });
    const card = cards.find((c) => c.status === "ACTIVE") ?? cards[0];
    if (!card) {
      throw new NotFoundError("CARD_NOT_FOUND", "This card is not registered.");
    }
    if (card.status !== "ACTIVE") {
      throw new ForbiddenError(
        "CARD_REVOKED",
        "This card has been revoked. Please issue the member a new card.",
      );
    }
    return card;
  }

  /**
   * One card for everything; each tap is logged as an entry. Which reader was
   * tapped decides what it can count as:
   * - CLASS door: the member's booked class in the window (1 h before start
   *   to 30 min after). Several fit: the nearest one.
   * - ENTRANCE: PT and/or open gym. Both possible: the member's phone asks
   *   which one (staff can answer instead). Neither, but the member holds a
   *   package (e.g. class sessions only): the entry is logged, nothing charged.
   * - Nothing possible: refused, with the reason.
   * Recording uses the existing attendance code, so packages, records and
   * Scans Monitor events are unchanged.
   */
  static async scanCard(params: {
    code: unknown;
    locationId: string;
    door?: CardDoor;
    io: Server;
    now?: Date;
  }): Promise<CardScanResult> {
    const { code, locationId, io } = params;
    const door = params.door ?? "ENTRANCE";
    const now = params.now ?? new Date();
    if (door !== "ENTRANCE" && door !== "CLASS") {
      throw new BadRequestError("INVALID_DOOR", "door must be ENTRANCE or CLASS");
    }
    await CardCheckInService.assertCardCheckInLocation(locationId);
    const card = await CardCheckInService.findCardByCode(code);
    const uid = card.uid.toString();
    const member = await loadCheckInMember(uid);

    // A tap while a question is open, or right after a recorded tap, is the
    // same visit: answer with that entry instead of starting another.
    const open = await CardEntry.findOne({
      uid: card.uid,
      locationId: new Types.ObjectId(locationId),
      door,
      status: "AWAITING_CHOICE",
      expiresAt: { $gt: now },
    }).sort({ tappedAt: -1 });
    if (open) {
      return {
        status: "AWAITING_CHOICE",
        member,
        entryId: String(open._id),
        options: open.options.map(toView),
        expiresAt: open.expiresAt ?? undefined,
      };
    }
    const recent = await CardEntry.findOne({
      uid: card.uid,
      locationId: new Types.ObjectId(locationId),
      door,
      status: { $in: ["RECORDED", "PENDING_CLASS"] },
      tappedAt: { $gte: new Date(now.getTime() - REPEAT_TAP_MS) },
    }).sort({ tappedAt: -1 });
    if (recent) {
      const chosen = recent.options.find((o) => o.key === recent.chosenKey);
      return {
        status: "SUCCESS",
        member,
        entryId: String(recent._id),
        checkedInTo: chosen ? toView(chosen) : undefined,
        repeat: true,
      };
    }

    const built = await CardCheckInService.buildOptions(uid, locationId, now, door);

    // Entrance tap with a booked class coming up: probably the walk to the
    // class. Charge nothing yet. The class door tap closes it; if none comes
    // by the end of the class window, settlePendingEntrances counts it as a
    // plain entrance tap (open gym / PT) at the original tap time.
    if (door === "ENTRANCE" && built.classWindowEnd) {
      const message =
        "Entry logged. Tap the class door reader to check in to your class.";
      const entry = await CardEntry.create({
        uid: card.uid,
        cardId: card._id,
        locationId: new Types.ObjectId(locationId),
        door,
        tappedAt: now,
        options: built.options,
        status: "PENDING_CLASS",
        expiresAt: built.classWindowEnd,
        message,
      });
      return { status: "SUCCESS", member, entryId: String(entry._id), message };
    }

    const result = await CardCheckInService.settle({
      uid,
      cardId: card._id as Types.ObjectId,
      locationId,
      door,
      tappedAt: now,
      now,
      member,
      io,
      ...built,
    });

    if (door === "CLASS" && result.status === "SUCCESS" && result.checkedInTo) {
      // The entrance tap on the way in was for this class, not open gym.
      await CardEntry.updateMany(
        {
          uid: card.uid,
          locationId: new Types.ObjectId(locationId),
          door: "ENTRANCE",
          status: "PENDING_CLASS",
        },
        {
          $set: {
            status: "RECORDED",
            chosenKey: result.checkedInTo.key,
            resolvedBy: "AUTO",
            resolvedAt: now,
            expiresAt: null,
            message: `Came in for ${result.checkedInTo.title}`,
          },
        },
      );
    }
    return result;
  }

  /**
   * Turns a tap's possibilities into an outcome and logs it: nothing possible
   * (logged pass or refusal), one (recorded), or PT + open gym (the member's
   * phone is asked). With existingId it fills in an existing entry (a delayed
   * entrance tap) instead of creating one.
   */
  private static async settle(ctx: {
    uid: string;
    cardId: Types.ObjectId;
    locationId: string;
    door: CardDoor;
    tappedAt: Date;
    now: Date;
    member: CheckInMember;
    io: Server;
    options: ICheckInOption[];
    classReason?: "NO_BOOKING" | "TOO_EARLY" | "TOO_LATE";
    openGymDoneToday: boolean;
    hasBookingHere: boolean;
    existingId?: Types.ObjectId;
  }): Promise<CardScanResult> {
    const { uid, locationId, door, tappedAt, now, member, io, options } = ctx;
    const save = async (fields: Record<string, unknown>): Promise<string> => {
      if (ctx.existingId) {
        await CardEntry.updateOne(
          { _id: ctx.existingId },
          { $set: { options, expiresAt: null, ...fields } },
        );
        return String(ctx.existingId);
      }
      const entry = await CardEntry.create({
        uid: new Types.ObjectId(uid),
        cardId: ctx.cardId,
        locationId: new Types.ObjectId(locationId),
        door,
        tappedAt,
        options,
        ...fields,
      });
      return String(entry._id);
    };

    if (options.length === 0) {
      if (door === "ENTRANCE" && (ctx.openGymDoneToday || ctx.hasBookingHere)) {
        // Back in later the same day, or a class-sessions-only member passing
        // through: log the entry, charge nothing.
        const message = ctx.openGymDoneToday
          ? "Already checked in to open gym today"
          : "Entry logged. Tap the class door reader to check in to your class.";
        const entryId = await save({
          status: "RECORDED",
          resolvedBy: "AUTO",
          resolvedAt: now,
          message,
        });
        return {
          status: "SUCCESS",
          member,
          entryId,
          repeat: ctx.openGymDoneToday || undefined,
          message,
        };
      }
      if (door === "CLASS") {
        // Stepped out and back in: already checked in to the class.
        const earlier = await CardEntry.findOne({
          uid: new Types.ObjectId(uid),
          locationId: new Types.ObjectId(locationId),
          door: "CLASS",
          status: "RECORDED",
          tappedAt: {
            $gte: new Date(
              now.getTime() - CLASS_CHECKIN_EARLIEST_MS - CLASS_CHECKIN_LATEST_MS,
            ),
          },
        }).sort({ tappedAt: -1 });
        if (earlier) {
          const chosen = earlier.options.find((o) => o.key === earlier.chosenKey);
          return {
            status: "SUCCESS",
            member,
            entryId: String(earlier._id),
            checkedInTo: chosen ? toView(chosen) : undefined,
            repeat: true,
            message: "Already checked in to your class",
          };
        }
      }
      const message =
        door === "CLASS"
          ? ctx.classReason && ctx.classReason !== "NO_BOOKING"
            ? CLASS_WINDOW_MESSAGES[ctx.classReason]
            : "No booked class at this branch right now."
          : "No active package at this branch.";
      const entryId = await save({
        status: "FAILED",
        errorCode: "NOTHING_TO_CHECK_IN",
        message,
      });
      io.emit("FAILED-SCAN", {
        code: "NOTHING_TO_CHECK_IN",
        message,
        member: member.name,
        locationId,
      });
      return {
        status: "FAILED",
        member,
        entryId,
        errorCode: "NOTHING_TO_CHECK_IN",
        message,
      };
    }

    if (options.length === 1) {
      const option = options[0];
      try {
        await CardCheckInService.recordOption(
          uid,
          locationId,
          option,
          io,
          ctx.existingId ? tappedAt : undefined,
        );
      } catch (err) {
        const info = errorInfo(err);
        const entryId = await save({
          status: "FAILED",
          chosenKey: option.key,
          ...info,
        });
        return {
          status: "FAILED",
          member,
          entryId,
          checkedInTo: toView(option),
          ...info,
        };
      }
      const entryId = await save({
        status: "RECORDED",
        chosenKey: option.key,
        resolvedBy: "AUTO",
        resolvedAt: new Date(),
      });
      return {
        status: "SUCCESS",
        member,
        entryId,
        checkedInTo: toView(option),
      };
    }

    const expiresAt = new Date(now.getTime() + CHOICE_TTL_MS);
    const entryId = await save({ status: "AWAITING_CHOICE", expiresAt });
    const views = options.map(toView);
    io.emit("CARD-ENTRY-AWAITING", {
      entryId,
      member: member.name,
      uid,
      locationId,
      options: views,
      expiresAt,
    });
    NotificationsService.notifyUsers(
      [uid],
      "What are you attending today?",
      "You're checked in. Tap to tell us if it's PT or open gym.",
      { type: CHECKIN_CHOICE_PUSH_TYPE, entryId },
    ).catch((err) =>
      logger.error("Failed to send check-in choice push", {
        uid,
        entryId,
        error: (err as Error)?.message,
      }),
    );
    return {
      status: "AWAITING_CHOICE",
      member,
      entryId,
      options: views,
      expiresAt,
    };
  }

  /**
   * What a tap could count as right now.
   * - CLASS door: the booked class in the window starting nearest to now.
   * - ENTRANCE: PT if the member has a PT package with sessions left, and
   *   open gym if they have open gym access here and haven't used it today.
   */
  static async buildOptions(
    uid: string,
    locationId: string,
    now: Date,
    door: CardDoor = "ENTRANCE",
  ): Promise<{
    options: ICheckInOption[];
    classReason?: "NO_BOOKING" | "TOO_EARLY" | "TOO_LATE";
    openGymDoneToday: boolean;
    /** Has a class booked at this branch today-ish: may pass the entrance. */
    hasBookingHere: boolean;
    /** ENTRANCE: a booked class is in its window; the tap waits until this. */
    classWindowEnd?: Date;
  }> {
    const memberDoc = (await Member.findOne({ uid }).select(
      "packages bookings.scid attendance.scid",
    )) as MemberSnapshot | null;

    const booked = await CardCheckInService.findBookedClasses(
      memberDoc,
      locationId,
      now,
    );
    const held = (memberDoc?.packages ?? []).filter((p) => isUsableNow(p, now));
    const hasBookingHere = booked.classes.length > 0;
    const window = classesInCheckInWindow(booked.classes, now);

    if (door === "CLASS") {
      const t = now.getTime();
      const nearest = window.classes.reduce<CandidateClass | undefined>(
        (best, c) =>
          !best ||
          Math.abs(c.startTime.getTime() - t) <
            Math.abs(best.startTime.getTime() - t)
            ? c
            : best,
        undefined,
      );
      const options: ICheckInOption[] = nearest
        ? [
            {
              key: classOptionKey(nearest.scid),
              type: "CLASS",
              scid: new Types.ObjectId(nearest.scid),
              title: booked.titles.get(nearest.scid) ?? "Class",
              startTime: nearest.startTime,
            },
          ]
        : [];
      return {
        options,
        classReason: window.reason,
        openGymDoneToday: false,
        hasBookingHere,
      };
    }

    const options: ICheckInOption[] = [];
    if (held.length > 0) {
      const ptPackages = await Package.find({
        category: "PERSONAL_TRAINING",
        _id: { $in: held.map((p) => p.pkgId) },
      }).select("_id");
      const ptIds = new Set(ptPackages.map((p) => String(p._id)));
      if (
        held.some(
          (p) => ptIds.has(String(p.pkgId)) && (p.remainingClasses ?? 0) > 0,
        )
      ) {
        options.push({ key: OPTION_KEYS.PT, type: "PT", title: "Personal Training" });
      }
    }

    const openGymDoneToday = await DailyAttendance.hasSuccessfulOpenGymToday(
      uid,
      locationId,
    );
    if (!openGymDoneToday) {
      let openGym = booked.hasWorkspaceBooking;
      if (!openGym && held.length > 0) {
        const spaceIds = new Set(await Package.getSpaceWalkPackageIds());
        const spaceHeld = held.filter((p) => spaceIds.has(String(p.pkgId)));
        if (spaceHeld.length > 0) {
          const catalog = await Package.find({
            _id: { $in: spaceHeld.map((p) => p.pkgId) },
          }).select("locationId");
          const catalogLoc = new Map(
            catalog.map((c) => [
              String(c._id),
              (c as { locationId?: Types.ObjectId }).locationId,
            ]),
          );
          openGym = spaceHeld.some((p) =>
            memberPackageGrantsAccessAtLocation(
              p.locationId,
              catalogLoc.get(String(p.pkgId)),
              locationId,
            ),
          );
        }
      }
      if (openGym) {
        options.push({
          key: OPTION_KEYS.OPEN_GYM,
          type: "OPEN_GYM",
          title: "Open Gym",
        });
      }
    }

    const classWindowEnd = window.classes.length
      ? new Date(
          Math.max(...window.classes.map((c) => c.startTime.getTime())) +
            CLASS_CHECKIN_LATEST_MS,
        )
      : undefined;
    return { options, openGymDoneToday, hasBookingHere, classWindowEnd };
  }

  /**
   * The member's booked, not yet attended classes at this branch that start
   * within a few hours of now. Open gym "classes" (workspace bookings) are not
   * classes here; they only tell us the member may use open gym.
   */
  static async findBookedClasses(
    memberDoc: MemberSnapshot | null,
    locationId: string,
    now: Date,
  ): Promise<{
    classes: CandidateClass[];
    titles: Map<string, string>;
    hasWorkspaceBooking: boolean;
  }> {
    const empty = {
      classes: [],
      titles: new Map<string, string>(),
      hasWorkspaceBooking: false,
    };
    if (!memberDoc) return empty;
    const attended = new Set(
      (memberDoc.attendance ?? []).map((a) => a.scid?.toString()),
    );
    const bookedIds = (memberDoc.bookings ?? [])
      .map((b) => b.scid?.toString())
      .filter((id): id is string => Boolean(id) && !attended.has(id as string));
    if (bookedIds.length === 0) return empty;

    // Wider than the window itself, so the result can say "too early" or
    // "too late" instead of "no booking".
    const SPAN_MS = 6 * 60 * 60 * 1000;
    const scheduled = (await ScheduledClass.find({
      _id: { $in: bookedIds.map((id) => new Types.ObjectId(id)) },
      locationId: new Types.ObjectId(locationId),
      startTime: {
        $gte: new Date(now.getTime() - CLASS_CHECKIN_LATEST_MS - SPAN_MS),
        $lte: new Date(now.getTime() + CLASS_CHECKIN_EARLIEST_MS + SPAN_MS),
      },
    })
      .populate("cid", "title category")
      .select("cid startTime")) as unknown as {
      _id: Types.ObjectId;
      startTime: Date;
      cid?: { title?: string; category?: string };
    }[];

    const classes: CandidateClass[] = [];
    const titles = new Map<string, string>();
    let hasWorkspaceBooking = false;
    for (const sc of scheduled) {
      if (OPEN_GYM_CLASS_CATEGORIES.includes(sc.cid?.category ?? "")) {
        hasWorkspaceBooking = true;
        continue;
      }
      const scid = sc._id.toString();
      classes.push({ scid, startTime: sc.startTime });
      titles.set(scid, sc.cid?.title ?? "Class");
    }
    return { classes, titles, hasWorkspaceBooking };
  }

  /** Records one option through the existing attendance code. */
  private static async recordOption(
    uid: string,
    locationId: string,
    option: ICheckInOption,
    io: Server,
    /** When the member came in, if this is settled later (open gym only). */
    at?: Date,
  ): Promise<void> {
    if (option.type === "CLASS" && option.scid) {
      const scid = option.scid.toString();
      await BookingsService.runMemberScan(
        uid,
        { type: "scheduled_class", scheduledClassId: scid },
        io,
        () => BookingsService.recordAttendance(uid, scid, io),
      );
      return;
    }
    if (option.type === "PT") {
      await BookingsService.runMemberScan(
        uid,
        { type: "branch_pt", locationId },
        io,
        () => BookingsService.recordPtAttendance(uid, io, locationId),
      );
      return;
    }
    await BookingsService.runMemberScan(
      uid,
      { type: "branch_open_gym", locationId },
      io,
      () =>
        at
          ? BookingsService.recordOpenGymAttendance(uid, io, locationId, { at })
          : BookingsService.recordOpenGymAttendance(uid, io, locationId),
    );
  }

  // ---------------------------------------------------------------------
  // Answering "what are you attending?"
  // ---------------------------------------------------------------------

  /**
   * Records the chosen option for an entry. Members (byUid set) can answer
   * only their own entries; staff can answer any, also after it went
   * unanswered.
   */
  static async resolveEntry(params: {
    entryId: string;
    key: unknown;
    resolvedBy: "MEMBER" | "STAFF";
    byUid?: string;
    staffId?: string;
    io: Server;
  }): Promise<CardScanResult> {
    const { entryId, resolvedBy, byUid, staffId, io } = params;
    const notFound = () =>
      new NotFoundError("CHECKIN_NOT_FOUND", "This check-in was not found.");
    if (!Types.ObjectId.isValid(entryId)) throw notFound();
    const entry = await CardEntry.findById(entryId);
    if (!entry || (byUid && entry.uid.toString() !== byUid)) throw notFound();

    const answerable =
      entry.status === "AWAITING_CHOICE" ||
      (entry.status === "UNANSWERED" && resolvedBy === "STAFF");
    if (!answerable) {
      throw new ConflictError(
        "CHECKIN_CLOSED",
        entry.status === "RECORDED"
          ? "This check-in was already answered."
          : entry.status === "UNANSWERED"
            ? "Time to answer has run out. Please ask the front desk."
            : "This check-in is closed.",
      );
    }
    const option = entry.options.find((o) => o.key === params.key);
    if (!option) {
      throw new BadRequestError(
        "INVALID_CHOICE",
        "That is not one of the choices for this check-in.",
      );
    }

    // Claim it first, so the member and the desk can't both record it.
    const previousStatus = entry.status;
    const claimed = await CardEntry.findOneAndUpdate(
      { _id: entry._id, status: previousStatus },
      {
        $set: {
          status: "RECORDED",
          chosenKey: option.key,
          resolvedBy,
          resolvedByUser:
            staffId && Types.ObjectId.isValid(staffId)
              ? new Types.ObjectId(staffId)
              : null,
          resolvedAt: new Date(),
        },
      },
      { new: true },
    );
    if (!claimed) {
      throw new ConflictError(
        "CHECKIN_CLOSED",
        "This check-in was already answered.",
      );
    }

    const uid = entry.uid.toString();
    const locationId = entry.locationId.toString();
    try {
      await CardCheckInService.recordOption(uid, locationId, option, io);
    } catch (err) {
      // Let them choose again (e.g. another class).
      await CardEntry.updateOne(
        { _id: entry._id, status: "RECORDED" },
        {
          $set: {
            status: previousStatus,
            chosenKey: null,
            resolvedBy: null,
            resolvedByUser: null,
            resolvedAt: null,
          },
        },
      );
      throw err;
    }

    const member = await loadCheckInMember(uid);
    io.emit("CARD-ENTRY-RESOLVED", {
      entryId,
      member: member.name,
      uid,
      locationId,
      checkedInTo: toView(option),
      resolvedBy,
    });
    return {
      status: "SUCCESS",
      member,
      entryId,
      checkedInTo: toView(option),
    };
  }

  /** Staff dismiss an entry that is waiting for an answer. Nothing is recorded. */
  static async cancelEntry(entryId: string, io: Server): Promise<void> {
    if (!Types.ObjectId.isValid(entryId)) {
      throw new NotFoundError("CHECKIN_NOT_FOUND", "This check-in was not found.");
    }
    const entry = await CardEntry.findOneAndUpdate(
      {
        _id: new Types.ObjectId(entryId),
        status: { $in: ["AWAITING_CHOICE", "UNANSWERED"] },
      },
      { $set: { status: "CANCELLED", resolvedAt: new Date() } },
      { new: true },
    );
    if (!entry) {
      throw new NotFoundError(
        "CHECKIN_NOT_FOUND",
        "No open check-in with this id.",
      );
    }
    io.emit("CARD-ENTRY-CANCELLED", {
      entryId,
      uid: entry.uid.toString(),
      locationId: entry.locationId.toString(),
    });
  }

  /**
   * Entrance taps that waited for a class door tap that never came: count
   * them as plain entrance taps (open gym / PT / phone question) at the
   * original tap time. Run on a timer.
   */
  static async settlePendingEntrances(io: Server, now = new Date()): Promise<number> {
    const due = await CardEntry.find({
      status: "PENDING_CLASS",
      expiresAt: { $lte: now },
    });
    let count = 0;
    for (const e of due) {
      // Claim it (clear expiresAt) so an overlapping timer run skips it.
      const claimed = await CardEntry.findOneAndUpdate(
        { _id: e._id, status: "PENDING_CLASS", expiresAt: e.expiresAt },
        { $set: { expiresAt: null } },
      );
      if (!claimed) continue;
      const uid = e.uid.toString();
      const locationId = e.locationId.toString();
      try {
        const openGymDoneToday = await DailyAttendance.hasSuccessfulOpenGymToday(
          uid,
          locationId,
        );
        await CardCheckInService.settle({
          uid,
          cardId: e.cardId,
          locationId,
          door: "ENTRANCE",
          tappedAt: e.tappedAt,
          now,
          member: await loadCheckInMember(uid),
          io,
          options: e.options.filter(
            (o) => !(openGymDoneToday && o.type === "OPEN_GYM"),
          ),
          openGymDoneToday,
          hasBookingHere: true,
          existingId: e._id as Types.ObjectId,
        });
        count++;
      } catch (err) {
        logger.error("Failed to settle a pending entrance tap", {
          entryId: String(e._id),
          error: (err as Error)?.message,
        });
      }
    }
    return count;
  }

  /** Questions nobody answered in time go to staff. Run on a timer. */
  static async markUnanswered(io: Server, now = new Date()): Promise<number> {
    const stale = await CardEntry.find({
      status: "AWAITING_CHOICE",
      expiresAt: { $lte: now },
    }).select("_id uid locationId");
    let count = 0;
    for (const e of stale) {
      const res = await CardEntry.updateOne(
        { _id: e._id, status: "AWAITING_CHOICE" },
        { $set: { status: "UNANSWERED" } },
      );
      if (res.modifiedCount > 0) {
        count++;
        io.emit("CARD-ENTRY-UNANSWERED", {
          entryId: String(e._id),
          uid: e.uid.toString(),
          locationId: e.locationId.toString(),
        });
      }
    }
    return count;
  }

  /** The member's open question, for the app. */
  static async getMemberPending(uid: string) {
    if (!Types.ObjectId.isValid(uid)) return null;
    const entry = await CardEntry.findOne({
      uid: new Types.ObjectId(uid),
      status: "AWAITING_CHOICE",
      expiresAt: { $gt: new Date() },
    }).sort({ tappedAt: -1 });
    if (!entry) return null;
    return {
      entryId: String(entry._id),
      tappedAt: entry.tappedAt,
      expiresAt: entry.expiresAt,
      options: entry.options.map(toView),
    };
  }

  /** A branch's card taps for one Cairo day, newest first, for the desk. */
  static async listEntries(locationId: string, date?: string) {
    if (!locationId || !Types.ObjectId.isValid(locationId)) {
      throw new BadRequestError("INVALID_LOCATION", "A valid branch is required");
    }
    const { start, end } = cairoDayRange(date || new Date());
    const entries = (await CardEntry.find({
      locationId: new Types.ObjectId(locationId),
      tappedAt: { $gte: start, $lte: end },
    })
      .sort({ tappedAt: -1 })
      .populate("uid", "name phoneNumber")) as unknown as (ICardEntry & {
      uid: { _id: Types.ObjectId; name?: string; phoneNumber?: string } | null;
    })[];
    return entries.map((e) => {
      const chosen = e.options.find((o) => o.key === e.chosenKey);
      return {
        entryId: String(e._id),
        member: {
          uid: e.uid?._id?.toString(),
          name: e.uid?.name ?? "Unknown member",
          phoneNumber: e.uid?.phoneNumber,
        },
        tappedAt: e.tappedAt,
        door: e.door ?? "ENTRANCE",
        status: e.status,
        options: e.options.map(toView),
        checkedInTo: chosen ? toView(chosen) : undefined,
        resolvedBy: e.resolvedBy ?? undefined,
        expiresAt: e.expiresAt ?? undefined,
        errorCode: e.errorCode ?? undefined,
        message: e.message ?? undefined,
      };
    });
  }

  // ---------------------------------------------------------------------
  // Card management
  // ---------------------------------------------------------------------

  static async listMemberCards(uid: string) {
    if (!Types.ObjectId.isValid(uid)) {
      throw new BadRequestError("INVALID_MEMBER", "Invalid member id");
    }
    return AccessCard.find({ uid: new Types.ObjectId(uid) })
      .sort({ status: 1, issuedAt: -1 })
      .select("code status issuedAt revokedAt revokeReason");
  }

  /**
   * Issues a card and revokes the member's current one. `code` links a card
   * by its number (scan it in); without it a code is generated for printing.
   */
  static async issueCard(params: {
    uid: string;
    code?: unknown;
    staffId?: string;
  }): Promise<IAccessCard> {
    const { uid, staffId } = params;
    if (!Types.ObjectId.isValid(uid)) {
      throw new BadRequestError("INVALID_MEMBER", "Invalid member id");
    }
    const user = await User.findById(uid).select("_id");
    if (!user) throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found");

    const linkedCode = normalizeCardCode(params.code);
    if (linkedCode) {
      const taken = await AccessCard.findOne({
        code: { $in: cardCodeLookupValues(linkedCode) },
      });
      if (taken) {
        throw new ConflictError(
          "CARD_CODE_IN_USE",
          taken.uid.toString() === uid
            ? "This card was issued to this member before and then revoked. Use a new card."
            : "This card is already registered to another member.",
        );
      }
    }

    const staff =
      staffId && Types.ObjectId.isValid(staffId)
        ? new Types.ObjectId(staffId)
        : null;
    const memberId = new Types.ObjectId(uid);

    return runInTransaction(async (session) => {
      await AccessCard.updateMany(
        { uid: memberId, status: "ACTIVE" },
        {
          $set: {
            status: "REVOKED",
            revokedAt: new Date(),
            revokedBy: staff,
            revokeReason: "REISSUED",
          },
        },
        { session },
      );
      const [card] = await AccessCard.create(
        [
          {
            uid: memberId,
            code: linkedCode || generateAccessCardCode(),
            status: "ACTIVE",
            issuedAt: new Date(),
            issuedBy: staff,
          },
        ],
        { session },
      );
      return card;
    });
  }

  static async revokeCard(params: {
    cardId: string;
    staffId?: string;
    reason?: unknown;
  }): Promise<IAccessCard> {
    if (!Types.ObjectId.isValid(params.cardId)) {
      throw new NotFoundError("CARD_NOT_FOUND", "Card not found");
    }
    const reason =
      typeof params.reason === "string" && params.reason.trim()
        ? params.reason.trim().slice(0, 200)
        : "REVOKED";
    const card = await AccessCard.findOneAndUpdate(
      { _id: new Types.ObjectId(params.cardId), status: "ACTIVE" },
      {
        $set: {
          status: "REVOKED",
          revokedAt: new Date(),
          revokedBy:
            params.staffId && Types.ObjectId.isValid(params.staffId)
              ? new Types.ObjectId(params.staffId)
              : null,
          revokeReason: reason,
        },
      },
      { new: true },
    );
    if (!card) {
      throw new NotFoundError("CARD_NOT_FOUND", "No active card with this id");
    }
    return card;
  }
}
