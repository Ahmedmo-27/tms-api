import { Types, ClientSession } from "mongoose";
import ShadowCoachProgress, {
  buildInitialPhases,
  IShadowCoachProgress,
  STANDARD_SHADOW_COACH_CURRICULUM,
} from "../models/shadowCoachProgress";
import Coach, { ICoach } from "../models/coach";
import User, { IUser } from "../models/user";
import Class from "../models/class";
import Location from "../models/location";
import ScheduledClass from "../models/scheduledClass";
import PtShadowLog from "../models/ptShadowLog";
import CoachNotification from "../models/coachNotification";
import { formatInTimeZone } from "date-fns-tz";
import { getIO } from "../config/socket";
import { BadRequestError, NotFoundError, ForbiddenError } from "../core/ApiError";
import logger from "../config/logger";
import {
  DEFAULT_SHADOW_CATEGORY,
  getShadowCategoryLabel,
  getTrackingModeForCategory,
  isValidShadowCategory,
  normalizeClassCategoryToShadowCategory,
  ShadowCategory,
  ShadowTrackingMode,
} from "../utils/shadowCoachCategories";

export interface ShadowCoachSummaryDto {
  coachId: string;
  coachName: string;
  phoneNumber: string;
  userId?: string;
  shadowCategory: ShadowCategory;
  shadowCategoryLabel: string;
  trackingMode: ShadowTrackingMode;
  currentPhase: number;
  phaseLabel: string;
  status: "in_progress" | "completed_pending_review" | "graduated" | "retained";
  startDate: string;
  completedDate?: string;
  completedCount: number;
  totalCount: number;
  progressPercent: number;
  isCompleted: boolean;
  canEvaluate: boolean;
  attendedClassesCount?: number;
  totalPtHours?: number;
  totalPtSessions?: number;
  reviewedBy?: string;
  reviewedAt?: string;
  reviewDecision?: "promoted" | "retained";
  reviewNotes?: string;
}

export class ShadowCoachService {
  static getPhaseTitle(phaseNumber: number): string {
    const found = STANDARD_SHADOW_COACH_CURRICULUM.find(
      (p) => p.phaseNumber === phaseNumber
    );
    return found ? found.title : `Phase ${phaseNumber}`;
  }

  static getPhaseLabel(phaseNumber: number): string {
    return `Phase ${phaseNumber}/3: ${this.getPhaseTitle(phaseNumber)}`;
  }

  /** Classes saved before multi-assignment hold one id instead of an array, and lean reads return it raw. */
  private static getClassShadowCoaches(cls: any): any[] {
    const raw = cls?.shadowCoachId;
    return (Array.isArray(raw) ? Array.from(raw) : [raw]).filter(Boolean);
  }

  static getClassShadowCoachIds(cls: any): string[] {
    return this.getClassShadowCoaches(cls).map((c) => (c._id || c).toString());
  }

  /** Shadow coach refs for a class whose shadowCoachId is populated. */
  static getClassShadowCoachRefs(cls: any) {
    const coaches = this.getClassShadowCoaches(cls);
    // Coach documents may be gone; the stored name is all that is left to show.
    if (coaches.length === 0 && cls?.shadowCoachName) {
      coaches.push({ _id: "", coachName: cls.shadowCoachName });
    }
    return coaches.map((c) => {
      const shadowCategory = isValidShadowCategory(c.shadowCategory)
        ? c.shadowCategory
        : DEFAULT_SHADOW_CATEGORY;
      const currentPhase = c.currentPhase || 1;
      return {
        id: (c._id ?? c).toString(),
        name: c.coachName || "",
        currentPhase,
        phaseLabel: this.getPhaseLabel(currentPhase),
        shadowCategory,
        shadowCategoryLabel: getShadowCategoryLabel(shadowCategory),
        trackingMode: getTrackingModeForCategory(shadowCategory),
      };
    });
  }

  /** The legacy single record is cleared as soon as assignments or attendance change, so it only ever means the sole coach. */
  static getClassShadowAttendance(cls: any, coachIds: string[]) {
    return (
      cls.shadowCoachAttendances?.find((a: any) =>
        coachIds.includes(a.shadowCoachId.toString())
      ) ?? cls.shadowCoachAttendance
    );
  }

