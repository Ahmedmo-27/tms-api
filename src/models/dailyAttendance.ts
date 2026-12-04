import mongoose, { Document, Schema, ClientSession, Model } from "mongoose";
import { ConflictError } from "../core/ApiError";
import { Server } from "http";

/** Links an invited guest's open gym row to the member who paid for it. */
export interface OpenGymInvitationLink {
  /** Inviting member (User id). */
  invitedBy: string;
  /** Subdocument id of the inviter's package the invitation came from. */
  invitedByPackageId: string;
}

export interface IDailyAttendance extends Document {
  date: Date;
  ptAttendance: [
    {
      uid?: mongoose.Types.ObjectId;
      guestName?: string;
      guestPhone?: string;
      coachId?: mongoose.Types.ObjectId;
      time: Date;
      method: string;
      status: "SUCCESS" | "FAILED" | "WILL_PAY" | "FOC";
      locationId?: mongoose.Types.ObjectId;
      /** Catalog package the visit was charged to; absent on rows predating this field. */
      pkgId?: mongoose.Types.ObjectId;
    }
  ];
  openGymAttendance: [
    {
      uid?: mongoose.Types.ObjectId;
      guestName?: string;
      guestPhone?: string;
      time: Date;
      method: string;
      status: "SUCCESS" | "FAILED" | "WILL_PAY" | "FOC";
      locationId?: mongoose.Types.ObjectId;
      /** Catalog package the visit was charged to; absent on rows predating this field. */
      pkgId?: mongoose.Types.ObjectId;
      /** Set on guests checked in with a member's invitation. */
      invitedBy?: mongoose.Types.ObjectId;
      invitedByPackageId?: mongoose.Types.ObjectId;
    }
  ];
}

type DailyAttendanceModel = Model<IDailyAttendance> & {
  recordPtAttendance(
    uid: string,
    method: string,
    session: ClientSession | null | undefined,
    status: "SUCCESS" | "FAILED" | "WILL_PAY" | "FOC",
    io: Server,
    locationId?: string,
    coachId?: string,
    at?: Date,
    pkgId?: string,
  ): Promise<{ dayId: string; rowId: string }>;
  recordPtGuestAttendance(
    guestName: string,
    guestPhone: string,
    method: string,
    session: ClientSession | null | undefined,
    status: "SUCCESS" | "FAILED" | "WILL_PAY" | "FOC",
    io: Server,
    locationId?: string,
    coachId?: string,
    at?: Date,
  ): Promise<{ dayId: string; rowId: string }>;
  recordOpenGymAttendance(
    uid: string,
    method: string,
    session: ClientSession | null | undefined,
    status: "SUCCESS" | "FAILED",
    io: Server,
    locationId?: string,
    at?: Date,
    pkgId?: string,
  ): Promise<void>;
  recordOpenGymGuestAttendance(
    guestName: string,
    guestPhone: string,
    method: string,
    session: ClientSession | null | undefined,
    status: "SUCCESS" | "FAILED",
    io: Server,
    locationId?: string,
    at?: Date,
    invitation?: OpenGymInvitationLink,
  ): Promise<{ dayId: string; rowId: string }>;
  hasSuccessfulRowSince(
    uid: string,
    source: "ptAttendance" | "openGymAttendance",
    since: Date,
    locationId?: string,
  ): Promise<boolean>;
  hasSuccessfulOpenGymToday(
    uid: string,
    locationId?: string,
    session?: ClientSession
  ): Promise<boolean>;
  hasSuccessfulOpenGymGuestToday(
    guestPhone: string,
    locationId?: string,
    session?: ClientSession
  ): Promise<boolean>;
};

function utcDayBounds(at: Date): { start: Date; end: Date } {
  const start = new Date(at);
  start.setUTCHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setUTCHours(23, 59, 59, 999);
  return { start, end };
}

