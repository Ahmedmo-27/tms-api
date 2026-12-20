import { Request, Response } from "express";
import { AuthRequest } from "../../middlewares/auth.middleware";
import Member from "../../models/member";
import { ApiError, NotFoundError } from "../../core/ApiError";
import { SuccessResponse } from "../../core/ApiResponse";
import asyncHandler from "../../utils/asyncHandler";

import { BookingsService } from "../../services/bookings-service";
import { SchedulerService } from "../../services/scheduler-service";
import { CardCheckInService } from "../../services/card-checkin-service";
import ScheduledClass from "../../models/scheduledClass";
import { parseScanPayload } from "../../utils/scan-payload";
import { getInvalidQrCodeMessage } from "../../utils/error-messages";
import {
  AppVersionRequest,
  compareSemver,
  UPDATE_REMINDER_MESSAGE,
  withUpdateReminder,
} from "../../middlewares/appVersion.middleware";
import {
  invalidateMemberReadCache,
  invalidateScanReadCache,
} from "../../cache/response-cache";

/** Newest app build that offers a paid drop-in on any booking error it does not know. */
const LAST_APP_WITHOUT_WAITLIST_ERRORS = "1.0.13";

/**
 * Those builds open the payment gateway from the drop-in offer. CLASS_NOT_FOUND
 * makes them show the message only, so nobody pays for a spot they can't have.
 */
async function toPaymentSafeError(
  req: Request,
  scid: string,
  err: unknown,
): Promise<unknown> {
  const version = (req as AppVersionRequest).appVersionInfo?.clientVersion;
  if (!(err instanceof ApiError)) return err;
  if (version && compareSemver(version, LAST_APP_WITHOUT_WAITLIST_ERRORS) > 0)
    return err;
  const noSpot = [
    "SPOT_RESERVED",
    "STILL_WAITING",
    "RESERVATION_EXPIRED",
    "CLASS_FULLY_BOOKED",
    "ALREADY_BOOKED",
  ].includes(err.code);
  if (noSpot || !(await BookingsService.allowsDropIn(scid)))
    return new NotFoundError("CLASS_NOT_FOUND", err.message, { code: err.code });
  return err;
}

function sendAttendanceSuccess(req: Request, res: Response): void {
  const authReq = req as AuthRequest;
  if (authReq.user?._id) invalidateScanReadCache(authReq.user._id);
  const versionReq = req as AppVersionRequest;
  if (versionReq.isOutdatedMobileApp) {
    res.status(200).json({
      statusCode: 200,
      message: withUpdateReminder(req, "Class Attended!"),
      media_type: "application/json",
      data: {
        status: true,
        title: "Class Attended Successfully",
        desc: UPDATE_REMINDER_MESSAGE,
      },
    });
    return;
  }
  new SuccessResponse("Class Attended!").send(res);
}

export const getSchedule = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const date = req.query.date;
  const scheduleData = await SchedulerService.getSchedule(date as string, undefined, true);
  new SuccessResponse("Scheduled Classes Found!", scheduleData).send(res);
});

export const getBookings = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const authReq = req as AuthRequest;
  // get member
  const _id = authReq.user._id;
  let member = await Member.findOne({ uid: _id })
    .populate({
      path: "bookings.scid",
      populate: [
        {
          path: "cid",
          model: "Class",
        },
        {
          path: "coachId",
          model: "Coach",
        },
      ],
    });
  if (!member && authReq.user.role === "user") {
    new SuccessResponse("Bookings Found!", []).send(res);
    return;
  }
  if (!member)
    throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found", { _id });
  member.bookings = member.bookings.filter(
    (b) => b.scid && typeof b.scid === "object" && b.scid._id
  );
  new SuccessResponse("Bookings Found!", member.bookings).send(res);
});

export const bookClass = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const authReq = req as AuthRequest;
  const uid = authReq.user._id as string;
  const scid = req.params.scid;
  if (scid === "app_update_reminder" || scid === "app_update_required") {
    new SuccessResponse(UPDATE_REMINDER_MESSAGE).send(res);
    return;
  }
  let result;
  try {
    result = await BookingsService.addBooking(uid, scid, false, "member");
  } catch (err) {
    throw await toPaymentSafeError(req, scid, err);
  }
  invalidateMemberReadCache(uid);
  new SuccessResponse(withUpdateReminder(req, "Class Booked!"), {
    usesPackageSession: result.usesPackageSession,
    cancellationDeadline: result.cancellationDeadline.toISOString(),
  }).send(res);
});

