import { Types } from "mongoose";
import ScheduledClass from "../models/scheduledClass";
import NonUserBooking from "../models/nonUserBookings";
import Member, { IMemberPackageData } from "../models/member";
import Package from "../models/package";
import DeductionLog from "../models/deductionLog";
import Class from "../models/class";
import Coach, { ICoach } from "../models/coach";
import DailyAttendance from "../models/dailyAttendance";
import CoachNotification from "../models/coachNotification";
import Ticket from "../models/ticket";
import User from "../models/user";
import Location from "../models/location";
import { BadRequestError, ForbiddenError, NotFoundError } from "../core/ApiError";
import { ShadowCoachService } from "./shadow-coach-service";
import {
  DEFAULT_SHADOW_CATEGORY,
  getShadowCategoryLabel,
  getTrackingModeForCategory,
  isValidShadowCategory,
} from "../utils/shadowCoachCategories";
import { cairoDaysUntil, isPackageExpired } from "../utils/timezone";
import {
  ClientResponseDto,
  PaginatedClientsResponseDto,
  DeductSessionRequestDto,
  DeductSessionResponseDto,
  MemberPackageResponseDto,
  ScheduleResponseDto,
  CoachMeDto,
  TodaySummaryDto,
  TodaySessionSummaryDto,
  TodayPtAlertDto,
  CoachNotificationDto,
  DeductionHistoryItemDto,
  ClientAttendanceItemDto,
  mapDeductSessionResponseDto,
  mapMemberPackageResponseDto,
} from "../dtos/coach.dto";
import { runInTransaction } from "../utils/transaction";
import { addDays, format, startOfWeek } from "date-fns";
import { formatInTimeZone, fromZonedTime, toZonedTime } from "date-fns-tz";
import {
  CAIRO_TZ,
  cairoDateKey,
  isSameCairoDay,
  startOfDateCairo,
  endOfDateCairo,
} from "../utils/timezone";
import { escapeRegex } from "../utils/escapeRegex";

const COACH_ALIAS_GROUPS: string[][] = [
  ["Youssef", "Youssef Khaled"],
  ["Hana Minisy", "Hana Minissy", "Hana Elmeneisy"],
  ["Salma", "Salma Ghazzawi"],
  ["Omar El Alamy", "Omar ElAlamy", "Omar Alamy"],
];

function getCoachNameVariants(rawName?: string | null): string[] {
  if (!rawName) return [];
  const trimmed = rawName.trim();
  if (!trimmed) return [];
  const norm = trimmed.toLowerCase().replace(/\s+/g, " ");
  const noSpace = norm.replace(/\s+/g, "");
  const variants = new Set<string>([trimmed]);

  for (const group of COACH_ALIAS_GROUPS) {
    const matchesGroup = group.some((alias) => {
      const aNorm = alias.toLowerCase().replace(/\s+/g, " ");
      const aNoSpace = aNorm.replace(/\s+/g, "");
      return aNorm === norm || aNoSpace === noSpace;
    });
    if (matchesGroup) {
      for (const alias of group) {
        variants.add(alias);
      }
    }
  }
  return Array.from(variants);
}

export class CoachService {
  static async getCoachDocumentByUserId(userId: Types.ObjectId): Promise<ICoach | null> {
    return Coach.findOne({ userId });
  }

  /**
   * Resolves coach contact information (name, email, phone) for email notifications.
   * Looks up Coach document, linked User document, or matches by phone/name.
   */
  static async getCoachContactInfo(coachId: Types.ObjectId | string): Promise<{
    coachDocId: Types.ObjectId;
    coachName: string;
    email: string | null;
    phoneNumber?: string;
  } | null> {
    if (!coachId) return null;
    const coachIdStr = coachId.toString().trim();
    if (!Types.ObjectId.isValid(coachIdStr)) return null;

    const coachObjectId = new Types.ObjectId(coachIdStr);
    const coachDoc = await Coach.findById(coachObjectId);

    let email: string | null = null;
    let coachName = coachDoc?.coachName || "Coach";
    let phoneNumber = coachDoc?.phoneNumber;
    let resolvedDocId: Types.ObjectId = coachDoc?._id ? (coachDoc._id as Types.ObjectId) : coachObjectId;

    // 1. If Coach document found and has userId
    if (coachDoc?.userId) {
      const user = await User.findById(coachDoc.userId).select("name email tmsEmail phoneNumber").lean();
      if (user) {
        if (user.email || user.tmsEmail) {
          email = (user.email || user.tmsEmail || "").trim().toLowerCase();
        }
        if (user.name) coachName = user.name;
        if (user.phoneNumber) phoneNumber = user.phoneNumber;
      }
    }

    // 2. If no email yet, try finding User by coach phone number
    if (!email && coachDoc?.phoneNumber) {
      const cleanPhone = coachDoc.phoneNumber.replace(/\s/g, "");
      if (cleanPhone && cleanPhone.length >= 8 && cleanPhone !== "01111111111" && cleanPhone !== "00000000000") {
        const user = await User.findOne({
          phoneNumber: cleanPhone,
          $or: [{ email: { $exists: true, $ne: "" } }, { tmsEmail: { $exists: true, $ne: "" } }],
        }).select("name email tmsEmail phoneNumber").lean();
        if (user) {
          email = (user.email || user.tmsEmail || "").trim().toLowerCase();
          if (user.name) coachName = user.name;
        }
      }
    }

    // 3. If no email yet, try finding User by coach name
    if (!email && coachDoc?.coachName) {
      const user = await User.findOne({
        name: { $regex: new RegExp(`^${escapeRegex(coachDoc.coachName.trim())}$`, "i") },
        role: { $in: ["coach", "managing_coach", "admin"] },
        $or: [{ email: { $exists: true, $ne: "" } }, { tmsEmail: { $exists: true, $ne: "" } }],
      }).select("name email tmsEmail phoneNumber").lean();
      if (user) {
        email = (user.email || user.tmsEmail || "").trim().toLowerCase();
        if (user.name) coachName = user.name;
      }
    }

    // 4. Fallback if coachDoc was null — maybe coachId was directly a User ObjectId
    if (!coachDoc) {
      const user = await User.findById(coachObjectId).select("name email tmsEmail phoneNumber role").lean();
      if (user) {
        resolvedDocId = user._id as Types.ObjectId;
        coachName = user.name || "Coach";
        phoneNumber = user.phoneNumber;
        email = (user.email || user.tmsEmail || "").trim().toLowerCase();
      } else {
        return null;
      }
    }

    // Validate email format
    const emailRegex = /^[\w-]+(\.[\w-]+)*@([\w-]+\.)+[a-zA-Z]{2,}$/;
    if (email && !emailRegex.test(email)) {
      email = null;
    }

    return {
      coachDocId: resolvedDocId,
      coachName,
      email: email || null,
      phoneNumber,
    };
  }

  /**
   * Resolves all possible identifier matches for a coach across Coach documents and User records.
   * This handles:
   * - Primary Coach document ID
   * - User ID (coachUserId or coachDoc.userId)
   * - Any other Coach document sharing the same userId or phoneNumber
   * - Any Coach document with matching coachName or known alias (exact or case-insensitive)
   * - Any Coach document with composite multi-coach name including this coach (e.g. "Coach1, Coach2", "Coach1 & Coach2")
   */
  static async getCoachLookupIds(
    coachDocId: Types.ObjectId,
    coachUserId?: Types.ObjectId
  ): Promise<{ objectIds: Types.ObjectId[]; stringIds: string[]; nameVariants?: string[] }> {
    const objectIdsSet = new Set<string>();
    const stringIdsSet = new Set<string>();
    const nameVariantsSet = new Set<string>();

    const addId = (id: Types.ObjectId | string | undefined | null) => {
      if (!id) return;
      const str = id.toString().trim();
      if (!str) return;
      stringIdsSet.add(str);
      if (Types.ObjectId.isValid(str)) {
        objectIdsSet.add(new Types.ObjectId(str).toString());
      }
    };

    const addNameVariants = (name?: string | null) => {
      for (const v of getCoachNameVariants(name)) {
        nameVariantsSet.add(v);
      }
    };

    addId(coachDocId);
    if (coachUserId) addId(coachUserId);

    const coachDoc = await Coach.findById(coachDocId);
    if (coachDoc?.userId) addId(coachDoc.userId);
    addNameVariants(coachDoc?.coachName);

    const resolvedUserId = coachUserId || coachDoc?.userId;
    if (resolvedUserId) {
      const userDoc = await User.findById(resolvedUserId).select("name phoneNumber");
      addNameVariants(userDoc?.name);
    }

    const cleanPhone = coachDoc?.phoneNumber?.replace(/\s/g, "");

    const orClauses: any[] = [];
    if (resolvedUserId) {
      orClauses.push({ userId: resolvedUserId });
    }
    if (cleanPhone && cleanPhone.length >= 8 && cleanPhone !== "01111111111" && cleanPhone !== "00000000000") {
      orClauses.push({ phoneNumber: cleanPhone });
    }
    for (const variant of Array.from(nameVariantsSet)) {
      if (variant.length >= 2) {
        orClauses.push({
          coachName: {
            $regex: new RegExp(`(^|[^a-z0-9])${escapeRegex(variant)}([^a-z0-9]|$)`, "i"),
          },
        });
      }
    }

    if (orClauses.length > 0) {
      const relatedCoaches = await Coach.find({ $or: orClauses }).select("_id userId coachName");
      for (const c of relatedCoaches) {
        addId(c._id as Types.ObjectId);
        if (c.userId) addId(c.userId);
        addNameVariants(c.coachName);
      }
    }

    const objectIds = Array.from(objectIdsSet).map((id) => new Types.ObjectId(id));
    const stringIds = Array.from(stringIdsSet);
    const nameVariants = Array.from(nameVariantsSet);

    return { objectIds, stringIds, nameVariants };
  }

  /**
   * Builds a MongoDB query matching all PT packages assigned to this coach
   * (by any resolved Coach/User ObjectId or by package name containing the coach's name/alias).
   */
  static async buildCoachPtPackageQuery(
    coachDocId: Types.ObjectId,
    coachUserId?: Types.ObjectId
  ): Promise<{
    query: Record<string, any>;
    objectIds: Types.ObjectId[];
    stringIds: string[];
    assignedIdSet: Set<string>;
    nameVariants: string[];
  }> {
    const { objectIds, stringIds, nameVariants = [] } = await this.getCoachLookupIds(
      coachDocId,
      coachUserId
    );
    const assignedIdSet = new Set([
      ...objectIds.map((id) => id.toString()),
      ...stringIds,
    ]);

    const orClauses: any[] = [
      { coachId: { $in: objectIds } },
    ];
    for (const variant of nameVariants) {
      if (variant.length >= 3) {
        orClauses.push({
          category: "PERSONAL_TRAINING",
          name: {
            $regex: new RegExp(`(^|[^a-z0-9])${escapeRegex(variant)}([^a-z0-9]|$)`, "i"),
          },
        });
      }
    }

    return {
      query: { $or: orClauses },
      objectIds,
      stringIds,
      assignedIdSet,
      nameVariants,
    };
  }

  static async hasCoachPtCapability(
    coachDocId: Types.ObjectId,
    coachUserId?: Types.ObjectId
  ): Promise<boolean> {
    const { query } = await this.buildCoachPtPackageQuery(coachDocId, coachUserId);
    const ptPackagesCount = await Package.countDocuments(query);
    return ptPackagesCount > 0;
  }