const DailyAttendanceSchema: Schema<IDailyAttendance, DailyAttendanceModel> =
  new Schema({
    date: {
      type: Date,
      required: true,
    },
    ptAttendance: [
      {
        uid: { type: Schema.Types.ObjectId, ref: "User", required: false },
        guestName: { type: String, required: false },
        guestPhone: { type: String, required: false },
        coachId: { type: Schema.Types.ObjectId, ref: "Coach", default: null },
        time: { type: Date, required: true },
        method: { type: String, required: true },
        status: { type: String, enum: ["SUCCESS", "FAILED", "WILL_PAY", "FOC"], default: "SUCCESS" },
        locationId: { type: Schema.Types.ObjectId, ref: "Location", default: null },
        pkgId: { type: Schema.Types.ObjectId, ref: "Package", default: null },
      },
    ],
    openGymAttendance: [
      {
        uid: { type: Schema.Types.ObjectId, ref: "User", required: false },
        guestName: { type: String },
        guestPhone: { type: String },
        time: { type: Date, required: true },
        method: { type: String, required: true },
        status: { type: String, enum: ["SUCCESS", "FAILED", "WILL_PAY", "FOC"], default: "SUCCESS" },
        locationId: { type: Schema.Types.ObjectId, ref: "Location", default: null },
        pkgId: { type: Schema.Types.ObjectId, ref: "Package", default: null },
        invitedBy: { type: Schema.Types.ObjectId, ref: "User" },
        invitedByPackageId: { type: Schema.Types.ObjectId },
      },
    ],
  });

DailyAttendanceSchema.static(
  "recordPtAttendance",
  async function (
    uid: string,
    method: string,
    session: ClientSession | null | undefined,
    status: "SUCCESS" | "FAILED" | "WILL_PAY" | "FOC",
    io: Server,
    locationId?: string,
    coachId?: string,
    at?: Date,
    pkgId?: string,
  ): Promise<{ dayId: string; rowId: string }> {
    const recordedAt = at ?? new Date();
    const { start: startOfDay, end: endOfDay } = utcDayBounds(recordedAt);
    const sessionOpts = session ? { session } : {};

    let day = await this.findOne(
      {
        date: { $gte: startOfDay, $lte: endOfDay },
      },
      null,
      sessionOpts
    );
    if (!day) {
      day = new DailyAttendance({ date: startOfDay });
      await day.save(sessionOpts);
    }
    const newRowId = new mongoose.Types.ObjectId();
    const attendance = await this.findOneAndUpdate(
      {
        _id: day._id,
      },
      {
        $push: {
          ptAttendance: {
            _id: newRowId,
            uid: new mongoose.Types.ObjectId(uid),
            method,
            time: recordedAt,
            status,
            locationId: locationId ? new mongoose.Types.ObjectId(locationId) : null,
            coachId: coachId ? new mongoose.Types.ObjectId(coachId) : null,
            pkgId: pkgId ? new mongoose.Types.ObjectId(pkgId) : null,
          },
        },
      },
      {
        ...sessionOpts,
        new: true,
      }
    );
    if (!attendance) {
      io.emit("FAILED-SCAN", {
        code: "ATTENDANCE_ALREADY_RECORDED",
        message: "Attendance was already recorded",
        member: "",
      });
      throw new ConflictError(
        "ATTENDANCE_ALREADY_RECORDED",
        "Class already in attendance record"
      );
    }
    return { dayId: String(day._id), rowId: newRowId.toString() };
  }
);

DailyAttendanceSchema.static(
  "recordPtGuestAttendance",
  async function (
    guestName: string,
    guestPhone: string,
    method: string,
    session: ClientSession | null | undefined,
    status: "SUCCESS" | "FAILED" | "WILL_PAY" | "FOC",
    io: Server,
    locationId?: string,
    coachId?: string,
    at?: Date,
  ): Promise<{ dayId: string; rowId: string }> {
    const recordedAt = at ?? new Date();
    const { start: startOfDay, end: endOfDay } = utcDayBounds(recordedAt);
    const sessionOpts = session ? { session } : {};

    let day = await this.findOne(
      { date: { $gte: startOfDay, $lte: endOfDay } },
      null,
      sessionOpts
    );
    if (!day) {
      day = new DailyAttendance({ date: startOfDay });
      await day.save(sessionOpts);
    }

    const newRowId = new mongoose.Types.ObjectId();
    const attendance = await this.findOneAndUpdate(
      { _id: day._id },
      {
        $push: {
          ptAttendance: {
            _id: newRowId,
            guestName,
            guestPhone,
            method,
            time: recordedAt,
            status,
            locationId: locationId ? new mongoose.Types.ObjectId(locationId) : null,
            coachId: coachId ? new mongoose.Types.ObjectId(coachId) : null,
          },
        },
      },
      {
        ...sessionOpts,
        new: true,
      }
    );
    if (!attendance) {
      io.emit("FAILED-SCAN", {
        code: "ATTENDANCE_FAILED",
        message: "Failed to record guest attendance",
        member: guestName,
      });
      throw new ConflictError(
        "ATTENDANCE_FAILED",
        "Failed to record guest attendance"
      );
    }
    return { dayId: String(day._id), rowId: newRowId.toString() };
  }
);

