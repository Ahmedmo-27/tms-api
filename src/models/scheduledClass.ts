import mongoose, {
  Document,
  Schema,
  Types,
  Model,
  ClientSession,
} from "mongoose";
import { ConflictError, NotFoundError } from "../core/ApiError";
import { SCAN_ERROR_MESSAGES } from "../utils/error-messages";
import { Server } from "http";
import logger from "../config/logger";

interface IMemberBooking {
  uid: Types.ObjectId;
  method: string;
}

interface IWaitlistedMember {
  uid: Types.ObjectId;
  addedAt: Date;
  isManual?: boolean;
}

export interface IAttendanceConfirmation {
  confirmed: boolean;
  confirmedCount: number;
  hasMissingPlace: boolean;
  confirmedAt?: Date;
  confirmedBy?: Types.ObjectId;
  notes?: string;
}

export interface IShadowCoachAttendance {
  shadowCoachId?: Types.ObjectId;
  confirmed: boolean;
  confirmedAt?: Date;
  confirmedByCoachId?: Types.ObjectId;
  confirmedByCoachName?: string;
  notes?: string;
}

export interface IScheduledClass extends Document {
  cid: Types.ObjectId;
  locationId: Types.ObjectId;
  startTime: Date;
  endTime: Date;
  availableSlots: number;
  bookedMembers: IMemberBooking[];
  coachId: Types.ObjectId[];
  coachName?: string;
  shadowCoachId?: Types.ObjectId[];
  shadowCoachName?: string;
  /** Legacy: classes confirmed back when only one shadow coach was allowed. */
  shadowCoachAttendance?: IShadowCoachAttendance;
  shadowCoachAttendances?: IShadowCoachAttendance[];
  scans: IMemberScan[];
  waitlistedMembers: IWaitlistedMember[];
  waitingList: string[];
  attendanceConfirmation?: IAttendanceConfirmation;
}

export interface IScheduledClassMethods {
  checkBookedMember(
    uid: string,
    member: string,
    io: Server,
    /** Saves the refused scan before screens are told to reload. */
    saveRefusal?: () => Promise<void>,
  ): Promise<boolean>;
  addMemberToWaitingList(fcmToken: string): Promise<boolean>;
}

interface IScheduledClassStatics {
  bookMember(
    scid: string,
    uid: string,
    usedPkg: string,
    session: ClientSession,
    allowOverbooking?: boolean,
  ): Promise<void>;
  bookNonUser(
    scid: string,
    session: ClientSession,
    allowOverbooking?: boolean,
  ): Promise<void>;
  removeBookedNonUser(
    scid: string,
    session: ClientSession,
  ): Promise<string[] | undefined>;
  removeBookedMember(
    scid: string,
    uid: string,
    session: ClientSession,
  ): Promise<string[] | undefined>;
  addMemberScan(
    scid: string,
    uid: string,
    status?: boolean,
    session?: ClientSession,
    methodOverride?: string,
  ): Promise<void>;
  removeSuccessfulMemberScan(
    scid: string,
    uid: string,
    session?: ClientSession,
  ): Promise<void>;
  removeFailedMemberScan(
    scid: string,
    uid: string,
  ): Promise<void>;
  addMemberToWaitlistOverride(scid: string, uid: string): Promise<void>;
  removeMemberFromWaitlist(scid: string, uid: string): Promise<void>;
  assertOnWaitlist(scid: string, uid: string): Promise<void>;
  addMemberToWaitlistOverride(scid: string, uid: string): Promise<void>;
  removeMemberFromWaitlist(scid: string, uid: string): Promise<void>;
  assertOnWaitlist(scid: string, uid: string): Promise<void>;
}

type IScheduledClassModel = Model<IScheduledClass, {}, IScheduledClassMethods> &
  IScheduledClassStatics;

interface IMemberScan {
  _id?: Types.ObjectId;
  uid?: Types.ObjectId;
  guestName?: string;
  guestPhone?: string;
  scanTime: Date;
  method?: string;
  status: boolean | string;
  pkgId?: Types.ObjectId;
}

const MemberScanSchema = new Schema({
  uid: {
    type: Schema.Types.ObjectId,
    ref: "User",
    required: false,
  },
  guestName: {
    type: String,
    required: false,
  },
  guestPhone: {
    type: String,
    required: false,
  },
  scanTime: {
    type: Date,
    required: true,
  },
  method: {
    type: String,
    required: false,
  },
  status: {
    type: Schema.Types.Mixed,
    default: true,
  },
  pkgId: {
    type: Schema.Types.ObjectId,
    ref: "Package",
    required: false,
  },
});
// trigger redeployment
const ScheduledClassSchema = new Schema<
  IScheduledClass,
  IScheduledClassModel,
  IScheduledClassMethods