  /**
   * Resolves, links, or auto-provisions a Coach profile document for a user with coach role.
   * Priority:
   * 1. Direct match by userId
   * 2. Unlinked Coach match by phoneNumber (excluding placeholder phone numbers)
   * 3. Unlinked Coach match by coachName or known alias (case-insensitive)
   * 4. Existing Coach match by coachName or known alias (returns existing doc without duplicating)
   * 5. Auto-provision new Coach document
   */
  static async resolveCoachProfileForUser(user: {
    _id: any;
    name?: string;
    phoneNumber?: string;
    role?: string;
  }): Promise<ICoach> {
    const userId = new Types.ObjectId(user._id);

    // 1. Direct match by userId
    let coachDoc = await Coach.findOne({ userId });
    if (coachDoc) {
      return coachDoc;
    }

    // 2. Fallback: match by phoneNumber for unlinked Coach (ignore dummy seeded numbers)
    if (user.phoneNumber) {
      const cleanPhone = user.phoneNumber.replace(/\s/g, "");
      if (cleanPhone && cleanPhone !== "01111111111" && cleanPhone !== "00000000000") {
        const coachByPhone = await Coach.findOne({
          phoneNumber: cleanPhone,
          $or: [{ userId: { $exists: false } }, { userId: null }],
        });
        if (coachByPhone) {
          coachByPhone.userId = userId;
          try {
            await coachByPhone.save();
            return coachByPhone;
          } catch {
            const existing = await Coach.findOne({ userId });
            if (existing) return existing;
          }
        }
      }
    }

    // 3. Fallback: match by coachName or alias (case-insensitive) for unlinked Coach
    if (user.name) {
      const variants = getCoachNameVariants(user.name);
      if (variants.length > 0) {
        const nameRegexes = variants.map(
          (v) => new RegExp(`^${escapeRegex(v)}$`, "i")
        );
        const coachByName = await Coach.findOne({
          coachName: { $in: nameRegexes },
          $or: [{ userId: { $exists: false } }, { userId: null }],
        });
        if (coachByName) {
          coachByName.userId = userId;
          if (user.phoneNumber && (!coachByName.phoneNumber || coachByName.phoneNumber === "01111111111")) {
            coachByName.phoneNumber = user.phoneNumber.replace(/\s/g, "");
          }
          try {
            await coachByName.save();
            return coachByName;
          } catch {
            const existing = await Coach.findOne({ userId });
            if (existing) return existing;
          }
        }
      }
    }

    // 4. Auto-provision: create new Coach document for authenticated coach user
    try {
      const newCoach = new Coach({
        coachName: user.name || "Coach",
        phoneNumber: user.phoneNumber ? user.phoneNumber.replace(/\s/g, "") : "01111111111",
        userId,
      });
      await newCoach.save();
      return newCoach;
    } catch (err: any) {
      const existing = await Coach.findOne({ userId });
      if (existing) return existing;
      throw err;
    }
  }

  private static summarizeActivePt(
    packages: IMemberPackageData[],
    assignedIdSet: Set<string>,
    pkgMeta: Map<string, { category: string; coachId: string | null; numberOfSessions?: number; matchesCoachByName?: boolean }>,
  ): Pick<ClientResponseDto, "remainingClasses" | "totalClasses" | "daysUntilExpiry" | "nearestStartDate" | "nearestExpiryDate"> {
    const now = new Date();
    let lowestRemaining: number | null = null;
    let lowestTotal: number | null = null;
    let nearestStart: Date | null = null;
    let nearestEnd: Date | null = null;

    for (const pkg of packages) {
      const meta = pkgMeta.get(pkg.pkgId.toString());
      if (!meta) continue;
      if (meta.category !== "PERSONAL_TRAINING") continue;
      const matchesCoach = (meta.coachId && assignedIdSet.has(meta.coachId)) || (!meta.coachId && meta.matchesCoachByName);
      if (!matchesCoach) continue;
      if (pkg.status !== "ACTIVE") continue;
      if (isPackageExpired(pkg.pkgEndDate, now)) continue;
      if ((pkg.remainingClasses ?? 0) <= 0) continue;

      if (lowestRemaining === null || pkg.remainingClasses < lowestRemaining) {
        lowestRemaining = pkg.remainingClasses;
        lowestTotal =
          meta.numberOfSessions && meta.numberOfSessions > 0 && meta.numberOfSessions < 1000
            ? meta.numberOfSessions
            : null;
      }
      if (nearestEnd === null || pkg.pkgEndDate.getTime() < nearestEnd.getTime()) {
        nearestEnd = pkg.pkgEndDate;
        nearestStart = pkg.pkgStartDate;
      } else if (
        pkg.pkgEndDate.getTime() === nearestEnd.getTime() &&
        (nearestStart === null || pkg.pkgStartDate.getTime() < nearestStart.getTime())
      ) {
        nearestStart = pkg.pkgStartDate;
      }
    }

    return {
      remainingClasses: lowestRemaining,
      totalClasses: lowestTotal,
      daysUntilExpiry: nearestEnd ? cairoDaysUntil(nearestEnd, now) : null,
      nearestStartDate: nearestStart ? nearestStart.toISOString() : null,
      nearestExpiryDate: nearestEnd ? nearestEnd.toISOString() : null,
    };
  }

  private static locationLabel(locationId: unknown): string | null {
    if (!locationId || typeof locationId !== "object") return null;
    const loc = locationId as { branchName?: string; location?: string };
    return loc.branchName || loc.location || null;
  }

  /**
   * PT roster only: members who have (or had) a Personal Training package
   * assigned to this coach. Scheduled-class bookings are not included.
   */
  static async getClients(
    coachDocId: Types.ObjectId,
    options?: {
      page?: number;
      limit?: number;
      search?: string;
      filter?: string;
      type?: string;
      status?: string;
      alert?: string;
    }
  ): Promise<PaginatedClientsResponseDto> {
    const clientsMap = new Map<string, ClientResponseDto>();

    const {
      query: ptPkgQuery,
      assignedIdSet,
      nameVariants,
    } = await this.buildCoachPtPackageQuery(coachDocId);
    const nameVariantsLower = nameVariants
      .map((v) => v.toLowerCase().trim())
      .filter((v) => v.length >= 3);

    const ptPackages = await Package.find(ptPkgQuery);
    const ptPkgIds = ptPackages.map(p => p._id);
    const ptMembers = await Member.find({ "packages.pkgId": { $in: ptPkgIds } }).populate<{ uid: any }>({
      path: "uid",
      select: "-password -tokens -resetCode -fcmTokens",
    });

    const allPkgIds = new Set<string>();
    for (const member of ptMembers) {
      member.packages.forEach(p => allPkgIds.add(p.pkgId.toString()));
    }

    const packagesInfo = await Package.find({ _id: { $in: Array.from(allPkgIds) } });
    const allowedPkgIdSet = new Set<string>();
    const pkgMeta = new Map<string, { category: string; coachId: string | null; numberOfSessions?: number; matchesCoachByName?: boolean }>();
    for (const pkg of packagesInfo) {
      const pkgCoachId = pkg.coachId ? String(pkg.coachId) : null;
      const pkgNameLower = (pkg.name || "").toLowerCase();
      const matchesCoachByName =
        pkg.category === "PERSONAL_TRAINING" &&
        nameVariantsLower.some((v) => pkgNameLower.includes(v));
      const matchesCoach = (pkgCoachId && assignedIdSet.has(pkgCoachId)) || (!pkgCoachId && matchesCoachByName);

      pkgMeta.set(pkg._id.toString(), {
        category: pkg.category,
        coachId: pkgCoachId,
        numberOfSessions: pkg.numberOfSessions,
        matchesCoachByName,
      });
      if (matchesCoach) {
        allowedPkgIdSet.add(pkg._id.toString());
      }
    }

    const now = new Date();
    for (const member of ptMembers) {
      if (!member.uid) continue;
      const uidStr = member.uid._id.toString();
      const activePackagesCount = member.packages.filter(p =>
        allowedPkgIdSet.has(p.pkgId.toString()) &&
        p.status === "ACTIVE" &&
        !isPackageExpired(p.pkgEndDate, now) &&
        (p.remainingClasses ?? 0) > 0
      ).length;
      const pt = this.summarizeActivePt(member.packages, assignedIdSet, pkgMeta);
      clientsMap.set(uidStr, {
        memberId: uidStr,
        name: member.uid.name ?? "",
        email: member.uid.email ?? "",
        phoneNumber: member.uid.phoneNumber ?? "",
        source: ["PT"],
        activePackagesCount,
        ...pt,
      });
    }

    let allClients = Array.from(clientsMap.values());

    const status = options?.status ?? "active";
    if (status === "past") {
      allClients = allClients.filter(c => c.source.includes("PT") && c.activePackagesCount === 0);
    } else if (status === "all") {
      allClients = allClients.filter(c => c.activePackagesCount > 0 || c.source.includes("PT"));
    } else {
      allClients = allClients.filter(c => c.activePackagesCount > 0);
    }

    if (options?.alert === "low") {
      allClients = allClients.filter(c => c.remainingClasses !== null && c.remainingClasses <= 2);
    } else if (options?.alert === "expiring") {
      allClients = allClients.filter(c => c.daysUntilExpiry !== null && c.daysUntilExpiry <= 14);
    }

    if (options?.search) {
      const q = options.search.toLowerCase();
      allClients = allClients.filter(c =>
        c.name.toLowerCase().includes(q) || c.phoneNumber.includes(options.search!)
      );
    }

    allClients.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

    const total = allClients.length;
    const page = options?.page ?? 1;
    const limit = options?.limit ?? 10;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const skip = (page - 1) * limit;

    return {
      clients: allClients.slice(skip, skip + limit),
      total,
      page,
      limit,
      totalPages,
    };
  }

  /**
   * Returns the PT packages belonging to the specified member that are
   * assigned to the requesting coach.
   *
   * Throws ForbiddenError("ACCESS_DENIED")  if no Authorization_Link exists.
   * Throws NotFoundError("MEMBER_NOT_FOUND") if the Member document is absent.
   *
   * Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6
   */
  static async getMemberPackages(
    coachDocId: Types.ObjectId,
    memberId: string,
  ): Promise<MemberPackageResponseDto[]> {
    if (!memberId || !Types.ObjectId.isValid(memberId)) {
      throw new BadRequestError("INVALID_ID", "Invalid member ID format");
    }

    // Fetch the member document
    const member = await Member.findOne({ uid: new Types.ObjectId(memberId) });
    if (!member) {
      throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found");
    }

    // Verify Authorization_Link — a ScheduledClass must link this coach to the requested member
    // OR the member must have a PT package assigned to this coach.
    const { objectIds, stringIds, nameVariants = [] } = await this.getCoachLookupIds(coachDocId);
    const assignedIdSet = new Set([
      ...objectIds.map((id) => id.toString()),
      ...stringIds,
      coachDocId.toString(),
    ]);
    const nameVariantsLower = nameVariants
      .map((v) => v.toLowerCase().trim())
      .filter((v) => v.length >= 3);

    const link = await ScheduledClass.findOne({
      $or: [
        { coachId: { $in: objectIds } },
        { coachId: { $in: stringIds } },
      ],
      "bookedMembers.uid": new Types.ObjectId(memberId),
    });

    // Fetch the package documents referenced by the member
    const memberPkgIds = member.packages.map(p => p.pkgId);
    const packagesInfo = await Package.find({ _id: { $in: memberPkgIds } });
    
    let hasPtPackage = false;
    const allowedPkgIdSet = new Set<string>();
    const packageCategoryMap = new Map<string, string>();
    const packageNameMap = new Map<string, string>();
    const packageSessionsMap = new Map<string, number>();

    for (const pkg of packagesInfo) {
      const pkgCoachIdStr = pkg.coachId ? pkg.coachId.toString() : null;
      const pkgNameLower = (pkg.name || "").toLowerCase();
      const matchesCoachById = Boolean(pkgCoachIdStr && assignedIdSet.has(pkgCoachIdStr));
      const matchesCoachByName =
        pkg.category === "PERSONAL_TRAINING" &&
        nameVariantsLower.some((v) => pkgNameLower.includes(v));

      if (matchesCoachById || matchesCoachByName) {
        allowedPkgIdSet.add(pkg._id.toString());
        packageCategoryMap.set(pkg._id.toString(), pkg.category);
        packageNameMap.set(pkg._id.toString(), pkg.name);
        packageSessionsMap.set(pkg._id.toString(), pkg.numberOfSessions);
        hasPtPackage = true;
      }
    }

    if (!link && !hasPtPackage) {
      throw new ForbiddenError("ACCESS_DENIED", "No scheduled class or personal package links this coach to the member");
    }

    // Filter member packages to those whose pkgId is in the allowed set
    const filtered = member.packages.filter((pkg) =>
      allowedPkgIdSet.has(pkg.pkgId.toString()),
    );

    if (filtered.length === 0) {
      return [];
    }

    // Map each filtered package to the response DTO (expiry computed server-side)
    return filtered.map((pkg) => {
      const dto = mapMemberPackageResponseDto(pkg);
      const category = packageCategoryMap.get(pkg.pkgId.toString());
      const pkgName = packageNameMap.get(pkg.pkgId.toString());
      const rawTotal = packageSessionsMap.get(pkg.pkgId.toString());
      const isPt = category === "PERSONAL_TRAINING";
      return { 
        ...dto, 
        name: pkgName || dto.name, 
        isPtPackage: isPt,
        totalClasses: isPt && rawTotal && rawTotal > 0 && rawTotal < 1000 ? rawTotal : undefined,
      };
    });
  }