  /** Picks which of the class's shadow coaches a request is about. */
  static resolveClassShadowCoachId(cls: any, requestedId?: unknown): string {
    const ids = this.getClassShadowCoachIds(cls);
    if (ids.length === 0) {
      throw new NotFoundError(
        "NO_SHADOW_COACH",
        "This class does not have an assigned shadow coach",
        { scid: cls._id }
      );
    }
    if (!requestedId) {
      if (ids.length > 1) {
        throw new BadRequestError(
          "SHADOW_COACH_REQUIRED",
          "This class has several shadow coaches; shadowCoachId is required"
        );
      }
      return ids[0];
    }
    if (!ids.includes(String(requestedId))) {
      throw new NotFoundError(
        "SHADOW_COACH_NOT_ASSIGNED",
        "This shadow coach is not assigned to this class",
        { shadowCoachId: requestedId }
      );
    }
    return String(requestedId);
  }

  static async initializeProgress(
    coachId: Types.ObjectId | string,
    userId: Types.ObjectId | string,
    session?: ClientSession | null,
    shadowCategory?: ShadowCategory
  ): Promise<IShadowCoachProgress> {
    const cId = new Types.ObjectId(coachId);
    const uId = new Types.ObjectId(userId);
    const resolvedCategory: ShadowCategory =
      shadowCategory && isValidShadowCategory(shadowCategory)
        ? shadowCategory
        : DEFAULT_SHADOW_CATEGORY;

    let progress = await ShadowCoachProgress.findOne({ coachId: cId }).session(
      session ?? null
    );
    if (!progress) {
      progress = new ShadowCoachProgress({
        coachId: cId,
        userId: uId,
        shadowCategory: resolvedCategory,
        currentPhase: 1,
        startDate: new Date(),
        status: "in_progress",
        phases: buildInitialPhases(resolvedCategory),
      });
      await progress.save(session ? { session } : {});
      logger.info("Initialized shadow coach progress", {
        coachId: cId,
        userId: uId,
        shadowCategory: resolvedCategory,
      });
    }
    return progress;
  }

  static async getOrCreateProgress(
    coachId: Types.ObjectId | string
  ): Promise<IShadowCoachProgress> {
    const cId = new Types.ObjectId(coachId);
    let progress: IShadowCoachProgress | null = await ShadowCoachProgress.findOne({ coachId: cId });
    if (!progress) {
      const coach = await Coach.findById(cId);
      if (!coach) {
        throw new NotFoundError("COACH_NOT_FOUND", "Coach not found", { coachId });
      }
      if (!coach.userId) {
        throw new BadRequestError(
          "COACH_HAS_NO_USER",
          "Shadow coach does not have an associated user account"
        );
      }
      const coachCategory: ShadowCategory = isValidShadowCategory(coach.shadowCategory)
        ? coach.shadowCategory
        : DEFAULT_SHADOW_CATEGORY;
      progress = await this.initializeProgress(
        coach._id as Types.ObjectId,
        coach.userId,
        null,
        coachCategory
      );
    }
    return progress!;
  }

