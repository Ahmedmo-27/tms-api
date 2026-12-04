import mongoose, { Schema, Model, Types } from "mongoose";
import logger from "../config/logger";
import Class from "./class";
import { CAIRO_TZ, startOfDateCairo, toStoredPackageDate } from "../utils/timezone";
import { fromZonedTime, toZonedTime } from "date-fns-tz";

// Mix packages include finite scheduled-class credits plus time-based open gym.
// Open gym scans must not debit remainingClasses (those are for booked classes only).
const UNLIMITED_SPACE_CATEGORIES = new Set([
  "OPEN_GYM",
  "SPACE_MEMBERSHIP",
  "ULTIMATE_MINDSPACER",
  "MIXED",
]);

export function isUnlimitedSpaceAccess(category: string): boolean {
  return UNLIMITED_SPACE_CATEGORIES.has(category);
}

export function spaceAccessPriority(category: string): number {
  switch (category) {
    case "OPEN_GYM":
      return 0;
    case "SPACE_MEMBERSHIP":
      return 1;
    case "ULTIMATE_MINDSPACER":
      return 2;
    case "MIXED":
      return 3;
    default:
      return 99;
  }
}

export function resolvePackageExpiryDays(pkg: {
  expiryPeriod: number;
}): number {
  return pkg.expiryPeriod;
}

export function getDefaultAllowedFreezeDays(expiryPeriodDays: number): number {
  if (expiryPeriodDays >= 360) {
    return 42; // 6 weeks (1 Year)
  } else if (expiryPeriodDays >= 170) {
    return 21; // 3 weeks (6 Months)
  } else if (expiryPeriodDays >= 80) {
    return 14; // 2 weeks (3 Months)
  } else if (expiryPeriodDays >= 25) {
    return 7; // 1 week (1 Month)
  }
  return 0;
}

export function resolvePackageAllowedFreezeDays(pkg: {
  expiryPeriod: number;
  allowedFreezeDays?: number;
}): number {
  if (typeof pkg.allowedFreezeDays === "number" && pkg.allowedFreezeDays >= 0) {
    return pkg.allowedFreezeDays;
  }
  return getDefaultAllowedFreezeDays(pkg.expiryPeriod);
}

export function resolvePackageMaxBooked(pkg?: {
  category?: string;
  maxBooked?: number;
}): number | null {
  if (!pkg) return null;
  if (typeof pkg.maxBooked === "number" && pkg.maxBooked > 0) {
    return pkg.maxBooked;
  }
  if (pkg.category === "ULTIMATE_MINDSPACER") {
    return 3;
  }
  return null;
}

/** Open gym guest invitations a subscription to this package comes with. */
export function resolveOpenGymInvitations(
  pkg?: { openGymInvitations?: number | null } | null,
): number {
  const value = Number(pkg?.openGymInvitations ?? 0);
  return Number.isInteger(value) && value > 0 ? value : 0;
}

export function getPackageEndDate(
  startDate: string | Date,
  pkg: {
    expiryPeriod: number;
  },
): Date {
  const days = resolvePackageExpiryDays(pkg);
  // Add expiry days on the Cairo calendar, then store as UTC noon of that day
  // so UTC-naive formatters keep the same calendar date.
  const start = startOfDateCairo(startDate);
  const cairo = toZonedTime(start, CAIRO_TZ);
  cairo.setDate(cairo.getDate() + days);
  return toStoredPackageDate(fromZonedTime(cairo, CAIRO_TZ));
}

export interface IClassRestriction {
  cid: Types.ObjectId;
  limit: number;
}

export interface IPackage {
  name: string;
  numberOfSessions: number;
  category: string;
  price: number;
  expiryPeriod: number;
  allowedFreezeDays?: number;
  renewalPeriod?: string;
  locationId?: Types.ObjectId;
  coachId?: string;
  hidden?: boolean;
  isDeprecated?: boolean;
  classRestrictions?: IClassRestriction[];
  opensClasses: Types.ObjectId[];
  notes?: string;
  maxBooked?: number;
  /**
   * Open gym guest invitations per subscription. Read live when an invitation
   * is used, so changing it also applies to members who already hold the package.
   */
  openGymInvitations?: number;
}

