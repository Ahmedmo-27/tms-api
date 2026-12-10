import { Request, Response } from "express";
import Package, { isUnlimitedSpaceAccess } from "../../models/package";
import Member from "../../models/member";
import Class from "../../models/class";
import Coach from "../../models/coach";
import DailyAttendance from "../../models/dailyAttendance";
import { format } from "date-fns";
import { BadRequestError, ConflictError, NotFoundError } from "../../core/ApiError";
import { SuccessResponse } from "../../core/ApiResponse";
import asyncHandler from "../../utils/asyncHandler";
import { SubscriptionsService } from "../../services/subscriptions-service";
import { logoutUser } from "../auth/auth-controller";
import NonUserPackage from "../../models/nonUserPackage";
import { runInTransaction } from "../../utils/transaction";
import { ClientSession } from "mongoose";
import { resolveLocationFilter, resolveLocationIdForWrite, locationIdScalarQuery, toObjectId } from "../../utils/location-scope";
import { normalizePhoneNumber } from "../../utils/phone";
import { normalizeOpenGymPackageFields } from "../../utils/open-gym-package";
import { Types } from "mongoose";
import { getPackageDeletionImpact, cleanUpDeprecatedPackages } from "../../services/package-deletion-guard";
import { invalidateMemberPackageCache } from "../../cache/response-cache";
import logger from "../../config/logger";
import {
  isSameCairoDay,
  startOfTodayCairo,
  toStoredPackageDate,
} from "../../utils/timezone";

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function validatePackagePayload(
  payload: {
    name?: unknown;
    category?: unknown;
    price?: unknown;
    numberOfSessions?: unknown;
    expiryPeriod?: unknown;
    coachId?: unknown;
    opensClasses?: unknown;
    classRestrictions?: unknown;
    maxBooked?: unknown;
    openGymInvitations?: unknown;
  },
  isUpdate = false,
) {
  if (payload.openGymInvitations !== undefined) {
    const raw = payload.openGymInvitations;
    const num = Number(raw);
    if (raw === null || raw === "" || !Number.isInteger(num) || num < 0 || num > 1000) {
      throw new BadRequestError(
        "INVALID_OPEN_GYM_INVITATIONS",
        "Open gym invitations must be a whole number between 0 and 1000",
      );
    }
  }

  if (payload.maxBooked !== undefined && payload.maxBooked !== null) {
    const num = Number(payload.maxBooked);
    if (!Number.isInteger(num) || num <= 0) {
      throw new BadRequestError(
        "INVALID_MAX_BOOKED",
        "Maximum booked classes must be a positive integer",
      );
    }
  }

  if (!isUpdate || payload.name !== undefined) {
    const trimmed = typeof payload.name === "string" ? payload.name.trim() : "";
    if (!trimmed) {
      throw new BadRequestError("PACKAGE_NAME_REQUIRED", "Package name is required");
    }
    if (trimmed.length < 2) {
      throw new BadRequestError("INVALID_PACKAGE_NAME", "Package name must be at least 2 characters");
    }
  }

  if (!isUpdate || payload.category !== undefined) {
    if (!payload.category || typeof payload.category !== "string" || !payload.category.trim()) {
      throw new BadRequestError("PACKAGE_CATEGORY_REQUIRED", "Package category is required");
    }
  }

  if (!isUpdate || payload.price !== undefined) {
    if (payload.price === undefined || payload.price === null || payload.price === "" || Number.isNaN(Number(payload.price))) {
      throw new BadRequestError("PRICE_REQUIRED", "Package price is required and must be a number");
    }
    const numPrice = Number(payload.price);
    if (numPrice < 0) {
      throw new BadRequestError("INVALID_PRICE", "Package price cannot be negative");
    }
  }

  if (payload.category !== "OPEN_GYM" && (!isUpdate || payload.numberOfSessions !== undefined)) {
    if (payload.numberOfSessions === undefined || payload.numberOfSessions === null || payload.numberOfSessions === "" || Number.isNaN(Number(payload.numberOfSessions))) {
      throw new BadRequestError("SESSIONS_REQUIRED", "Number of sessions is required");
    }
    const numSessions = Number(payload.numberOfSessions);
    if (!Number.isInteger(numSessions) || numSessions < 1) {
      throw new BadRequestError("INVALID_SESSIONS", "Number of sessions must be at least 1");
    }
  }

  if (!isUpdate || payload.expiryPeriod !== undefined) {
    if (payload.expiryPeriod === undefined || payload.expiryPeriod === null || payload.expiryPeriod === "" || Number.isNaN(Number(payload.expiryPeriod))) {
      throw new BadRequestError("EXPIRY_PERIOD_REQUIRED", "Expiry period is required");
    }
    const numExpiry = Number(payload.expiryPeriod);
    if (!Number.isInteger(numExpiry) || numExpiry < 1) {
      throw new BadRequestError("INVALID_EXPIRY_PERIOD", "Expiry period must be at least 1 day");
    }
  }
}