/** Whether the member has a successful row timed between `since` and now. */
DailyAttendanceSchema.static(
  "hasSuccessfulRowSince",
  async function (
    uid: string,
    source: "ptAttendance" | "openGymAttendance",
    since: Date,
    locationId?: string,
  ): Promise<boolean> {
    const found = await this.exists({
      date: { $gte: utcDayBounds(since).start },
      [source]: {
        $elemMatch: {
          uid: new mongoose.Types.ObjectId(uid),
          status: "SUCCESS",
          time: { $gte: since, $lte: new Date() },
          ...(locationId
            ? { locationId: new mongoose.Types.ObjectId(locationId) }
            : {}),
        },
      },
    });
    return Boolean(found);
  }
);

DailyAttendanceSchema.static(
  "hasSuccessfulOpenGymToday",
  async function (
    uid: string,
    locationId?: string,
    session?: ClientSession
  ): Promise<boolean> {
    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);
    const endOfDay = new Date();
    endOfDay.setUTCHours(23, 59, 59, 999);

    const elemMatch: Record<string, unknown> = {
      uid: new mongoose.Types.ObjectId(uid),
      status: "SUCCESS",
    };
    if (locationId) {
      elemMatch.locationId = new mongoose.Types.ObjectId(locationId);
    }

    const count = await this.countDocuments(
      {
        date: { $gte: startOfDay, $lte: endOfDay },
        openGymAttendance: { $elemMatch: elemMatch },
      },
      { session },
    );
    return count > 0;
  }
);

DailyAttendanceSchema.static(
  "hasSuccessfulOpenGymGuestToday",
  async function (
    guestPhone: string,
    locationId?: string,
    session?: ClientSession
  ): Promise<boolean> {
    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);
    const endOfDay = new Date();
    endOfDay.setUTCHours(23, 59, 59, 999);

    const elemMatch: Record<string, unknown> = {
      guestPhone,
      status: "SUCCESS",
    };
    if (locationId) {
      elemMatch.locationId = new mongoose.Types.ObjectId(locationId);
    }

    const count = await this.countDocuments(
      {
        date: { $gte: startOfDay, $lte: endOfDay },
        openGymAttendance: { $elemMatch: elemMatch },
      },
      { session },
    );
    return count > 0;
  }
);

