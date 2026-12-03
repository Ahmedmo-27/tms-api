import { Request, Response } from "express";
import Class from "../../models/class";
import Member from "../../models/member";
import ScheduledClass from "../../models/scheduledClass";
import Location from "../../models/location";
import User from "../../models/user";
import {
  BadRequestError,
  ConflictError,
  InternalError,
  NotFoundError,
} from "../../core/ApiError";
import { SuccessResponse } from "../../core/ApiResponse";
import asyncHandler from "../../utils/asyncHandler";
import { BookingsService } from "../../services/bookings-service";
import { SchedulerService } from "../../services/scheduler-service";
import NonUserBooking, { INonUserBooking } from "../../models/nonUserBookings";
import NonUserPackage from "../../models/nonUserPackage";
import Payment from "../../models/payment";
import { normalizePhoneNumber } from "../../utils/phone";
import { Types } from "mongoose";
import DailyAttendance from "../../models/dailyAttendance";
import { ScanAdminService } from "../../services/scan-admin-service";
import { OpenGymInvitationService } from "../../services/open-gym-invitation-service";
import { runInTransaction } from "../../utils/transaction";
import { ClientSession } from "mongoose";
import logger from "../../config/logger";
import { clearFinanceCache } from "../../services/finance-service";
import {
  locationIdsArrayQuery,
  resolveLocationFilter,
  resolveLocationIdForWrite,
  toObjectId,
} from "../../utils/location-scope";

/** Escapes special regex characters so user-supplied strings are treated as literals. */
const escapeRegex = (str: string) => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const getRestrictToLocationId = (req: Request): string | null => {
  return resolveLocationFilter(req);
};

const assertSessionAccess = async (req: Request, scid: string) => {
  await SchedulerService.assertSessionAtLocation(scid, getRestrictToLocationId(req));
};

const processLocations = async (locationsRaw: any) => {
  if (locationsRaw === undefined || locationsRaw === null || locationsRaw === "") return undefined;
  const raw = Array.isArray(locationsRaw) ? locationsRaw : [locationsRaw];
  // Filter out any blank/empty entries before processing
  const locs = raw.map((l: any) => String(l).trim()).filter((l: string) => l.length > 0);
  if (locs.length === 0) return undefined;
  const mappedLocations = [];
  for (const loc of locs) {
    const objectId = toObjectId(loc);
    if (objectId) {
      mappedLocations.push(objectId);
    } else {
      const escaped = escapeRegex(loc);
      const foundLoc = await Location.findOne({
        $or: [
          { branchName: { $regex: new RegExp(`^${escaped}$`, "i") } },
          { location: { $regex: new RegExp(`^${escaped}$`, "i") } },
        ],
      });
      if (foundLoc) {
        mappedLocations.push(foundLoc._id);
      } else {
        throw new BadRequestError("INVALID_LOCATION", `Location "${loc}" not found`);
      }
    }
  }
  return mappedLocations;
};

export const addClass = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const { title, category, price, locations, location, points, allowDropIn, defaultDuration } = req.body;
    const finalLocationsRaw = locations !== undefined ? locations : location;
    if (
      finalLocationsRaw === undefined ||
      finalLocationsRaw === null ||
      finalLocationsRaw === ""
    )
      throw new BadRequestError(
        "LOCATION_REQUIRED",
        "At least one location is required",
      );
    const finalLocations = await processLocations(finalLocationsRaw);
    if (!finalLocations || finalLocations.length === 0)
      throw new BadRequestError(
        "LOCATION_REQUIRED",
        "At least one location is required",
      );

    const parsedDefaultDuration =
      defaultDuration !== undefined && defaultDuration !== null && defaultDuration !== ""
        ? Number(defaultDuration)
        : undefined;
    if (parsedDefaultDuration !== undefined && (isNaN(parsedDefaultDuration) || parsedDefaultDuration <= 0)) {
      throw new BadRequestError(
        "INVALID_DURATION",
        "Default duration must be a positive number of minutes"
      );
    }

    const cls = new Class({
      title,
      category,
      price,
      locations: finalLocations,
      points,
      allowDropIn,
      defaultDuration: parsedDefaultDuration,
    });
    await cls.save();
    clearFinanceCache();
    new SuccessResponse("Class Added!", cls).send(res);
  }
);

