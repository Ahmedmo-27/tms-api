import mongoose, {
  Model,
  Schema,
  Document,
  Types,
  ClientSession,
} from "mongoose";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../core/ApiError";
import logger from "../config/logger";
import { Server } from "http";
import Package, {
  isUnlimitedSpaceAccess,
  spaceAccessPriority,
  resolvePackageAllowedFreezeDays,
  resolvePackageMaxBooked,
} from "./package";
import ScheduledClass from "./scheduledClass";
import { memberPackageGrantsAccessAtLocation } from "../utils/open-gym-location";
import { SCAN_ERROR_MESSAGES } from "../utils/error-messages";
import {
  bookingPackageErrorMessage,
  resolveBookingPackageFailure,
  type BookingPackageSkipReason,
  type BookingAudience,
} from "../utils/booking-package-errors";
import {
  activeEndDateBound,
  cairoDayRange,
  isPackageExpired,
  isPackageNotStarted,
} from "../utils/timezone";

interface IAttendance {
  scid: Types.ObjectId;
}

interface IPtAttendance {
  pkgId: Types.ObjectId;
  attendanceTime: Date;
  date: string;
}

export interface IAdjustmentRecord {
  date: Date;
  reason?: string;
  attendanceDate?: Date;
  className?: string;
  amount: number;
  type: "ADD" | "DEDUCT";
  source:
    | "BOOKING"
    | "PT_ATTENDANCE"
    | "SPACE_WALK"
    | "ADMIN"
    | "COACH"
    | "ATTENDANCE"
    | "MEMBER_CANCELLATION"
    | "FRONTDESK_CANCELLATION";
}

export interface IClassRestrictionRecord {
  cid: Types.ObjectId;
  limit: Number;
  record?: [
    {
      month: String;
      remainingSessions: number;
    }
  ];
}

export interface IFreezeHistory {
  startDate: Date;
  endDate?: Date;
  durationDays: number;
  type: "STANDARD" | "EXTRA" | "ADMIN";
  reason?: string;
  approvedBy?: Types.ObjectId;
  createdAt?: Date;
}

export interface IFreezeInfo {
  isFrozen: boolean;
  freezeStartDate?: Date;
  freezeEndDate?: Date;
  allowedFreezeDays: number;
  usedFreezeDays: number;
  extraFreezeDaysApproved: number;
  freezeHistory?: IFreezeHistory[];
}

/**
 * One open gym invitation this package has paid for. The list is the balance:
 * invitations left = the catalog package's `openGymInvitations` - its length.
 */
export interface IOpenGymInvitation {
  guestName: string;
  guestPhone: string;
  usedAt: Date;
  /** Staff account that recorded it. */
  usedBy?: Types.ObjectId | null;
  /** The guest's check-in: DailyAttendance document and its open gym row. */
  dayId: Types.ObjectId;
  rowId: Types.ObjectId;
}

export interface IMemberPackageData {
  [x: string]: any;
  pkgId: Types.ObjectId;
  name: string;
  pkgStartDate: Date;
  pkgEndDate: Date;
  status: "ACTIVE" | "EXPIRED" | "DELETED" | "COMPLETED" | "FROZEN";
  remainingClasses: number;
  maxBooked?: number;
  classRestrictionsRecord?: IClassRestrictionRecord[];
  adjustmentHistory?: IAdjustmentRecord[];
  freezeInfo?: IFreezeInfo;
  locationId?: Types.ObjectId;
  openGymInvitations?: IOpenGymInvitation[];
  /** Sales account (User with role "sales"/"sales_manager") credited with this sale. */
  soldBy?: Types.ObjectId | null;
  /** When the sales attribution was last set or cleared. */
  soldByAssignedAt?: Date | null;
  /** Staff account that set the current attribution; null when set at sale time. */
  soldByAssignedBy?: Types.ObjectId | null;
}

export interface IMemberBookings {
  scid: Types.ObjectId;
  bookingTime: Date;
  isDropIn: boolean;
  paymentId?: Types.ObjectId;
  /** Set once the "missed session" push notification has been claimed/sent */
  missedNotifiedAt?: Date;
  pkgId?: Types.ObjectId;
  pkgStartDate?: Date;
}

export interface IMember extends Document {
  uid: Types.ObjectId;
  packages: IMemberPackageData[];
  bookings: IMemberBookings[];
  attendance: IAttendance[];
  ptAttendance: IPtAttendance[];
  isActive: boolean;
  /** Sales account (User with role "sales"/"sales_manager") linked to this member. */
  salesRep?: Types.ObjectId | null;
  /** When the sales rep was last assigned or cleared. */
  salesRepAssignedAt?: Date | null;
  /** Staff account that set the member's sales rep. */
  salesRepAssignedBy?: Types.ObjectId | null;
  /** Sales account credited with this member's sales (member-wide attribution). */
  soldBy?: Types.ObjectId | null;
  soldByAssignedAt?: Date | null;
  soldByAssignedBy?: Types.ObjectId | null;
  createdAt?: Date;
  updatedAt?: Date;
}

interface IMemberstatics {
  saveBooking(
    uid: string,
    validPkgs: string[],
    scid: string,
    isFree: boolean,
    isWorkSpace: boolean,
    cid: string,
    month: string,
    points: Number,
    session: ClientSession,
    className: string,
    attendanceDate: Date,
    audience?: BookingAudience,
    isAdminOverride?: boolean
  ): Promise<void>;
  saveDropIn(
    uid: string,

    scid: string,
    paymentId: string,
    session: ClientSession
  ): Promise<void>;
  recordAttendance(
    uid: string,

    scid: string,
    session: ClientSession,
    memberName: string,
    io: Server
  ): Promise<void>;
  removeClassAttendance(
    uid: string,
    scid: string,
    session: ClientSession
  ): Promise<void>;
  recordPtAttendance(
    uid: string,
    pkgIds: string[],
    session: ClientSession,
    io: Server,
    pkgName: string
  ): Promise<string | null>;
  recordSpaceWalkAttendance(
    uid: string,
    pkgIds: string[],
    session: ClientSession,
    io: Server,
    locationId?: string
  ): Promise<"NO_ACCESS_AT_LOCATION" | string | null>;
  removeBooking(
    uid: string,
    scid: string,
    pkgIds: string[],
    isDeducted: boolean,
    session: ClientSession,
    cid?: string,
    month?: string,
    source?: "MEMBER_CANCELLATION" | "FRONTDESK_CANCELLATION",
    className?: string,
    points?: number,
    attendanceDate?: Date
  ): Promise<void>;
  removeDropIn(
    uid: string,
    scid: string,
    session: ClientSession
  ): Promise<void>;
  addPackage(
    uid: string,
    pkgId: string,
    pkgName: string,
    numberOfSessions: number,
    startDate: string,
    endDate: string,
    session: ClientSession,
    classRestrictions?: IClassRestrictionRecord[],
    locationId?: string,
    soldBy?: string | null
  ): Promise<void>;
  /**
   * Idempotent package attach for staged/transfer flows.
   * Returns true when the package was newly added, false when it was already present.
   */
  addPackageIfAbsent(
    uid: string,
    pkgId: string,
    pkgName: string,
    numberOfSessions: number,
    startDate: string,
    endDate: string,
    session: ClientSession,
    classRestrictions?: IClassRestrictionRecord[],
    locationId?: string,
    soldBy?: string | null
  ): Promise<boolean>;
  hasPackageOnStartDay(
    uid: string,
    pkgId: string,
    startDate: string,
    session?: ClientSession | null
  ): Promise<boolean>;
  removePackage(
    uid: string,
    pkgId: string,
    pkgStartDate: string,
    session: ClientSession
  ): Promise<void>;
  editPackageClasses(
    uid: string,
    pkgId: string,
    pkgStartDate: string,
    newClasses: number,
    session?: ClientSession | null
  ): Promise<void>;
  editExpiryDate(
    uid: string,
    pkgId: string,
    pkgStartDate: string,
    newDate: string
  ): Promise<void>;
  pushAdjustmentRecord(
    uid: string,
    pkgId: string,
    pkgStartDate: Date,
    record: IAdjustmentRecord,
    session: ClientSession
  ): Promise<void>;
  hasPackageOnStartDay(
    uid: string,
    pkgId: string,
    startDate: string,
    session?: ClientSession | null
  ): Promise<boolean>;
}

interface IMemberMethods {}

// Define Attendance Schema
const AttendanceSchema: Schema = new Schema({
  scid: {
    type: Schema.Types.ObjectId,
    ref: "ScheduledClass",
    required: true,
  },
});

const ptAttendanceSchema: Schema = new Schema({
  pkgId: {
    type: Schema.Types.ObjectId,
    ref: "Package",
    required: true,
  },
  attendanceTime: {
    type: Date,
    required: true,
  },
  date: {
    type: String,
    required: false,
  },
});

const ClassRestrictionsRecordSchema = new Schema<IClassRestrictionRecord>({
  cid: {
    type: Schema.Types.ObjectId,
    required: true,
  },
  limit: {
    type: Number,
    required: true,
  },
  record: [
    {
      month: String,
      remainingSessions: Number,
    },
  ],
});