async function validatePackageRelations(payload: {
  category?: string;
  coachId?: string;
  opensClasses?: string[];
  classRestrictions?: Array<{ cid: string; limit: number }>;
}) {
  if (payload.category === "PERSONAL_TRAINING") {
    if (!payload.coachId) {
      throw new BadRequestError("COACH_REQUIRED", "A coach must be assigned to personal training packages");
    }
    if (!Types.ObjectId.isValid(payload.coachId)) {
      throw new BadRequestError("INVALID_COACH", "Invalid coach ID");
    }
    const coach = await Coach.findById(payload.coachId);
    if (!coach) {
      throw new NotFoundError("COACH_NOT_FOUND", "Selected coach does not exist");
    }
  }

  if (payload.opensClasses && Array.isArray(payload.opensClasses) && payload.opensClasses.length > 0) {
    for (const cid of payload.opensClasses) {
      if (!cid || !Types.ObjectId.isValid(cid)) {
        throw new BadRequestError("INVALID_CLASS_SELECTION", `Invalid class ID: ${cid}`);
      }
    }
    const count = await Class.countDocuments({ _id: { $in: payload.opensClasses } });
    if (count !== payload.opensClasses.length) {
      throw new NotFoundError("CLASS_NOT_FOUND", "One or more selected classes do not exist");
    }
  }

  if (payload.classRestrictions && Array.isArray(payload.classRestrictions) && payload.classRestrictions.length > 0) {
    for (const res of payload.classRestrictions) {
      if (!res.cid || !Types.ObjectId.isValid(res.cid)) {
        throw new BadRequestError("INVALID_CLASS_RESTRICTION", "Class restriction must reference a valid class ID");
      }
      if (res.limit === undefined || res.limit === null || Number.isNaN(Number(res.limit)) || Number(res.limit) < 1) {
        throw new BadRequestError("INVALID_CLASS_RESTRICTION", "Class restriction limit must be at least 1 session");
      }
    }
  }
}

async function assertNoDuplicatePackage(
  name: string,
  category: string,
  locationId?: string | null,
  excludeId?: string,
) {
  const query: any = {
    name: { $regex: new RegExp(`^${escapeRegex(name.trim())}$`, "i") },
    category,
  };
  if (excludeId) {
    query._id = { $ne: new Types.ObjectId(excludeId) };
  }
  if (category === "OPEN_GYM" && locationId) {
    query.locationId = new Types.ObjectId(locationId);
  }
  const existing = await Package.findOne(query);
  if (existing) {
    throw new ConflictError(
      "PACKAGE_ALREADY_EXISTS",
      `A package named "${name.trim()}" already exists in category "${category}"`,
    );
  }
}