export const getClass = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { cid, title, category } = req.query;
  const targetLocationId = resolveLocationFilter(req);

  const query: any = {};
  if (cid) {
    query._id = cid;
  }
  if (title) {
    query.title = { $regex: escapeRegex(String(title)), $options: "i" };
  }
  if (category) {
    query.category = category;
  }
  if (targetLocationId && Types.ObjectId.isValid(targetLocationId)) {
    Object.assign(query, locationIdsArrayQuery(targetLocationId));
  }

  const classes = await Class.find(query).populate("locations");
  if (!classes || classes.length === 0)
    throw new NotFoundError("CLASSES_NOT_FOUND", "Classes not found", {
      query,
    });

  const mappedClasses = classes.map((cls) => {
    const clsObj = cls.toObject() as any;
    let locs = clsObj.locations as any[];
    if (targetLocationId && locs?.length) {
      locs = locs.filter((l) => l._id?.toString() === targetLocationId);
    }
    clsObj.locations = locs;
    if (locs && locs.length > 0) {
      clsObj.location = locs[0].branchName || locs[0].location;
    }
    return clsObj;
  });

  new SuccessResponse("Classes Found!", mappedClasses).send(res);
});

export const updateClass = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const cid = req.params.cid;
  const { title, category, price, location, locations, points, allowDropIn, defaultDuration } = req.body;
  const validUpdates = ["title", "category", "price", "location", "locations", "points", "allowDropIn", "defaultDuration"];
  const updates = Object.keys(req.body);
  const isValidUpdate = updates.every((update) =>
    validUpdates.includes(update)
  );
  if (!isValidUpdate)
    throw new BadRequestError("INVALID_UPDATES", "Invalid updates");

  const finalLocationsRaw = locations !== undefined ? locations : location;
  const finalLocations = await processLocations(finalLocationsRaw);

  const parsedPrice =
    price !== undefined && price !== null && price !== ""
      ? Number(price)
      : undefined;
  if (parsedPrice !== undefined && isNaN(parsedPrice)) {
    throw new BadRequestError("INVALID_PRICE", "Price must be a valid number");
  }

  const parsedDefaultDuration =
    defaultDuration !== undefined && defaultDuration !== null && defaultDuration !== ""
      ? Number(defaultDuration)
      : undefined;
  if (parsedDefaultDuration !== undefined && (isNaN(parsedDefaultDuration) || parsedDefaultDuration <= 0)) {
    throw new BadRequestError(
      "INVALID_DURATION",
      "Default duration must be a positive number of minutes"
    );
  }

  const updateData: any = {
    title,
    category,
    price: parsedPrice,
    points: points !== undefined && points !== null && points !== "" ? Number(points) : undefined,
    allowDropIn: allowDropIn !== undefined ? Boolean(allowDropIn) : undefined,
    defaultDuration: parsedDefaultDuration,
  };
  if (finalLocations !== undefined) {
    updateData.locations = finalLocations;
  }
  Object.keys(updateData).forEach(key => updateData[key] === undefined && delete updateData[key]);

  const cls = await Class.findByIdAndUpdate(
    cid,
    updateData,
    { new: true }
  ).populate("locations");
  
  if (!cls)
    throw new NotFoundError("CLASS_NOT_FOUND", "Class not found", { cid });

  clearFinanceCache();

  const clsObj = cls.toObject() as any;
  if (clsObj.locations && clsObj.locations.length > 0) {
    clsObj.location = clsObj.locations[0].branchName || clsObj.locations[0].location;
  }

  new SuccessResponse("Class Updated!", clsObj).send(res);
});

export const deleteClass = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const cid = req.params.cid;
  const scheduledClasses = await ScheduledClass.find({ cid });
  if (scheduledClasses.length > 0) {
    throw new ConflictError(
      "HAS_SCHEDULED_CLASSES",
      "Class has scheduled classes"
    );
  }
  const cls = await Class.findByIdAndDelete(cid);
  if (!cls) {
    throw new NotFoundError("CLASS_NOT_FOUND", "Class not found", { cid });
  }
  clearFinanceCache();
  new SuccessResponse("Class Deleted!", cls).send(res);
});