const AdjustmentRecordSchema = new Schema<IAdjustmentRecord>({
  date:           { type: Date, required: true },
  reason:         { type: String },
  attendanceDate: { type: Date },
  className:      { type: String },
  amount:         { type: Number, required: true },
  type:           { type: String, enum: ["ADD", "DEDUCT"], required: true },
  source:         {
    type: String,
    enum: ["BOOKING", "PT_ATTENDANCE", "SPACE_WALK", "ADMIN", "COACH", "ATTENDANCE", "MEMBER_CANCELLATION", "FRONTDESK_CANCELLATION"],
    required: true,
  },
});

const FreezeHistorySchema = new Schema<IFreezeHistory>({
  startDate: { type: Date, required: true },
  endDate: { type: Date, required: false },
  durationDays: { type: Number, required: true },
  type: {
    type: String,
    enum: ["STANDARD", "EXTRA", "ADMIN"],
    required: true,
  },
  reason: { type: String, required: false },
  approvedBy: { type: Schema.Types.ObjectId, ref: "User", required: false },
  createdAt: { type: Date, default: Date.now },
});

const FreezeInfoSchema = new Schema<IFreezeInfo>({
  isFrozen: { type: Boolean, default: false },
  freezeStartDate: { type: Date, required: false },
  freezeEndDate: { type: Date, required: false },
  allowedFreezeDays: { type: Number, default: 0 },
  usedFreezeDays: { type: Number, default: 0 },
  extraFreezeDaysApproved: { type: Number, default: 0 },
  freezeHistory: [FreezeHistorySchema],
});

const OpenGymInvitationSchema = new Schema<IOpenGymInvitation>({
  guestName: { type: String, required: true },
  guestPhone: { type: String, required: true },
  usedAt: { type: Date, required: true },
  usedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  dayId: { type: Schema.Types.ObjectId, ref: "DailyAttendance", required: true },
  rowId: { type: Schema.Types.ObjectId, required: true },
});

// Define Package Schema
const MemberPackageSchema: Schema = new Schema({
  pkgId: {
    // refers to package in package collection
    type: Schema.Types.ObjectId,
    ref: "Package",
    required: true,
  },
  name: {
    type: String,
    required: false,
  },
  pkgStartDate: {
    type: Date,
    required: true,
  },
  pkgEndDate: {
    type: Date,
    required: true,
  },
  status: {
    type: String,
    required: true,
    enum: ["ACTIVE", "EXPIRED", "DELETED", "COMPLETED", "FROZEN"],
  },
  remainingClasses: {
    type: Number,
    required: true,
  },
  classRestrictionsRecord: [ClassRestrictionsRecordSchema],
  adjustmentHistory: [AdjustmentRecordSchema],
  freezeInfo: FreezeInfoSchema,
  openGymInvitations: { type: [OpenGymInvitationSchema], default: undefined },
  locationId: {
    type: Schema.Types.ObjectId,
    ref: "Location",
    default: null,
  },
  // Sales attribution — who sold this package to the member.
  soldBy: {
    type: Schema.Types.ObjectId,
    ref: "User",
    default: null,
  },
  soldByAssignedAt: {
    type: Date,
    default: null,
  },
  soldByAssignedBy: {
    type: Schema.Types.ObjectId,
    ref: "User",
    default: null,
  },
});

const BookingSchema = new Schema({
  scid: {
    type: Schema.Types.ObjectId,
    ref: "ScheduledClass",
    required: true,
  },
  bookingTime: {
    type: Date,
    default: Date.now,
  },
  isDropIn: {
    type: Boolean,
    default: false,
  },
  paymentId: {
    type: Schema.Types.ObjectId,
    ref: "Payment",
  },
  missedNotifiedAt: {
    type: Date,
  },
  pkgId: {
    type: Schema.Types.ObjectId,
    ref: "Package",
  },
  pkgStartDate: {
    type: Date,
  },
});

type IMemberModel = Model<IMember, {}, IMemberMethods> & IMemberstatics;

// Define Member Schema
const MemberSchema: Schema<IMember, IMemberModel, IMemberMethods> = new Schema({
  uid: {
    type: Schema.Types.ObjectId,
    ref: "User",
    required: true,
  },
  packages: [MemberPackageSchema],
  bookings: [BookingSchema],
  attendance: [AttendanceSchema],
  ptAttendance: [ptAttendanceSchema],
  isActive: {
    type: Boolean,
    default: true,
  },
  // Sales rep linked to this member — packages created for this member inherit this seller.
  salesRep: {
    type: Schema.Types.ObjectId,
    ref: "User",
    default: null,
  },
  salesRepAssignedAt: {
    type: Date,
    default: null,
  },
  salesRepAssignedBy: {
    type: Schema.Types.ObjectId,
    ref: "User",
    default: null,
  },
  soldBy: {
    type: Schema.Types.ObjectId,
    ref: "User",
    default: null,
  },
  soldByAssignedAt: {
    type: Date,
    default: null,
  },
  soldByAssignedBy: {
    type: Schema.Types.ObjectId,
    ref: "User",
    default: null,
  },
}, {
  timestamps: true,
});

MemberSchema.index({ uid: 1 }, { unique: true });
MemberSchema.index({ salesRep: 1 });
// Sales attribution addresses a single sold package by its subdocument id.
MemberSchema.index({ "packages._id": 1 });
MemberSchema.index({ createdAt: -1 });
MemberSchema.index({
  "packages.pkgId": 1,
  "packages.status": 1,
  "packages.pkgEndDate": 1,
});
MemberSchema.index({ "packages.status": 1, "packages.pkgEndDate": 1 });
MemberSchema.index({ "packages.soldBy": 1, "packages.pkgStartDate": -1 });
MemberSchema.index({ "bookings.scid": 1 });
MemberSchema.index({ "bookings.paymentId": 1 }, { sparse: true });
MemberSchema.index({
  "ptAttendance.pkgId": 1,
  "ptAttendance.attendanceTime": 1,
});
MemberSchema.index({ isActive: 1 });

MemberSchema.static(
  "saveDropIn",
  async function (
    uid: string,
    scid: string,
    paymentId: string,
    session: ClientSession
  ): Promise<void> {
    const member = await this.findOne({ uid }).session(session);
    if (!member)
      throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found");
    const booking = member.bookings.find((b) => b.scid.toString() === scid);
    if (booking)
      throw new ConflictError(
        "CLASS_ALREADY_BOOKED",
        "This class is already booked"
      );
    await this.updateOne(
      {
        uid,
        "bookings.scid": { $ne: new Types.ObjectId(scid) },
      },
      {
        $push: {
          bookings: {
            scid: new Types.ObjectId(scid),
            bookingTime: new Date(),
            isDropIn: true,
            paymentId: new Types.ObjectId(paymentId),
          },
        },
      },
      {
        session,
      }
    );
  }
);

