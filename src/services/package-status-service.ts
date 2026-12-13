import { Types } from "mongoose";
import Member, { IMember, IMemberPackageData } from "../models/member";
import Package, { isUnlimitedSpaceAccess } from "../models/package";
import logger from "../config/logger";
import { activeEndDateBound, isPackageExpired } from "../utils/timezone";

export type PackageEffectiveStatus =
  | "ACTIVE"
  | "EXPIRED"
  | "COMPLETED"
  | "FROZEN"
  | "DELETED";

/**
 * Checks if a package grants open gym / space access (e.g. MIXED, OPEN_GYM, SPACE_MEMBERSHIP, ULTIMATE_MINDSPACER).
 */
export function isSpaceEligiblePackage(
  pkg: {
    category?: string;
    name?: string;
    pkgId?: any;
  },
  category?: string
): boolean {
  const cat =
    category ||
    pkg.category ||
    (typeof pkg.pkgId === "object" && pkg.pkgId?.category ? pkg.pkgId.category : "");
  if (cat) {
    return isUnlimitedSpaceAccess(cat);
  }
  const name =
    pkg.name ||
    (typeof pkg.pkgId === "object" && pkg.pkgId?.name ? pkg.pkgId.name : "");
  if (name) {
    return /spacer\s*mix|open\s*gym|ultimate\s*mindspacer|space\s*membership/i.test(name);
  }
  return false;
}

/**
 * Resolves the effective status of a member package given current time and package state.
 */
export function resolvePackageStatus(
  pkg: {
    status?: string;
    pkgEndDate?: Date | string;
    pkgStartDate?: Date | string;
    remainingClasses?: number;
    name?: string;
    category?: string;
    pkgId?: any;
    freezeInfo?: {
      isFrozen?: boolean;
      freezeEndDate?: Date | string;
    };
  },
  now: Date = new Date(),
  category?: string
): PackageEffectiveStatus {
  // If explicitly deleted, retain deleted state
  if (pkg.status === "DELETED") {
    return "DELETED";
  }

  // If frozen, check if the freeze has ended
  const isFrozen = pkg.status === "FROZEN" || Boolean(pkg.freezeInfo?.isFrozen);
  if (isFrozen) {
    if (
      pkg.freezeInfo?.freezeEndDate &&
      now >= new Date(pkg.freezeInfo.freezeEndDate)
    ) {
      // Freeze has ended; evaluate normal status based on end date and credits
    } else {
      return "FROZEN";
    }
  }

  // Expiration check: expiry is inclusive of the end day's Cairo calendar day,
  // so a package ending today stays ACTIVE until midnight Cairo.
  if (pkg.pkgEndDate) {
    const endDate = new Date(pkg.pkgEndDate);
    if (!isNaN(endDate.getTime()) && isPackageExpired(endDate, now)) {
      return "EXPIRED";
    }
  }

  // Depleted sessions check: if remainingClasses <= 0
  // For packages with open gym/space access (e.g. MIXED / Spacer Mix, OPEN_GYM, ULTIMATE_MINDSPACER),
  // depleting scheduled class credits does NOT complete the package while it is within its validity period (end day >= today).
  // It remains ACTIVE for open gym until pkgEndDate.
  const hasSpaceAccess = isSpaceEligiblePackage(pkg, category);
  if (
    !hasSpaceAccess &&
    typeof pkg.remainingClasses === "number" &&
    pkg.remainingClasses <= 0
  ) {
    return "COMPLETED";
  }

  return "ACTIVE";
}

/**
 * True when PackageStatusService would change this package: an elapsed freeze
 * to lift, or a stored status that differs from the resolved one. Mirrors the
 * checks in syncAllPackageStatuses' loop without mutating the package.
 */
