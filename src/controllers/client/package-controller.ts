import { Request, Response } from "express";
import { AuthRequest } from "../../middlewares/auth.middleware";
import Member from "../../models/member";
import Package from "../../models/package";
import { NotFoundError } from "../../core/ApiError";
import { SuccessResponse } from "../../core/ApiResponse";
import asyncHandler from "../../utils/asyncHandler";
import logger from "../../config/logger";
import { SubscriptionsService } from "../../services/subscriptions-service";
import { PackageStatusService } from "../../services/package-status-service";
import { invalidateMemberPackageCache } from "../../cache/response-cache";
import {
  filterPackagesByPtCoachHistory,
  resolveMemberPurchasedPtCoachIds,
} from "../../utils/pt-package-visibility";
import { shortPackageIdsEnabled, toFullId, toShortId } from "../../utils/package-alias";

// GET all packages to subscribe
export const getPackage = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const authReq = req as AuthRequest;
  const { name, category, coachId } = req.query;
  const query: any = { isDeprecated: { $ne: true } };

  // For non-member users (role: "user"), restrict packages to ONLY online packages
  const isNonMember = authReq.user && authReq.user.role === "user";
  if (isNonMember) {
    query.name = { $regex: "\\bonline\\b", $options: "i" };
  } else if (name) {
    query.name = { $regex: String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
  }
  if (category) {
    query.category = category;
  }
  if (coachId) {
    query.coachId = coachId;
  }
  query.hidden = {$ne: true}

  // Mobile PT flow expects populated coach objects ({ _id, coachName }), not raw ObjectIds.
  let packages = await Package.find(query).populate({
    path: "coachId",
    select: "_id coachName",
  });
  if (!packages) {
    packages = [];
  }
  const catalogWasEmpty = packages.length === 0;

  // Members only see PT packages for coaches they have already purchased from
  // (including current subscriptions). Never-purchased members see no PT packages.
  if (!isNonMember && authReq.user?._id) {
    const member = await Member.findOne({ uid: authReq.user._id })
      .select("packages.pkgId packages.status")
      .lean();
    const allowedCoachIds = await resolveMemberPurchasedPtCoachIds(
      member?.packages,
    );
    packages = filterPackagesByPtCoachHistory(packages, allowedCoachIds);
  }

  if (packages.length === 0) {
    // Keep the historical 404 when the catalog itself is empty for members.
    // An empty list after PT history filtering is a valid "nothing to show" result.
    if (isNonMember || !catalogWasEmpty) {
      new SuccessResponse("Packages Found!", []).send(res);
      return;
    }
    throw new NotFoundError("PACKAGES_NOT_FOUND", "Packages not found");
  }
  const listed = shortPackageIdsEnabled()
    ? packages.map((p) => ({ ...p.toObject(), _id: toShortId(p._id) }))
    : packages;
  new SuccessResponse("Packages Found!", listed).send(res);
});



export const getMemberPackages = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const authReq = req as AuthRequest;
  const _id = authReq.user._id;
  let member = await Member.findOne({ uid: _id });
  if (!member && authReq.user.role === "user") {
    new SuccessResponse("Packages Found!", []).send(res);
    return;
  }
  if (!member)
    throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found", { _id });
  const isDirty = PackageStatusService.syncMemberPackageStatuses(member);
  if (isDirty) {
    await member.save();
  }
  const includeAll = req.query.includeAll === "true" || req.query.all === "true";
  const clientPackages = PackageStatusService.filterClientPackages(
    member.packages,
    new Date(),
    includeAll ? Infinity : 30
  );
  const packages = PackageStatusService.sortPackagesForClient(clientPackages);
  logger.info(packages);
  new SuccessResponse("Packages Found!", packages).send(res);
});

export const subToPackage = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const authReq = req as AuthRequest;
  const _id = authReq.user._id as string;
  const { merchantReferenceId, promoCode } = req.body;
  const pkgId = toFullId(req.body.pkgId);
  const io = req.app.get("io");
  await SubscriptionsService.subscribeToPackage(
    _id,
    pkgId,
    new Date().toISOString(),
    "APP",
    merchantReferenceId,
    promoCode,
    undefined,
    io
  );
  invalidateMemberPackageCache(_id);
  new SuccessResponse("Package Added!").send(res);
});

export const unsubFromPackage = asyncHandler(async function (
  req: Request,
  res: Response
): Promise<void> {
  const authReq = req as AuthRequest;
  const _id = authReq.user._id as string;
  const pkgId = req.params.pkgId;
  const pkgStartDate = req.query.pkgStartDate as string
  await SubscriptionsService.unsubscribeFromPackage(_id, pkgId, pkgStartDate);
  invalidateMemberPackageCache(_id);
  new SuccessResponse("Package Deleted!").send(res);
});