MemberSchema.static(
  "saveBooking",
  async function (
    uid: string,
    pkgs: string[],
    scid: string,
    isFree: boolean,
    isWorkSpace: boolean,
    cid: string,
    month: string,
    points: Number,
    session: ClientSession,
    className: string,
    attendanceDate: Date,
    audience: BookingAudience = "member",
    isAdminOverride: boolean = false
  ): Promise<string> {
    logger.info("DATA: ", {
      uid,
      pkgs,
      scid,
      isFree,
    });
    const member = await this.findOne({ uid }).session(session);
    if (!member) {
      throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found");
    }

    const booking = member.bookings.find((b) => b.scid.toString() === scid);

    if (booking)
      throw new ConflictError(
        "CLASS_ALREADY_BOOKED",
        audience === "admin"
          ? "This member is already booked for this class"
          : "You have already booked this class"
      );

    const hasAnyPackage = member.packages.some((p) => p.status !== "DELETED");
    const hasAnyActivePackage = member.packages.some(
      (p) => p.status === "ACTIVE"
    );
    const memberPkgs = member.packages.filter(
      (p) => pkgs.includes(p.pkgId.toString()) && p.status === "ACTIVE"
    );
    if (memberPkgs.length <= 0) {
      const now = new Date();
      const matchingAnyStatus = member.packages
        .filter(
          (p) => pkgs.includes(p.pkgId.toString()) && p.status !== "DELETED"
        )
        .sort(
          (a, b) =>
            new Date(b.pkgEndDate).getTime() - new Date(a.pkgEndDate).getTime()
        );
      if (matchingAnyStatus.length > 0) {
        const frozen = matchingAnyStatus.find(
          (p) => p.status === "FROZEN" || (p as any).freezeInfo?.isFrozen
        );
        if (frozen) {
          const freezeEnd = (frozen as any).freezeInfo?.freezeEndDate;
          const dateStr = freezeEnd
            ? new Date(freezeEnd).toLocaleDateString("en-GB", {
                day: "numeric",
                month: "short",
                year: "numeric",
              })
            : undefined;
          throw new ForbiddenError(
            "PACKAGE_FROZEN",
            bookingPackageErrorMessage("PACKAGE_FROZEN", className, {
              packageName: frozen.name,
              date: dateStr,
              audience,
            }),
            { className, packageName: frozen.name, unfreezeDate: freezeEnd }
          );
        }

        const activeWindowDepleted = matchingAnyStatus.find(
          (p) =>
            new Date(p.pkgEndDate) >= now &&
            (p.status === "COMPLETED" || p.remainingClasses <= 0)
        );
        if (activeWindowDepleted) {
          throw new ForbiddenError(
            "NO_REMAINING_SESSIONS",
            bookingPackageErrorMessage("NO_REMAINING_SESSIONS", className, {
              packageName: activeWindowDepleted.name,
              audience,
            }),
            {
              className,
              packageName: activeWindowDepleted.name,
              remainingClasses: 0,
            }
          );
        }

        const expired = matchingAnyStatus.find(
          (p) => p.status === "EXPIRED" || isPackageExpired(p.pkgEndDate, now)
        );
        if (expired) {
          const dateStr = new Date(expired.pkgEndDate).toLocaleDateString("en-GB", {
            day: "numeric",
            month: "short",
            year: "numeric",
          });
          throw new ForbiddenError(
            "PACKAGE_EXPIRED",
            bookingPackageErrorMessage("PACKAGE_EXPIRED", className, {
              packageName: expired.name,
              date: dateStr,
              audience,
            }),
            { className, packageName: expired.name, expiryDate: expired.pkgEndDate }
          );
        }

        const depleted = matchingAnyStatus.find(
          (p) => p.status === "COMPLETED" || p.remainingClasses <= 0
        );
        if (depleted) {
          throw new ForbiddenError(
            "NO_REMAINING_SESSIONS",
            bookingPackageErrorMessage("NO_REMAINING_SESSIONS", className, {
              packageName: depleted.name,
              audience,
            }),
            { className, packageName: depleted.name, remainingClasses: 0 }
          );
        }

        const future = matchingAnyStatus.find(
          (p) => isPackageNotStarted(p.pkgStartDate, now)
        );
        if (future) {
          const dateStr = new Date(future.pkgStartDate).toLocaleDateString("en-GB", {
            day: "numeric",
            month: "short",
            year: "numeric",
          });
          throw new ForbiddenError(
            "PACKAGE_NOT_YET_ACTIVE",
            bookingPackageErrorMessage("PACKAGE_NOT_YET_ACTIVE", className, {
              packageName: future.name,
              date: dateStr,
              audience,
            }),
            { className, packageName: future.name, startDate: future.pkgStartDate }
          );
        }
      }

      const activePackageNames = member.packages
        .filter((p) => p.status === "ACTIVE")
        .map((p) => p.name);

      const code = resolveBookingPackageFailure({
        hasAnyPackage,
        hasAnyActivePackage,
        matchingActiveCount: 0,
        skipReasons: [],
      });
      throw new ForbiddenError(
        code,
        bookingPackageErrorMessage(code, className, {
          packageNames: activePackageNames,
          audience,
        }),
        { className, activePackageNames },
      );
    }
    memberPkgs.sort(
      (a, b) => a.pkgStartDate.getTime() - b.pkgStartDate.getTime()
    );

    const catalogDocs = await Package.find({
      _id: { $in: memberPkgs.map((p) => p.pkgId) },
    }).session(session);
    const catalogPkgById = new Map(
      catalogDocs.map((p) => [p._id.toString(), p])
    );
    const categoryByPkgId = new Map(
      catalogDocs.map((p) => [p._id.toString(), p.category])
    );

    logger.info("Sorted Pkgs", { memberPkgs });
    const skipReasons: BookingPackageSkipReason[] = [];
    for (const pkg of memberPkgs) {
      logger.info("Trying pkg", { pkg });
      const category = categoryByPkgId.get(pkg.pkgId.toString()) ?? "";
      const isSpace = isUnlimitedSpaceAccess(category);

      if (isPackageExpired(pkg.pkgEndDate)) {
        skipReasons.push("expired");
        await this.updateOne(
          {
            uid,
            "packages.pkgId": pkg.pkgId,
            "packages.pkgStartDate": new Date(pkg.pkgStartDate),
          },
          { $set: { "packages.$[pkg].status": "EXPIRED" } },
          {
            arrayFilters: [
              {
                "pkg.pkgId": new Types.ObjectId(pkg.pkgId),
                "pkg.pkgStartDate": new Date(pkg.pkgStartDate),
              },
            ],
            session,
          }
        );
        continue;
      }

      const requiredPoints = !isFree && !isWorkSpace ? Number(points) : 0;
      if (pkg.remainingClasses < requiredPoints || pkg.remainingClasses <= 0) {
        skipReasons.push("remaining");
        if (!isSpace && pkg.remainingClasses <= 0) {
          await this.updateOne(
            {
              uid,
              "packages.pkgId": pkg.pkgId,
              "packages.pkgStartDate": new Date(pkg.pkgStartDate),
            },
            { $set: { "packages.$[pkg].status": "COMPLETED" } },
            {
              arrayFilters: [
                {
                  "pkg.pkgId": new Types.ObjectId(pkg.pkgId),
                  "pkg.pkgStartDate": new Date(pkg.pkgStartDate),
                },
              ],
              session, // We need the session to revert changes if booking succeeds
            }
          );
        }
        continue;
      }

      // check if the package has class restrictions
      let restricted = false;
      let deductedRestriction = false;
      if (pkg.classRestrictionsRecord) {
        pkg.classRestrictionsRecord.forEach((res) => {
          if (res.cid.toString() === cid) {
            res.record?.forEach((rec) => {
              if (rec.month === month) {
                if (rec.remainingSessions === 0) {
                  restricted = true;
                } else {
                  deductedRestriction = true;
                }
              }
            });
          }
        });
      }
      if (restricted) {
        skipReasons.push("restricted");
        continue;
      }

      // Check maximum concurrent booked & unattended classes
      const catalogPkg = catalogPkgById.get(pkg.pkgId.toString());
      const maxBooked = resolvePackageMaxBooked(catalogPkg ?? pkg);
      if (maxBooked != null && !isAdminOverride) {
        const bookedScids = (member.bookings || []).map((b) => b.scid);
        if (bookedScids.length > 0) {
          // Find upcoming or in-progress classes (startTime >= 30 mins ago, which is the attendance deadline)
          const activeScheduledClasses = await ScheduledClass.find({
            _id: { $in: bookedScids },
            startTime: { $gte: new Date(Date.now() - 30 * 60 * 1000) },
          })
            .select("_id")
            .session(session);

          const attendedScidSet = new Set(
            (member.attendance || []).map((a) => a.scid.toString())
          );

          const unattendedCount = activeScheduledClasses.filter(
            (sc: any) => !attendedScidSet.has(sc._id.toString())
          ).length;

          if (unattendedCount >= maxBooked) {
            skipReasons.push("max_booked");
            continue;
          }
        }
      }

      if (!isFree && !isWorkSpace) {
        const updateRes = await this.updateOne(
          {
            uid,
            "bookings.scid": { $ne: new Types.ObjectId(scid) },
            packages: {
              $elemMatch: {
                pkgId: new Types.ObjectId(pkg.pkgId),
                pkgStartDate: new Date(pkg.pkgStartDate),
                status: "ACTIVE",
                pkgEndDate: { $gte: activeEndDateBound() },
                remainingClasses: { $gte: points },
              },
            },
          },
          {
            $push: {
              bookings: {
                scid: new Types.ObjectId(scid),
                bookingTime: new Date(),
                isDropIn: false,
                pkgId: new Types.ObjectId(pkg.pkgId),
                pkgStartDate: new Date(pkg.pkgStartDate),
              },
            },
            $inc: { "packages.$[pkg].remainingClasses": -points },
          },
          {
            arrayFilters: [
              {
                "pkg.pkgId": new Types.ObjectId(pkg.pkgId),
                "pkg.pkgStartDate": new Date(pkg.pkgStartDate),
                "pkg.status": "ACTIVE",
                "pkg.pkgEndDate": { $gte: activeEndDateBound() },
                "pkg.remainingClasses": { $gte: points },
              },
            ],
            session,
          }
        );
        if (updateRes.modifiedCount === 0) {
          skipReasons.push("remaining");
          continue;
        }
      } else {
        const updateRes = await this.updateOne(
          {
            uid,
            "bookings.scid": { $ne: new Types.ObjectId(scid) },
            packages: {
              $elemMatch: {
                pkgId: new Types.ObjectId(pkg.pkgId),
                pkgStartDate: new Date(pkg.pkgStartDate),
                status: "ACTIVE",
                pkgEndDate: { $gte: activeEndDateBound() },
                remainingClasses: { $gt: 0 },
              },
            },
          },
          {
            $push: {
              bookings: {
                scid: new Types.ObjectId(scid),
                bookingTime: new Date(),
                isDropIn: false,
                pkgId: new Types.ObjectId(pkg.pkgId),
                pkgStartDate: new Date(pkg.pkgStartDate),
              },
            },
          },
          {
            arrayFilters: [
              {
                "pkg.pkgId": new Types.ObjectId(pkg.pkgId),
                "pkg.pkgStartDate": new Date(pkg.pkgStartDate),
                "pkg.status": "ACTIVE",
                "pkg.pkgEndDate": { $gte: activeEndDateBound() },
                "pkg.remainingClasses": { $gt: 0 },
              },
            ],
            session,
          }
        );
        if (updateRes.modifiedCount === 0) {
          skipReasons.push("remaining");
          continue;
        }
      }
      // deduct class from restriction record
      if (deductedRestriction) {
        // Decrement existing month record
        const res = await this.findOneAndUpdate(
          {
            uid,
            "packages.pkgId": pkg.pkgId,
            "packages.pkgStartDate": new Date(pkg.pkgStartDate),
            "packages.classRestrictionsRecord.cid": new Types.ObjectId(cid),
            "packages.classRestrictionsRecord.record.month": month,
          },
          {
            $inc: {
              "packages.$[pkg].classRestrictionsRecord.$[restriction].record.$[monthRecord].remainingSessions":
                -1,
            },
          },
          {
            arrayFilters: [
              { "pkg.pkgId": new Types.ObjectId(pkg.pkgId) },
              { "restriction.cid": new Types.ObjectId(cid) },
              { "monthRecord.month": month },
            ],
            session,
            new: true,
          }
        );
      } else if (pkg.classRestrictionsRecord && !restricted) {
        // Initialize new month record if restriction exists but no record for this month

        const restriction = pkg.classRestrictionsRecord.find(
          (r: any) => r.cid.toString() === cid
        );
        if (restriction) {
          const tpkg = await this.findOneAndUpdate(
            {
              uid,
              "packages.pkgId": pkg.pkgId,
              "packages.pkgStartDate": new Date(pkg.pkgStartDate),
              "packages.classRestrictionsRecord.cid": new Types.ObjectId(cid),
            },
            {
              $push: {
                "packages.$[pkg].classRestrictionsRecord.$[restriction].record":
                  {
                    month: month,
                    remainingSessions: Number(restriction.limit) - 1,
                  },
              },
            },
            {
              arrayFilters: [
                { "pkg.pkgId": new Types.ObjectId(pkg.pkgId) },
                { "restriction.cid": new Types.ObjectId(cid) },
              ],
              session,
              new: true,
            }
          );
        }
      }

      if (!isSpace) {
        await this.updateOne(
          {
            uid,
            packages: {
              $elemMatch: {
                pkgId: new Types.ObjectId(pkg.pkgId),
                pkgStartDate: new Date(pkg.pkgStartDate),
                remainingClasses: { $lte: 0 },
              },
            },
          },
          {
            $set: {
              "packages.$[pkg].status": "COMPLETED",
            },
          },
          {
            arrayFilters: [
              {
                "pkg.pkgId": new Types.ObjectId(pkg.pkgId),
                "pkg.pkgStartDate": new Date(pkg.pkgStartDate),
                "pkg.remainingClasses": { $lte: 0 },
              },
            ],
            session,
          }
        );
      }

      if (!isFree && !isWorkSpace) {
        const deductReason =
          Number(points) > 1
            ? `Booked class: ${className} (${points} credits)`
            : `Booked class: ${className}`;
        await this.pushAdjustmentRecord(
          uid,
          pkg.pkgId.toString(),
          pkg.pkgStartDate,
          {
            date: new Date(),
            source: "BOOKING",
            type: "DEDUCT",
            amount: Number(points),
            className,
            attendanceDate,
            reason: deductReason,
          },
          session
        );
      }

      return pkg.pkgId.toString();
    }
    const code = resolveBookingPackageFailure({
      hasAnyPackage: true,
      hasAnyActivePackage: true,
      matchingActiveCount: memberPkgs.length,
      skipReasons,
    });
    const firstSkipped = memberPkgs[0];
    const firstSkippedCatalog = firstSkipped
      ? catalogPkgById.get(firstSkipped.pkgId.toString())
      : undefined;
    const skippedLimit = firstSkipped
      ? resolvePackageMaxBooked(firstSkippedCatalog ?? firstSkipped) ?? undefined
      : undefined;
    const dateStr = firstSkipped
      ? new Date(firstSkipped.pkgEndDate).toLocaleDateString("en-GB", {
          day: "numeric",
          month: "short",
          year: "numeric",
        })
      : undefined;
    throw new ForbiddenError(
      code,
      bookingPackageErrorMessage(code, className, {
        packageName: firstSkipped?.name,
        date: dateStr,
        audience,
        limit: skippedLimit,
      }),
      {
        className,
        packageName: firstSkipped?.name,
        expiryDate: firstSkipped?.pkgEndDate,
        limit: skippedLimit,
      },
    );
  }
);