>({
  cid: {
    type: Schema.Types.ObjectId,
    ref: "Class",
    required: true,
  },
  locationId: {
    type: Schema.Types.ObjectId,
    ref: "Location",
    required: true,
  },
  startTime: {
    type: Date,
    required: true,
  },
  endTime: {
    type: Date,
    required: true,
  },
  availableSlots: {
    type: Number,
    required: true,
  },
  bookedMembers: [
    {
      uid: {
        type: Schema.Types.ObjectId,
        ref: "User",
        required: true,
      },
      method: {
        type: String,
        required: true,
      },
    },
  ],
  coachId: [{
    type: Schema.Types.ObjectId,
    ref: "Coach",
  }],
  coachName: {
    type: String,
    required: false,
  },
  shadowCoachId: {
    type: [{ type: Schema.Types.ObjectId, ref: "Coach" }],
    default: undefined,
  },
  shadowCoachName: {
    type: String,
    required: false,
  },
  shadowCoachAttendance: {
    confirmed: { type: Boolean, default: false },
    confirmedAt: { type: Date },
    confirmedByCoachId: { type: Schema.Types.ObjectId, ref: "Coach" },
    confirmedByCoachName: { type: String },
    notes: { type: String },
  },
  shadowCoachAttendances: {
    type: [
      {
        _id: false,
        shadowCoachId: { type: Schema.Types.ObjectId, ref: "Coach", required: true },
        confirmed: { type: Boolean, default: false },
        confirmedAt: { type: Date },
        confirmedByCoachId: { type: Schema.Types.ObjectId, ref: "Coach" },
        confirmedByCoachName: { type: String },
        notes: { type: String },
      },
    ],
    default: undefined,
  },
  scans: [MemberScanSchema],
  waitingList: {
    type: [String],
    required: false,
  },
  waitlistedMembers: {
    type: [
      {
        uid: { type: Schema.Types.ObjectId, ref: "User", required: true },
        addedAt: { type: Date, default: Date.now },
        isManual: { type: Boolean, default: false },
      },
    ],
    default: [],
  },
  attendanceConfirmation: {
    confirmed: { type: Boolean, default: false },
    confirmedCount: { type: Number, default: 0 },
    hasMissingPlace: { type: Boolean, default: false },
    confirmedAt: { type: Date },
    confirmedBy: { type: Schema.Types.ObjectId, ref: "User" },
    notes: { type: String, default: "" },
  },
});

ScheduledClassSchema.static(
  "bookMember",
  async function (
    scid: string,
    uid: string,
    usedPkg: string,
    session: ClientSession,
    allowOverbooking: boolean = false,
  ): Promise<void> {
    const filter: any = {
      _id: new Types.ObjectId(scid),
      bookedMembers: {
        $not: { $elemMatch: { uid: new Types.ObjectId(uid) } },
      },
    };
    if (!allowOverbooking) {
      filter.availableSlots = { $gt: 0 };
    }
    const result = await this.findOneAndUpdate(
      filter,
      {
        $push: {
          bookedMembers: { uid: new Types.ObjectId(uid), method: usedPkg },
        },
        $inc: { availableSlots: -1 },
      },
      {
        new: true,
        session,
      },
    );
    if (!result) {
      const cls = await this.findById(scid).session(session);
      if (!cls) {
        throw new NotFoundError("CLASS_NOT_FOUND", "Scheduled class not found");
      }
      const alreadyBooked = cls.bookedMembers?.some(
        (m: any) => m.uid.toString() === uid,
      );
      if (alreadyBooked) {
        throw new ConflictError(
          "ALREADY_BOOKED",
          "Member is already booked for this class",
        );
      }
      throw new ConflictError("CLASS_FULLY_BOOKED", "Class is fully booked");
    }
  },
);

ScheduledClassSchema.static(
  "bookNonUser",
  async function (
    scid: string,
    session: ClientSession,
    allowOverbooking: boolean = false,
  ): Promise<void> {
    const filter: any = {
      _id: new Types.ObjectId(scid),
    };
    if (!allowOverbooking) {
      filter.availableSlots = { $gt: 0 };
    }
    const result = await this.findOneAndUpdate(
      filter,
      {
        $inc: { availableSlots: -1 },
      },
      {
        new: true,
        session,
      },
    );
    if (!result)
      throw new ConflictError("CLASS_FULLY_BOOKED", "Class is fully booked");
  },
);