export function packageNeedsSync(
  pkg: Parameters<typeof resolvePackageStatus>[0],
  now: Date,
  category?: string
): boolean {
  if (
    (pkg.status === "FROZEN" || pkg.freezeInfo?.isFrozen) &&
    pkg.freezeInfo?.freezeEndDate &&
    now >= new Date(pkg.freezeInfo.freezeEndDate)
  ) {
    return true;
  }
  return pkg.status !== resolvePackageStatus(pkg, now, category);
}

export class PackageStatusService {
  /**
   * Synchronizes and mutates in-memory package statuses on a Member document.
   * Auto-unfreezes packages whose freeze period has elapsed.
   * Returns true if any package was modified.
   */
  static syncMemberPackageStatuses(
    member: IMember,
    now: Date = new Date(),
    categoryByPkgId?: Map<string, string>
  ): boolean {
    if (!member || !Array.isArray(member.packages)) return false;

    let modified = false;

    for (const pkg of member.packages) {
      // Check auto-unfreeze
      if (pkg.status === "FROZEN" || pkg.freezeInfo?.isFrozen) {
        if (
          pkg.freezeInfo?.freezeEndDate &&
          now >= new Date(pkg.freezeInfo.freezeEndDate)
        ) {
          if (pkg.freezeInfo) {
            pkg.freezeInfo.isFrozen = false;
          }
          modified = true;
          logger.info(
            `Auto-unfroze package ${pkg.pkgId} for member ${member.uid}`
          );
        }
      }

      const cat = categoryByPkgId?.get(pkg.pkgId?.toString());
      const expectedStatus = resolvePackageStatus(pkg, now, cat);
      if (pkg.status !== expectedStatus) {
        pkg.status = expectedStatus;
        modified = true;
      }
    }

    return modified;
  }

  /**
   * Bulk database synchronization:
   * 1. Marks all active packages whose end day is before today (Cairo) as EXPIRED.
   * 2. Marks all active packages whose remainingClasses <= 0 as COMPLETED (for non-space packages).
   * 3. Restores space-eligible packages with remainingClasses <= 0 whose end day is today or later to ACTIVE.
   * 3b. Restores prematurely EXPIRED packages whose end day is today or later.
   * 4. Syncs frozen packages whose freeze period ended.
   */
  static async syncAllPackageStatuses(
    now: Date = new Date()
  ): Promise<{ updatedMembers: number; updatedPkgs: number }> {
    let updatedMembers = 0;
    let updatedPkgs = 0;

    try {
      // Fetch all catalog packages to map categories
      const catalogPkgs = await Package.find({}).select("_id category name");
      const categoryByPkgId = new Map(
        catalogPkgs.map((p) => [p._id.toString(), p.category])
      );

      // Find members with packages that might need status updates.
      // Day-inclusive expiry: only end days strictly before today are expired.
      const todayCairoStart = activeEndDateBound(now);
      const candidateQuery = {
        $or: [
          {
            "packages.status": "ACTIVE",
            "packages.pkgEndDate": { $lt: todayCairoStart },
          },
          {
            "packages.status": "ACTIVE",
            "packages.remainingClasses": { $lte: 0 },
          },
          {
            "packages.status": "COMPLETED",
            "packages.pkgEndDate": { $gte: todayCairoStart },
          },
          // Recovers packages that an earlier, time-of-day-based expiry rule
          // flagged EXPIRED before their end day was actually over.
          {
            "packages.status": "EXPIRED",
            "packages.pkgEndDate": { $gte: todayCairoStart },
          },
          {
            "packages.status": "FROZEN",
            "packages.freezeInfo.freezeEndDate": { $lte: now },
          },
          {
            "packages.freezeInfo.isFrozen": true,
            "packages.freezeInfo.freezeEndDate": { $lte: now },
          },
        ],
      };

      // Each condition above can match on two different packages of the same
      // member, so this query returns far more members than need a change.
      // Check them with only their packages loaded (the loop below reads
      // nothing else), then load the full document just for those that do.
      const candidates = await Member.find(candidateQuery).select("packages");
      const idsToSync = candidates
        .filter((member) =>
          (member.packages ?? []).some((pkg) =>
            packageNeedsSync(pkg, now, categoryByPkgId.get(pkg.pkgId?.toString()))
          )
        )
        .map((member) => member._id);

      const members =
        idsToSync.length > 0
          ? await Member.find({ _id: { $in: idsToSync } })
          : [];

      for (const member of members) {
        let memberUpdated = false;

        for (const pkg of member.packages) {
          // Check auto-unfreeze
          if (pkg.status === "FROZEN" || pkg.freezeInfo?.isFrozen) {
            if (
              pkg.freezeInfo?.freezeEndDate &&
              now >= new Date(pkg.freezeInfo.freezeEndDate)
            ) {
              if (pkg.freezeInfo) {
                pkg.freezeInfo.isFrozen = false;
              }
              memberUpdated = true;
            }
          }

          const cat = categoryByPkgId.get(pkg.pkgId?.toString());
          const expectedStatus = resolvePackageStatus(pkg, now, cat);
          if (pkg.status !== expectedStatus) {
            pkg.status = expectedStatus;
            memberUpdated = true;
            updatedPkgs++;
          }
        }

        if (memberUpdated) {
          await member.save({ validateModifiedOnly: true });
          updatedMembers++;
        }
      }

      if (updatedPkgs > 0 || updatedMembers > 0) {
        logger.info(
          `[PackageStatusService] Synchronized package statuses. Updated ${updatedPkgs} package(s) across ${updatedMembers} member(s).`
        );
      }
    } catch (error) {
      logger.error("[PackageStatusService] Error syncing package statuses:", error);
    }

    return { updatedMembers, updatedPkgs };
  }