MemberSchema.static(
  "removeBooking",
  async function (
    uid: string,
    scid: string,
    pkgIds: string[],
    isDeducted: boolean,
    session: ClientSession,
    cid?: string,
    month?: string,
    source: "MEMBER_CANCELLATION" | "FRONTDESK_CANCELLATION" = "MEMBER_CANCELLATION",
    className?: string,
    points: number = 1,
    attendanceDate?: Date
  ): Promise<void> {
    logger.info("Removing booking from member", {
      uid,
    });
    if (isDeducted) {
      // Validate pkgIds before processing
      if (!pkgIds || !Array.isArray(pkgIds) || pkgIds.length === 0) {
        // Still remove the booking even if pkgIds is invalid
        await this.updateOne(
          {
            uid,
            "bookings.scid": { $eq: new Types.ObjectId(scid) },
          },
          {
            $pull: { bookings: { scid: new Types.ObjectId(scid) } },
          },
          {
            session,
          }
        );
        return;
      }

      // Filter out invalid ObjectIds
      const validPkgIds = pkgIds.filter((id) => {
        if (!id || typeof id !== "string") return false;
        try {
          new Types.ObjectId(id);
          return true;
        } catch (error) {
          return false;
        }
      });

      if (validPkgIds.length === 0) {
        // Still remove the booking even if no valid pkgIds
        await this.updateOne(
          {
            uid,
            "bookings.scid": { $eq: new Types.ObjectId(scid) },
          },
          {
            $pull: { bookings: { scid: new Types.ObjectId(scid) } },
          },
          {
            session,
          }
        );
        return;
      }

      const memberDoc = await this.findOne({ uid }).session(session);
      if (!memberDoc) return;

      const targetBooking = memberDoc.bookings.find(
        (b) => b.scid.toString() === scid
      );

      let chargedPkg: IMember["packages"][number] | undefined;

      // 1. Direct identification from booking metadata
      if (targetBooking?.pkgId && targetBooking?.pkgStartDate) {
        chargedPkg = memberDoc.packages.find(
          (p) =>
            p.pkgId.toString() === targetBooking.pkgId!.toString() &&
            new Date(p.pkgStartDate).getTime() ===
              new Date(targetBooking.pkgStartDate!).getTime()
        );
      }

      // 2. Deduction audit log matching
      if (!chargedPkg) {
        let latest = -Infinity;
        for (const p of memberDoc.packages) {
          if (!validPkgIds.includes(p.pkgId.toString())) continue;
          for (const r of p.adjustmentHistory ?? []) {
            const matches =
              r.source === "BOOKING" &&
              r.type === "DEDUCT" &&
              (
                (attendanceDate && r.attendanceDate && new Date(r.attendanceDate).getTime() === new Date(attendanceDate).getTime()) ||
                (className && r.className === className)
              );
            if (matches && r.date) {
              const t = new Date(r.date).getTime();
              if (t > latest) {
                latest = t;
                chargedPkg = p;
              }
            }
          }
        }
      }

      // 3. Fallback to newest non-expired matching package
      if (!chargedPkg) {
        const activeCandidates = memberDoc.packages
          .filter(
            (p) =>
              validPkgIds.includes(p.pkgId.toString()) &&
              p.status !== "DELETED" &&
              !isPackageExpired(p.pkgEndDate)
          )
          .sort(
            (a, b) =>
              new Date(b.pkgStartDate).getTime() - new Date(a.pkgStartDate).getTime()
          );
        chargedPkg = activeCandidates[0];
      }

      // 4. Ultimate fallback to newest matching package
      if (!chargedPkg) {
        const anyCandidates = memberDoc.packages
          .filter(
            (p) =>
              validPkgIds.includes(p.pkgId.toString()) &&
              p.status !== "DELETED"
          )
          .sort(
            (a, b) =>
              new Date(b.pkgStartDate).getTime() - new Date(a.pkgStartDate).getTime()
          );
        chargedPkg = anyCandidates[0];
      }

      if (!chargedPkg) {
        // No package to refund, just remove the booking
        await this.updateOne(
          {
            uid,
            "bookings.scid": { $eq: new Types.ObjectId(scid) },
          },
          {
            $pull: { bookings: { scid: new Types.ObjectId(scid) } },
          },
          {
            session,
          }
        );
        return;
      }

      const refundPoints = Number(points) > 0 ? Number(points) : 1;
      const targetStartDate = new Date(chargedPkg.pkgStartDate);
      const shouldReactivate =
        chargedPkg.status !== "FROZEN" &&
        !Boolean((chargedPkg as any).freezeInfo?.isFrozen) &&
        !isPackageExpired(chargedPkg.pkgEndDate);

      const updateOps: any = {
        $pull: { bookings: { scid: new Types.ObjectId(scid) } },
        $inc: { "packages.$[pkg].remainingClasses": refundPoints },
      };
      if (shouldReactivate) {
        updateOps.$set = { "packages.$[pkg].status": "ACTIVE" };
      }

      const member = await this.findOneAndUpdate(
        {
          uid,
          "bookings.scid": { $eq: new Types.ObjectId(scid) },
        },
        updateOps,
        {
          arrayFilters: [
            {
              "pkg.pkgId": new Types.ObjectId(chargedPkg.pkgId),
              "pkg.pkgStartDate": targetStartDate,
            },
          ],
          session,
          new: true,
        }
      );

      // Push cancellation refund record exclusively on the refunded package
      if (member) {
        const cancellationLabel =
          source === "FRONTDESK_CANCELLATION"
            ? "Front-desk cancellation"
            : "Member cancellation";
        const refundReason = className
          ? `${cancellationLabel}: ${className}`
          : cancellationLabel;
        await this.pushAdjustmentRecord(
          uid,
          chargedPkg.pkgId.toString(),
          targetStartDate,
          {
            date: new Date(),
            source,
            type: "ADD",
            amount: refundPoints,
            reason: refundReason,
            className,
          },
          session
        );
      }

      // Check if a restriction exists and refund the class on the monthly record
      let updatedRestriction = false;
      member?.packages.forEach((pkg) => {
        if (
          pkg.pkgId.toString() === chargedPkg!.pkgId.toString() &&
          new Date(pkg.pkgStartDate).getTime() === targetStartDate.getTime()
        ) {
          pkg.classRestrictionsRecord?.forEach((cls) => {
            if (cls.cid.toString() === cid) {
              cls.record?.forEach((m) => {
                if (m.month === month) {
                  m.remainingSessions += 1;
                  updatedRestriction = true;
                }
              });
            }
          });
        }
      });
      if (updatedRestriction) await member?.save({ session });
    } else {
      await this.updateOne(
        {
          uid,
          "bookings.scid": { $eq: new Types.ObjectId(scid) },
        },
        {
          $pull: { bookings: { scid: new Types.ObjectId(scid) } },
        },
        {
          session,
        }
      );
    }
  }
);