  /**
   * Deducts one session from the specified member's package, identified by
   * `memberPackageStartDate`, and creates an audit `DeductionLog` record.
   *
   * The entire operation is executed atomically inside a single MongoDB
   * transaction via `runInTransaction`.
   *
   * Requirements: 7.1, 7.2, 7.3, 7.4, 7.5, 7.6, 7.7
   */
  static async deductSession(
    coachDocId: Types.ObjectId,
    dto: DeductSessionRequestDto,
    io?: any,
  ): Promise<DeductSessionResponseDto> {
    const { memberId, pkgId, memberPackageStartDate, reason, sessionDate } = dto;

    // --- 1. Validate required fields (Req 7.1) ---
    if (!memberId || !memberPackageStartDate || !reason || !sessionDate) {
      throw new BadRequestError("MISSING_FIELDS", "One or more required fields are missing");
    }

    if (!Types.ObjectId.isValid(memberId)) {
      throw new BadRequestError("INVALID_ID", "Invalid member ID format");
    }

    if (pkgId && !Types.ObjectId.isValid(pkgId)) {
      throw new BadRequestError("INVALID_ID", "Invalid package ID format");
    }

    // --- 2. Validate date strings are parseable ISO 8601 (Req 7.1) ---
    const parsedPackageStartDate = new Date(memberPackageStartDate);
    const parsedSessionDate = new Date(sessionDate);

    if (isNaN(parsedPackageStartDate.getTime())) {
      throw new BadRequestError("INVALID_FIELDS", "memberPackageStartDate is not a valid ISO 8601 date");
    }
    if (isNaN(parsedSessionDate.getTime())) {
      throw new BadRequestError("INVALID_FIELDS", "sessionDate is not a valid ISO 8601 date");
    }

    const now = new Date();
    let sessionAttendanceDate = parsedSessionDate;
    if (typeof sessionDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(sessionDate.trim())) {
      const [y, m, d] = sessionDate.trim().split("-").map(Number);
      sessionAttendanceDate = new Date(
        y,
        m - 1,
        d,
        now.getHours(),
        now.getMinutes(),
        now.getSeconds(),
        now.getMilliseconds()
      );
    } else if (isSameCairoDay(parsedSessionDate, now)) {
      if (
        (parsedSessionDate.getUTCHours() === 0 && parsedSessionDate.getUTCMinutes() === 0 && parsedSessionDate.getUTCSeconds() === 0) ||
        (parsedSessionDate.getUTCHours() === 12 && parsedSessionDate.getUTCMinutes() === 0 && parsedSessionDate.getUTCSeconds() === 0)
      ) {
        sessionAttendanceDate = now;
      }
    }

    // --- 3. Find member and verify Authorization_Link (Req 7.2, 7.3, 7.7) ---
    const member = await Member.findOne({ uid: new Types.ObjectId(memberId) });
    if (!member) {
      throw new NotFoundError("PACKAGE_NOT_FOUND", "Member not found");
    }

    const { objectIds, stringIds } = await this.getCoachLookupIds(coachDocId);
    const link = await ScheduledClass.findOne({
      $or: [
        { coachId: { $in: objectIds } },
        { coachId: { $in: stringIds } },
      ],
      "bookedMembers.uid": new Types.ObjectId(memberId),
    });

    const memberPkgIds = member.packages.map(p => p.pkgId);
    const packagesInfo = await Package.find({ _id: { $in: memberPkgIds } });
    const hasPtPackage = packagesInfo.some(pkg => pkg.coachId && pkg.coachId.toString() === coachDocId.toString());

    if (!link && !hasPtPackage) {
      throw new ForbiddenError("ACCESS_DENIED", "No scheduled class or personal package links this coach to the member");
    }

    // Match by Africa/Cairo calendar day (avoids UTC toDateString off-by-one).
    const candidatePackages = member.packages.filter((p) =>
      isSameCairoDay(p.pkgStartDate, parsedPackageStartDate),
    );

    let pkg: (typeof member.packages)[0] | undefined;

    if (pkgId) {
      // If pkgId is explicitly passed, match by pkgId and start date
      pkg = candidatePackages.find((p) => p.pkgId.toString() === pkgId);
      // Fallback: match by pkgId directly in case of slight timezone difference
      if (!pkg) {
        pkg = member.packages.find((p) => p.pkgId.toString() === pkgId);
      }
    } else {
      // Disambiguate when multiple packages match the start date:
      // 1. Prefer packages assigned to this coach
      const coachPkgIdSet = new Set(
        packagesInfo
          .filter((info) => {
            if (!info.coachId) return false;
            const cid = info.coachId.toString();
            return (
              cid === coachDocId.toString() ||
              objectIds.some((id) => id.toString() === cid) ||
              stringIds.includes(cid)
            );
          })
          .map((info) => info._id.toString()),
      );

      const coachMatches = candidatePackages.filter((p) => coachPkgIdSet.has(p.pkgId.toString()));
      const pool = coachMatches.length > 0 ? coachMatches : candidatePackages;

      // 2. Prefer ACTIVE package over DELETED/EXPIRED/COMPLETED
      pkg = pool.find((p) => p.status === "ACTIVE") || pool[0];
    }

    if (!pkg) {
      throw new NotFoundError("PACKAGE_NOT_FOUND", "Package not found for the given start date");
    }

    const packageDoc = packagesInfo.find(p => p._id.toString() === pkg.pkgId.toString());
    if (!packageDoc || packageDoc.category !== "PERSONAL_TRAINING") {
      throw new BadRequestError("INVALID_PACKAGE", "Deduction is only allowed for Personal Training packages");
    }

    // Ensure this coach is authorized for this particular PT package (if package has coachId)
    const isCoachForThisPkg = !packageDoc.coachId ||
      packageDoc.coachId.toString() === coachDocId.toString() ||
      objectIds.some((id) => id.toString() === packageDoc.coachId?.toString()) ||
      stringIds.includes(packageDoc.coachId?.toString());

    if (!isCoachForThisPkg && !link) {
      throw new ForbiddenError("ACCESS_DENIED", "You are not authorized to deduct sessions for this package");
    }

    // --- 5. Check remainingClasses > 0 (Req 7.4) ---
    if (pkg.remainingClasses <= 0) {
      throw new BadRequestError("NO_CLASSES_REMAINING", "No remaining classes in this package");
    }

    // --- 6. Check status === "ACTIVE" (Req 7.4) ---
    if (pkg.status !== "ACTIVE") {
      throw new BadRequestError("PACKAGE_NOT_ACTIVE", "Package is not active");
    }

    // --- 7. Execute atomic transaction (Req 7.5) ---
    const classesRemainingAfter = pkg.remainingClasses - 1;
    const isCompletedSession = reason.trim().toLowerCase().startsWith("completed session");

    await runInTransaction(async (session) => {
      // (a) Decrement remainingClasses on the matched package subdocument and push adjustment record
      const updateOp: any = {
        $inc: { "packages.$[pkg].remainingClasses": -1 },
        $push: {
          "packages.$[pkg].adjustmentHistory": {
            date: new Date(),
            source: "COACH",
            type: "DEDUCT",
            amount: 1,
            className: packageDoc.name,
            attendanceDate: sessionAttendanceDate,
            reason,
          },
        },
      };
      if (classesRemainingAfter === 0) {
        updateOp.$set = { "packages.$[pkg].status": "COMPLETED" };
      }
      if (isCompletedSession) {
        updateOp.$addToSet = {
          ptAttendance: {
            pkgId: pkg.pkgId,
            date: format(sessionAttendanceDate, "yyyy-MM-dd"),
            attendanceTime: sessionAttendanceDate,
          },
        };
      }

      await Member.updateOne(
        { uid: new Types.ObjectId(memberId) },
        updateOp,
        {
          arrayFilters: [
            {
              "pkg.pkgId": pkg.pkgId,
              "pkg.pkgStartDate": pkg.pkgStartDate,
            },
          ],
          session,
        },
      );

      // (b) Create the DeductionLog record
      await new DeductionLog({
        coachId: coachDocId,
        memberId: new Types.ObjectId(memberId),
        pkgId: pkg.pkgId,
        memberPackageStartDate: pkg.pkgStartDate,
        reason,
        sessionDate: sessionAttendanceDate,
        classesRemainingAfter,
      }).save({ session });

      // (c) Record PT attendance only when reason is Completed session
      if (isCompletedSession) {
        await DailyAttendance.recordPtAttendance(
          memberId,
          packageDoc.name,
          session,
          "SUCCESS",
          io,
          (pkg as any).locationId?.toString() || packageDoc.locationId?.toString(),
          coachDocId.toString(),
          sessionAttendanceDate,
        );
      }
    });

    if (isCompletedSession && io) {
      io.emit("SUCCESS-SCAN", {
        code: "PT_CLASS_ATTENDED",
        message: "Success",
        memberId,
        coach: packageDoc.name,
      });
    }

    // --- 8. Return the updated Member_Package subdocument (Req 7.6) ---
    // Construct the updated state from known values (avoids a second DB round-trip)
    const updatedPkg = {
      ...pkg.toObject(),
      remainingClasses: classesRemainingAfter,
      ...(classesRemainingAfter === 0 ? { status: "COMPLETED" } : {}),
    };

    const dtoResult = mapDeductSessionResponseDto(updatedPkg);
    if (packageDoc.numberOfSessions && packageDoc.numberOfSessions > 0 && packageDoc.numberOfSessions < 1000) {
      dtoResult.totalClasses = packageDoc.numberOfSessions;
    }
    return dtoResult;
  }