export interface IPackageMethods {}

export interface IPackageStatics {
  getClassPackages(cid: string, location: string): Promise<string[]>;
  getSpaceWalkPackageIds(): Promise<string[]>;
}

type IPackageModel = Model<IPackage, {}, IPackageMethods> & IPackageStatics;

const classRestrictionsSchema = new Schema<IClassRestriction>({
  cid: {
    type: Schema.Types.ObjectId,
    required: true,
  },
  limit: {
    type: Number,
    required: true,
  },
});

const PackageSchema = new Schema<IPackage, IPackageModel, IPackageMethods>({
  name: {
    type: String,
    required: true,
  },
  numberOfSessions: {
    type: Number,
    default: 10000,
  },
  price: {
    type: Number,
    required: true,
  },
  expiryPeriod: {
    type: Number,
    required: true,
  },
  allowedFreezeDays: {
    type: Number,
    required: false,
  },
  renewalPeriod: {
    type: String,
    required: false,
  },
  category: {
    type: String,
    required: true,
    enum: [
      "FUNCTIONAL_TRAINING",
      "STUDIO",
      "PERSONAL_TRAINING",
      "PRE_POST_NATAL",
      "MIXED",
      "SPACE_MEMBERSHIP",
      "ULTIMATE_MINDSPACER",
      "OPEN_GYM",
    ],
  },
  opensClasses: {
    type: [Schema.Types.ObjectId],
    ref: "Class",
  },
  locationId: {
    type: Schema.Types.ObjectId,
    ref: "Location",
    required: false,
    default: null,
  },
  hidden: {
    type: Boolean,
    required: false,
  },
  isDeprecated: {
    type: Boolean,
    required: false,
    default: false,
  },
  coachId: {
    type: Schema.Types.ObjectId,
    ref: "Coach",
    required: false,
  },
  classRestrictions: [classRestrictionsSchema],
  notes: {
    type: String,
    required: false,
  },
  maxBooked: {
    type: Number,
    required: false,
    default: null,
  },
  openGymInvitations: {
    type: Number,
    required: false,
    min: 0,
    default: 0,
  },
});

PackageSchema.static(
  "getSpaceWalkPackageIds",
  async function (): Promise<string[]> {
    const workspaceClasses = await Class.find({ category: "WORKSPACE" }).select(
      "_id",
    );
    const workspaceClassIds = workspaceClasses.map((cls) => cls._id);

    const eligibility: Record<string, unknown>[] = [
      { category: "ULTIMATE_MINDSPACER" },
      { category: "SPACE_MEMBERSHIP" },
      { category: "OPEN_GYM" },
      { category: "MIXED", name: /space/i },
    ];
    if (workspaceClassIds.length > 0) {
      eligibility.push({ opensClasses: { $in: workspaceClassIds } });
    }

    const pkgs = await Package.find({ $or: eligibility });
    return [...new Set(pkgs.map((pkg) => pkg._id.toString()))];
  }
);

PackageSchema.static(
  "getClassPackages",
  async function (cid: any, location: string): Promise<string[]> {
    const pkgs = await Package.find({
      opensClasses: new Types.ObjectId(cid.toString()),
    });
    const ultimateName = "Ultimate Mindspacer " + location;
    const ultimatePkgs = await Package.find({ name: ultimateName });
    const pkgIds = ultimatePkgs.map((pkg) => pkg._id.toString());
    pkgs.forEach((pkg) => pkgIds.push(pkg._id.toString()));
    return pkgIds;
  }
);

PackageSchema.index({ coachId: 1 });
PackageSchema.index({ locationId: 1 });
PackageSchema.index({ name: 1 });
PackageSchema.index({ isDeprecated: 1 });
PackageSchema.index({ opensClasses: 1 });
PackageSchema.index({ category: 1, hidden: 1 });
PackageSchema.index({ hidden: 1 });

const Package = mongoose.model<IPackage, IPackageModel>(
  "Package",
  PackageSchema
);

export default Package;