MemberSchema.static(
  "removeDropIn",
  async function (
    uid: string,
    scid: string,
    session: ClientSession
  ): Promise<void> {
    await this.updateOne(
      {
        uid,
        "bookings.scid": { $eq: scid },
      },
      {
        $pull: {
          bookings: {
            scid: new Types.ObjectId(scid),
          },
        },
      },
      {
        session,
      }
    );
  }
);

MemberSchema.static(
  "recordAttendance",
  async function (
    uid: string,
    scid: string,
    session: ClientSession,
    memberName: string,
    io: Server
  ): Promise<void> {
    const member = await this.findOneAndUpdate(
      {
        uid,
        attendance: {
          $not: {
            $elemMatch: { scid: new Types.ObjectId(scid) },
          },
        },
      },
      {
        $push: {
          attendance: {
            scid: new Types.ObjectId(scid),
          },
        },
      },
      {
        session,
        new: true,
      }
    );
    if (!member) {
      io.emit("FAILED-SCAN", {
        code: "ATTENDANCE_ALREADY_RECORDED",
        message: "Attendance was already recorded",
        member: memberName,
      });
      throw new ConflictError(
        "ATTENDANCE_ALREADY_RECORDED",
        "Class already in attendance record"
      );
    }
  }
);

MemberSchema.static(
  "removeClassAttendance",
  async function (
    uid: string,
    scid: string,
    session: ClientSession
  ): Promise<void> {
    const res = await this.updateOne(
      {
        uid,
        attendance: { $elemMatch: { scid: new Types.ObjectId(scid) } },
      },
      {
        $pull: { attendance: { scid: new Types.ObjectId(scid) } },
      },
      { session }
    );
    if (res.matchedCount === 0) {
      throw new NotFoundError(
        "ATTENDANCE_NOT_FOUND",
        "No attendance recorded for this class"
      );
    }
  }
);

MemberSchema.static(
  "recordPtAttendance",
  async function (
    uid: string,
    pkgIds: string[],
    session: ClientSession,
    io: Server,
    pkgName: string
  ): Promise<string | null> {
    const today = new Date().toISOString().split("T")[0];

    const member = await this.findOne({ uid })
      .populate({ path: "uid" })
      .session(session);

    if (!member)
      throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found");

    const memberPkgs = member.packages.filter(
      (p) => pkgIds.includes(p.pkgId.toString()) && p.status === "ACTIVE"
    );

    const alreadyRecorded = () => {
      io.emit("FAILED-SCAN", {
        code: "ATTENDANCE_ALREADY_RECORDED",
        message: SCAN_ERROR_MESSAGES.PT_ATTENDANCE_ALREADY_RECORDED,
        member: (member.uid as any).name,
      });
      return new ConflictError(
        "ATTENDANCE_ALREADY_RECORDED",
        SCAN_ERROR_MESSAGES.PT_ATTENDANCE_ALREADY_RECORDED
      );
    };

    if (memberPkgs.length <= 0) {
      // Today's check-in may have used the last session and closed the package.
      if (
        member.ptAttendance?.some(
          (a) => a.date === today && pkgIds.includes(a.pkgId.toString())
        )
      ) {
        throw alreadyRecorded();
      }

      const candidatePkgs = member.packages
        .filter(
          (p) => pkgIds.includes(p.pkgId.toString()) && p.status !== "DELETED"
        )
        .sort(
          (a, b) =>
            new Date(b.pkgEndDate).getTime() - new Date(a.pkgEndDate).getTime()
        );
      const frozenPkg = candidatePkgs.find(
        (p) => p.status === "FROZEN" || p.freezeInfo?.isFrozen
      );
      if (frozenPkg) {
        const freezeEndFormatted = frozenPkg.freezeInfo?.freezeEndDate
          ? new Date(frozenPkg.freezeInfo.freezeEndDate).toLocaleDateString("en-GB", {
              day: "numeric",
              month: "short",
              year: "numeric",
            })
          : undefined;

        const message = freezeEndFormatted
          ? `Package "${pkgName}" is currently frozen until ${freezeEndFormatted}. Please unfreeze in app to check in.`
          : `Package "${pkgName}" is currently frozen. Please unfreeze in app to check in.`;

        io.emit("FAILED-SCAN", {
          code: "PACKAGE_FROZEN",
          message,
          member: (member.uid as any).name,
          packageName: pkgName,
          status: "FROZEN",
          freezeStartDate: frozenPkg.freezeInfo?.freezeStartDate,
          freezeEndDate: frozenPkg.freezeInfo?.freezeEndDate,
        });
        throw new ForbiddenError("PACKAGE_FROZEN", message);
      }

      const expiredPkg = candidatePkgs.find(
        (p) => p.status === "EXPIRED" || isPackageExpired(p.pkgEndDate)
      );
      if (expiredPkg) {
        const expDateFormatted = new Date(expiredPkg.pkgEndDate).toLocaleDateString("en-GB", {
          day: "numeric",
          month: "short",
          year: "numeric",
        });
        const message = `Package "${pkgName}" expired on ${expDateFormatted}.`;

        io.emit("FAILED-SCAN", {
          code: "PACKAGE_EXPIRED",
          message,
          member: (member.uid as any).name,
          packageName: pkgName,
          status: "EXPIRED",
          expiryDate: expiredPkg.pkgEndDate,
        });
        throw new ForbiddenError("PACKAGE_EXPIRED", message);
      }

      io.emit("FAILED-SCAN", {
        code: "NO_ACTIVE_PACKAGE_FOUND",
        message: "No active packages found",
        member: (member.uid as any).name,
      });
      throw new ForbiddenError(
        "NO_ACTIVE_PACKAGE_FOUND",
        "No active packages found"
      );
    }

    memberPkgs.sort(
      (a, b) => a.pkgStartDate.getTime() - b.pkgStartDate.getTime()
    );

    for (const pkg of memberPkgs) {
      if (isPackageExpired(pkg.pkgEndDate)) {
        await this.updateOne(
          {
            uid,
            "packages.pkgId": pkg.pkgId,
            "packages.pkgStartDate": new Date(pkg.pkgStartDate),
          },
          { $set: { "packages.$[pkg].status": "EXPIRED" } },
          {
            arrayFilters: [
              {
                "pkg.pkgId": new Types.ObjectId(pkg.pkgId),
                "pkg.pkgStartDate": new Date(pkg.pkgStartDate),
              },
            ],
            session,
          }
        );
        continue;
      }

      if (pkg.remainingClasses <= 0) {
        await this.updateOne(
          {
            uid,
            "packages.pkgId": pkg.pkgId,
            "packages.pkgStartDate": new Date(pkg.pkgStartDate),
          },
          { $set: { "packages.$[pkg].status": "COMPLETED" } },
          {
            arrayFilters: [
              {
                "pkg.pkgId": new Types.ObjectId(pkg.pkgId),
                "pkg.pkgStartDate": new Date(pkg.pkgStartDate),
              },
            ],
            session,
          }
        );
        continue;
      }

      // 🧠 Step 1 — Prevent duplicate attendance for same day + pkgId
      const alreadyAttended = await this.exists({
        uid,
        ptAttendance: {
          $elemMatch: {
            pkgId: pkg.pkgId,
            date: today,
          },
        },
      }).session(session);

      if (alreadyAttended) {
        throw alreadyRecorded();
      }

      // 🧩 Step 2 — Record attendance atomically
      const res = await this.updateOne(
        {
          uid,
        },
        {
          $addToSet: {
            ptAttendance: {
              pkgId: pkg.pkgId,
              date: today,
              attendanceTime: new Date(),
            },
          },
          $inc: { "packages.$[pkg].remainingClasses": -1 },
        },
        {
          arrayFilters: [
            {
              "pkg.pkgId": new Types.ObjectId(pkg.pkgId),
              "pkg.pkgStartDate": new Date(pkg.pkgStartDate),
              "pkg.status": "ACTIVE",
              "pkg.remainingClasses": { $gt: 0 },
              "pkg.pkgEndDate": { $gte: activeEndDateBound() },
            },
          ],
          session,
        }
      );

      await this.updateOne(
        {
          uid,
          packages: {
            $elemMatch: {
              pkgId: new Types.ObjectId(pkg.pkgId),
              remainingClasses: 0,
            },
          },
        },
        {
          $set: { "packages.$[pkg].status": "COMPLETED" },
        },
        {
          arrayFilters: [
            {
              "pkg.pkgId": new Types.ObjectId(pkg.pkgId),
              "pkg.remainingClasses": 0,
            },
          ],
          session,
        }
      );

      let resolvedPkgName = pkg.name;
      if (!resolvedPkgName) {
        const catalogDoc = await Package.findById(pkg.pkgId).select("name").session(session);
        resolvedPkgName = catalogDoc?.name || pkgName || "Personal Training";
      }
      await this.pushAdjustmentRecord(
        uid,
        pkg.pkgId.toString(),
        pkg.pkgStartDate,
        {
          date: new Date(),
          source: "PT_ATTENDANCE",
          type: "DEDUCT",
          amount: 1,
          className: resolvedPkgName,
          attendanceDate: new Date(),
          reason: `PT attendance: ${resolvedPkgName}`,
        },
        session
      );

      return pkg.pkgId.toString();
    }

    const candidatePkgs = member.packages.filter((p) =>
      pkgIds.includes(p.pkgId.toString())
    );
    const frozenPkg = candidatePkgs.find(
      (p) => p.status === "FROZEN" || p.freezeInfo?.isFrozen
    );
    if (frozenPkg) {
      const freezeEndFormatted = frozenPkg.freezeInfo?.freezeEndDate
        ? new Date(frozenPkg.freezeInfo.freezeEndDate).toLocaleDateString("en-GB", {
            day: "numeric",
            month: "short",
            year: "numeric",
          })
        : undefined;

      const message = freezeEndFormatted
        ? `Package "${pkgName}" is currently frozen until ${freezeEndFormatted}. Please unfreeze in app to check in.`
        : `Package "${pkgName}" is currently frozen. Please unfreeze in app to check in.`;

      io.emit("FAILED-SCAN", {
        code: "PACKAGE_FROZEN",
        message,
        member: (member.uid as any).name,
        packageName: pkgName,
        status: "FROZEN",
        freezeStartDate: frozenPkg.freezeInfo?.freezeStartDate,
        freezeEndDate: frozenPkg.freezeInfo?.freezeEndDate,
      });
      return null;
    }

    io.emit("FAILED-SCAN", {
      code: "NO_ACTIVE_PACKAGE_FOUND",
      message: "No active package found for this member.",
      member: (member.uid as any).name,
    });
    return null;
  }
);