  static async getSchedule(coachDocId: Types.ObjectId, weekStart: Date): Promise<ScheduleResponseDto> {
    const { objectIds, stringIds } = await this.getCoachLookupIds(coachDocId);
    const assignedIds = new Set([
      ...objectIds.map((id) => id.toString()),
      ...stringIds,
    ]);
    const viewerCoachDoc = await Coach.findById(coachDocId);
    const viewerCoachName = viewerCoachDoc?.coachName?.trim();

    const weekEnd = addDays(weekStart, 7);
    const scheduledClasses = await ScheduledClass.find({
      $or: [
        { coachId: { $in: objectIds } },
        { coachId: { $in: stringIds } },
        { shadowCoachId: { $in: objectIds } },
        { shadowCoachId: { $in: stringIds } },
      ],
      startTime: { $gte: weekStart, $lt: weekEnd }
    })
      .populate("locationId")
      .populate("coachId", "coachName")
      .populate("shadowCoachId", "coachName phoneNumber currentPhase shadowCategory")
      .sort({ startTime: 1 });

    // Batch fetch 1: Classes
    const classIds = Array.from(new Set(scheduledClasses.map(s => s.cid.toString())));
    const classes = await Class.find({ _id: { $in: classIds } });
    const classMap = new Map(classes.map(c => [(c._id as Types.ObjectId).toString(), c]));

    // Batch fetch 2: Booked Members
    const allMemberUids = Array.from(
      new Set(scheduledClasses.flatMap(s => s.bookedMembers.map(m => m.uid.toString())))
    );
    const members = await Member.find({ uid: { $in: allMemberUids } }).populate<{ uid: any }>("uid");
    const memberMap = new Map(
      members.filter(m => m && m.uid).map(m => [m.uid._id.toString(), m])
    );

    // Batch fetch 3: Referenced Packages
    const allPkgIds = Array.from(
      new Set(members.flatMap(m => m.packages.map(p => p.pkgId.toString())))
    );
    const packagesInfo = await Package.find({ _id: { $in: allPkgIds } });
    const packageMap = new Map(packagesInfo.map(p => [p._id.toString(), p]));

    // Batch fetch 4: Non-User Bookings (Walk-Ins)
    const scheduledClassIds = scheduledClasses.map(sc => sc._id as Types.ObjectId);
    const nonUserBookings = scheduledClassIds.length > 0
      ? await NonUserBooking.find({
          scid: { $in: scheduledClassIds },
          status: { $ne: "CANCELLED" },
        })
      : [];
    const nonUserBookingsByScid = new Map<string, any[]>();
    for (const entry of nonUserBookings) {
      const scidKey = entry.scid.toString();
      if (!nonUserBookingsByScid.has(scidKey)) {
        nonUserBookingsByScid.set(scidKey, []);
      }
      nonUserBookingsByScid.get(scidKey)!.push(entry);
    }

    const sessionsMap = new Map<string, any[]>();

    for (const scheduledClass of scheduledClasses) {
      const cls = classMap.get(scheduledClass.cid.toString());
      if (!cls) continue;

      const scidStr = (scheduledClass._id as Types.ObjectId).toString();
      const classNonUserBookings = nonUserBookingsByScid.get(scidStr) ?? [];

      const clients = [];
      for (const entry of scheduledClass.bookedMembers) {
        const member = memberMap.get(entry.uid.toString());
        if (!member || !member.uid) continue;

        const activePackage = member.packages.find(p => {
          if (!p.pkgId || p.status !== "ACTIVE") return false;
          const pkgDoc = packageMap.get(p.pkgId.toString());
          if (!pkgDoc) return false;
          return !pkgDoc.coachId || assignedIds.has(pkgDoc.coachId.toString());
        });

        clients.push({
          memberId: entry.uid.toString(),
          name: member.uid.name ?? "",
          phoneNumber: member.uid.phoneNumber ?? "",
          bookingMethod: entry.method,
          activePackage: activePackage ? {
            pkgId: activePackage.pkgId.toString(),
            pkgStartDate: activePackage.pkgStartDate ? (activePackage.pkgStartDate instanceof Date ? activePackage.pkgStartDate.toISOString() : new Date(activePackage.pkgStartDate).toISOString()) : new Date().toISOString(),
            remainingClasses: activePackage.remainingClasses,
          } : null
        });
      }

      for (const walkIn of classNonUserBookings) {
        clients.push({
          memberId: "",
          name: walkIn.name ?? "Walk-In Guest",
          phoneNumber: walkIn.phoneNumber ?? "",
          bookingMethod: walkIn.status === "FOC" ? "FOC" : "Walk In",
          activePackage: null,
        });
      }

      const coachesList = Array.isArray(scheduledClass.coachId)
        ? scheduledClass.coachId
        : scheduledClass.coachId
        ? [scheduledClass.coachId]
        : [];
      const coaches = coachesList
        .map((c: any) => {
          if (!c) return null;
          const id = (c._id || c).toString();
          const name = c.coachName || c.name || "Coach";
          return { id, name };
        })
        .filter(Boolean);
      const allCoachNames = coaches.map((c: any) => c.name).join(", ");
      const matchingCoach = coaches.find((c: any) => assignedIds.has(c.id));
      const sessionCoachName = matchingCoach ? matchingCoach.name : (allCoachNames || coaches[0]?.name || viewerCoachName || "Coach");

      const totalBookedCount = scheduledClass.bookedMembers.length + classNonUserBookings.length;
      const totalCapacity = scheduledClass.availableSlots + totalBookedCount;

      const dateStr = formatInTimeZone(scheduledClass.startTime, "Africa/Cairo", "yyyy-MM-dd");
      const sessionDto = {
        scheduledClassId: scidStr,
        classTitle: cls.title,
        category: cls.category,
        startTime: formatInTimeZone(scheduledClass.startTime, "Africa/Cairo", "HH:mm"),
        endTime: formatInTimeZone(scheduledClass.endTime, "Africa/Cairo", "HH:mm"),
        capacity: totalCapacity,
        bookedCount: totalBookedCount,
        location: this.locationLabel(scheduledClass.locationId),
        coaches,
        coachName: sessionCoachName,
        coachNames: allCoachNames || sessionCoachName,
        allCoachNames,
        shadowCoach: scheduledClass.shadowCoachId
          ? (() => {
              const scObj = scheduledClass.shadowCoachId as any;
              const cat = isValidShadowCategory(scObj.shadowCategory)
                ? scObj.shadowCategory
                : DEFAULT_SHADOW_CATEGORY;
              const phase = scObj.currentPhase || 1;
              return {
                id: (scObj._id || scObj).toString(),
                name: scObj.coachName || scheduledClass.shadowCoachName || "",
                currentPhase: phase,
                phaseLabel: ShadowCoachService.getPhaseLabel(phase),
                shadowCategory: cat,
                shadowCategoryLabel: getShadowCategoryLabel(cat),
                trackingMode: getTrackingModeForCategory(cat),
              };
            })()
          : scheduledClass.shadowCoachName
          ? {
              id: "",
              name: scheduledClass.shadowCoachName,
              currentPhase: 1,
              phaseLabel: ShadowCoachService.getPhaseLabel(1),
              shadowCategory: DEFAULT_SHADOW_CATEGORY,
              shadowCategoryLabel: getShadowCategoryLabel(DEFAULT_SHADOW_CATEGORY),
              trackingMode: getTrackingModeForCategory(DEFAULT_SHADOW_CATEGORY),
            }
          : null,
        clients
      };

      if (!sessionsMap.has(dateStr)) {
        sessionsMap.set(dateStr, []);
      }
      sessionsMap.get(dateStr)!.push(sessionDto);
    }

    const days = [];
    for (let i = 0; i <= 6; i++) {
      const currentDate = addDays(weekStart, i);
      const dateStr = format(currentDate, "yyyy-MM-dd");
      days.push({
        date: dateStr,
        dayName: format(currentDate, "EEEE"),
        sessions: sessionsMap.get(dateStr) ?? []
      });
    }

    return {
      weekStart: weekStart.toISOString(),
      weekEnd: weekEnd.toISOString(),
      days
    };
  }

  /**
   * GET /api/coach/scans?date=YYYY-MM-DD
   * Returns all of the coach's scheduled classes for the given calendar day,
   * each with its full scan list (member name, phone, time, method, status, including Walk-Ins).
   * Supports multi-coach sessions: all assigned coaches see the same session.
   */
  /**
   * Returns extra class categories that this coach is authorized to view in the scans monitor.
   *
   * Priority:
   * 1. scansCategories array in Coach document or User document if explicitly configured in DB.
   * 2. Default code mapping for managing coaches:
   *    - Hana Abaza: ["FUNCTIONAL_TRAINING"]
   *    - Hana Rashwan: ["STUDIO"]
   */
  static async getCoachExtraScansCategories(
    coachDocId: Types.ObjectId,
    coachUserId?: Types.ObjectId
  ): Promise<string[]> {
    const coachDoc = await Coach.findById(coachDocId);
    let userDoc: any = null;
    const resolvedUserId = coachUserId || coachDoc?.userId;
    if (resolvedUserId) {
      userDoc = await User.findById(resolvedUserId);
    }

    if (Array.isArray(coachDoc?.scansCategories) && coachDoc.scansCategories.length > 0) {
      return coachDoc.scansCategories;
    }
    if (Array.isArray(userDoc?.scansCategories) && userDoc.scansCategories.length > 0) {
      return userDoc.scansCategories;
    }

    const names = [
      coachDoc?.coachName,
      userDoc?.name,
    ].filter(Boolean).map((n) => n!.toLowerCase().trim().replace(/\s+/g, " "));

    const emails = [
      userDoc?.email,
      userDoc?.tmsEmail,
    ].filter(Boolean).map((e) => e!.toLowerCase().trim());

    const phones = [
      coachDoc?.phoneNumber,
      userDoc?.phoneNumber,
    ].filter(Boolean).map((p) => p!.replace(/\D/g, ""));

    const idStrings = new Set<string>();
    if (coachDocId) idStrings.add(coachDocId.toString());
    if (resolvedUserId) idStrings.add(resolvedUserId.toString());
    if (coachDoc?.userId) idStrings.add(coachDoc.userId.toString());

    const isHanaAbaza =
      names.some((n) => n === "hana abaza" || n.includes("abaza")) ||
      emails.some((e) => e === "hhanaabaza@gmail.com") ||
      phones.some((p) => p.endsWith("1222161664")) ||
      idStrings.has("6a2e4ab4df68bd7a2cf2163a") ||
      idStrings.has("69e6764f28c5113f3b4e6f51") ||
      idStrings.has("6aa83752f491eb785ab39653");

    if (isHanaAbaza) {
      return ["FUNCTIONAL_TRAINING"];
    }

    const isHanaRashwan =
      names.some((n) => n === "hana rashwan" || n.includes("rashwan")) ||
      emails.some((e) => e === "hanarashwan@aucegypt.edu") ||
      phones.some((p) => p.endsWith("1001061010")) ||
      idStrings.has("69e88f6554d83d6549339c53") ||
      idStrings.has("69e6765128c5113f3b4e6f69");

    if (isHanaRashwan) {
      return ["STUDIO"];
    }

    return [];
  }