  static async listShadowCoaches(categoryFilter?: string): Promise<ShadowCoachSummaryDto[]> {
    const coachQuery: Record<string, any> = { isShadowCoach: true };
    const normalizedFilter = categoryFilter
      ? normalizeClassCategoryToShadowCategory(categoryFilter) ||
        (isValidShadowCategory(categoryFilter) ? categoryFilter : null)
      : null;

    if (categoryFilter && categoryFilter !== "ALL" && normalizedFilter) {
      if (normalizedFilter === DEFAULT_SHADOW_CATEGORY) {
        coachQuery.$or = [
          { shadowCategory: normalizedFilter },
          { shadowCategory: { $exists: false } },
          { shadowCategory: null },
        ];
      } else {
        coachQuery.shadowCategory = normalizedFilter;
      }
    }

    const coaches = await Coach.find(coachQuery)
      .populate("userId", "name phoneNumber role")
      .lean();

    const coachIds = coaches.map((c) => c._id);
    const [progressList, confirmedClasses, ptLogAgg] = await Promise.all([
      ShadowCoachProgress.find({ coachId: { $in: coachIds } }).lean(),
      ScheduledClass.find({
        shadowCoachId: { $in: coachIds },
        $or: [
          { "shadowCoachAttendances.confirmed": true },
          { "shadowCoachAttendance.confirmed": true },
        ],
      })
        .select("shadowCoachId shadowCoachAttendances shadowCoachAttendance")
        .lean(),
      PtShadowLog.aggregate([
        { $match: { shadowCoachId: { $in: coachIds } } },
        {
          $group: {
            _id: "$shadowCoachId",
            totalHours: { $sum: "$hours" },
            totalSessions: { $sum: 1 },
          },
        },
      ]),
    ]);

    const progressMap = new Map<string, any>();
    for (const p of progressList) {
      progressMap.set(p.coachId.toString(), p);
    }

    const attendanceMap = new Map<string, number>();
    for (const cls of confirmedClasses) {
      for (const id of this.getClassShadowCoachIds(cls)) {
        if (this.getClassShadowAttendance(cls, [id])?.confirmed) {
          attendanceMap.set(id, (attendanceMap.get(id) ?? 0) + 1);
        }
      }
    }

    const ptMap = new Map<string, { totalHours: number; totalSessions: number }>();
    for (const row of ptLogAgg) {
      if (row._id) {
        ptMap.set(row._id.toString(), {
          totalHours: Math.round((row.totalHours || 0) * 100) / 100,
          totalSessions: row.totalSessions || 0,
        });
      }
    }

    const summaries: ShadowCoachSummaryDto[] = [];
    for (const c of coaches) {
      const idStr = c._id.toString();
      const p = progressMap.get(idStr);
      const shadowCategory: ShadowCategory = isValidShadowCategory(c.shadowCategory)
        ? c.shadowCategory
        : isValidShadowCategory(p?.shadowCategory)
        ? p.shadowCategory
        : DEFAULT_SHADOW_CATEGORY;
      const trackingMode = getTrackingModeForCategory(shadowCategory);

      let completedCount = 0;
      let totalCount = 0;

      if (trackingMode === "checklist") {
        if (p && Array.isArray(p.phases) && p.phases.length > 0) {
          for (const phase of p.phases) {
            if (Array.isArray(phase.checklist)) {
              for (const item of phase.checklist) {
                totalCount++;
                if (item.isDone) completedCount++;
              }
            }
          }
        } else {
          totalCount = 11; // 4 + 3 + 4 standard items
        }
      }

      const progressPercent =
        trackingMode === "checklist" && totalCount > 0
          ? Math.round((completedCount / totalCount) * 100)
          : 0;
      const isCompleted =
        trackingMode === "checklist" && totalCount > 0 && completedCount >= totalCount;
      const currentPhase = p?.currentPhase ?? c.currentPhase ?? 1;
      const status =
        p?.status ?? (isCompleted ? "completed_pending_review" : "in_progress");

      const canEvaluate =
        trackingMode === "checklist"
          ? isCompleted && (status === "in_progress" || status === "completed_pending_review")
          : status === "in_progress" || status === "completed_pending_review";

      const attendedClassesCount =
        trackingMode === "attendance" ? attendanceMap.get(idStr) ?? 0 : undefined;
      const ptStats = trackingMode === "pt_hours" ? ptMap.get(idStr) : undefined;

      summaries.push({
        coachId: idStr,
        coachName: c.coachName,
        phoneNumber: c.phoneNumber,
        userId: c.userId ? (c.userId as any)._id?.toString() || c.userId.toString() : undefined,
        shadowCategory,
        shadowCategoryLabel: getShadowCategoryLabel(shadowCategory),
        trackingMode,
        currentPhase,
        phaseLabel:
          trackingMode === "checklist"
            ? this.getPhaseLabel(currentPhase)
            : getShadowCategoryLabel(shadowCategory),
        status,
        startDate: p?.startDate?.toISOString() ?? c.trainingStartDate?.toISOString() ?? new Date().toISOString(),
        completedDate: p?.completedDate ? p.completedDate.toISOString() : undefined,
        completedCount,
        totalCount,
        progressPercent,
        isCompleted,
        canEvaluate,
        attendedClassesCount,
        totalPtHours: trackingMode === "pt_hours" ? ptStats?.totalHours ?? 0 : undefined,
        totalPtSessions: trackingMode === "pt_hours" ? ptStats?.totalSessions ?? 0 : undefined,
        reviewedBy: p?.reviewedBy?.toString(),
        reviewedAt: p?.reviewedAt ? p.reviewedAt.toISOString() : undefined,
        reviewDecision: p?.reviewDecision,
        reviewNotes: p?.reviewNotes,
      });
    }

    return summaries;
  }