export const getPackage = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { name, category, coachId, status, isDeprecated, hidden } = req.query;
  const query: any = {};
  if (name) {
    query.name = { $regex: String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
  }
  if (category) {
    query.category = category;
  }
  if (coachId) {
    query.coachId = coachId;
  }
  if (isDeprecated !== undefined) {
    query.isDeprecated = isDeprecated === "true";
  } else if (status === "ARCHIVED" || status === "DEPRECATED") {
    query.isDeprecated = true;
  } else if (status === "ACTIVE") {
    query.isDeprecated = { $ne: true };
  }
  if (hidden !== undefined) {
    query.hidden = hidden === "true";
  }
  const targetLocationId = resolveLocationFilter(req);
  if (targetLocationId) {
    query.$or = [
      { locationId: { $exists: false } },
      { locationId: null },
      locationIdScalarQuery(targetLocationId),
    ];
  }
  let packages = await Package.find(query)
    .populate({ path: "coachId" })
    .populate({ path: "locationId", select: "_id branchName location" })
    .populate({ path: "opensClasses", select: "_id title" });
  if (!packages || packages.length === 0)
    throw new NotFoundError("PACKAGES_NOT_FOUND", "Packages not found");
  new SuccessResponse("Packages Found!", packages).send(res);
});

export const addPackage = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const {
      name,
      category,
      price,
      opensClasses,
      coachId,
      classRestrictions,
      expiryPeriod,
      numberOfSessions,
      notes,
      maxBooked,
      openGymInvitations,
    } = req.body;

    validatePackagePayload({
      name,
      category,
      price,
      numberOfSessions,
      expiryPeriod,
      coachId,
      opensClasses,
      classRestrictions,
      maxBooked,
      openGymInvitations,
    });

    const targetLocationId =
      category === "OPEN_GYM" ? resolveLocationIdForWrite(req) : null;

    await validatePackageRelations({
      category,
      coachId,
      opensClasses,
      classRestrictions,
    });

    await assertNoDuplicatePackage(name, category, targetLocationId);

    const normalized = normalizeOpenGymPackageFields({
      category,
      expiryPeriod,
      numberOfSessions,
      opensClasses,
    });

    const trimmedNotes =
      typeof notes === "string" ? notes.trim() : undefined;

    const pkg = new Package({
      name: name.trim(),
      numberOfSessions: normalized.numberOfSessions,
      category,
      price: Number(price),
      expiryPeriod: normalized.expiryPeriod,
      coachId,
      opensClasses,
      classRestrictions,
      ...(maxBooked !== undefined ? { maxBooked: maxBooked !== null ? Number(maxBooked) : null } : {}),
      ...(openGymInvitations !== undefined
        ? { openGymInvitations: Number(openGymInvitations) }
        : {}),
      ...(trimmedNotes !== undefined ? { notes: trimmedNotes } : {}),
      ...(targetLocationId
        ? { locationId: new Types.ObjectId(targetLocationId) }
        : {}),
    });
    await pkg.save();
    new SuccessResponse("Package Added!", pkg).send(res);
  }
);

export const getPackageDeletionImpactReport = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params;
    const impact = await getPackageDeletionImpact(id);
    new SuccessResponse("Package deletion impact", impact).send(res);
  },
);

export const deletePackage = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params;
    const impact = await getPackageDeletionImpact(id);

    const pkg = await Package.findById(id);
    if (!pkg)
      throw new NotFoundError("PACKAGE_NOT_FOUND", "Package not found", { id });

    if (impact.totalSubscriptions > 0 || impact.paymentCount > 0) {
      pkg.isDeprecated = true;
      pkg.hidden = true;
      await pkg.save();
      await cleanUpDeprecatedPackages();
      new SuccessResponse("Package Deprecated!", {
        deletedPackage: pkg,
        message: "Package has been archived (soft-deleted) because it has subscriber or payment history.",
      }).send(res);
    } else {
      await Package.findByIdAndDelete(id);
      await cleanUpDeprecatedPackages();
      new SuccessResponse("Package Deleted!", {
        deletedPackage: pkg,
        message: "Package has been completely deleted.",
      }).send(res);
    }
  },
);