  /**
   * Filters member packages for client display.
   * Omits DELETED packages and packages that expired more than `maxExpiredDays` (default: 30) ago.
   */
  static filterClientPackages(
    packages: any[],
    now: Date = new Date(),
    maxExpiredDays: number = 30
  ): any[] {
    if (!Array.isArray(packages)) return [];
    const cutoffTime = new Date(now.getTime() - maxExpiredDays * 24 * 60 * 60 * 1000);

    return packages.filter((p: any) => {
      if (!p) return false;
      if (p.status === "DELETED") return false;
      if (!p.pkgId || typeof p.pkgId !== "object" || !p.pkgId._id) return false;

      // ACTIVE and FROZEN are always returned
      if (p.status === "ACTIVE" || p.status === "FROZEN") {
        return true;
      }

      // EXPIRED and COMPLETED packages: keep only if expired within maxExpiredDays
      if (p.status === "EXPIRED" || p.status === "COMPLETED") {
        if (p.pkgEndDate) {
          const endDate = new Date(p.pkgEndDate);
          if (!isNaN(endDate.getTime()) && endDate < cutoffTime) {
            return false;
          }
        }
      }

      return true;
    });
  }

  /**
   * Sorts member packages for client display:
   * 1. ACTIVE and FROZEN packages first
   * 2. EXPIRED and COMPLETED packages second
   * 3. Within each group, newest pkgStartDate first
   */
  static sortPackagesForClient(packages: any[]): any[] {
    if (!Array.isArray(packages)) return [];
    return [...packages].sort((a, b) => {
      const aStatus = String(a.status || "").toUpperCase();
      const bStatus = String(b.status || "").toUpperCase();
      const aIsActive = aStatus === "ACTIVE" || aStatus === "FROZEN";
      const bIsActive = bStatus === "ACTIVE" || bStatus === "FROZEN";

      if (aIsActive && !bIsActive) return -1;
      if (!aIsActive && bIsActive) return 1;

      const aDate = a.pkgStartDate ? new Date(a.pkgStartDate).getTime() : 0;
      const bDate = b.pkgStartDate ? new Date(b.pkgStartDate).getTime() : 0;
      return bDate - aDate;
    });
  }
}