  static async getProgress(coachId: string | Types.ObjectId) {
    const progress = await this.getOrCreateProgress(coachId);
    const coach = await Coach.findById(coachId).populate("userId", "name phoneNumber role");
    if (!coach) {
      throw new NotFoundError("COACH_NOT_FOUND", "Coach not found", { coachId });
    }

    const shadowCategory: ShadowCategory = isValidShadowCategory(coach.shadowCategory)
      ? coach.shadowCategory
      : isValidShadowCategory(progress.shadowCategory)
      ? progress.shadowCategory
      : DEFAULT_SHADOW_CATEGORY;
    const trackingMode = getTrackingModeForCategory(shadowCategory);

    let completedCount = 0;
    let totalCount = 0;
    let phaseStats: any[] = [];

    if (trackingMode === "checklist") {
      const effectivePhases =
        progress.phases && progress.phases.length > 0
          ? progress.phases
          : buildInitialPhases(shadowCategory);

      phaseStats = effectivePhases.map((ph) => {
        const phTotal = ph.checklist.length;
        const phDone = ph.checklist.filter((i) => i.isDone).length;
        completedCount += phDone;
        totalCount += phTotal;
        return {
          phaseNumber: ph.phaseNumber,
          title: ph.title,
          guidelines: ph.guidelines,
          total: phTotal,
          done: phDone,
          isPhaseComplete: phTotal > 0 && phDone >= phTotal,
          checklist: ph.checklist,
        };
      });
    }

    const isAllComplete =
      trackingMode === "checklist" && totalCount > 0 && completedCount >= totalCount;
    const canEvaluate =
      trackingMode === "checklist"
        ? isAllComplete &&
          (progress.status === "in_progress" || progress.status === "completed_pending_review")
        : progress.status === "in_progress" || progress.status === "completed_pending_review";

    let attendedClassesCount: number | undefined;
    let attendedClasses: any[] | undefined;
    if (trackingMode === "attendance") {
      const confirmedClasses = await ScheduledClass.find({
        shadowCoachId: coach._id,
        $or: [
          { shadowCoachAttendances: { $elemMatch: { shadowCoachId: coach._id, confirmed: true } } },
          { "shadowCoachAttendance.confirmed": true },
        ],
      })
        .sort({ startTime: -1 })
        .limit(100)
        .populate("cid", "title name category")
        .populate("locationId", "branchName name location")
        .populate("coachId", "coachName")
        .lean();

      attendedClassesCount = confirmedClasses.length;
      attendedClasses = confirmedClasses.map((cls: any) => {
        const attendance = this.getClassShadowAttendance(cls, [coachId.toString()]);
        return {
          scheduledClassId: cls._id.toString(),
          classTitle: cls.cid?.title || cls.cid?.name || "Class Session",
          category: cls.cid?.category || "",
          startTime: cls.startTime,
          endTime: cls.endTime,
          location: cls.locationId?.branchName || cls.locationId?.name || "Main Branch",
          leadCoaches: Array.isArray(cls.coachId)
            ? cls.coachId.map((c: any) => c.coachName || "Coach").join(", ")
            : cls.coachName || "Lead Coach",
          confirmedAt: attendance?.confirmedAt,
          confirmedByCoachName: attendance?.confirmedByCoachName,
          notes: attendance?.notes,
        };
      });
    }

    let totalPtHours: number | undefined;
    let totalPtSessions: number | undefined;
    let ptLogs: any[] | undefined;
    if (trackingMode === "pt_hours") {
      const logs = await PtShadowLog.find({ shadowCoachId: coach._id })
        .sort({ sessionDate: -1, createdAt: -1 })
        .limit(200)
        .lean();

      totalPtSessions = logs.length;
      totalPtHours =
        Math.round(logs.reduce((sum, l) => sum + (Number(l.hours) || 0), 0) * 100) / 100;
      ptLogs = logs.map((l) => ({
        _id: l._id.toString(),
        shadowCoachId: l.shadowCoachId.toString(),
        leadCoachId: l.leadCoachId.toString(),
        leadCoachName: l.leadCoachName,
        clientId: l.clientId.toString(),
        clientName: l.clientName,
        sessionDate: l.sessionDate,
        hours: l.hours,
        notes: l.notes,
        createdAt: l.createdAt,
      }));
    }

    return {
      coachId: (coach._id as Types.ObjectId).toString(),
      coachName: coach.coachName,
      phoneNumber: coach.phoneNumber,
      userId: coach.userId ? (coach.userId as any)._id?.toString() || coach.userId.toString() : null,
      shadowCategory,
      shadowCategoryLabel: getShadowCategoryLabel(shadowCategory),
      trackingMode,
      currentPhase: progress.currentPhase,
      phaseLabel:
        trackingMode === "checklist"
          ? this.getPhaseLabel(progress.currentPhase)
          : getShadowCategoryLabel(shadowCategory),
      status: progress.status,
      startDate: progress.startDate,
      completedDate: progress.completedDate,
      totalCount,
      completedCount,
      progressPercent:
        trackingMode === "checklist" && totalCount > 0
          ? Math.round((completedCount / totalCount) * 100)
          : 0,
      isAllComplete,
      canEvaluate,
      attendedClassesCount,
      attendedClasses,
      totalPtHours,
      totalPtSessions,
      ptLogs,
      reviewDecision: progress.reviewDecision,
      reviewedAt: progress.reviewedAt,
      reviewNotes: progress.reviewNotes,
      phases: phaseStats,
    };
  }