export const getMemberBookings = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const uid = req.query.uid;
  const member = await Member.findOne({ uid });
  if (!member) {
    throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found", { uid });
  }
  new SuccessResponse("Bookings Found!", member.bookings).send(res);
});

export const bookClass = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { uid, scid, overrideTimeRestrictions } = req.body;
  if (!uid || !scid) {
    throw new BadRequestError("INVALID_REQUEST", "uid and scid are required");
  }
  await assertSessionAccess(req, scid);
  const isAdminOverride = overrideTimeRestrictions !== false;
  await BookingsService.addBooking(uid, scid, isAdminOverride, "admin");
  new SuccessResponse("Class Booked!").send(res);
});

export const bookDropIn = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { uid, scid, paymentMethod } = req.body;
  if (!uid || !scid || !paymentMethod) {
    throw new BadRequestError("INVALID_REQUEST", "uid, scid, and paymentMethod are required");
  }
  await assertSessionAccess(req, scid);
  const branchLocationId = resolveLocationIdForWrite(req);
  await BookingsService.bookAdminDropIn(uid, scid, paymentMethod, branchLocationId);
  new SuccessResponse("Drop-in Booked!").send(res);
});

export const getOpenGymDropInPrice = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const locationId = resolveLocationIdForWrite(req);
  const price = await BookingsService.resolveOpenGymDropInPrice(locationId);
  new SuccessResponse("Open gym drop-in price", { locationId, price }).send(res);
});

export const listOpenGymDropInPrices = asyncHandler(async function (
  _req: Request,
  res: Response
): Promise<void> {
  const prices = await BookingsService.listOpenGymDropInPrices();
  new SuccessResponse("Open gym drop-in prices", prices).send(res);
});

export const setOpenGymDropInPrice = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { price } = req.body;
  const locationId = resolveLocationIdForWrite(req);
  if (price === undefined || price === null || Number.isNaN(Number(price))) {
    throw new BadRequestError("INVALID_PRICE", "price is required");
  }
  const result = await BookingsService.setOpenGymDropInPrice(
    locationId,
    Number(price),
  );
  new SuccessResponse("Open gym drop-in price updated", result).send(res);
});

export const recordOpenGymMemberDropIn = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { uid, paymentMethod, amount, paymentDate } = req.body;
  if (!uid || !paymentMethod) {
    throw new BadRequestError(
      "INVALID_REQUEST",
      "uid and paymentMethod are required",
    );
  }
  const locationId = resolveLocationIdForWrite(req);
  const io = req.app.get("io");
  await BookingsService.recordAdminOpenGymMemberDropIn(
    uid,
    paymentMethod,
    io,
    locationId,
    amount,
    paymentDate,
  );
  new SuccessResponse("Open gym drop-in recorded").send(res);
});

export const recordOpenGymGuestDropIn = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { name, phoneNumber, paymentMethod, amount, paymentDate } = req.body;
  if (!name || !phoneNumber || !paymentMethod) {
    throw new BadRequestError(
      "INVALID_REQUEST",
      "name, phoneNumber, and paymentMethod are required",
    );
  }
  const locationId = resolveLocationIdForWrite(req);
  const io = req.app.get("io");
  await BookingsService.recordAdminOpenGymGuestDropIn(
    name,
    phoneNumber,
    paymentMethod,
    io,
    locationId,
    amount,
    paymentDate,
  );
  new SuccessResponse("Guest open gym drop-in recorded").send(res);
});

export const useOpenGymInvitation = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { uid, memberPackageId, name, phoneNumber } = req.body;
  if (!uid || !memberPackageId || !name || !phoneNumber) {
    throw new BadRequestError(
      "INVALID_REQUEST",
      "uid, memberPackageId, name, and phoneNumber are required",
    );
  }
  const result = await OpenGymInvitationService.useInvitation(
    {
      uid,
      memberPackageId,
      guestName: name,
      guestPhone: phoneNumber,
      locationId: resolveLocationIdForWrite(req),
      staffId: (req as any).user?._id?.toString(),
    },
    req.app.get("io"),
  );
  new SuccessResponse("Invitation used and guest checked in", result).send(res);
});