  static async getScans(
    coachDocId: Types.ObjectId,
    date: Date,
    coachUserId?: Types.ObjectId
  ): Promise<any[]> {
    // Resolve all coach lookup IDs (handles multi-coach and composite coach docs)
    const { objectIds, stringIds } = await this.getCoachLookupIds(coachDocId);
    const assignedIds = new Set([
      ...objectIds.map((id) => id.toString()),
      ...stringIds,
    ]);
    const viewerCoachDoc = await Coach.findById(coachDocId);
    const viewerCoachName = viewerCoachDoc?.coachName?.trim();

    // Use Cairo calendar-day boundaries to avoid UTC midnight misalignment
    const dayStart = startOfDateCairo(date);
    const dayEnd   = endOfDateCairo(date);

    // Resolve extra categories for managing coaches (e.g. Hana Abaza -> FUNCTIONAL_TRAINING, Hana Rashwan -> STUDIO)
    const extraCategories = await this.getCoachExtraScansCategories(coachDocId, coachUserId);
    let extraClassIds: Types.ObjectId[] = [];
    if (extraCategories.length > 0) {
      const categoryFilters = extraCategories.map((cat) => {
        if (/^functional/i.test(cat)) {
          return /^(FUNCTIONAL_TRAINING|FUNCTIONAL TRAINING)$/i;
        }
        if (/^studio/i.test(cat)) {
          return /^STUDIO$/i;
        }
        return new RegExp(`^${escapeRegex(cat)}$`, "i");
      });
      const matchingClasses = await Class.find({ category: { $in: categoryFilters } }).select("_id");
      extraClassIds = matchingClasses.map((c) => c._id as Types.ObjectId);
    }

    const orClauses: any[] = [
      { coachId: { $in: objectIds } },
      { coachId: { $in: stringIds } },
    ];
    if (extraClassIds.length > 0) {
      orClauses.push({ cid: { $in: extraClassIds } });
    }

    const scheduledClasses = await ScheduledClass.find({
      $or: orClauses,
      startTime: { $gte: dayStart, $lt: dayEnd },
    })
      .populate<{ "scans.uid": any }>("scans.uid")
      .populate("locationId")
      .populate("coachId", "coachName")
      .populate("shadowCoachId", "coachName phoneNumber currentPhase shadowCategory")
      .sort({ startTime: 1 });

    const classIds = Array.from(new Set(scheduledClasses.map(sc => sc.cid.toString())));
    const classes = await Class.find({ _id: { $in: classIds } });
    const classMap = new Map(classes.map(c => [(c._id as Types.ObjectId).toString(), c]));

    // Fetch NonUserBookings (Walk-Ins) for all scheduled classes on this day
    const scheduledClassIds = scheduledClasses.map(sc => sc._id as Types.ObjectId);
    const nonUserBookings = scheduledClassIds.length > 0
      ? await NonUserBooking.find({
          scid: { $in: scheduledClassIds },
          status: { $ne: "CANCELLED" },
        })
      : [];
    const nonUserBookingsByScid = new Map<string, any[]>();
    for (const entry of nonUserBookings) {
      const scidKey = entry.scid.toString();
      if (!nonUserBookingsByScid.has(scidKey)) {
        nonUserBookingsByScid.set(scidKey, []);
      }
      nonUserBookingsByScid.get(scidKey)!.push(entry);
    }

    const result = [];

    for (const sc of scheduledClasses) {
      const cls = classMap.get(sc.cid.toString());
      if (!cls) continue;

      const scidStr = (sc._id as Types.ObjectId).toString();
      const classNonUserBookings = nonUserBookingsByScid.get(scidStr) ?? [];

      // Build scan entries — uid is populated as a User document
      const memberScans = sc.scans.map((scan: any) => {
        const user = scan.uid as any; // populated User
        return {
          memberId: user?._id?.toString() ?? "",
          member: user?.name ?? "Unknown",
          phone:  user?.phoneNumber ?? "",
          time:   scan.scanTime.toISOString(),
          method: scan.method === "Waitlist Confirmed" ? "Walk In" : (scan.method ?? ""),
          status:
            scan.status === "WILL_PAY" ||
            scan.status === "FOC" ||
            scan.status === "SUCCESS"
              ? scan.status
              : scan.status
              ? "SUCCESS"
              : "FAILED",
        };
      });

      // Merge walk-in / non-user scans (ATTENDED -> WILL_PAY, PAID -> SUCCESS, FOC -> FOC) matching Admin parseSchedule
      const walkInScans: any[] = [];
      for (const entry of classNonUserBookings) {
        if (entry.status === "ATTENDED" || entry.status === "PAID" || entry.status === "FOC") {
          const scanTime = entry.attendanceTime
            ? new Date(entry.attendanceTime)
            : entry.bookingTime
            ? new Date(entry.bookingTime)
            : new Date();
          walkInScans.push({
            memberId: "",
            member: entry.name || "Walk-In Guest",
            phone: entry.phoneNumber || "",
            time: scanTime.toISOString(),
            method: entry.status === "FOC" ? "FOC" : "Walk In",
            status: entry.status === "FOC" ? "FOC" : entry.status === "PAID" ? "SUCCESS" : "WILL_PAY",
            bookingId: (entry._id as Types.ObjectId).toString(),
          });
        }
      }

      const scans = [...memberScans, ...walkInScans];

      // Derive coaches list from populated coachId
      const coachesList = Array.isArray(sc.coachId)
        ? sc.coachId
        : sc.coachId
        ? [sc.coachId]
        : [];
      const coaches = coachesList
        .map((c: any) => {
          if (!c) return null;
          const id = (c._id || c).toString();
          const name = c.coachName || c.name || "Coach";
          return { id, name };
        })
        .filter(Boolean) as { id: string; name: string }[];
      const allCoachNames = coaches.map((c) => c.name).join(", ");
      const matchingCoach = coaches.find((c) => assignedIds.has(c.id));
      const sessionCoachName = matchingCoach ? matchingCoach.name : (allCoachNames || coaches[0]?.name || viewerCoachName || "Coach");

      const totalBookedCount = sc.bookedMembers.length + classNonUserBookings.length;
      const totalCapacity = sc.availableSlots + totalBookedCount;

      result.push({
        scheduledClassId: scidStr,
        classTitle:  cls.title,
        category:    cls.category,
        startTime:   formatInTimeZone(sc.startTime, "Africa/Cairo", "HH:mm"),
        endTime:     formatInTimeZone(sc.endTime,   "Africa/Cairo", "HH:mm"),
        startTimeIso: sc.startTime.toISOString(),
        endTimeIso:   sc.endTime.toISOString(),
        capacity:    totalCapacity,
        bookedCount: totalBookedCount,
        location:    this.locationLabel(sc.locationId),
        coaches,
        coachName:   sessionCoachName,
        coachNames:  allCoachNames || sessionCoachName,
        allCoachNames,
        shadowCoach: sc.shadowCoachId
          ? (() => {
              const scObj = sc.shadowCoachId as any;
              const cat = isValidShadowCategory(scObj.shadowCategory)
                ? scObj.shadowCategory
                : DEFAULT_SHADOW_CATEGORY;
              const phase = scObj.currentPhase || 1;
              return {
                id: (scObj._id || scObj).toString(),
                name: scObj.coachName || sc.shadowCoachName || "",
                currentPhase: phase,
                phaseLabel: ShadowCoachService.getPhaseLabel(phase),
                shadowCategory: cat,
                shadowCategoryLabel: getShadowCategoryLabel(cat),
                trackingMode: getTrackingModeForCategory(cat),
              };
            })()
          : sc.shadowCoachName
          ? {
              id: "",
              name: sc.shadowCoachName,
              currentPhase: 1,
              phaseLabel: ShadowCoachService.getPhaseLabel(1),
              shadowCategory: DEFAULT_SHADOW_CATEGORY,
              shadowCategoryLabel: getShadowCategoryLabel(DEFAULT_SHADOW_CATEGORY),
              trackingMode: getTrackingModeForCategory(DEFAULT_SHADOW_CATEGORY),
            }
          : null,
        scans,
        attendanceConfirmation: sc.attendanceConfirmation?.confirmed
          ? {
              confirmed: sc.attendanceConfirmation.confirmed,
              confirmedCount: sc.attendanceConfirmation.confirmedCount,
              hasMissingPlace: sc.attendanceConfirmation.hasMissingPlace,
              confirmedAt: sc.attendanceConfirmation.confirmedAt
                ? sc.attendanceConfirmation.confirmedAt.toISOString()
                : undefined,
              confirmedBy: sc.attendanceConfirmation.confirmedBy
                ? sc.attendanceConfirmation.confirmedBy.toString()
                : undefined,
              notes: sc.attendanceConfirmation.notes ?? "",
            }
          : null,
      });
    }

    return result;
  }

  /**
   * POST /api/coach/scans/:scid/confirm-attendance
   * Confirms attendance headcount for a scheduled class halfway through the session.
   */
  static async confirmAttendance(
    coachDocId: Types.ObjectId,
    scid: string,
    data: { confirmedCount: number; hasMissingPlace?: boolean; notes?: string },
    io?: any,
    confirmedByUserId?: Types.ObjectId
  ): Promise<any> {
    if (!scid || !Types.ObjectId.isValid(scid)) {
      throw new NotFoundError("CLASS_NOT_FOUND", "Scheduled class not found", { scid });
    }

    const scheduledClass = await ScheduledClass.findById(scid);
    if (!scheduledClass) {
      throw new NotFoundError("CLASS_NOT_FOUND", "Scheduled class not found", { scid });
    }

    const { objectIds, stringIds } = await this.getCoachLookupIds(coachDocId);
    const assignedIds = new Set([
      ...objectIds.map((id) => id.toString()),
      ...stringIds,
    ]);
    const isAssigned = (scheduledClass.coachId || []).some(
      (id) => assignedIds.has(id.toString())
    );

    // Check if coach is a managing coach with extra category access for this class
    const extraCategories = await this.getCoachExtraScansCategories(coachDocId, confirmedByUserId);
    let hasCategoryAccess = false;
    if (extraCategories.length > 0 && scheduledClass.cid) {
      const cls = await Class.findById(scheduledClass.cid);
      if (cls && cls.category) {
        hasCategoryAccess = extraCategories.some((cat) => {
          if (/^functional/i.test(cat)) return /^(FUNCTIONAL_TRAINING|FUNCTIONAL TRAINING)$/i.test(cls.category);
          if (/^studio/i.test(cat)) return /^STUDIO$/i.test(cls.category);
          return cat.toLowerCase() === cls.category.toLowerCase();
        });
      }
    }

    if (!isAssigned && !hasCategoryAccess) {
      throw new ForbiddenError(
        "COACH_NOT_ASSIGNED",
        "You are not assigned to this scheduled class"
      );
    }

    // Halfway check
    const startMs = scheduledClass.startTime.getTime();
    const endMs = scheduledClass.endTime.getTime();
    const halfwayMs = startMs + (endMs - startMs) / 2;

    if (Date.now() < halfwayMs) {
      throw new BadRequestError(
        "SESSION_NOT_HALFWAY",
        "Attendance can only be confirmed once the session reaches its halfway point"
      );
    }

    const count = Math.max(0, Math.floor(Number(data.confirmedCount) || 0));
    // Compare against actual scanned-in attendees (member SUCCESS scans + attended/paid Walk-Ins)
    const memberSuccessScanCount = scheduledClass.scans.filter((s: any) => s.status === true).length;
    const walkInAttendedCount = await NonUserBooking.countDocuments({
      scid: scheduledClass._id,
      status: { $in: ["ATTENDED", "PAID", "FOC"] },
    });
    const successScanCount = memberSuccessScanCount + walkInAttendedCount;
    const hasMissingPlace =
      typeof data.hasMissingPlace === "boolean"
        ? data.hasMissingPlace
        : count !== successScanCount;

    scheduledClass.attendanceConfirmation = {
      confirmed: true,
      confirmedCount: count,
      hasMissingPlace,
      confirmedAt: new Date(),
      confirmedBy: confirmedByUserId,
      notes: data.notes?.trim() ?? "",
    };

    await scheduledClass.save();

    if (io) {
      io.emit("ATTENDANCE-CONFIRMED", {
        scheduledClassId: scid,
        attendanceConfirmation: scheduledClass.attendanceConfirmation,
      });
      io.emit("SUCCESS-SCAN");
    }

    return scheduledClass;
  }