export const updatePackage = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params;
    const allowedUpdates = [
      "name",
      "category",
      "numberOfSessions",
      "price",
      "expiryPeriod",
      "renewalPeriod",
      "opensClasses",
      "hidden",
      "classRestrictions",
      "locationId",
      "coachId",
      "notes",
      "maxBooked",
      "openGymInvitations",
    ];
    const updates = Object.keys(req.body);
    const isValidUpdate = updates.every((update) =>
      allowedUpdates.includes(update)
    );
    if (!isValidUpdate)
      throw new BadRequestError("INVALID_UPDATES", "Invalid updates");

    const existing = await Package.findById(id);
    if (!existing)
      throw new NotFoundError("PACKAGE_NOT_FOUND", "Package not found", { id });

    validatePackagePayload(req.body, true);

    // The edit form always resends name + category, so only run the duplicate
    // check when the package's identity actually changes. Otherwise packages
    // that already share a name (e.g. several "Space membership" durations)
    // could never have their price or other fields edited.
    const nextName = String(req.body.name ?? existing.name).trim();
    const nextCategory = req.body.category ?? existing.category;
    const nextLocationId = req.body.locationId ?? existing.locationId?.toString();
    const identityChanged =
      nextName.toLowerCase() !== String(existing.name ?? "").trim().toLowerCase() ||
      nextCategory !== existing.category ||
      String(nextLocationId ?? "") !== String(existing.locationId ?? "");
    if (identityChanged) {
      await assertNoDuplicatePackage(nextName, nextCategory, nextLocationId, id);
    }

    if (req.body.coachId || req.body.opensClasses || req.body.classRestrictions) {
      await validatePackageRelations({
        category: req.body.category ?? existing.category,
        coachId: req.body.coachId ?? existing.coachId?.toString(),
        opensClasses: req.body.opensClasses ?? existing.opensClasses?.map((c: any) => String(c)),
        classRestrictions: req.body.classRestrictions ?? existing.classRestrictions,
      });
    }

    const merged = {
      category: req.body.category ?? existing.category,
      expiryPeriod: req.body.expiryPeriod ?? existing.expiryPeriod,
      numberOfSessions: req.body.numberOfSessions ?? existing.numberOfSessions,
      opensClasses: req.body.opensClasses ?? existing.opensClasses,
    };
    const normalized = normalizeOpenGymPackageFields(merged);
    const updatePayload: Record<string, unknown> = {
      ...req.body,
      expiryPeriod: normalized.expiryPeriod,
      numberOfSessions: normalized.numberOfSessions,
    };
    if (typeof updatePayload.name === "string") {
      updatePayload.name = updatePayload.name.trim();
    }
    if (updatePayload.notes !== undefined) {
      updatePayload.notes =
        typeof updatePayload.notes === "string"
          ? updatePayload.notes.trim()
          : "";
    }
    if (updatePayload.openGymInvitations !== undefined) {
      updatePayload.openGymInvitations = Number(updatePayload.openGymInvitations);
    }
    if (updatePayload.price !== undefined) {
      updatePayload.price = Number(updatePayload.price);
    }
    if (updatePayload.locationId !== undefined && updatePayload.locationId !== null) {
      const locationObjectId = toObjectId(updatePayload.locationId as string);
      if (!locationObjectId) {
        throw new BadRequestError("INVALID_LOCATION", "Invalid locationId");
      }
      updatePayload.locationId = locationObjectId;
    }

    const pkg = await Package.findByIdAndUpdate(id, updatePayload, { new: true });
    if (!pkg)
      throw new NotFoundError("PACKAGE_NOT_FOUND", "Package not found", { id });
    new SuccessResponse("Package Updated!", pkg).send(res);
  }
);

export const subMemberToPackage = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const {
    uid,
    pkgId,
    pkgStartDate,
    paymentMethod,
    paymentDate,
    amount,
    note,
    pendingDeduction,
    previousSessionDates,
    soldBy,
  } = req.body;
  const targetLocationId = resolveLocationIdForWrite(req);
  const io = req.app.get("io");
  await SubscriptionsService.frontDeskSubscribeToPackage(
    uid,
    pkgId,
    pkgStartDate,
    paymentMethod,
    paymentDate,
    amount,
    note,
    io,
    targetLocationId,
    pendingDeduction === true || pendingDeduction === "true",
    previousSessionDates,
    typeof soldBy === "string" && soldBy ? soldBy : null,
  );
  invalidateMemberPackageCache(uid);
  new SuccessResponse("Package Added!").send(res);
});