MemberSchema.static(
  "recordSpaceWalkAttendance",
  async function (
    uid: string,
    pkgIds: string[],
    session: ClientSession,
    io: Server,
    locationId?: string
  ): Promise<"NO_ACCESS_AT_LOCATION" | string | null> {
    const member = await this.findOne({ uid })
      .populate({ path: "uid" })
      .session(session);

    if (!member)
      throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found");

    // Stored status can lag: legacy rows use mixed case ("Active"), and an in-date
    // package may be flagged COMPLETED once its classes run out even though its
    // open gym access lasts until the end date.
    const spacePkgs = member.packages.filter((p) =>
      pkgIds.includes(p.pkgId.toString())
    );
    const completedPkgs = spacePkgs.filter(
      (p) =>
        p.status?.toUpperCase() === "COMPLETED" && !isPackageExpired(p.pkgEndDate)
    );
    const unlimitedPkgIds = new Set(
      completedPkgs.length > 0
        ? (
            await Package.find({
              _id: { $in: completedPkgs.map((p) => p.pkgId) },
            }).session(session)
          )
            .filter((p) => isUnlimitedSpaceAccess(p.category))
            .map((p) => p._id.toString())
        : []
    );
    let memberPkgs = spacePkgs.filter(
      (p) =>
        p.status?.toUpperCase() === "ACTIVE" ||
        (completedPkgs.includes(p) && unlimitedPkgIds.has(p.pkgId.toString()))
    );

    if (memberPkgs.length <= 0) {
      const now = new Date();
      const candidatePkgs = member.packages
        .filter(
          (p) => pkgIds.includes(p.pkgId.toString()) && p.status !== "DELETED"
        )
        .sort(
          (a, b) =>
            new Date(b.pkgEndDate).getTime() - new Date(a.pkgEndDate).getTime()
        );
      const frozenPkg = candidatePkgs.find(
        (p) => p.status === "FROZEN" || p.freezeInfo?.isFrozen
      );
      if (frozenPkg) {
        const catalogDoc = await Package.findById(frozenPkg.pkgId).session(session);
        const pkgName = catalogDoc?.name || "Package";
        const freezeEndFormatted = frozenPkg.freezeInfo?.freezeEndDate
          ? new Date(frozenPkg.freezeInfo.freezeEndDate).toLocaleDateString("en-GB", {
              day: "numeric",
              month: "short",
              year: "numeric",
            })
          : undefined;

        const message = freezeEndFormatted
          ? `Package "${pkgName}" is currently frozen until ${freezeEndFormatted}. Please unfreeze in app to check in.`
          : `Package "${pkgName}" is currently frozen. Please unfreeze in app to check in.`;

        io.emit("FAILED-SCAN", {
          code: "PACKAGE_FROZEN",
          message,
          member: (member.uid as any).name,
          packageName: pkgName,
          status: "FROZEN",
          freezeStartDate: frozenPkg.freezeInfo?.freezeStartDate,
          freezeEndDate: frozenPkg.freezeInfo?.freezeEndDate,
          allowedFreezeDays: frozenPkg.freezeInfo?.allowedFreezeDays,
          remainingFreezeDays:
            (frozenPkg.freezeInfo?.allowedFreezeDays ?? 0) +
            (frozenPkg.freezeInfo?.extraFreezeDaysApproved ?? 0) -
            (frozenPkg.freezeInfo?.usedFreezeDays ?? 0),
          ...(locationId ? { locationId } : {}),
        });
        return null;
      }

      const activeWindowCompletedPkg = candidatePkgs.find(
        (p) =>
          new Date(p.pkgEndDate) >= now &&
          (p.status === "COMPLETED" || Number(p.remainingClasses) <= 0)
      );
      if (activeWindowCompletedPkg) {
        const catalogDoc = await Package.findById(activeWindowCompletedPkg.pkgId).session(session);
        const pkgName = catalogDoc?.name || "Package";
        const message = `Package "${pkgName}" has no remaining sessions.`;

        io.emit("FAILED-SCAN", {
          code: "NO_REMAINING_SESSIONS",
          message,
          member: (member.uid as any).name,
          packageName: pkgName,
          status: "COMPLETED",
          remainingClasses: 0,
          ...(locationId ? { locationId } : {}),
        });
        return null;
      }

      const expiredPkg = candidatePkgs.find(
        (p) => p.status === "EXPIRED" || isPackageExpired(p.pkgEndDate, now)
      );
      if (expiredPkg) {
        const catalogDoc = await Package.findById(expiredPkg.pkgId).session(session);
        const pkgName = catalogDoc?.name || "Package";
        const expDateFormatted = new Date(expiredPkg.pkgEndDate).toLocaleDateString("en-GB", {
          day: "numeric",
          month: "short",
          year: "numeric",
        });
        const message = `Package "${pkgName}" expired on ${expDateFormatted}.`;

        io.emit("FAILED-SCAN", {
          code: "PACKAGE_EXPIRED",
          message,
          member: (member.uid as any).name,
          packageName: pkgName,
          status: "EXPIRED",
          expiryDate: expiredPkg.pkgEndDate,
          ...(locationId ? { locationId } : {}),
        });
        return null;
      }

      const completedPkg = candidatePkgs.find(
        (p) => p.status === "COMPLETED" || Number(p.remainingClasses) <= 0
      );
      if (completedPkg) {
        const catalogDoc = await Package.findById(completedPkg.pkgId).session(session);
        const pkgName = catalogDoc?.name || "Package";
        const message = `Package "${pkgName}" has no remaining sessions.`;

        io.emit("FAILED-SCAN", {
          code: "NO_REMAINING_SESSIONS",
          message,
          member: (member.uid as any).name,
          packageName: pkgName,
          status: "COMPLETED",
          remainingClasses: 0,
          ...(locationId ? { locationId } : {}),
        });
        return null;
      }

      io.emit("FAILED-SCAN", {
        code: "NO_ACTIVE_PACKAGE_FOUND",
        message: "No active package found for this member.",
        member: (member.uid as any).name,
        ...(locationId ? { locationId } : {}),
      });
      return null;
    }

    const catalogPkgs = await Package.find({
      _id: { $in: memberPkgs.map((p) => p.pkgId) },
    }).session(session);
    const catalogByPkgId = new Map(
      catalogPkgs.map((p) => [p._id.toString(), p]),
    );

    if (locationId) {
      const branchEligible = memberPkgs.filter((memberPkg) => {
        const catalogPkg = catalogByPkgId.get(memberPkg.pkgId.toString());
        return memberPackageGrantsAccessAtLocation(
          memberPkg.locationId,
          catalogPkg?.locationId,
          locationId,
        );
      });

      if (branchEligible.length === 0) {
        io.emit("FAILED-SCAN", {
          code: "NO_ACCESS_AT_LOCATION",
          message: "Member does not have access at this location",
          member: (member.uid as any).name,
        });
        return "NO_ACCESS_AT_LOCATION";
      }

      memberPkgs = branchEligible;
    }

    const categoryByPkgId = new Map(
      catalogPkgs.map((p) => [p._id.toString(), p.category]),
    );

    memberPkgs.sort((a, b) => {
      const catA = categoryByPkgId.get(a.pkgId.toString()) ?? "";
      const catB = categoryByPkgId.get(b.pkgId.toString()) ?? "";
      const priorityDiff = spaceAccessPriority(catA) - spaceAccessPriority(catB);
      if (priorityDiff !== 0) return priorityDiff;
      return a.pkgStartDate.getTime() - b.pkgStartDate.getTime();
    });

    for (const pkg of memberPkgs) {
      const category = categoryByPkgId.get(pkg.pkgId.toString()) ?? "";
      const unlimitedAccess = isUnlimitedSpaceAccess(category);

      if (isPackageExpired(pkg.pkgEndDate)) {
        await this.updateOne(
          {
            uid,
            "packages.pkgId": pkg.pkgId,
            "packages.pkgStartDate": new Date(pkg.pkgStartDate),
          },
          { $set: { "packages.$[pkg].status": "EXPIRED" } },
          {
            arrayFilters: [
              {
                "pkg.pkgId": new Types.ObjectId(pkg.pkgId),
                "pkg.pkgStartDate": new Date(pkg.pkgStartDate),
              },
            ],
            session,
          }
        );
        continue;
      }

      if (!unlimitedAccess && pkg.remainingClasses <= 0) {
        await this.updateOne(
          {
            uid,
            "packages.pkgId": pkg.pkgId,
            "packages.pkgStartDate": new Date(pkg.pkgStartDate),
          },
          { $set: { "packages.$[pkg].status": "COMPLETED" } },
          {
            arrayFilters: [
              {
                "pkg.pkgId": new Types.ObjectId(pkg.pkgId),
                "pkg.pkgStartDate": new Date(pkg.pkgStartDate),
              },
            ],
            session,
          }
        );
        continue;
      }

      if (!unlimitedAccess) {
        await this.updateOne(
          { uid },
          {
            $inc: { "packages.$[pkg].remainingClasses": -1 },
          },
          {
            arrayFilters: [
              {
                "pkg.pkgId": new Types.ObjectId(pkg.pkgId),
                "pkg.pkgStartDate": new Date(pkg.pkgStartDate),
                "pkg.status": pkg.status,
                "pkg.remainingClasses": { $gt: 0 },
                "pkg.pkgEndDate": { $gte: activeEndDateBound() },
              },
            ],
            session,
          }
        );

        await this.updateOne(
          {
            uid,
            packages: {
              $elemMatch: {
                pkgId: new Types.ObjectId(pkg.pkgId),
                remainingClasses: 0,
              },
            },
          },
          {
            $set: { "packages.$[pkg].status": "COMPLETED" },
          },
          {
            arrayFilters: [
              {
                "pkg.pkgId": new Types.ObjectId(pkg.pkgId),
                "pkg.remainingClasses": 0,
              },
            ],
            session,
          }
        );
      }

      const visitReason =
        category === "OPEN_GYM"
          ? "Open gym visit"
          : unlimitedAccess
            ? "Space walk-in (unlimited)"
            : "Space walk-in";

      await this.pushAdjustmentRecord(
        uid,
        pkg.pkgId.toString(),
        pkg.pkgStartDate,
        {
          date: new Date(),
          source: "SPACE_WALK",
          type: "DEDUCT",
          amount: unlimitedAccess ? 0 : 1,
          reason: visitReason,
          attendanceDate: new Date(),
        },
        session
      );

      return pkg.pkgId.toString();
    }

    const candidatePkgs = member.packages.filter((p) =>
      pkgIds.includes(p.pkgId.toString())
    );
    const frozenPkg = candidatePkgs.find(
      (p) => p.status === "FROZEN" || p.freezeInfo?.isFrozen
    );
    if (frozenPkg) {
      const catalogDoc = await Package.findById(frozenPkg.pkgId).session(session);
      const pkgName = catalogDoc?.name || "Package";
      const freezeEndFormatted = frozenPkg.freezeInfo?.freezeEndDate
        ? new Date(frozenPkg.freezeInfo.freezeEndDate).toLocaleDateString("en-GB", {
            day: "numeric",
            month: "short",
            year: "numeric",
          })
        : undefined;

      const message = freezeEndFormatted
        ? `Package "${pkgName}" is currently frozen until ${freezeEndFormatted}. Please unfreeze in app to check in.`
        : `Package "${pkgName}" is currently frozen. Please unfreeze in app to check in.`;

      io.emit("FAILED-SCAN", {
        code: "PACKAGE_FROZEN",
        message,
        member: (member.uid as any).name,
        packageName: pkgName,
        status: "FROZEN",
        freezeStartDate: frozenPkg.freezeInfo?.freezeStartDate,
        freezeEndDate: frozenPkg.freezeInfo?.freezeEndDate,
        ...(locationId ? { locationId } : {}),
      });
      return null;
    }

    io.emit("FAILED-SCAN", {
      code: "NO_ACTIVE_PACKAGE_FOUND",
      message: "No active package found for this member.",
      member: (member.uid as any).name,
      ...(locationId ? { locationId } : {}),
    });
    return null;
  }
);