export const getPtDropInPrice = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const coachId = (req.query.coachId as string) || req.body?.coachId;
  let locationId: string | undefined;
  try {
    locationId = resolveLocationIdForWrite(req);
  } catch {
    locationId = undefined;
  }
  const price = await BookingsService.resolvePtDropInPrice(locationId, coachId);
  new SuccessResponse("Personal training drop-in price", {
    locationId,
    coachId,
    price,
  }).send(res);
});

export const listPtDropInPrices = asyncHandler(async function (
  _req: Request,
  res: Response
): Promise<void> {
  const prices = await BookingsService.listPtDropInPrices();
  new SuccessResponse("Personal training drop-in prices", prices).send(res);
});

export const setPtDropInPrice = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { price } = req.body;
  const locationId = resolveLocationIdForWrite(req);
  if (price === undefined || price === null || Number.isNaN(Number(price))) {
    throw new BadRequestError("INVALID_PRICE", "price is required");
  }
  const result = await BookingsService.setPtDropInPrice(
    locationId,
    Number(price),
  );
  new SuccessResponse("Personal training drop-in price updated", result).send(res);
});

export const listPtCoachDropInPrices = asyncHandler(async function (
  _req: Request,
  res: Response
): Promise<void> {
  const prices = await BookingsService.listPtCoachDropInPrices();
  new SuccessResponse("Personal training coach drop-in prices", prices).send(res);
});

export const setPtCoachDropInPrice = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { coachId, price } = req.body;
  if (!coachId) {
    throw new BadRequestError("COACH_ID_REQUIRED", "coachId is required");
  }
  const parsedPrice =
    price === null || price === undefined || price === ""
      ? null
      : Number(price);
  const result = await BookingsService.setPtCoachDropInPrice(
    coachId,
    parsedPrice,
  );
  new SuccessResponse("Personal training coach drop-in price updated", result).send(res);
});

export const recordPtMemberDropIn = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { uid, paymentMethod, coachId, amount, paymentDate, note } = req.body;
  if (!uid || !paymentMethod) {
    throw new BadRequestError(
      "INVALID_REQUEST",
      "uid and paymentMethod are required",
    );
  }
  if (!coachId) {
    throw new BadRequestError(
      "COACH_REQUIRED",
      "Trainer is required for Personal Training drop-in",
    );
  }
  const locationId = resolveLocationIdForWrite(req);
  const io = req.app.get("io");
  await BookingsService.recordAdminPtMemberDropIn(
    uid,
    paymentMethod,
    io,
    locationId,
    coachId,
    amount !== undefined ? Number(amount) : undefined,
    paymentDate,
    note,
  );
  new SuccessResponse("Personal training drop-in recorded").send(res);
});

export const recordPtGuestDropIn = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { name, phoneNumber, paymentMethod, coachId, amount, paymentDate, note } = req.body;
  if (!name || !phoneNumber || !paymentMethod) {
    throw new BadRequestError(
      "INVALID_REQUEST",
      "name, phoneNumber, and paymentMethod are required",
    );
  }
  if (!coachId) {
    throw new BadRequestError(
      "COACH_REQUIRED",
      "Trainer is required for Personal Training drop-in",
    );
  }
  const locationId = resolveLocationIdForWrite(req);
  const io = req.app.get("io");
  await BookingsService.recordAdminPtGuestDropIn(
    name,
    phoneNumber,
    paymentMethod,
    io,
    locationId,
    coachId,
    amount !== undefined ? Number(amount) : undefined,
    paymentDate,
    note,
  );
  new SuccessResponse("Guest personal training drop-in recorded").send(res);
});

export const cancelBooking = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { uid, scid } = req.body;
  await assertSessionAccess(req, scid);
  await BookingsService.cancelBooking(uid, scid, "staff");
  new SuccessResponse("Class cancelled").send(res);
});