  static async markChecklistItem(
    coachId: string | Types.ObjectId,
    itemKey: string,
    isDone: boolean,
    verifierCoach: { _id: Types.ObjectId; coachName?: string },
    scheduledClassId?: Types.ObjectId | string,
    notes?: string
  ) {
    const progress = await this.getOrCreateProgress(coachId);

    let targetItem: any = null;
    let itemPhaseNumber = 1;

    for (const ph of progress.phases) {
      for (const item of ph.checklist) {
        if (item.key === itemKey) {
          targetItem = item;
          itemPhaseNumber = ph.phaseNumber;
          break;
        }
      }
      if (targetItem) break;
    }

    if (!targetItem) {
      throw new NotFoundError(
        "CHECKLIST_ITEM_NOT_FOUND",
        `Checklist item "${itemKey}" not found in shadow coach curriculum`,
        { itemKey }
      );
    }

    targetItem.isDone = Boolean(isDone);
    if (isDone) {
      targetItem.completedAt = new Date();
      targetItem.completedByCoachId = verifierCoach._id;
      targetItem.completedByCoachName = verifierCoach.coachName ?? "Lead Coach";
      if (scheduledClassId && Types.ObjectId.isValid(scheduledClassId)) {
        targetItem.completedInClassId = new Types.ObjectId(scheduledClassId);
      }
    } else {
      targetItem.completedAt = undefined;
      targetItem.completedByCoachId = undefined;
      targetItem.completedByCoachName = undefined;
      targetItem.completedInClassId = undefined;
    }

    if (notes !== undefined) {
      targetItem.notes = notes;
    }

    // Check all phases completion
    let allDone = true;
    for (const ph of progress.phases) {
      for (const item of ph.checklist) {
        if (!item.isDone) {
          allDone = false;
          break;
        }
      }
      if (!allDone) break;
    }

    if (allDone) {
      if (progress.status === "in_progress") {
        progress.status = "completed_pending_review";
        progress.completedDate = new Date();
      }
    } else {
      if (progress.status === "completed_pending_review") {
        progress.status = "in_progress";
        progress.completedDate = undefined;
      }
    }

    // Auto-advance currentPhase if previous phase is complete and candidate is behind
    const phase1Complete = progress.phases[0]?.checklist.every((i) => i.isDone);
    const phase2Complete = progress.phases[1]?.checklist.every((i) => i.isDone);
    if (phase1Complete && phase2Complete && progress.currentPhase < 3) {
      progress.currentPhase = 3;
      await Coach.findByIdAndUpdate(coachId, { currentPhase: 3 });
    } else if (phase1Complete && progress.currentPhase < 2) {
      progress.currentPhase = 2;
      await Coach.findByIdAndUpdate(coachId, { currentPhase: 2 });
    }

    await progress.save();
    return this.getProgress(coachId);
  }

  static async setPhase(coachId: string | Types.ObjectId, phase: number) {
    if (phase < 1 || phase > 3) {
      throw new BadRequestError("INVALID_PHASE", "Phase must be between 1 and 3", { phase });
    }
    const progress = await this.getOrCreateProgress(coachId);
    progress.currentPhase = phase;
    await progress.save();

    await Coach.findByIdAndUpdate(coachId, { currentPhase: phase });
    return this.getProgress(coachId);
  }