MemberSchema.static(
  "addPackage",
  async function (
    uid: string,
    pkgId: string,
    pkgName: string,
    numberOfSessions: number,
    startDate: string,
    endDate: string,
    session: ClientSession,
    classRestrictions?: IClassRestrictionRecord[],
    locationId?: string,
    soldBy?: string | null
  ): Promise<void> {
    const added = await (this as IMemberModel).addPackageIfAbsent(
      uid,
      pkgId,
      pkgName,
      numberOfSessions,
      startDate,
      endDate,
      session,
      classRestrictions,
      locationId,
      soldBy
    );
    if (!added) {
      throw new ConflictError("PACKAGE_ALREADY_ADDED", "Package already added");
    }
  }
);

MemberSchema.static(
  "hasPackageOnStartDay",
  async function (
    uid: string,
    pkgId: string,
    startDate: string,
    session?: ClientSession | null
  ): Promise<boolean> {
    const { cairoDayRange } = await import("../utils/timezone");
    const { start, end } = cairoDayRange(startDate);
    const existing = await this.findOne({
      uid,
      packages: {
        $elemMatch: {
          pkgId: new Types.ObjectId(pkgId),
          pkgStartDate: { $gte: start, $lt: end },
        },
      },
    }).session(session ?? null);
    return !!existing;
  }
);

