import { AuthRequest, AuthResponse } from "../../middlewares/auth.middleware";
import { Request, RequestHandler, Response } from "express";
import Member from "../../models/member";
import { InternalError, NotFoundError } from "../../core/ApiError";
import { SuccessResponse } from "../../core/ApiResponse";
import asyncHandler from "../../utils/asyncHandler";
import logger from "../../config/logger";
import { PackageStatusService } from "../../services/package-status-service";

import User from "../../models/user";
import { isCoacheraOnlinePackage } from "../../services/coachera-service";

const PROFILE_BOOKINGS_POPULATE = {
  path: "bookings.scid",
  model: "ScheduledClass",
  populate: [
    { path: "coachId", model: "Coach" },
    {
      path: "cid",
      model: "Class",
      populate: { path: "locations", model: "Location" },
    },
  ],
};

export const getMemberProfile: RequestHandler = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const authReq = req as AuthRequest;
  const _id = authReq.user._id;

  // Every reference the response needs is populated in this one query, so
  // mongoose fetches uid, packages and bookings in parallel. Bookings used to
  // be populated in a second pass after the status sync, which added two
  // sequential database round trips to every profile call (the mobile app
  // waits on this endpoint before it opens the Check In scanner).
  const memberQuery: any = Member.findOne({ uid: _id })
    .populate({ path: "uid", select: "-password -tokens -resetCode -fcmTokens" })
    .populate({ path: "packages.pkgId" })
    .populate(PROFILE_BOOKINGS_POPULATE);
  if (typeof memberQuery?.select === "function") {
    memberQuery.select("-packages.adjustmentHistory");
  }
  let member = await memberQuery;

  const hasActivePackages =
    member &&
    Array.isArray(member.packages) &&
    member.packages.some(
      (p: any) =>
        !isCoacheraOnlinePackage(p) &&
        !isCoacheraOnlinePackage(p.pkgId) &&
        (p.status === "ACTIVE" ||
          p.status === "FROZEN" ||
          (typeof p.remainingClasses === "number" && p.remainingClasses > 0))
    );

  const isMember = authReq.user.role === "member" || Boolean(hasActivePackages);

  if (hasActivePackages && authReq.user.role !== "member") {
    authReq.user.role = "member";
    await User.findByIdAndUpdate(_id, { role: "member" });
  }

  if (!member && !isMember) {
    new SuccessResponse("Member Found!", {
      uid: {
        _id: _id,
        id: _id,
        name: authReq.user.name,
        email: authReq.user.email,
        phoneNumber: authReq.user.phoneNumber,
        nationalId: authReq.user.nationalId,
        role: "user",
      },
      packages: [],
      bookings: [],
      attendance: [],
      isActive: true,
      pendingApproval: true,
      isMember: false,
      role: "user",
    }).send(res);
    return;
  }

  if (!member && isMember) {
    member = new Member({
      uid: _id,
      packages: [],
      bookings: [],
      attendance: [],
      isActive: true,
    });
    await member.save();
    await member.populate({ path: "uid", select: "-password -tokens -resetCode -fcmTokens" });
  }

  if (!member)
    throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found", { _id });

  const isDirty = PackageStatusService.syncMemberPackageStatuses(member);
  if (isDirty) {
    // Bookings are already populated here. That is safe: save() writes only
    // the modified package paths, never the populated bookings.
    await member.save();
  }

  member.bookings = member.bookings.filter(
    (b: any) => b.scid && typeof b.scid === "object" && b.scid._id
  );

  const includeAll = req.query.includeAll === "true" || req.query.all === "true";
  const clientPackages = PackageStatusService.filterClientPackages(
    member.packages,
    new Date(),
    includeAll ? Infinity : 30
  );
  member.packages = PackageStatusService.sortPackagesForClient(clientPackages);
  const memberObj: any = member.toObject ? member.toObject() : { ...member };
  if (Array.isArray(memberObj.packages)) {
    memberObj.packages = memberObj.packages.map((pkg: any) => {
      if (!pkg || typeof pkg !== "object" || !("adjustmentHistory" in pkg)) {
        return pkg;
      }
      const { adjustmentHistory: _omitted, ...rest } = pkg;
      return rest;
    });
  }
  memberObj.isMember = isMember;
  memberObj.role = isMember ? "member" : "user";
  memberObj.pendingApproval = !isMember;
  if (memberObj.uid && typeof memberObj.uid === "object") {
    memberObj.uid.role = isMember ? "member" : "user";
  }
  new SuccessResponse("Member Found!", memberObj).send(res);
});