ScheduledClassSchema.static(
  "removeBookedMember",
  async function (
    scid: string,
    uid: string,
    session: ClientSession,
  ): Promise<string[] | undefined> {
    let notifyWaitingList = false;
    const scheduledClass = (await this.findById(scid)) as IScheduledClass | null;
    if (!scheduledClass)
      throw new NotFoundError(
        "CLASS_NOT_FOUND",
        "ScheduledClass was not found",
      );
    const member = scheduledClass.bookedMembers.find((m) => m.uid.equals(uid));
    if (!member)
      throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found");
    logger.info("Removing member from cls", { uid, scid });
    if (scheduledClass.availableSlots == 0) notifyWaitingList = true;
    await this.updateOne(
      {
        _id: new Types.ObjectId(scid),
        bookedMembers: { $elemMatch: { uid: new Types.ObjectId(uid) } },
      },
      {
        $pull: { bookedMembers: { uid: new Types.ObjectId(uid) } },
        $inc: { availableSlots: 1 },
      },
      { session },
    );
    if (notifyWaitingList) return scheduledClass.waitingList;
    else return [];
  },
);

ScheduledClassSchema.static(
  "removeBookedNonUser",
  async function (
    scid: string,
    session: ClientSession,
  ): Promise<string[] | undefined> {
    let notifyWaitingList = false;
    const scheduledClass = (await this.findById(scid)) as IScheduledClass | null;
    if (!scheduledClass)
      throw new NotFoundError(
        "CLASS_NOT_FOUND",
        "ScheduledClass was not found",
      );
    if (scheduledClass.availableSlots == 0) notifyWaitingList = true;
    await this.updateOne(
      {
        _id: new Types.ObjectId(scid),
      },
      {
        $inc: { availableSlots: 1 },
      },
      { session },
    );
    if (notifyWaitingList) return scheduledClass.waitingList;
    else return [];
  },
);

ScheduledClassSchema.method(
  "checkBookedMember",
  async function (
    uid: string,
    member: string,
    io: Server,
    saveRefusal?: () => Promise<void>,
  ): Promise<boolean> {
    const scheduledClass = this as unknown as IScheduledClass;
    const booking = scheduledClass.bookedMembers.find((memberBooking: IMemberBooking) =>
      memberBooking.uid.equals(uid),
    );
    logger.info("DATA: ", {
      uid,
      members: scheduledClass.bookedMembers,
      booking,
    });
    if (!booking) {
      try {
        await saveRefusal?.();
      } finally {
        io.emit("FAILED-SCAN", {
          code: "CLASS_NOT_BOOKED",
          message: "Member is not booked",
          member,
        });
      }
      return false;
    }
    return true;
  },
);

ScheduledClassSchema.static(
  "addMemberScan",
  async function (
    scid: string,
    uid: string,
    status: boolean,
    session?: ClientSession,
    methodOverride?: string,
  ) {
    const scls = await this.findOne({
      _id: new Types.ObjectId(scid),
      bookedMembers: { $elemMatch: { uid: new Types.ObjectId(uid) } },
    });
    const booking = scls?.bookedMembers.find((b) => b.uid.equals(uid));
    let scanMethod =
      methodOverride !== undefined ? methodOverride : booking?.method;
    if (scanMethod === "Waitlist Confirmed") {
      scanMethod = "Walk In";
    }
    const existingPendingScan = scls?.scans?.find(
      (s) =>
        ((s.uid as any)?._id ? (s.uid as any)._id.toString() : s.uid?.toString()) === uid &&
        s.status !== status,
    );

    let result;
    if (existingPendingScan) {
      result = await this.findOneAndUpdate(
        {
          _id: new Types.ObjectId(scid),
          "scans._id": existingPendingScan._id,
        },
        {
          $set: {
            "scans.$.method": scanMethod,
            "scans.$.status": status,
            "scans.$.scanTime": new Date(),
          },
        },
        { new: true, session },
      );
    } else {
      result = await this.findOneAndUpdate(
        {
          _id: new Types.ObjectId(scid),
          scans: {
            $not: {
              $elemMatch: {
                uid: new Types.ObjectId(uid),
                status,
              },
            },
          },
        },
        {
          $push: {
            scans: {
              uid: new Types.ObjectId(uid),
              scanTime: new Date(),
              method: scanMethod,
              status,
            },
          },
        },
        {
          new: true,
          session,
        },
      );
    }
    if (!result)
      throw new ConflictError(
        "CLASS_ALREADY_SCANNED",
        SCAN_ERROR_MESSAGES.CLASS_ALREADY_SCANNED,
      );
  },
);