  /**
   * GET /api/coach/pt-attendance?date=YYYY-MM-DD
   * Returns the PT check-in entries for the given date that belong to the
   * authenticated coach (identified by their PT package names, coachId, or drop-in assignment).
   */
  static async getPtAttendance(coachDocId: Types.ObjectId, date: Date): Promise<any[]> {
    // 1. Collect all PT package names & coach IDs assigned to this coach (including aliases/secondary Coach docs)
    const {
      query: ptPkgQuery,
      assignedIdSet,
      nameVariants,
    } = await this.buildCoachPtPackageQuery(coachDocId);

    const ptPackages = await Package.find(ptPkgQuery);
    const coachPkgNames = new Set(ptPackages.map((p) => p.name));
    const ptPkgById = new Map(ptPackages.map((p) => [p._id.toString(), p]));
    const ptPkgByNameLower = new Map(
      ptPackages.map((p) => [(p.name || "").trim().toLowerCase(), p])
    );
    const nameVariantsLower = nameVariants
      .map((v) => v.toLowerCase().trim())
      .filter((v) => v.length >= 3);

    // Collect member UIDs and packages for members who have/had PT packages with this coach
    const ptPkgIds = ptPackages.map((p) => p._id);
    const coachPtMemberUids = new Set<string>();
    const memberPackagesByUid = new Map<string, IMemberPackageData[]>();
    if (ptPkgIds.length > 0) {
      const ptQuery: any = Member.find({ "packages.pkgId": { $in: ptPkgIds } });
      const ptMembers =
        (typeof ptQuery?.select === "function"
          ? await ptQuery.select("uid packages").lean()
          : typeof ptQuery?.lean === "function"
          ? await ptQuery.lean()
          : await ptQuery) ?? [];
      for (const m of ptMembers) {
        if (m.uid) {
          const uidStr = m.uid.toString();
          coachPtMemberUids.add(uidStr);
          if (Array.isArray((m as any).packages)) {
            memberPackagesByUid.set(uidStr, (m as any).packages);
          }
        }
      }
    }

    // 2. Find all DailyAttendance documents for the requested date (matching SchedulerService.getDayAttendance)
    const utcDayStart = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0));
    const utcDayEnd = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 23, 59, 59, 999));

    const attendanceDocs = await DailyAttendance.find({
      $or: [
        { date: utcDayStart },
        { date: { $gte: utcDayStart, $lte: utcDayEnd } },
      ],
    }).populate<{
      "ptAttendance.uid": any;
    }>("ptAttendance.uid");

    if (!attendanceDocs || attendanceDocs.length === 0) return [];

    // 3. Filter ptAttendance entries across all matching documents
    const result: any[] = [];
    for (const attendance of attendanceDocs) {
      for (const entry of attendance.ptAttendance) {
        const entryMethodLower = (entry.method || "").toLowerCase();
        const entryCoachIdStr = (entry as any).coachId?.toString();
        const user = entry.uid as any; // populated User
        const memberIdStr = user?._id?.toString() ?? "";

        const isAssignedToCoach =
          (Boolean(entryCoachIdStr) && assignedIdSet.has(entryCoachIdStr)) ||
          coachPkgNames.has(entry.method) ||
          nameVariantsLower.some(
            (v) =>
              entryMethodLower.includes(`with ${v}`) ||
              entryMethodLower.includes(v)
          ) ||
          (entry.status === "FAILED" &&
            entry.method === "No Active Package" &&
            Boolean(memberIdStr) &&
            coachPtMemberUids.has(memberIdStr));

        if (!isAssignedToCoach) continue;

        let remainingClasses: number | undefined;
        let totalClasses: number | null | undefined;

        const memberPackages = memberIdStr ? memberPackagesByUid.get(memberIdStr) : undefined;
        if (memberPackages && memberPackages.length > 0) {
          const methodTrimLower = entryMethodLower.trim();
          const byName =
            methodTrimLower && methodTrimLower !== "no active package"
              ? memberPackages.filter((p) => {
                  const pkgName = (
                    ptPkgById.get(p.pkgId?.toString())?.name ||
                    p.name ||
                    ""
                  )
                    .trim()
                    .toLowerCase();
                  return pkgName === methodTrimLower;
                })
              : [];

          const coachPtCandidates =
            byName.length > 0
              ? byName
              : memberPackages.filter((p) => p.pkgId && ptPkgById.has(p.pkgId.toString()));

          const matchedMemberPkg =
            coachPtCandidates.find((p) => p.status === "ACTIVE") ||
            [...coachPtCandidates].sort(
              (a, b) =>
                new Date(b.pkgStartDate ?? 0).getTime() - new Date(a.pkgStartDate ?? 0).getTime()
            )[0];

          if (matchedMemberPkg) {
            remainingClasses = matchedMemberPkg.remainingClasses;
            const catalogPkg =
              (matchedMemberPkg.pkgId ? ptPkgById.get(matchedMemberPkg.pkgId.toString()) : undefined) ||
              ptPkgByNameLower.get(methodTrimLower);
            totalClasses =
              catalogPkg?.numberOfSessions &&
              catalogPkg.numberOfSessions > 0 &&
              catalogPkg.numberOfSessions < 1000
                ? catalogPkg.numberOfSessions
                : null;
          }
        }

        result.push({
          memberId: memberIdStr,
          member: user?.name ?? (entry as any).guestName ?? "Unknown Member",
          phone:  user?.phoneNumber ?? (entry as any).guestPhone ?? "No Phone",
          time:   entry.time instanceof Date ? entry.time.toISOString() : new Date(entry.time).toISOString(),
          method: entry.method,
          status: entry.status, // "SUCCESS" | "FAILED"
          statusDetail:
            entry.status === "FAILED" && entry.method === "No Active Package"
              ? "No active package found"
              : undefined,
          ...(remainingClasses !== undefined ? { remainingClasses, totalClasses } : {}),
        });
      }
    }

    return result;
  }

  static async getMe(
    coachUserId: Types.ObjectId,
    coachDocId: Types.ObjectId,
  ): Promise<CoachMeDto> {
    const user = await User.findById(coachUserId).select(
      "name email phoneNumber locationId role canViewPtReports",
    );
    if (!user) {
      throw new NotFoundError("USER_NOT_FOUND", "Coach user not found");
    }

    let branchName: string | null = null;
    let branchLocation: string | null = null;
    if (user.locationId) {
      const location = await Location.findById(user.locationId);
      if (location) {
        branchName = location.branchName;
        branchLocation = location.location;
      }
    }

    const { query: ptPkgQuery, objectIds, stringIds } =
      await this.buildCoachPtPackageQuery(coachDocId, coachUserId);

    const extraCategories = await this.getCoachExtraScansCategories(coachDocId, coachUserId);

    const [ptCount, classCount] = await Promise.all([
      Package.countDocuments(ptPkgQuery),
      ScheduledClass.countDocuments({
        $or: [
          { coachId: { $in: objectIds } },
          { coachId: { $in: stringIds } },
          { shadowCoachId: { $in: objectIds } },
          { shadowCoachId: { $in: stringIds } },
        ],
      }),
    ]);

    const coachDoc = coachDocId ? await Coach.findById(coachDocId) : null;
    let canViewPtReports = false;
    if (user.role === "managing_coach") {
      canViewPtReports = Boolean(user.canViewPtReports);
      if (!canViewPtReports && coachDoc?.canViewPtReports) {
        canViewPtReports = true;
      }
    }

    const isShadowCoach = user.role === "shadow_coach" || Boolean(coachDoc?.isShadowCoach);
    const currentPhase = coachDoc?.currentPhase ?? 1;
    const shadowCategory = isShadowCoach
      ? isValidShadowCategory(coachDoc?.shadowCategory)
        ? coachDoc!.shadowCategory!
        : DEFAULT_SHADOW_CATEGORY
      : undefined;

    return {
      name: user.name ?? "",
      email: user.email ?? "",
      phoneNumber: user.phoneNumber ?? "",
      role: user.role,
      branchName,
      branchLocation,
      hasPtSessions: ptCount > 0,
      hasScheduledClasses: classCount > 0 || extraCategories.length > 0 || isShadowCoach,
      scansCategories: extraCategories,
      canViewPtReports,
      isShadowCoach,
      shadowCategory,
      shadowCategoryLabel: shadowCategory ? getShadowCategoryLabel(shadowCategory) : undefined,
      trackingMode: shadowCategory ? getTrackingModeForCategory(shadowCategory) : undefined,
      currentPhase,
    };
  }

  static async getToday(
    coachDocId: Types.ObjectId,
    coachUserId: Types.ObjectId,
  ): Promise<TodaySummaryDto> {
    const todayKey = cairoDateKey(new Date());
    const cairoNow = toZonedTime(new Date(), CAIRO_TZ);
    const monday = startOfWeek(cairoNow, { weekStartsOn: 1 });
    const weekStart = new Date(`${format(monday, "yyyy-MM-dd")}T00:00:00.000Z`);
    const todayUtc = new Date(`${todayKey}T00:00:00.000Z`);

    const [schedule, scans, ptScans, openTicketCount, unreadNotifications, ptAlerts] =
      await Promise.all([
        this.getSchedule(coachDocId, weekStart),
        this.getScans(coachDocId, todayUtc, coachUserId),
        this.getPtAttendance(coachDocId, todayUtc),
        Ticket.countDocuments({
          createdBy: coachUserId,
          status: { $in: ["pending", "in_progress"] },
        }),
        CoachNotification.countDocuments({ coachId: coachDocId, read: false }),
        this.getPtAlerts(coachDocId),
      ]);

    const toSummary = (
      session: {
        scheduledClassId: string;
        classTitle: string;
        category: string;
        startTime: string;
        endTime: string;
        capacity: number;
        bookedCount: number;
        coachName?: string;
        coachNames?: string;
        allCoachNames?: string;
        coaches?: { id: string; name: string }[];
        shadowCoach?: any;
      },
      date: string,
    ): TodaySessionSummaryDto => ({
      scheduledClassId: session.scheduledClassId,
      classTitle: session.classTitle,
      category: session.category,
      date,
      startTime: session.startTime,
      endTime: session.endTime,
      capacity: session.capacity,
      bookedCount: session.bookedCount,
      coachName: session.coachName,
      coachNames: session.coachNames,
      allCoachNames: session.allCoachNames,
      coaches: session.coaches,
      shadowCoach: session.shadowCoach,
    });

    const todaySessions = (schedule.days.find((d) => d.date === todayKey)?.sessions ?? []).map(
      (s) => toSummary(s, todayKey),
    );

    let nextSession: TodaySessionSummaryDto | null = null;
    const now = new Date();
    for (const day of schedule.days) {
      for (const session of day.sessions) {
        const start = fromZonedTime(`${day.date} ${session.startTime}:00`, CAIRO_TZ);
        if (start > now) {
          nextSession = toSummary(session, day.date);
          break;
        }
      }
      if (nextSession) break;
    }

    const allScans = [
      ...scans.flatMap((cls: { scans: { status: string }[] }) => cls.scans),
      ...ptScans,
    ];

    return {
      nextSession,
      todaySessions,
      scans: {
        successCount: allScans.filter((s) => s.status === "SUCCESS").length,
        failedCount: allScans.filter((s) => s.status === "FAILED").length,
        willPayCount: allScans.filter((s) => s.status === "WILL_PAY").length,
      },
      tickets: { openCount: openTicketCount },
      ptAlerts,
      unreadNotifications,
    };
  }

  private static async getPtAlerts(
    coachDocId: Types.ObjectId,
  ): Promise<TodayPtAlertDto[]> {
    const { query: ptPkgQuery } = await this.buildCoachPtPackageQuery(coachDocId);
    const ptPackages = await Package.find({
      ...ptPkgQuery,
      category: "PERSONAL_TRAINING",
    });
    if (ptPackages.length === 0) return [];

    const pkgMap = new Map(ptPackages.map((p) => [p._id.toString(), p]));
    const members = await Member.find({
      "packages.pkgId": { $in: ptPackages.map((p) => p._id) },
    }).populate<{ uid: any }>({
      path: "uid",
      select: "name",
    });

    const now = new Date();
    const alerts: TodayPtAlertDto[] = [];

    for (const member of members) {
      if (!member.uid) continue;
      for (const pkg of member.packages) {
        const catalog = pkgMap.get(pkg.pkgId.toString());
        if (!catalog || pkg.status !== "ACTIVE") continue;
        if (isPackageExpired(pkg.pkgEndDate, now)) continue;
        const daysUntilExpiry = cairoDaysUntil(pkg.pkgEndDate, now);
        if (pkg.remainingClasses > 2 && daysUntilExpiry > 14) continue;
        const totalClasses =
          catalog.numberOfSessions && catalog.numberOfSessions > 0 && catalog.numberOfSessions < 1000
            ? catalog.numberOfSessions
            : null;
        alerts.push({
          memberId: member.uid._id.toString(),
          name: member.uid.name ?? "",
          remainingClasses: pkg.remainingClasses,
          ...(totalClasses !== null ? { totalClasses } : {}),
          daysUntilExpiry,
          packageName: catalog.name || pkg.name,
        });
      }
    }

    return alerts.slice(0, 10);
  }

  static async getNotifications(
    coachDocId: Types.ObjectId,
  ): Promise<CoachNotificationDto[]> {
    const items = await CoachNotification.find({ coachId: coachDocId })
      .sort({ createdAt: -1 })
      .limit(50);

    return items.map((n: any) => ({
      id: (n._id as Types.ObjectId).toString(),
      type: n.type || (n.classTitle ? "class_assignment" : "package_assignment"),
      title: n.title,
      message: n.message,
      scheduledClassId: n.scheduledClassId ? n.scheduledClassId.toString() : undefined,
      classTitle: n.classTitle,
      startTime: n.startTime ? n.startTime.toISOString() : undefined,
      endTime: n.endTime ? n.endTime.toISOString() : undefined,
      locationName: n.locationName,
      leadCoachName: n.leadCoachName,
      memberId: n.memberId ? n.memberId.toString() : "",
      memberName: n.memberName || "",
      packageName: n.packageName || "",
      classesTotal: n.classesTotal ?? 0,
      createdAt: n.createdAt.toISOString(),
      read: n.read,
    }));
  }

  static async markAllNotificationsRead(coachDocId: Types.ObjectId): Promise<void> {
    await CoachNotification.updateMany(
      { coachId: coachDocId, read: false },
      { $set: { read: true } },
    );
  }

  static async getDeductionHistory(
    coachDocId: Types.ObjectId,
    memberId: string,
  ): Promise<DeductionHistoryItemDto[]> {
    if (!memberId || !Types.ObjectId.isValid(memberId)) {
      throw new BadRequestError("INVALID_ID", "Invalid member ID format");
    }

    const memberObjectId = new Types.ObjectId(memberId);
    const member = await Member.findOne({ uid: memberObjectId });
    if (!member) {
      throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found");
    }

    const memberPackages = await this.getMemberPackages(coachDocId, memberId);
    const totalByPkgId = new Map<string, number>();
    const nameByPkgId = new Map<string, string>();
    const allowedPkgIdSet = new Set<string>();

    for (const mp of memberPackages) {
      if (mp.pkgId) {
        allowedPkgIdSet.add(mp.pkgId);
        if (mp.totalClasses) {
          totalByPkgId.set(mp.pkgId, mp.totalClasses);
        }
        if (mp.name) {
          nameByPkgId.set(mp.pkgId, mp.name);
        }
      }
    }

    const logs = await DeductionLog.find({
      coachId: coachDocId,
      memberId: memberObjectId,
    }).sort({ sessionDate: -1, createdAt: -1 });

    const results: DeductionHistoryItemDto[] = [];
    const seenKeys = new Set<string>();

    // 1. Add DeductionLog entries (coach manual deductions)
    for (const log of logs) {
      const pkgIdStr = log.pkgId?.toString();
      const totalClasses = pkgIdStr ? (totalByPkgId.get(pkgIdStr) ?? null) : null;
      const sessionDateIso = log.sessionDate.toISOString();
      const dayKey = cairoDateKey(log.sessionDate);
      if (pkgIdStr) {
        seenKeys.add(`${pkgIdStr}:${dayKey}`);
      }
      seenKeys.add(dayKey);

      results.push({
        id: (log._id as Types.ObjectId).toString(),
        reason: log.reason,
        sessionDate: sessionDateIso,
        classesRemainingAfter: log.classesRemainingAfter,
        ...(totalClasses !== null ? { totalClasses } : {}),
        createdAt: log.createdAt.toISOString(),
        pkgId: pkgIdStr,
        packageName: pkgIdStr ? (nameByPkgId.get(pkgIdStr) || "PT Package") : undefined,
        source: "COACH",
      });
    }

    // 2. Add package adjustmentHistory deductions (only coach session deductions and PT attendance on this coach's packages)
    for (const mp of member.packages ?? []) {
      const pkgIdStr = mp.pkgId?.toString();
      if (!pkgIdStr || !allowedPkgIdSet.has(pkgIdStr)) continue;

      const totalClasses = totalByPkgId.get(pkgIdStr) ?? mp.totalClasses ?? null;
      const pkgName = mp.name || nameByPkgId.get(pkgIdStr) || "PT Package";

      const adjustmentHistory: any[] = mp.adjustmentHistory ?? [];
      for (let i = 0; i < adjustmentHistory.length; i++) {
        const adj: any = adjustmentHistory[i];
        if (adj.type !== "DEDUCT") continue;

        const source = adj.source || (adj.attendanceDate ? "ATTENDANCE" : "ADMIN");
        // Only include deductions directly relevant to this coach
        if (source !== "COACH" && source !== "PT_ATTENDANCE") {
          continue;
        }

        const adjDate = adj.attendanceDate
          ? new Date(adj.attendanceDate)
          : adj.date
          ? new Date(adj.date)
          : null;
        if (!adjDate || isNaN(adjDate.getTime())) continue;

        const dayKey = cairoDateKey(adjDate);
        const dedupeKey = `${pkgIdStr}:${dayKey}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);

        // Sanitize reason so historical check-in records never display another coach's package name
        let reason = adj.reason;
        if (
          source === "PT_ATTENDANCE" ||
          !reason ||
          reason.toLowerCase().includes("pt attendance") ||
          !reason.includes(pkgName)
        ) {
          reason = `PT attendance: ${pkgName}`;
        }

        results.push({
          id:
            (adj._id as Types.ObjectId)?.toString?.() ||
            `${pkgIdStr}-adj-${i}-${adjDate.getTime()}`,
          reason,
          sessionDate: adjDate.toISOString(),
          classesRemainingAfter: mp.remainingClasses ?? 0,
          ...(totalClasses !== null ? { totalClasses } : {}),
          createdAt: (adj.date ? new Date(adj.date) : adjDate).toISOString(),
          pkgId: pkgIdStr,
          packageName: pkgName,
          source,
        });
      }
    }

    // 3. Add Member.ptAttendance records for this coach's packages
    for (let i = 0; i < (member.ptAttendance ?? []).length; i++) {
      const pt: any = member.ptAttendance[i];
      if (!pt) continue;
      const pkgIdStr = (pt.pkgId?._id ?? pt.pkgId)?.toString() ?? "";
      if (!pkgIdStr || !allowedPkgIdSet.has(pkgIdStr)) continue;

      const rawTime = pt.attendanceTime
        ? new Date(pt.attendanceTime)
        : pt.date
        ? new Date(pt.date)
        : null;
      if (!rawTime || isNaN(rawTime.getTime())) continue;

      const dayKey = cairoDateKey(rawTime);
      const dedupeKey = `${pkgIdStr}:${dayKey}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      const totalClasses = totalByPkgId.get(pkgIdStr) ?? null;
      const pkgName = nameByPkgId.get(pkgIdStr) || "PT Package";

      results.push({
        id:
          (pt._id as Types.ObjectId)?.toString?.() ||
          `pt-${pkgIdStr}-${rawTime.getTime()}`,
        reason: `PT attendance: ${pkgName}`,
        sessionDate: rawTime.toISOString(),
        classesRemainingAfter: 0,
        ...(totalClasses !== null ? { totalClasses } : {}),
        createdAt: rawTime.toISOString(),
        pkgId: pkgIdStr,
        packageName: pkgName,
        source: "PT_ATTENDANCE",
      });
    }

    // Sort descending by sessionDate
    results.sort(
      (a, b) =>
        new Date(b.sessionDate).getTime() - new Date(a.sessionDate).getTime(),
    );

    return results;
  }

  static async getClientAttendanceHistory(
    coachDocId: Types.ObjectId,
    memberId: string,
  ): Promise<ClientAttendanceItemDto[]> {
    if (!memberId || !Types.ObjectId.isValid(memberId)) {
      throw new BadRequestError("INVALID_ID", "Invalid member ID format");
    }

    const memberObjectId = new Types.ObjectId(memberId);
    const member = await Member.findOne({ uid: memberObjectId });
    if (!member) {
      throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found");
    }

    const {
      query: ptPkgQuery,
      objectIds,
      stringIds,
      assignedIdSet,
      nameVariants,
    } = await this.buildCoachPtPackageQuery(coachDocId);

    const nameVariantsLower = nameVariants
      .map((v) => v.toLowerCase().trim())
      .filter((v) => v.length >= 3);

    const memberPkgIds = Array.from(
      new Set([
        ...(member.packages ?? []).map((p: any) => p?.pkgId?.toString()).filter(Boolean),
        ...(member.ptAttendance ?? [])
          .map((p: any) => (p?.pkgId?._id ?? p?.pkgId)?.toString())
          .filter(Boolean),
      ]),
    )
      .filter((id) => Types.ObjectId.isValid(id))
      .map((id) => new Types.ObjectId(id));

    const pkgOrClauses: any[] = [...(ptPkgQuery.$or ?? [])];
    if (memberPkgIds.length > 0) {
      pkgOrClauses.push({ _id: { $in: memberPkgIds } });
    }

    const allPackages =
      pkgOrClauses.length > 0
        ? ((await Package.find({ $or: pkgOrClauses })) ?? [])
        : [];

    const coachPtPkgIdSet = new Set<string>();
    const coachPkgNames = new Set<string>();
    const packageNameMap = new Map<string, string>();

    for (const pkg of allPackages) {
      if (!pkg || !pkg._id) continue;
      const idStr = pkg._id.toString();
      if (pkg.name) {
        packageNameMap.set(idStr, pkg.name);
      }
      const pkgCoachIdStr = pkg.coachId?.toString();
      const matchesName =
        pkg.category === "PERSONAL_TRAINING" &&
        Boolean(pkg.name) &&
        nameVariants.some(
          (v) =>
            v.length >= 3 &&
            new RegExp(`(^|[^a-z0-9])${escapeRegex(v)}([^a-z0-9]|$)`, "i").test(pkg.name),
        );
      const isCoachPkg = pkgCoachIdStr
        ? assignedIdSet.has(pkgCoachIdStr)
        : matchesName;
      if (isCoachPkg) {
        coachPtPkgIdSet.add(idStr);
        if (pkg.name) {
          coachPkgNames.add(pkg.name);
        }
      }
    }

    const memberPkgNameMap = new Map<string, string>();
    let hasMemberCoachPtPkg = false;
    for (const mp of member.packages ?? []) {
      const idStr = mp?.pkgId?.toString();
      if (!idStr) continue;
      if (mp.name) {
        memberPkgNameMap.set(idStr, mp.name);
      }
      if (coachPtPkgIdSet.has(idStr)) {
        hasMemberCoachPtPkg = true;
      }
    }

    const memberAttendanceScidSet = new Set(
      (member.attendance ?? [])
        .map((a: any) => (a?.scid?._id ?? a?.scid)?.toString())
        .filter(Boolean) as string[],
    );
    const memberAttendanceScids = Array.from(memberAttendanceScidSet)
      .filter((id) => Types.ObjectId.isValid(id))
      .map((id) => new Types.ObjectId(id));

    const scMemberOrClauses: any[] = [
      { "bookedMembers.uid": memberObjectId },
      { "scans.uid": memberObjectId },
    ];
    if (memberAttendanceScids.length > 0) {
      scMemberOrClauses.push({ _id: { $in: memberAttendanceScids } });
    }

    const scQueryResult: any = ScheduledClass.find({
      $and: [
        {
          $or: [
            { coachId: { $in: objectIds } },
            { coachId: { $in: stringIds } },
          ],
        },
        { $or: scMemberOrClauses },
      ],
    });
    const coachScheduledClasses: any[] =
      (scQueryResult && typeof scQueryResult.populate === "function"
        ? await scQueryResult.populate("locationId")
        : await scQueryResult) ?? [];

    const dailyQueryResult: any = DailyAttendance.find({
      "ptAttendance.uid": memberObjectId,
    });
    const dailyDocs: any[] = (await dailyQueryResult) ?? [];

    const deductQueryResult: any = DeductionLog.find({
      coachId: { $in: objectIds },
      memberId: memberObjectId,
    });
    const deductionLogs: any[] =
      (deductQueryResult && typeof deductQueryResult.sort === "function"
        ? await deductQueryResult.sort({ sessionDate: -1 })
        : await deductQueryResult) ?? [];

    const deductLogByPkgAndDay = new Map<string, any>();
    const deductLogByDay = new Map<string, any>();
    for (const log of deductionLogs) {
      if (!log?.sessionDate) continue;
      const d = new Date(log.sessionDate);
      if (isNaN(d.getTime())) continue;
      const dayKey = cairoDateKey(d);
      if (!deductLogByDay.has(dayKey)) {
        deductLogByDay.set(dayKey, log);
      }
      if (log.pkgId) {
        const key = `${log.pkgId.toString()}:${dayKey}`;
        if (!deductLogByPkgAndDay.has(key)) {
          deductLogByPkgAndDay.set(key, log);
        }
      }
    }

    const ptRecordsByKey = new Map<string, ClientAttendanceItemDto>();
    const seenPkgDayKeys = new Set<string>();

    // 1. Member.ptAttendance entries for this coach's PT packages
    for (let i = 0; i < (member.ptAttendance ?? []).length; i++) {
      const pt: any = member.ptAttendance[i];
      if (!pt) continue;
      const pkgIdStr = (pt.pkgId?._id ?? pt.pkgId)?.toString() ?? "";
      if (!pkgIdStr || !coachPtPkgIdSet.has(pkgIdStr)) continue;

      const rawTime = pt.attendanceTime
        ? new Date(pt.attendanceTime)
        : pt.date
        ? new Date(pt.date)
        : null;
      if (!rawTime || isNaN(rawTime.getTime())) continue;

      const dayKey = cairoDateKey(rawTime);
      const pkgName =
        packageNameMap.get(pkgIdStr) ||
        memberPkgNameMap.get(pkgIdStr) ||
        (typeof pt.pkgId === "object" && pt.pkgId?.name ? pt.pkgId.name : "PT Session");

      const matchingLog =
        deductLogByPkgAndDay.get(`${pkgIdStr}:${dayKey}`) ||
        deductLogByDay.get(dayKey);

      const dedupeKey = `${dayKey}:${pkgName.toLowerCase().trim()}`;
      seenPkgDayKeys.add(`${dayKey}:${pkgIdStr}`);

      ptRecordsByKey.set(dedupeKey, {
        id: `pt-member-${pkgIdStr}-${dayKey}-${i}`,
        type: "PT",
        title: pkgName,
        date: rawTime.toISOString(),
        method: matchingLog ? "Coach Deduction" : "PT Check-in",
        ...(matchingLog?.reason ? { notes: matchingLog.reason } : {}),
        pkgId: pkgIdStr,
      });
    }

    // 2. DailyAttendance.ptAttendance entries (QR check-ins, coach deductions, and PT drop-ins)
    for (const doc of dailyDocs) {
      for (let i = 0; i < (doc?.ptAttendance ?? []).length; i++) {
        const entry: any = doc.ptAttendance[i];
        if (!entry) continue;
        const entryUidStr = (entry.uid?._id ?? entry.uid)?.toString() ?? "";
        if (entryUidStr !== memberId) continue;
        if (entry.status !== "SUCCESS" && entry.status !== "WILL_PAY" && entry.status !== "FOC") continue;

        const entryMethod = entry.method || "PT Session";
        const entryMethodLower = entryMethod.toLowerCase().trim();
        const entryCoachIdStr = entry.coachId?.toString();

        const isAssignedToCoach =
          (Boolean(entryCoachIdStr) && assignedIdSet.has(entryCoachIdStr)) ||
          coachPkgNames.has(entryMethod) ||
          nameVariantsLower.some(
            (v) =>
              entryMethodLower.includes(`with ${v}`) ||
              entryMethodLower.includes(v),
          );

        if (!isAssignedToCoach) continue;

        const entryTime =
          entry.time instanceof Date ? entry.time : new Date(entry.time);
        if (isNaN(entryTime.getTime())) continue;

        const dayKey = cairoDateKey(entryTime);
        const dedupeKey = `${dayKey}:${entryMethodLower}`;

        if (ptRecordsByKey.has(dedupeKey)) {
          continue;
        }

        const isDropIn =
          entryMethodLower.includes("dropin") ||
          entryMethodLower.includes("drop-in") ||
          entryMethodLower.includes("drop in");
        const matchingLog = !isDropIn ? deductLogByDay.get(dayKey) : undefined;

        ptRecordsByKey.set(dedupeKey, {
          id: `pt-daily-${(doc._id as any)?.toString() ?? dayKey}-${i}`,
          type: "PT",
          title: entryMethod,
          date: entryTime.toISOString(),
          status: entry.status || "SUCCESS",
          method: entry.status === "WILL_PAY" ? "Will Pay" : isDropIn
            ? "PT Drop-In"
            : matchingLog
            ? "Coach Deduction"
            : "PT Check-in",
          ...(matchingLog?.reason ? { notes: matchingLog.reason } : {}),
        });
      }
    }

    // 3. DeductionLog completed/makeup sessions not already present in ptAttendance
    for (const log of deductionLogs) {
      if (!log?.sessionDate) continue;
      const reasonLower = (log.reason || "").trim().toLowerCase();
      const isAttendedSession =
        reasonLower.startsWith("completed session") ||
        reasonLower.startsWith("makeup");
      if (!isAttendedSession) continue;

      const logTime =
        log.sessionDate instanceof Date
          ? log.sessionDate
          : new Date(log.sessionDate);
      if (isNaN(logTime.getTime())) continue;

      const dayKey = cairoDateKey(logTime);
      const pkgIdStr = log.pkgId?.toString() ?? "";
      if (pkgIdStr && seenPkgDayKeys.has(`${dayKey}:${pkgIdStr}`)) {
        continue;
      }

      const pkgName =
        (pkgIdStr && (packageNameMap.get(pkgIdStr) || memberPkgNameMap.get(pkgIdStr))) ||
        "PT Session";
      const dedupeKey = `${dayKey}:${pkgName.toLowerCase().trim()}`;
      if (ptRecordsByKey.has(dedupeKey)) {
        continue;
      }

      ptRecordsByKey.set(dedupeKey, {
        id: `pt-deduct-${(log._id as any)?.toString() ?? logTime.getTime()}`,
        type: "PT",
        title: pkgName,
        date: logTime.toISOString(),
        method: "Coach Deduction",
        notes: log.reason,
        ...(pkgIdStr ? { pkgId: pkgIdStr } : {}),
      });
    }

    // 4. Scheduled classes taught by this coach that the member attended
    const attendedScheduledClasses = coachScheduledClasses.filter((sc: any) => {
      const scidStr = sc?._id?.toString();
      if (scidStr && memberAttendanceScidSet.has(scidStr)) return true;
      return (sc?.scans ?? []).some(
        (s: any) =>
          (s?.uid?._id ?? s?.uid)?.toString() === memberId && s?.status === true,
      );
    });

    const attendedClassIds = Array.from(
      new Set(
        attendedScheduledClasses
          .map((sc: any) => (sc?.cid?._id ?? sc?.cid)?.toString())
          .filter(Boolean),
      ),
    );
    const classDocs =
      attendedClassIds.length > 0
        ? ((await Class.find({ _id: { $in: attendedClassIds } })) ?? [])
        : [];
    const classMap = new Map(
      classDocs.map((c: any) => [c._id.toString(), c]),
    );

    const classRecords: ClientAttendanceItemDto[] = [];
    for (const sc of attendedScheduledClasses) {
      const scidStr = sc._id.toString();
      const cidStr = (sc.cid?._id ?? sc.cid)?.toString();
      const cls =
        (typeof sc.cid === "object" && sc.cid?.title ? sc.cid : null) ||
        (cidStr ? classMap.get(cidStr) : null);

      const scan = (sc.scans ?? []).find(
        (s: any) =>
          (s?.uid?._id ?? s?.uid)?.toString() === memberId && s?.status === true,
      );
      const attendanceDate = scan?.scanTime
        ? new Date(scan.scanTime)
        : new Date(sc.startTime);

      const sessionWindow =
        sc.startTime && sc.endTime
          ? `${formatInTimeZone(new Date(sc.startTime), "Africa/Cairo", "HH:mm")} – ${formatInTimeZone(new Date(sc.endTime), "Africa/Cairo", "HH:mm")}`
          : undefined;

      classRecords.push({
        id: `class-${scidStr}`,
        type: "CLASS",
        title: cls?.title || "Scheduled Class",
        date: attendanceDate.toISOString(),
        method: scan?.method || "Class Check-in",
        ...(sessionWindow ? { notes: sessionWindow } : {}),
        location: this.locationLabel(sc.locationId),
        scheduledClassId: scidStr,
      });
    }

    const hasLink =
      hasMemberCoachPtPkg ||
      coachScheduledClasses.length > 0 ||
      ptRecordsByKey.size > 0 ||
      deductionLogs.length > 0;

    if (!hasLink) {
      throw new ForbiddenError(
        "ACCESS_DENIED",
        "No scheduled class or personal package links this coach to the member",
      );
    }

    const allRecords = [
      ...Array.from(ptRecordsByKey.values()),
      ...classRecords,
    ];

    allRecords.sort(
      (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime(),
    );

    return allRecords;
  }
}