  static async evaluateCandidate(
    coachId: string | Types.ObjectId,
    managingCoachUser: IUser,
    decision: "promote" | "retain",
    notes?: string
  ) {
    if (managingCoachUser.role !== "managing_coach") {
      throw new ForbiddenError(
        "MANAGING_COACH_ONLY",
        "Only managing coaches can evaluate shadow coaches"
      );
    }

    if (decision !== "promote" && decision !== "retain") {
      throw new BadRequestError("INVALID_DECISION", "Decision must be 'promote' or 'retain'");
    }

    const progress = await this.getOrCreateProgress(coachId);
    const coach = await Coach.findById(coachId);
    if (!coach) {
      throw new NotFoundError("COACH_NOT_FOUND", "Coach not found", { coachId });
    }

    const now = new Date();
    progress.reviewedBy = managingCoachUser._id as Types.ObjectId;
    progress.reviewedAt = now;
    progress.reviewDecision = decision === "promote" ? "promoted" : "retained";
    if (notes) progress.reviewNotes = notes;

    if (decision === "promote") {
      progress.status = "graduated";
      // Convert user role from shadow_coach to coach
      if (coach.userId) {
        await User.findByIdAndUpdate(coach.userId, { role: "coach" });
      }
      coach.isShadowCoach = false;
      await coach.save();
      logger.info("Shadow coach promoted to full coach", {
        coachId,
        userId: coach.userId,
        evaluatedBy: managingCoachUser._id,
      });
    } else {
      progress.status = "retained";
      coach.isShadowCoach = true;
      await coach.save();
      logger.info("Shadow coach retained in training program", {
        coachId,
        userId: coach.userId,
        evaluatedBy: managingCoachUser._id,
      });
    }

    await progress.save();
    return this.getProgress(coachId);
  }

  /**
   * Sends an in-app notification to the shadow coach informing them of their new class assignment.
   */
  static async notifyClassAssignment(
    shadowCoachId: Types.ObjectId,
    scheduledClass: any
  ): Promise<void> {
    try {
      const cls = await Class.findById(scheduledClass.cid);
      const classTitle = cls?.title || scheduledClass.className || "Class Session";

      let locationName = "";
      if (scheduledClass.locationId) {
        const loc = await Location.findById(scheduledClass.locationId);
        locationName = loc?.branchName || loc?.location || "";
      }

      let leadCoachName = scheduledClass.coachName || "";
      if (!leadCoachName && scheduledClass.coachId) {
        const coachIds = Array.isArray(scheduledClass.coachId)
          ? scheduledClass.coachId
          : [scheduledClass.coachId];
        const coaches = await Coach.find({ _id: { $in: coachIds } }).select("coachName");
        leadCoachName = coaches.map((c: any) => c.coachName).join(", ");
      }

      const dateStr = formatInTimeZone(new Date(scheduledClass.startTime), "Africa/Cairo", "EEE, MMM d");
      const timeStr = `${formatInTimeZone(new Date(scheduledClass.startTime), "Africa/Cairo", "hh:mm a")} – ${formatInTimeZone(new Date(scheduledClass.endTime), "Africa/Cairo", "hh:mm a")}`;

      const notification = await CoachNotification.create({
        coachId: shadowCoachId,
        type: "class_assignment",
        title: `Class Assignment: ${classTitle}`,
        message: `You have been assigned to shadow ${classTitle} on ${dateStr} (${timeStr})${locationName ? ` at ${locationName}` : ""}${leadCoachName ? ` with lead coach ${leadCoachName}` : ""}.`,
        scheduledClassId: scheduledClass._id,
        classTitle,
        startTime: scheduledClass.startTime,
        endTime: scheduledClass.endTime,
        locationName,
        leadCoachName,
        read: false,
      });

      const io = getIO();
      if (io) {
        const notifDoc = notification as any;
        const payload = {
          id: notifDoc._id ? notifDoc._id.toString() : "",
          type: "class_assignment",
          title: notifDoc.title,
          message: notifDoc.message,
          scheduledClassId: scheduledClass._id ? scheduledClass._id.toString() : "",
          classTitle,
          startTime: scheduledClass.startTime instanceof Date ? scheduledClass.startTime.toISOString() : new Date(scheduledClass.startTime).toISOString(),
          endTime: scheduledClass.endTime instanceof Date ? scheduledClass.endTime.toISOString() : new Date(scheduledClass.endTime).toISOString(),
          locationName,
          leadCoachName,
          read: false,
          createdAt: notifDoc.createdAt instanceof Date ? notifDoc.createdAt.toISOString() : new Date(notifDoc.createdAt || Date.now()).toISOString(),
        };

        io.to(`coach:${shadowCoachId.toString()}`).emit("coach:classAssignment", payload);

        const coach = await Coach.findById(shadowCoachId);
        if (coach?.userId) {
          io.to(`coach:${coach.userId.toString()}`).emit("coach:classAssignment", payload);
          io.to(`user:${coach.userId.toString()}`).emit("coach:classAssignment", payload);
        }
      }

      logger.info("Notified shadow coach of class assignment", {
        shadowCoachId,
        scheduledClassId: scheduledClass._id,
        classTitle,
      });
    } catch (err) {
      logger.error("Failed to notify shadow coach of class assignment", { error: err });
    }
  }