ScheduledClassSchema.static(
  "removeSuccessfulMemberScan",
  async function (
    scid: string,
    uid: string,
    session?: ClientSession,
  ): Promise<void> {
    await this.updateOne(
      { _id: new Types.ObjectId(scid) },
      {
        $pull: {
          scans: {
            uid: new Types.ObjectId(uid),
            status: true,
          },
        },
      },
      { session },
    );
  },
);

ScheduledClassSchema.static(
  "removeFailedMemberScan",
  async function (
    scid: string,
    uid: string,
  ): Promise<void> {
    await this.updateOne(
      { _id: new Types.ObjectId(scid) },
      {
        $pull: {
          scans: {
            uid: new Types.ObjectId(uid),
            status: false,
          },
        },
      },
    );
  },
);

ScheduledClassSchema.static(
  "addMemberToWaitlistOverride",
  async function (scid: string, uid: string): Promise<void> {
    const scheduledClass = await this.findById(scid);
    if (!scheduledClass)
      throw new NotFoundError("CLASS_NOT_FOUND", "Scheduled class not found");
    const alreadyBooked = scheduledClass.bookedMembers.some(
      (m) => m.uid.toString() === uid,
    );
    if (alreadyBooked)
      throw new ConflictError("ALREADY_BOOKED", "Member is already booked into this session");
    const alreadyWaitlisted = scheduledClass.waitlistedMembers.some(
      (m) => m.uid.toString() === uid,
    );
    if (alreadyWaitlisted)
      throw new ConflictError("ALREADY_WAITLISTED", "Member is already on the waitlist");
    await this.updateOne(
      { _id: new Types.ObjectId(scid) },
      {
        $push: {
          waitlistedMembers: {
            uid: new Types.ObjectId(uid),
            addedAt: new Date(),
            isManual: true,
          },
        },
      },
    );
  },
);

ScheduledClassSchema.static(
  "assertOnWaitlist",
  async function (scid: string, uid: string): Promise<void> {
    const scheduledClass = await this.findById(scid);
    if (!scheduledClass)
      throw new NotFoundError("CLASS_NOT_FOUND", "Scheduled class not found");
    const onWaitlist = scheduledClass.waitlistedMembers.some(
      (m) => m.uid.toString() === uid,
    );
    if (!onWaitlist)
      throw new NotFoundError("NOT_ON_WAITLIST", "Member is not on the waitlist");
  },
);

ScheduledClassSchema.static(
  "removeMemberFromWaitlist",
  async function (scid: string, uid: string): Promise<void> {
    const result = await this.updateOne(
      {
        _id: new Types.ObjectId(scid),
        "waitlistedMembers.uid": new Types.ObjectId(uid),
      },
      { $pull: { waitlistedMembers: { uid: new Types.ObjectId(uid) } } },
    );
    if (result.matchedCount === 0)
      throw new NotFoundError("NOT_ON_WAITLIST", "Member is not on the waitlist");
  },
);

ScheduledClassSchema.method(
  "addMemberToWaitingList",
  async function (fcmToken: string): Promise<void> {
    const res = await this.model("ScheduledClass").updateOne(
      {
        _id: this._id,
        availableSlots: { $lte: 0 },
      },
      {
        $addToSet: { waitingList: fcmToken },
      },
    );

    if (res.matchedCount === 0) {
      throw new Error("Cannot join waiting list while slots are available");
    }
  },
);

// Loading a class stored with a single shadow coach wraps it in an array and marks it
// modified, which would make unrelated concurrent saves fail with a VersionError.
ScheduledClassSchema.post("init", function () {
  this.unmarkModified("shadowCoachId");
});

ScheduledClassSchema.index({ startTime: 1 });
ScheduledClassSchema.index({ endTime: 1 });
ScheduledClassSchema.index({ locationId: 1, startTime: 1 });
ScheduledClassSchema.index({ cid: 1, startTime: 1, locationId: 1 });
ScheduledClassSchema.index({ coachId: 1, startTime: 1 });
ScheduledClassSchema.index({ shadowCoachId: 1, startTime: 1 }, { sparse: true });
ScheduledClassSchema.index({ "bookedMembers.uid": 1 });
ScheduledClassSchema.index({ "scans.uid": 1 }, { sparse: true });

const ScheduledClass = mongoose.model<IScheduledClass, IScheduledClassModel>(
  "ScheduledClass",
  ScheduledClassSchema,
);

export default ScheduledClass;
