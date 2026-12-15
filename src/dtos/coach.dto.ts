import { IMemberPackageData } from "../models/member";
import { cairoDaysUntil, isPackageExpired } from "../utils/timezone";

// ---------------------------------------------------------------------------
// Request DTOs
// ---------------------------------------------------------------------------


export interface DeductSessionRequestDto {
  memberId: string;
  pkgId?: string;
  memberPackageStartDate: string;
  reason: string;
  sessionDate: string;
}

// ---------------------------------------------------------------------------
// Response DTOs
// ---------------------------------------------------------------------------


export interface DeductSessionResponseDto {
  pkgId: string;
  name: string;
  pkgStartDate: Date;
  pkgEndDate: Date;
  status: string;
  remainingClasses: number;
  totalClasses?: number;
}

export interface ClientResponseDto {
  memberId: string;
  name: string;
  email: string;
  phoneNumber: string;
  source: string[];
  activePackagesCount: number;
  remainingClasses: number | null;
  totalClasses?: number | null;
  daysUntilExpiry: number | null;
  nearestStartDate: string | null;
  nearestExpiryDate: string | null;
}

export interface ClientListResponseDto {
  clients: ClientResponseDto[];
}

export interface PaginatedClientsResponseDto {
  clients: ClientResponseDto[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface CalendarClientDto {
  memberId: string;
  name: string;
  phoneNumber: string;
  bookingMethod: string;
  activePackage: {
    pkgId: string;
    pkgStartDate: string;
    remainingClasses: number;
    totalClasses?: number | null;
  } | null;
}

export interface ShadowCoachRefDto {
  id: string;
  name: string;
  currentPhase: number;
  phaseLabel: string;
  shadowCategory?: string;
  shadowCategoryLabel?: string;
  trackingMode?: string;
}

export interface ScheduleSessionDto {
  scheduledClassId: string;
  classTitle: string;
  category: string;
  startTime: string;
  endTime: string;
  capacity: number;
  bookedCount: number;
  location: string | null;
  coaches?: { id: string; name: string }[];
  coachName?: string;
  coachNames?: string;
  allCoachNames?: string;
  /** First entry of shadowCoaches, for dashboards that predate multi-assignment. */
  shadowCoach?: ShadowCoachRefDto | null;
  shadowCoaches?: ShadowCoachRefDto[];
  clients: CalendarClientDto[];
}

export interface ScheduleDayDto {
  date: string;
  dayName: string;
  sessions: ScheduleSessionDto[];
}

export interface ScheduleResponseDto {
  weekStart: string;
  weekEnd: string;
  days: ScheduleDayDto[];
}

export interface MemberPackageResponseDto {
  pkgId: string;
  name?: string;
  pkgStartDate: Date;
  pkgEndDate: Date;
  remainingClasses: number;
  totalClasses?: number;
  status: string;
  isExpired: boolean;
  daysUntilExpiry: number;
  isPtPackage?: boolean;
}

export interface MemberPackageListResponseDto {
  packages: MemberPackageResponseDto[];
}

export interface NewPackageEventDto {
  memberId: string;
  memberName: string;
  packageName: string;
  classesTotal: number;
  createdAt: string;
}

export interface CoachMeDto {
  name: string;
  email: string;
  phoneNumber: string;
  role?: string;
  branchName: string | null;
  branchLocation: string | null;
  hasPtSessions: boolean;
  hasScheduledClasses: boolean;
  scansCategories?: string[];
  canViewPtReports?: boolean;
  isShadowCoach?: boolean;
  shadowCategory?: string;
  shadowCategoryLabel?: string;
  trackingMode?: string;
  currentPhase?: number;
}

export interface TodaySessionSummaryDto {
  scheduledClassId: string;
  classTitle: string;
  category: string;
  date: string;
  startTime: string;
  endTime: string;
  capacity: number;
  bookedCount: number;
  coaches?: { id: string; name: string }[];
  coachName?: string;
  coachNames?: string;
  allCoachNames?: string;
  /** First entry of shadowCoaches, for dashboards that predate multi-assignment. */
  shadowCoach?: ShadowCoachRefDto | null;
  shadowCoaches?: ShadowCoachRefDto[];
}

export interface TodayPtAlertDto {
  memberId: string;
  name: string;
  remainingClasses: number;
  totalClasses?: number | null;
  daysUntilExpiry: number;
  packageName: string;
}

export interface TodaySummaryDto {
  nextSession: TodaySessionSummaryDto | null;
  todaySessions: TodaySessionSummaryDto[];
  scans: {
    successCount: number;
    failedCount: number;
    willPayCount: number;
  };
  tickets: { openCount: number };
  ptAlerts: TodayPtAlertDto[];
  unreadNotifications: number;
}

export interface CoachNotificationDto {
  id: string;
  type?: "package_assignment" | "class_assignment";
  title?: string;
  message?: string;
  scheduledClassId?: string;
  classTitle?: string;
  startTime?: string;
  endTime?: string;
  locationName?: string;
  leadCoachName?: string;
  memberId?: string;
  memberName?: string;
  packageName?: string;
  classesTotal?: number;
  createdAt: string;
  read: boolean;
}

export interface DeductionHistoryItemDto {
  id: string;
  reason: string;
  sessionDate: string;
  classesRemainingAfter: number;
  totalClasses?: number | null;
  createdAt: string;
  pkgId?: string;
  packageName?: string;
  source?: string;
}

export interface ClientAttendanceItemDto {
  id: string;
  type: "PT" | "CLASS";
  title: string;
  date: string;
  method?: string;
  notes?: string;
  location?: string | null;
  pkgId?: string;
  scheduledClassId?: string;
  status?: string;
}

// ---------------------------------------------------------------------------
// Mapper functions
// ---------------------------------------------------------------------------

/**
 * Maps a raw IMemberPackageData subdocument to MemberPackageResponseDto,
 * computing server-side expiry values at call time.
 */
export function mapMemberPackageResponseDto(
  pkg: IMemberPackageData
): MemberPackageResponseDto {
  const now = new Date();
  return {
    pkgId: pkg.pkgId.toString(),
    name: pkg.name,
    pkgStartDate: pkg.pkgStartDate,
    pkgEndDate: pkg.pkgEndDate,
    remainingClasses: pkg.remainingClasses,
    status: pkg.status,
    isExpired: isPackageExpired(pkg.pkgEndDate, now),
    daysUntilExpiry: cairoDaysUntil(pkg.pkgEndDate, now),
  };
}

/**
 * Maps an updated IMemberPackageData subdocument to DeductSessionResponseDto.
 */
export function mapDeductSessionResponseDto(
  pkg: IMemberPackageData
): DeductSessionResponseDto {
  return {
    pkgId: pkg.pkgId.toString(),
    name: pkg.name,
    pkgStartDate: pkg.pkgStartDate,
    pkgEndDate: pkg.pkgEndDate,
    status: pkg.status,
    remainingClasses: pkg.remainingClasses,
  };
}