export const unsubMemberFromPackage = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { uid, pkgId, pkgStartDate } = req.body;
  if (!uid || !pkgId || !pkgStartDate)
    throw new BadRequestError("INVALID_REQUEST_BODY", "Missing data!");
  await SubscriptionsService.unsubscribeFromPackage(uid, pkgId, pkgStartDate);
  invalidateMemberPackageCache(uid);
  new SuccessResponse("Package Deleted!").send(res);
});

export const editMemberPackage = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { uid, pkgId, pkgStartDate, pkgEndDate } = req.body;
  const member = await Member.findOne({ uid });
  if (!member)
    throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found", { uid });
  const pkg = member.packages.find(
    (p) =>
      p.pkgId.toString() === pkgId &&
      isSameCairoDay(p.pkgStartDate, pkgStartDate)
  );
  if (!pkg)
    throw new NotFoundError("PACKAGE_NOT_FOUND", "Package not found", {
      pkgId,
    });

  if (pkgEndDate) {
    const normalizedEnd = toStoredPackageDate(pkgEndDate);
    pkg.pkgEndDate = normalizedEnd;

    const isFrozen = pkg.status === "FROZEN" || Boolean(pkg.freezeInfo?.isFrozen);
    if (pkg.status !== "DELETED") {
      const catalogDoc = await Package.findById(pkg.pkgId);
      const isSpace = catalogDoc ? isUnlimitedSpaceAccess(catalogDoc.category) : false;

      if (isFrozen) {
        pkg.status = "FROZEN";
      } else if (normalizedEnd < startOfTodayCairo()) {
        pkg.status = "EXPIRED";
      } else if (pkg.remainingClasses <= 0 && !isSpace) {
        pkg.status = "COMPLETED";
      } else {
        pkg.status = "ACTIVE";
      }
    }
  }
  await member.save();
  new SuccessResponse("Package Updated!", pkg).send(res);
});

export const adjustMemberPackageClasses = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { uid, pkgId, pkgStartDate, amount, type, reason, sessionDate } = req.body;
  if (!reason || !reason.toString().trim())
    throw new BadRequestError("MISSING_REASON", "A reason is required");
  if (!amount || Number(amount) < 1)
    throw new BadRequestError("INVALID_AMOUNT", "Amount must be at least 1");
  if (!type || !["ADD", "DEDUCT"].includes(type))
    throw new BadRequestError("INVALID_TYPE", "Type must be ADD or DEDUCT");

  const member = await Member.findOne({ uid });
  if (!member)
    throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found", { uid });

  const pkg = member.packages.find(
    (p) =>
      p.pkgId.toString() === pkgId &&
      isSameCairoDay(p.pkgStartDate, pkgStartDate)
  );
  if (!pkg)
    throw new NotFoundError("PACKAGE_NOT_FOUND", "Package not found", { pkgId });

  if (type === "DEDUCT" && Number(amount) > pkg.remainingClasses)
    throw new BadRequestError(
      "INSUFFICIENT_CLASSES",
      "Cannot deduct more classes than remaining"
    );

  const packageDoc = await Package.findById(pkgId);
  const isPtPackage =
    packageDoc?.category === "PERSONAL_TRAINING" || Boolean(packageDoc?.coachId);
  const isCompletedSession =
    type === "DEDUCT" &&
    isPtPackage &&
    reason.toString().trim().toLowerCase().startsWith("completed session");

  const io = req.app.get("io");

  const newClasses =
    type === "ADD"
      ? pkg.remainingClasses + Number(amount)
      : pkg.remainingClasses - Number(amount);

  const now = new Date();
  let targetDate = now;
  if (sessionDate) {
    const parsed = new Date(sessionDate);
    if (!isNaN(parsed.getTime())) {
      if (typeof sessionDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(sessionDate.trim())) {
        const [y, m, d] = sessionDate.trim().split("-").map(Number);
        targetDate = new Date(
          y,
          m - 1,
          d,
          now.getHours(),
          now.getMinutes(),
          now.getSeconds(),
          now.getMilliseconds()
        );
      } else if (isSameCairoDay(parsed, now)) {
        if (
          (parsed.getUTCHours() === 0 && parsed.getUTCMinutes() === 0 && parsed.getUTCSeconds() === 0) ||
          (parsed.getUTCHours() === 12 && parsed.getUTCMinutes() === 0 && parsed.getUTCSeconds() === 0)
        ) {
          targetDate = now;
        } else {
          targetDate = parsed;
        }
      } else {
        targetDate = parsed;
      }
    }
  }

  await runInTransaction(async (session: ClientSession) => {
    await Member.editPackageClasses(uid, pkgId, pkgStartDate, newClasses, session);
    await Member.pushAdjustmentRecord(
      uid,
      pkgId,
      pkg.pkgStartDate,
      {
        date: new Date(),
        source: "ADMIN",
        type,
        amount: Number(amount),
        className: packageDoc?.name || pkg.name,
        ...(type === "DEDUCT" ? { attendanceDate: targetDate } : {}),
        reason: reason.toString().trim(),
      },
      session
    );

    if (isCompletedSession && packageDoc) {
      const deductAmount = Number(amount) || 1;
      for (let i = 0; i < deductAmount; i++) {
        await DailyAttendance.recordPtAttendance(
          uid,
          packageDoc.name,
          session,
          "SUCCESS",
          io,
          (pkg as any).locationId?.toString() || packageDoc.locationId?.toString(),
          packageDoc.coachId ? packageDoc.coachId.toString() : undefined,
          targetDate,
        );
      }

      await Member.updateOne(
        { uid: new Types.ObjectId(uid) },
        {
          $addToSet: {
            ptAttendance: {
              pkgId: new Types.ObjectId(pkgId),
              date: format(targetDate, "yyyy-MM-dd"),
              attendanceTime: targetDate,
            },
          },
        },
        { session }
      );
    }
  });

  if (isCompletedSession && io && isSameCairoDay(targetDate, now)) {
    io.emit("SUCCESS-SCAN", {
      code: "PT_CLASS_ATTENDED",
      message: "Success",
      memberId: uid,
      coach: packageDoc?.name,
    });
  }

  new SuccessResponse("Package updated!", pkg).send(res);
});