export const checkDropIn = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const uid = (req as AuthRequest).user._id as string;
  const result = await BookingsService.checkDropIn(uid, req.params.scid);
  new SuccessResponse("Drop-in available", result).send(res);
});

export const bookDropIn = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const authReq = req as AuthRequest;
  const uid = authReq.user._id as string;
  const { scid, merchantReferenceId, promoCode } = req.body;
  await BookingsService.bookDropIn(uid, scid, merchantReferenceId, promoCode);
  invalidateMemberReadCache(uid);
  new SuccessResponse(withUpdateReminder(req, "Class Booked!")).send(res);
});

export const subToWaitingList = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const authReq = req as AuthRequest;
  const uid = authReq.user._id as string;
  const { fcmToken, scid } = req.body;
  if (scid === "app_update_reminder" || scid === "app_update_required") {
    new SuccessResponse(UPDATE_REMINDER_MESSAGE).send(res);
    return;
  }
  await BookingsService.addMemberToWaitingList(uid, fcmToken, scid);
  invalidateMemberReadCache(uid);
  new SuccessResponse(withUpdateReminder(req, "Subscribed To Waiting List!")).send(res);
});

export const cancelDropIn = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const authReq = req as AuthRequest;
  const uid = authReq.user._id as string;
  const scid = req.params.scid;
  await BookingsService.cancelDropIn(uid, scid);
  invalidateMemberReadCache(uid);
  new SuccessResponse(withUpdateReminder(req, "Class Canceled!")).send(res);
});

export const attendClass = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const authReq = req as AuthRequest;
  // A real string: the duplicate checks compare it with `===`.
  const _id = String(authReq.user._id);
  const attendanceId = req.params.attendanceId;
  const io = req.app.get("io");
  const payload = parseScanPayload(attendanceId);
  // Branches on access cards check members in at the desk instead.
  await CardCheckInService.assertQrScanAllowed(payload);

  const runScan = async (record: () => Promise<void>) => {
    try {
      await BookingsService.runMemberScan(_id, payload, io, record);
      sendAttendanceSuccess(req, res);
    } catch (err) {
      // Failed scans can still record a FAILED row and emit FAILED-SCAN.
      invalidateScanReadCache(_id);
      throw err;
    }
  };

  if (payload.type === "pt") {
    await runScan(() => BookingsService.recordPtAttendance(_id, io));
    return;
  }

  if (payload.type === "branch_pt") {
    await runScan(() =>
      BookingsService.recordPtAttendance(_id, io, payload.locationId),
    );
    return;
  }

  if (payload.type === "legacy_open_gym") {
    await runScan(() => BookingsService.recordLegacyOpenGymAttendance(_id, io));
    return;
  }

  if (payload.type === "branch_open_gym") {
    await runScan(() =>
      BookingsService.recordOpenGymAttendance(_id, io, payload.locationId),
    );
    return;
  }

  if (payload.type === "scheduled_class") {
    const scheduledClass = await ScheduledClass.findById(
      payload.scheduledClassId,
    );
    if (scheduledClass) {
      await runScan(() =>
        BookingsService.recordAttendance(_id, payload.scheduledClassId, io),
      );
      return;
    }

    throw new NotFoundError(
      "CLASS_QR_NOT_FOUND",
      getInvalidQrCodeMessage(attendanceId, "class_not_found"),
      { attendanceId, scheduledClassId: payload.scheduledClassId },
    );
  }

  throw new NotFoundError(
    "INVALID_QR_CODE",
    getInvalidQrCodeMessage(attendanceId, "unrecognized"),
    { attendanceId },
  );
});

export const cancelClass = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const authReq = req as AuthRequest;
  // get member and class to cancel
  const _id = authReq.user._id as string;
  const scid = req.params.scid;
  const result = await BookingsService.cancelBooking(_id, scid, "member");
  invalidateMemberReadCache(_id);
  const message = result.lateCancellation
    ? "Booking cancelled. Since it was within 3 hours of the class, the session was still deducted from your package."
    : "Class Canceled!";
  new SuccessResponse(withUpdateReminder(req, message), result).send(res);
});