  static async markStudioAttendance(
    scheduledClassId: string | Types.ObjectId,
    attended: boolean,
    verifierCoach: { _id: Types.ObjectId; coachName?: string },
    notes?: string,
    requestedShadowCoachId?: string
  ) {
    const cls = await ScheduledClass.findById(scheduledClassId);
    if (!cls) {
      throw new NotFoundError("CLASS_NOT_FOUND", "Scheduled class not found", {
        scheduledClassId,
      });
    }
    const shadowCoachId = this.resolveClassShadowCoachId(cls, requestedShadowCoachId);

    const shadowCoach = await Coach.findById(shadowCoachId);
    const shadowCategory: ShadowCategory = isValidShadowCategory(shadowCoach?.shadowCategory)
      ? shadowCoach!.shadowCategory!
      : DEFAULT_SHADOW_CATEGORY;
    if (getTrackingModeForCategory(shadowCategory) !== "attendance") {
      throw new BadRequestError(
        "INVALID_TRACKING_MODE",
        "Attendance-only confirmation is only available for Studio/attendance-mode shadow coaches"
      );
    }

    const attendance = {
      shadowCoachId: new Types.ObjectId(shadowCoachId),
      confirmed: Boolean(attended),
      confirmedAt: attended ? new Date() : undefined,
      confirmedByCoachId: attended ? verifierCoach._id : undefined,
      confirmedByCoachName: attended ? verifierCoach.coachName ?? "Lead Coach" : undefined,
      notes:
        notes !== undefined ? notes : this.getClassShadowAttendance(cls, [shadowCoachId])?.notes,
    };
    // Atomic so two leads confirming different shadow coaches cannot overwrite each other.
    const updated = await ScheduledClass.updateOne(
      { _id: cls._id, "shadowCoachAttendances.shadowCoachId": attendance.shadowCoachId },
      {
        $set: { "shadowCoachAttendances.$": attendance },
        $unset: { shadowCoachAttendance: 1 },
      }
    );
    if (updated.matchedCount === 0) {
      await ScheduledClass.updateOne(
        { _id: cls._id, "shadowCoachAttendances.shadowCoachId": { $ne: attendance.shadowCoachId } },
        {
          $push: { shadowCoachAttendances: attendance },
          $unset: { shadowCoachAttendance: 1 },
        }
      );
    }

    return this.getProgress(shadowCoachId);
  }

  static async updateShadowCategory(
    coachId: string | Types.ObjectId,
    shadowCategory: ShadowCategory
  ) {
    if (!isValidShadowCategory(shadowCategory)) {
      throw new BadRequestError("INVALID_SHADOW_CATEGORY", "Invalid shadow coach category", {
        shadowCategory,
      });
    }

    const coach = await Coach.findById(coachId);
    if (!coach) {
      throw new NotFoundError("COACH_NOT_FOUND", "Coach not found", { coachId });
    }

    coach.shadowCategory = shadowCategory;
    await coach.save();

    const progress = await this.getOrCreateProgress(coachId);
    progress.shadowCategory = shadowCategory;
    if (getTrackingModeForCategory(shadowCategory) === "checklist" && (!progress.phases || progress.phases.length === 0)) {
      progress.phases = buildInitialPhases(shadowCategory);
    }
    await progress.save();

    return this.getProgress(coachId);
  }

  static async listPtShadowCoaches() {
    const coaches = await Coach.find({
      isShadowCoach: true,
      shadowCategory: "PERSONAL_TRAINING",
    })
      .select("coachName phoneNumber shadowCategory")
      .sort({ coachName: 1 })
      .lean();

    return coaches.map((c) => ({
      coachId: c._id.toString(),
      coachName: c.coachName,
      phoneNumber: c.phoneNumber,
      shadowCategory: "PERSONAL_TRAINING" as ShadowCategory,
    }));
  }