// Non User Bookings
export const getNonUserBookings = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const startDate = (req.query.startDate || req.query.date || req.body?.startDate) as string | undefined;
  const endDate = (req.query.endDate || req.body?.endDate) as string | undefined;
  const scid = (req.query.scid || req.body?.scid) as string | undefined;
  const targetLocationId = resolveLocationFilter(req) ?? undefined;
  const bookings = await BookingsService.getNonUserBookings(
    startDate ? new Date(startDate) : undefined,
    endDate ? new Date(endDate) : undefined,
    scid,
    targetLocationId
  );
  new SuccessResponse("Fetched Bookings", bookings).send(res);
});
export const bookNonUser = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { name, phoneNumber, scid } = req.body;
  if (!name || !phoneNumber || !scid)
    throw new BadRequestError("INVALID_REQUEST", "Invalid request");
  await assertSessionAccess(req, scid);
  const booking = await BookingsService.addNonUserBooking(
    name,
    phoneNumber,
    scid
  );
  req.app.get("io")?.emit("SUCCESS-SCAN");
  new SuccessResponse("Class Booked!", booking).send(res);
});

export const recordNonUserAttendance = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const bookingId = req.body.bookingId;
  if (!bookingId || bookingId === "")
    throw new BadRequestError("INVALID_BOOKING_ID", "Booking Id is invalid");
  const booking = await BookingsService.recordNonUserAttendance(
    bookingId,
  );
  req.app.get("io")?.emit("SUCCESS-SCAN");
  new SuccessResponse("Class Attended!").send(res);
});

export const recordNonUserFoc = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const bookingId = req.body.bookingId;
  if (!bookingId || bookingId === "")
    throw new BadRequestError("INVALID_BOOKING_ID", "Booking Id is invalid");
  const booking = await BookingsService.recordNonUserFoc(bookingId);
  req.app.get("io")?.emit("SUCCESS-SCAN");
  new SuccessResponse("Class Attended!", booking).send(res);
});

export const saveNonUserPayment = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const bookingId = req.body.bookingId;
  const paymentMethod = req.body.paymentMethod;
  const amount = req.body.amount;
  const paymentDate = req.body.paymentDate;
  const { uid, pkgId, phoneNumber } = req.body;
  if (!bookingId || bookingId === "")
    throw new BadRequestError("INVALID_BOOKING_ID", "Booking Id is invalid");
  let booking;
  const isFoc =
    typeof paymentMethod === "string" && paymentMethod.trim().toUpperCase() === "FOC";
  if (isFoc) {
    booking = await BookingsService.recordNonUserFoc(bookingId);
  } else if (paymentMethod === "DEDUCTED") {
    let deducted = false;
    if (pkgId && Types.ObjectId.isValid(pkgId)) {
      const nonUserPkg = await NonUserPackage.findOne({
        _id: pkgId,
        added: { $ne: true },
        remainingClasses: { $gt: 0 },
      });
      if (nonUserPkg) {
        nonUserPkg.remainingClasses -= 1;
        await nonUserPkg.save();
        deducted = true;
      }
    }
    if (!deducted && phoneNumber) {
      const cleanPhone = normalizePhoneNumber(phoneNumber);
      const nonUserPkg = await NonUserPackage.findOne({
        phoneNumber: cleanPhone,
        added: { $ne: true },
        remainingClasses: { $gt: 0 },
        ...(pkgId && Types.ObjectId.isValid(pkgId) ? { $or: [{ _id: pkgId }, { pkgId }] } : {}),
      });
      if (nonUserPkg) {
        nonUserPkg.remainingClasses -= 1;
        await nonUserPkg.save();
        deducted = true;
      }
    }

    if (deducted) {
      const branchLocationId = resolveLocationIdForWrite(req);
      booking = await BookingsService.recordNonUserPayment(
        bookingId,
        paymentMethod,
        amount,
        paymentDate,
        undefined,
        branchLocationId
      );
    } else {
      const nonUser = await NonUserBooking.findById(bookingId);
      if (!nonUser) throw new NotFoundError("BOOKING_NOT_FOUND", "Booking is not found");
      let targetUid = uid;
      if (!targetUid && phoneNumber) {
        const cleanPhone = normalizePhoneNumber(phoneNumber);
        const user = await User.findOne({ phoneNumber: cleanPhone });
        if (user) targetUid = (user._id as Types.ObjectId).toString();
      }
      if (!targetUid) {
        throw new BadRequestError("MEMBER_REQUIRED", "Member could not be found for package deduction");
      }
      booking = await ScanAdminService.updateScanRow(
        { source: "class", parentId: nonUser.scid.toString(), rowId: bookingId },
        { uid: targetUid, pkgId, status: "SUCCESS" }
      );
    }
  } else {
    const branchLocationId = resolveLocationIdForWrite(req);
    booking = await BookingsService.recordNonUserPayment(
      bookingId,
      paymentMethod,
      amount,
      paymentDate,
      undefined,
      branchLocationId
    );
  }
  req.app.get("io")?.emit("SUCCESS-SCAN");
  new SuccessResponse("Class Attended!", booking).send(res);
});