export const recordMemberPreviousSessions = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { uid, pkgId, pkgStartDate, previousSessionDates, reason } = req.body;
  if (!uid || !pkgId || !pkgStartDate) {
    throw new BadRequestError(
      "INVALID_REQUEST_BODY",
      "Member ID, package ID, and package start date are required"
    );
  }

  const normalizedDates =
    SubscriptionsService.normalizePreviousSessionInputs(previousSessionDates);
  if (normalizedDates.length === 0) {
    throw new BadRequestError(
      "NO_DATES_PROVIDED",
      "At least one previous session date is required"
    );
  }

  const member = await Member.findOne({ uid });
  if (!member) {
    throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found", { uid });
  }

  const pkg = member.packages.find(
    (p) =>
      p.pkgId.toString() === pkgId &&
      isSameCairoDay(p.pkgStartDate, pkgStartDate)
  );
  if (!pkg) {
    throw new NotFoundError("PACKAGE_NOT_FOUND", "Package not found on member", {
      pkgId,
    });
  }

  const packageDoc = await Package.findById(pkgId);
  const sessionsToDeduct = normalizedDates.filter(
    (d) => !SubscriptionsService.isFreeOpenGymVisit(packageDoc, d)
  ).length;

  if (sessionsToDeduct > pkg.remainingClasses) {
    throw new BadRequestError(
      "INSUFFICIENT_CLASSES",
      `Cannot record ${sessionsToDeduct} sessions. Only ${pkg.remainingClasses} classes remaining.`
    );
  }

  const now = new Date();
  for (const item of normalizedDates) {
    const parsed = new Date(item.date);
    if (isNaN(parsed.getTime())) {
      throw new BadRequestError("INVALID_DATE", `Invalid session date: ${item.date}`);
    }
    if (parsed > now) {
      throw new BadRequestError(
        "FUTURE_DATE_NOT_ALLOWED",
        "Previous session dates cannot be in the future"
      );
    }
  }

  const newClasses = pkg.remainingClasses - sessionsToDeduct;
  const targetLocationId = resolveLocationFilter(req);
  const io = req.app.get("io");

  await runInTransaction(async (session: ClientSession) => {
    await Member.editPackageClasses(
      uid,
      pkgId,
      pkg.pkgStartDate.toISOString(),
      newClasses,
      session
    );

    if (newClasses === 0 && packageDoc && !isUnlimitedSpaceAccess(packageDoc.category)) {
      await Member.updateOne(
        {
          uid: new Types.ObjectId(uid),
          "packages.pkgId": new Types.ObjectId(pkgId),
          "packages.pkgStartDate": pkg.pkgStartDate,
        },
        { $set: { "packages.$.status": "COMPLETED" } },
        { session }
      );
    }

    for (const item of normalizedDates) {
      await SubscriptionsService.recordSinglePreviousSessionAttendance({
        uid,
        packageDoc: packageDoc || pkg,
        pkgStartDate: pkg.pkgStartDate,
        item,
        reason,
        targetLocationId:
          (pkg as any).locationId?.toString() ||
          packageDoc?.locationId?.toString() ||
          targetLocationId,
        session,
        io,
      });
    }
  });

  const updatedMember = await Member.findOne({ uid });
  const updatedPkg = updatedMember?.packages.find(
    (p) =>
      p.pkgId.toString() === pkgId &&
      isSameCairoDay(p.pkgStartDate, pkgStartDate)
  );

  new SuccessResponse("Previous sessions recorded successfully!", updatedPkg).send(res);
});