MemberSchema.static(
  "addPackageIfAbsent",
  async function (
    uid: string,
    pkgId: string,
    pkgName: string,
    numberOfSessions: number,
    startDate: string,
    endDate: string,
    session: ClientSession,
    classRestrictions?: IClassRestrictionRecord[],
    locationId?: string,
    soldBy?: string | null
  ): Promise<boolean> {
    const catalogPkg = await Package.findById(pkgId).session(session || null);
    const allowedFreezeDays = catalogPkg ? resolvePackageAllowedFreezeDays(catalogPkg) : 0;
    const { cairoDayRange } = await import("../utils/timezone");
    const { start, end } = cairoDayRange(startDate);

    let resolvedSoldBy: string | null = soldBy ?? null;
    if (!resolvedSoldBy) {
      const memberDoc = await this.findOne({ uid })
        .select("salesRep")
        .session(session || null)
        .lean();
      if (memberDoc?.salesRep) {
        resolvedSoldBy = String(memberDoc.salesRep);
      }
    }

    const result = await this.findOneAndUpdate(
      {
        uid,
        packages: {
          $not: {
            $elemMatch: {
              pkgId: new Types.ObjectId(pkgId),
              pkgStartDate: { $gte: start, $lt: end },
            },
          },
        },
      },
      {
        $push: {
          packages: {
            pkgId: new Types.ObjectId(pkgId),
            name: pkgName,
            pkgStartDate: new Date(startDate),
            pkgEndDate: new Date(endDate),
            status: "ACTIVE",
            remainingClasses: numberOfSessions,
            classRestrictionsRecord: classRestrictions,
            locationId: locationId ? new Types.ObjectId(locationId) : null,
            soldBy: resolvedSoldBy ? new Types.ObjectId(resolvedSoldBy) : null,
            soldByAssignedAt: resolvedSoldBy ? new Date() : null,
            freezeInfo: {
              isFrozen: false,
              allowedFreezeDays,
              usedFreezeDays: 0,
              extraFreezeDaysApproved: 0,
              freezeHistory: [],
            },
          },
        },
      },
      { ...(session ? { session } : {}), new: true }
    );
    if (result && soldBy) {
      // TODO: pass the same Mongo session into this first-touch member.soldBy
      // write when addPackage runs inside a transaction (POS path).
      await this.updateOne(
        {
          uid,
          $or: [{ soldBy: null }, { soldBy: { $exists: false } }],
        },
        {
          $set: {
            soldBy: new Types.ObjectId(soldBy),
            soldByAssignedAt: new Date(),
          },
        },
        { ...(session ? { session } : {}) },
      );
    }
    return !!result;
  }
);

MemberSchema.static(
  "removePackage",
  async function (
    uid: string,
    pkgId: string,
    pkgStartDate: string,
    session: ClientSession
  ): Promise<void> {
    // Unused variables removed
    await this.updateOne(
      {
        uid,
        packages: {
          $elemMatch: {
            pkgId: new Types.ObjectId(pkgId),
            pkgStartDate: new Date(pkgStartDate),
          },
        },
      },
      {
        $set: {
          "packages.$[pkg].status": "DELETED",
        },
      },
      {
        arrayFilters: [
          {
            "pkg.pkgId": new Types.ObjectId(pkgId),
            "pkg.pkgStartDate": new Date(pkgStartDate),
          },
        ],
        session,
      }
    );
  }
);

MemberSchema.static(
  "editPackageClasses",
  async function (
    uid: string,
    pkgId: string,
    pkgStartDate: string,
    newClasses: number,
    session?: ClientSession | null
  ): Promise<void> {
    logger.info("Data", { pkgId, pkgStartDate });
    const member = await this.findOne({ uid }).session(session ?? null);
    if (!member) throw new NotFoundError("ERROR");
    const { isSameCairoDay } = await import("../utils/timezone");
    const p = member.packages.find((pkg) => {
      return (
        pkg.pkgId.toString() === pkgId &&
        isSameCairoDay(pkg.pkgStartDate, pkgStartDate)
      );
    });
    logger.info("Package Matched", {
      status: p?.status,
      remainingClasses: p?.remainingClasses,
      pkgEndDate: p?.pkgEndDate,
    });
    if (!p) throw new NotFoundError("PACKAGE_NOT_FOUND", "Package not found");
    const storedStart = p.pkgStartDate;
    if (newClasses < 0)
      throw new BadRequestError(
        "INVALID_CLASSES_NUMBER",
        "Invalid classes number"
      );

    const now = new Date();
    const isFrozen = p.status === "FROZEN" || Boolean(p.freezeInfo?.isFrozen);
    let targetStatus: "ACTIVE" | "EXPIRED" | "COMPLETED" | "FROZEN" | "DELETED" = p.status;

    const catalogDoc = await Package.findById(pkgId).session(session ?? null);
    const isSpace = catalogDoc ? isUnlimitedSpaceAccess(catalogDoc.category) : false;

    if (p.status !== "DELETED") {
      if (isFrozen) {
        targetStatus = "FROZEN";
      } else if (isPackageExpired(p.pkgEndDate, now)) {
        targetStatus = "EXPIRED";
      } else if (newClasses <= 0 && !isSpace) {
        targetStatus = "COMPLETED";
      } else {
        targetStatus = "ACTIVE";
      }
    }

    await this.updateOne(
      {
        uid,
        packages: {
          $elemMatch: {
            pkgId: new Types.ObjectId(pkgId),
            pkgStartDate: storedStart,
          },
        },
      },
      {
        $set: {
          "packages.$[pkg].remainingClasses": newClasses,
          "packages.$[pkg].status": targetStatus,
        },
      },
      {
        arrayFilters: [
          {
            "pkg.pkgId": new Types.ObjectId(pkgId),
            "pkg.pkgStartDate": storedStart,
          },
        ],
        ...(session ? { session } : {}),
      }
    );
  }
);

MemberSchema.static(
  "editExpiryDate",
  async function (
    uid: string,
    pkgId: string,
    pkgStartDate: string,
    newDate: string,
    session: ClientSession
  ): Promise<void> {
    logger.info("Data", { pkgId, pkgStartDate });
    const member = await this.findOne({ uid });
    if (!member) throw new NotFoundError("ERROR");
    const { isSameCairoDay, toStoredPackageDate, startOfTodayCairo } =
      await import("../utils/timezone");
    const p = member.packages.find((pkg) => {
      return (
        pkg.pkgId.toString() === pkgId &&
        isSameCairoDay(pkg.pkgStartDate, pkgStartDate)
      );
    });
    logger.info("Package Matched", {
      status: p?.status,
      remainingClasses: p?.remainingClasses,
      pkgEndDate: p?.pkgEndDate,
    });
    if (!p) throw new NotFoundError("PACKAGE_NOT_FOUND", "Package not found");
    const storedStart = p.pkgStartDate;
    const normalizedEnd = toStoredPackageDate(newDate);

    const isFrozen = p.status === "FROZEN" || Boolean(p.freezeInfo?.isFrozen);
    let targetStatus: "ACTIVE" | "EXPIRED" | "COMPLETED" | "FROZEN" | "DELETED" = p.status;

    const expiryCatalogDoc = await Package.findById(pkgId);
    const isExpirySpace = expiryCatalogDoc
      ? isUnlimitedSpaceAccess(expiryCatalogDoc.category)
      : false;

    if (p.status !== "DELETED") {
      if (isFrozen) {
        targetStatus = "FROZEN";
      } else if (normalizedEnd < startOfTodayCairo()) {
        targetStatus = "EXPIRED";
      } else if (p.remainingClasses <= 0 && !isExpirySpace) {
        targetStatus = "COMPLETED";
      } else {
        targetStatus = "ACTIVE";
      }
    }

    await this.updateOne(
      {
        uid,
        packages: {
          $elemMatch: {
            pkgId: new Types.ObjectId(pkgId),
            pkgStartDate: storedStart,
          },
        },
      },
      {
        $set: {
          "packages.$[pkg].pkgEndDate": normalizedEnd,
          "packages.$[pkg].status": targetStatus,
        },
      },
      {
        arrayFilters: [
          {
            "pkg.pkgId": new Types.ObjectId(pkgId),
            "pkg.pkgStartDate": storedStart,
          },
        ],
        session,
      }
    );
  }
);

MemberSchema.static(
  "pushAdjustmentRecord",
  async function (
    uid: string,
    pkgId: string,
    pkgStartDate: Date,
    record: IAdjustmentRecord,
    session: ClientSession
  ): Promise<void> {
    await this.updateOne(
      { uid },
      {
        $push: {
          "packages.$[pkg].adjustmentHistory": record,
        },
      },
      {
        arrayFilters: [
          {
            "pkg.pkgId": new Types.ObjectId(pkgId),
            "pkg.pkgStartDate": pkgStartDate,
          },
        ],
        session,
      }
    );
  }
);

MemberSchema.static(
  "hasPackageOnStartDay",
  async function (
    uid: string,
    pkgId: string,
    startDate: string,
    session?: ClientSession | null
  ): Promise<boolean> {
    const { start, end } = cairoDayRange(startDate);
    const query: any = {
      uid: new Types.ObjectId(uid),
      packages: {
        $elemMatch: {
          pkgId: new Types.ObjectId(pkgId),
          pkgStartDate: { $gte: start, $lt: end },
          status: { $ne: "CANCELLED" },
        },
      },
    };
    const existing = await this.findOne(query).session(session || null);
    return !!existing;
  }
);

const Member = mongoose.model<IMember, IMemberModel>("Member", MemberSchema);

export default Member;