DailyAttendanceSchema.static(
  "recordOpenGymAttendance",
  async function (
    uid: string,
    method: string,
    session: ClientSession | null | undefined,
    status: "SUCCESS" | "FAILED",
    io: Server,
    locationId?: string,
    at?: Date,
    pkgId?: string,
  ): Promise<void> {
    const recordedAt = at ?? new Date();
    const { start: startOfDay, end: endOfDay } = utcDayBounds(recordedAt);
    const sessionOpts = session ? { session } : {};

    let day = await this.findOne(
      { date: { $gte: startOfDay, $lte: endOfDay } },
      null,
      sessionOpts,
    );
    if (!day) {
      day = new DailyAttendance({ date: startOfDay });
      await day.save(sessionOpts);
    }

    if (status === "SUCCESS") {
      const alreadyRecorded = day.openGymAttendance.some(
        (entry) =>
          entry.uid?.toString() === uid &&
          entry.status === "SUCCESS" &&
          (!locationId || entry.locationId?.toString() === locationId)
      );
      if (alreadyRecorded) {
        io.emit("FAILED-SCAN", {
          code: "ATTENDANCE_ALREADY_RECORDED",
          message: "Attendance was already recorded",
          member: "",
        });
        throw new ConflictError(
          "ATTENDANCE_ALREADY_RECORDED",
          "Class already in attendance record"
        );
      }
    }

    const attendance = await this.findOneAndUpdate(
      { _id: day._id },
      {
        $push: {
          openGymAttendance: {
            uid: new mongoose.Types.ObjectId(uid),
            method,
            time: recordedAt,
            status,
            locationId: locationId ? new mongoose.Types.ObjectId(locationId) : null,
            pkgId: pkgId ? new mongoose.Types.ObjectId(pkgId) : null,
          },
        },
      },
      {
        ...sessionOpts,
        new: true,
      }
    );
    if (!attendance) {
      io.emit("FAILED-SCAN", {
        code: "ATTENDANCE_ALREADY_RECORDED",
        message: "Attendance was already recorded",
        member: "",
      });
      throw new ConflictError(
        "ATTENDANCE_ALREADY_RECORDED",
        "Class already in attendance record"
      );
    }
  }
);

DailyAttendanceSchema.static(
  "recordOpenGymGuestAttendance",
  async function (
    guestName: string,
    guestPhone: string,
    method: string,
    session: ClientSession | null | undefined,
    status: "SUCCESS" | "FAILED",
    io: Server,
    locationId?: string,
    at?: Date,
    invitation?: OpenGymInvitationLink,
  ): Promise<{ dayId: string; rowId: string }> {
    const recordedAt = at ?? new Date();
    const { start: startOfDay, end: endOfDay } = utcDayBounds(recordedAt);
    const sessionOpts = session ? { session } : {};

    let day = await this.findOne(
      { date: { $gte: startOfDay, $lte: endOfDay } },
      null,
      sessionOpts,
    );
    if (!day) {
      day = new DailyAttendance({ date: startOfDay });
      await day.save(sessionOpts);
    }

    if (status === "SUCCESS") {
      const alreadyRecorded = day.openGymAttendance.some(
        (entry) =>
          entry.guestPhone === guestPhone &&
          entry.status === "SUCCESS" &&
          (!locationId || entry.locationId?.toString() === locationId)
      );
      if (alreadyRecorded) {
        io.emit("FAILED-SCAN", {
          code: "ATTENDANCE_ALREADY_RECORDED",
          message: "Attendance was already recorded",
          member: guestName,
        });
        throw new ConflictError(
          "ATTENDANCE_ALREADY_RECORDED",
          "Open gym attendance already recorded today for this guest",
        );
      }
    }

    const newRowId = new mongoose.Types.ObjectId();
    await this.findOneAndUpdate(
      { _id: day._id },
      {
        $push: {
          openGymAttendance: {
            _id: newRowId,
            guestName,
            guestPhone,
            method,
            time: recordedAt,
            status,
            locationId: locationId ? new mongoose.Types.ObjectId(locationId) : null,
            ...(invitation
              ? {
                  invitedBy: new mongoose.Types.ObjectId(invitation.invitedBy),
                  invitedByPackageId: new mongoose.Types.ObjectId(
                    invitation.invitedByPackageId,
                  ),
                }
              : {}),
          },
        },
      },
      { ...sessionOpts, new: true },
    );
    return { dayId: String(day._id), rowId: newRowId.toString() };
  }
);

DailyAttendanceSchema.index({ date: 1 }, { unique: true });
DailyAttendanceSchema.index({ "ptAttendance.uid": 1 });
DailyAttendanceSchema.index({ "openGymAttendance.uid": 1 });
DailyAttendanceSchema.index({ "ptAttendance._id": 1 });
DailyAttendanceSchema.index({ "openGymAttendance.guestPhone": 1 }, { sparse: true });
DailyAttendanceSchema.index({ "ptAttendance.guestPhone": 1 }, { sparse: true });

const DailyAttendance = mongoose.model<IDailyAttendance, DailyAttendanceModel>(
  "DailyAttendance",
  DailyAttendanceSchema
);

export default DailyAttendance;