export const addWalkIn = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { name, phoneNumber, scid, paymentMethod, amount, paymentDate, status } = req.body;
  if (!name || !scid)
    throw new BadRequestError("INVALID_REQUEST", "Invalid request");
  await assertSessionAccess(req, scid);
  const branchLocationId = resolveLocationIdForWrite(req);
  let finalBooking;
  await runInTransaction(async (session: ClientSession) => {
    const booking: INonUserBooking = await BookingsService.addNonUserBooking(
      name,
      phoneNumber || "",
      scid,
      session
    );
    if (!booking)
      throw new NotFoundError("INVALID_BOOKING", "Booking was not found");
    logger.info("BookingId: ", booking._id);

    const isFoc =
      (typeof paymentMethod === "string" && paymentMethod.trim().toUpperCase() === "FOC") ||
      (typeof status === "string" && status.trim().toUpperCase() === "FOC");

    if (isFoc) {
      finalBooking = await BookingsService.recordNonUserFoc(
        (booking._id as string),
        session
      );
    } else {
      finalBooking = await BookingsService.recordNonUserAttendance(
        (booking._id as string),
        session
      );
      if (paymentMethod && paymentMethod !== "WILL_PAY") {
        finalBooking = await BookingsService.recordNonUserPayment(
          (booking._id as string),
          paymentMethod,
          amount,
          paymentDate,
          session,
          branchLocationId
        );
      }
    }
  });
  if(!finalBooking) throw new InternalError("INTERNAL_ERROR", "UnknownError")
  req.app.get("io")?.emit("SUCCESS-SCAN");
  new SuccessResponse("Class Booked!", finalBooking).send(res);
});

export const updateNonUserBookingPhone = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { bookingId } = req.params;
  const { phoneNumber, name } = req.body;
  if (!bookingId)
    throw new BadRequestError("INVALID_BOOKING_ID", "Booking Id is invalid");

  const updateObj: Record<string, any> = {};
  if (phoneNumber !== undefined) {
    if (phoneNumber && !/^\d{11}$/.test(phoneNumber.trim()))
      throw new BadRequestError("INVALID_PHONE", "Please enter a valid 11-digit phone number");
    updateObj.phoneNumber = phoneNumber ? phoneNumber.trim() : "";
  }
  if (name !== undefined) {
    if (!name || !name.trim())
      throw new BadRequestError("INVALID_NAME", "Please enter a valid name");
    updateObj.name = name.trim();
  }
  if (Object.keys(updateObj).length === 0) {
    throw new BadRequestError("NO_FIELDS", "No fields to update");
  }

  const booking = await NonUserBooking.findByIdAndUpdate(
    bookingId,
    updateObj,
    { new: true }
  );
  if (!booking)
    throw new NotFoundError("BOOKING_NOT_FOUND", "Booking not found");
  if (booking.paymentId) {
    const payUpdate: Record<string, any> = {};
    if (updateObj.phoneNumber !== undefined) payUpdate.nonMemberPhone = updateObj.phoneNumber;
    if (updateObj.name !== undefined) payUpdate.nonMemberName = updateObj.name;
    await Payment.findByIdAndUpdate(booking.paymentId, payUpdate);
  }
  req.app.get("io")?.emit("SUCCESS-SCAN");
  new SuccessResponse("Booking updated!", booking).send(res);
});

export const cancelNonUserBooking = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const bookingId = req.params.bookingId;
  if (!bookingId || bookingId === "")
    throw new BadRequestError("INVALID_BOOKING_ID", "Booking Id is invalid");
  const booking = await BookingsService.cancelNonUserBooking(bookingId);
  req.app.get("io")?.emit("SUCCESS-SCAN");
  new SuccessResponse("Class Cancelled!", booking).send(res);
});