export const addNonUserPackage = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const {
    name,
    phoneNumber,
    nationalId,
    pendingDeduction,
    pkgId,
    pkgStartDate,
    paymentMethod,
    paymentDate,
    amount,
    locationId,
  } = req.body;

  const targetLocationId = resolveLocationIdForWrite(req);

  const trimmedName = (name as string)?.trim();
  const cleanPhone = normalizePhoneNumber(phoneNumber as string);
  const cleanNationalId = (nationalId as string)?.trim().replace(/[\s\-]/g, "");
  if (!trimmedName) {
    throw new BadRequestError("INVALID_NAME", "Name is required");
  }
  if (!/^[0-9]{11}$/.test(cleanPhone)) {
    throw new BadRequestError("INVALID_PHONE", "Phone number must be 11 digits");
  }
  if (!cleanNationalId) {
    throw new BadRequestError("INVALID_NATIONAL_ID", "ID is required");
  }

  await SubscriptionsService.addNonUserPackage(
    trimmedName,
    cleanPhone,
    pkgId,
    pkgStartDate,
    paymentMethod,
    pendingDeduction,
    paymentDate,
    amount,
    targetLocationId,
    undefined,
    cleanNationalId
  );
  new SuccessResponse("Package Added!").send(res);
});

export const getNonUserPackages = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const { name, phoneNumber, date, search } = req.query;
  const searchTerm = (search || name || phoneNumber) ? String(search || name || phoneNumber).trim() : "";
  const query: any = {};
  if (searchTerm) {
    const escaped = escapeRegex(searchTerm);
    const cleanPhone = searchTerm.replace(/[\s\-+]/g, "");
    const orConditions: any[] = [
      { name: { $regex: escaped, $options: "i" } },
      { phoneNumber: { $regex: escaped, $options: "i" } },
    ];
    if (cleanPhone && cleanPhone !== searchTerm) {
      orConditions.push({ phoneNumber: { $regex: escapeRegex(cleanPhone), $options: "i" } });
    }
    query.$or = orConditions;
  }
  if (date) {
    query.createdAt = { $gte: new Date(date as string) };
  }
  query.added = { $ne: true };
  const page = Math.max(parseInt(String(req.query.page ?? ""), 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? ""), 10) || 10, 1), 100);
  let packages = await NonUserPackage.find(query)
    .sort({ createdAt: -1 })
    .skip((page - 1) * limit)
    .limit(limit)
    .populate({ path: "pkgId" });
  if (!packages || packages.length === 0)
    throw new NotFoundError("PACKAGES_NOT_FOUND", "Packages not found");
  new SuccessResponse("Packages Found!", packages).send(res);
});