  static async createPtShadowLog(params: {
    shadowCoachId: string;
    leadCoachDocId: Types.ObjectId;
    leadCoachName: string;
    loggedByUserId: Types.ObjectId;
    clientId: string;
    sessionDate: string | Date;
    hours: number;
    notes?: string;
  }) {
    if (!Types.ObjectId.isValid(params.shadowCoachId)) {
      throw new BadRequestError("INVALID_SHADOW_COACH_ID", "Invalid shadowCoachId");
    }
    if (!Types.ObjectId.isValid(params.clientId)) {
      throw new BadRequestError("INVALID_CLIENT_ID", "Invalid clientId");
    }
    const numericHours = Number(params.hours);
    if (isNaN(numericHours) || numericHours < 0.25 || numericHours > 12) {
      throw new BadRequestError("INVALID_HOURS", "Hours must be between 0.25 and 12");
    }

    const shadowCoach = await Coach.findById(params.shadowCoachId);
    if (!shadowCoach || !shadowCoach.isShadowCoach) {
      throw new NotFoundError("SHADOW_COACH_NOT_FOUND", "Shadow coach not found");
    }
    if (shadowCoach.shadowCategory !== "PERSONAL_TRAINING") {
      throw new BadRequestError(
        "INVALID_SHADOW_CATEGORY",
        "PT hours can only be logged for Personal Training (PT) shadow coaches"
      );
    }

    const clientUser = await User.findById(params.clientId).select("name phoneNumber");
    if (!clientUser) {
      throw new NotFoundError("CLIENT_NOT_FOUND", "Client user not found");
    }

    const parsedDate = new Date(params.sessionDate);
    if (isNaN(parsedDate.getTime())) {
      throw new BadRequestError("INVALID_DATE", "Invalid sessionDate");
    }

    const log = await PtShadowLog.create({
      shadowCoachId: shadowCoach._id,
      leadCoachId: params.leadCoachDocId,
      leadCoachName: params.leadCoachName || "PT Coach",
      clientId: clientUser._id,
      clientName: clientUser.name || "Client",
      sessionDate: parsedDate,
      hours: Math.round(numericHours * 100) / 100,
      notes: params.notes?.trim() || undefined,
      loggedByUserId: params.loggedByUserId,
    });

    return {
      _id: (log._id as Types.ObjectId).toString(),
      shadowCoachId: log.shadowCoachId.toString(),
      shadowCoachName: shadowCoach.coachName,
      leadCoachId: log.leadCoachId.toString(),
      leadCoachName: log.leadCoachName,
      clientId: log.clientId.toString(),
      clientName: log.clientName,
      sessionDate: log.sessionDate,
      hours: log.hours,
      notes: log.notes,
      createdAt: log.createdAt,
    };
  }

  static async listPtShadowLogs(filter: {
    shadowCoachId?: string;
    leadCoachId?: Types.ObjectId | string;
    clientId?: string;
  }) {
    const query: Record<string, any> = {};
    if (filter.shadowCoachId && Types.ObjectId.isValid(filter.shadowCoachId)) {
      query.shadowCoachId = new Types.ObjectId(filter.shadowCoachId);
    }
    if (filter.leadCoachId && Types.ObjectId.isValid(filter.leadCoachId.toString())) {
      query.leadCoachId = new Types.ObjectId(filter.leadCoachId.toString());
    }
    if (filter.clientId && Types.ObjectId.isValid(filter.clientId)) {
      query.clientId = new Types.ObjectId(filter.clientId);
    }

    const logs = await PtShadowLog.find(query)
      .populate("shadowCoachId", "coachName")
      .sort({ sessionDate: -1, createdAt: -1 })
      .limit(200)
      .lean();

    return logs.map((l: any) => ({
      _id: l._id.toString(),
      shadowCoachId: (l.shadowCoachId?._id || l.shadowCoachId).toString(),
      shadowCoachName: l.shadowCoachId?.coachName || "",
      leadCoachId: l.leadCoachId.toString(),
      leadCoachName: l.leadCoachName,
      clientId: l.clientId.toString(),
      clientName: l.clientName,
      sessionDate: l.sessionDate,
      hours: l.hours,
      notes: l.notes,
      createdAt: l.createdAt,
    }));
  }

  static async deletePtShadowLog(
    logId: string,
    requester: { userId: Types.ObjectId; role?: string }
  ) {
    if (!Types.ObjectId.isValid(logId)) {
      throw new BadRequestError("INVALID_ID", "Invalid logId");
    }
    const log = await PtShadowLog.findById(logId);
    if (!log) {
      throw new NotFoundError("LOG_NOT_FOUND", "PT shadow log not found");
    }

    const isManager = ["managing_coach", "management", "branch_admin"].includes(
      requester.role || ""
    );
    const isLogger = log.loggedByUserId.toString() === requester.userId.toString();
    if (!isManager && !isLogger) {
      throw new ForbiddenError(
        "INSUFFICIENT_PERMISSIONS",
        "Only the coach who logged this session or a managing coach can delete it"
      );
    }

    await PtShadowLog.findByIdAndDelete(logId);
    return { deleted: true, logId };
  }
}