export const manualRecordMemberAttendance = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { uid, scid } = req.body;
  if (!uid || !scid)
    throw new BadRequestError("INVALID_REQUEST", "uid and scid are required");
  await assertSessionAccess(req, scid);
  const io = req.app.get("io");
  await BookingsService.manualRecordClassAttendance(uid, scid, io);
  new SuccessResponse("Class attended (manual)").send(res);
});

export const manualRemoveMemberAttendance = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { uid, scid } = req.body;
  if (!uid || !scid)
    throw new BadRequestError("INVALID_REQUEST", "uid and scid are required");
  await assertSessionAccess(req, scid);
  await BookingsService.manualRemoveClassAttendance(uid, scid);
  req.app.get("io")?.emit("SUCCESS-SCAN");
  new SuccessResponse("Attendance removed").send(res);
});

export const removeFailedScan = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { uid, scid, source, parentId, rowId } = req.body;

  if (source && (source === "pt" || source === "open-gym")) {
    if (parentId && rowId) {
      await ScanAdminService.deleteScanRow(
        { source, parentId, rowId },
        { restoreSession: false }
      );
      req.app.get("io")?.emit("SUCCESS-SCAN");
      new SuccessResponse("Failed scan removed").send(res);
      return;
    }

    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const day = parentId
      ? await DailyAttendance.findById(parentId)
      : await DailyAttendance.findOne({ date: today });
    if (day) {
      const arrayPath = source === "pt" ? "ptAttendance" : "openGymAttendance";
      const targetRow = (day[arrayPath] as any[]).find(
        (r: any) =>
          rowId
            ? r._id?.toString() === rowId
            : r.uid?.toString() === uid && r.status === "FAILED"
      );
      if (targetRow) {
        (day[arrayPath] as any).pull({ _id: targetRow._id });
        await day.save();
        req.app.get("io")?.emit("SUCCESS-SCAN");
        new SuccessResponse("Failed scan removed").send(res);
        return;
      }
    }
    new SuccessResponse("Failed scan removed").send(res);
    return;
  }

  if (source === "class" && parentId && rowId) {
    await ScanAdminService.deleteScanRow(
      { source, parentId, rowId },
      { restoreSession: false }
    );
    req.app.get("io")?.emit("SUCCESS-SCAN");
    new SuccessResponse("Failed scan removed").send(res);
    return;
  }

  if (!uid || !scid)
    throw new BadRequestError("INVALID_REQUEST", "uid and scid are required");
  await assertSessionAccess(req, scid);
  await BookingsService.removeFailedClassScan(uid, scid);
  req.app.get("io")?.emit("SUCCESS-SCAN");
  new SuccessResponse("Failed scan removed").send(res);
});

export const promoteFromWaitlist = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { uid, scid } = req.body;
  if (!uid || !scid)
    throw new BadRequestError("INVALID_REQUEST", "uid and scid are required");
  await assertSessionAccess(req, scid);
  await BookingsService.adminPromoteFromWaitlist(uid, scid);
  req.app.get("io")?.emit("SUCCESS-SCAN");
  new SuccessResponse("Member promoted from waitlist to booking").send(res);
});

export const overrideAddToWaitlist = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { uid, scid } = req.body;
  if (!uid || !scid)
    throw new BadRequestError("INVALID_REQUEST", "uid and scid are required");
  await assertSessionAccess(req, scid);
  await BookingsService.adminAddToWaitlist(uid, scid);
  new SuccessResponse("Member added to waitlist").send(res);
});

export const overrideRemoveFromWaitlist = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { uid, scid } = req.body;
  if (!uid || !scid)
    throw new BadRequestError("INVALID_REQUEST", "uid and scid are required");
  await assertSessionAccess(req, scid);
  await BookingsService.adminRemoveFromWaitlist(uid, scid);
  new SuccessResponse("Member removed from waitlist").send(res);
});

export const getWaitlistedMembers = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const scid = req.query.scid as string;
  if (!scid)
    throw new BadRequestError("INVALID_REQUEST", "scid is required");
  await assertSessionAccess(req, scid);
  const waitlist = await BookingsService.getWaitlistedMembers(scid);
  new SuccessResponse("Waitlist fetched", waitlist).send(res);
});


