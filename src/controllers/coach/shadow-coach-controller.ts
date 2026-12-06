import { Request, Response } from "express";
import { Types } from "mongoose";
import asyncHandler from "../../utils/asyncHandler";
import { SuccessResponse } from "../../core/ApiResponse";
import { BadRequestError, ForbiddenError, NotFoundError } from "../../core/ApiError";
import ScheduledClass from "../../models/scheduledClass";
import Coach from "../../models/coach";
import User from "../../models/user";
import { CoachAuthRequest } from "../../middlewares/coach.middleware";
import { ShadowCoachService } from "../../services/shadow-coach-service";
import { SchedulerService } from "../../services/scheduler-service";
import { CoachService } from "../../services/coach-service";
import { startOfDateCairo, endOfDateCairo, isSameCairoDay } from "../../utils/timezone";
import { isValidShadowCategory } from "../../utils/shadowCoachCategories";

/**
 * Helper to verify whether the authenticated coach is an assigned lead coach for a class.
 * Checks across Coach doc IDs, User IDs, aliases, and coachName variants.
 */
async function isAssignedLeadCoachOfClass(
  cls: any,
  coachReq: CoachAuthRequest
): Promise<boolean> {
  const { stringIds, nameVariants = [] } = await CoachService.getCoachLookupIds(
    coachReq.coachDocId,
    coachReq.coachId
  );

  const rawCoachIds: any[] = Array.isArray(cls.coachId)
    ? cls.coachId
    : cls.coachId
    ? [cls.coachId]
    : [];

  const matchedById = rawCoachIds.some((id: any) => {
    const rawIdStr = (id?._id || id)?.toString?.()?.trim();
    return rawIdStr && stringIds.includes(rawIdStr);
  });

  if (matchedById) return true;

  if (cls.coachName && typeof cls.coachName === "string") {
    const classCoachName = cls.coachName.trim().toLowerCase();
    const matchedByName = nameVariants.some(
      (v) => v.trim().toLowerCase() === classCoachName
    );
    if (matchedByName) return true;
  }

  return false;
}

/**
 * GET /api/coach/classes/:scid/shadow-checklist
 * Returns the shadow coach progress and checklists for the class.
 * Accessible by the assigned lead coach(es) or managing coach.
 */
export const getClassShadowChecklist = asyncHandler(async (req: Request, res: Response) => {
  const coachReq = req as CoachAuthRequest;
  const { scid } = req.params;

  if (!scid || !Types.ObjectId.isValid(scid)) {
    throw new BadRequestError("INVALID_ID", "Invalid class ID format");
  }

  const cls = await ScheduledClass.findById(scid);
  if (!cls) {
    throw new NotFoundError("CLASS_NOT_FOUND", "Class not found", { scid });
  }

  if (!cls.shadowCoachId) {
    throw new NotFoundError(
      "NO_SHADOW_COACH",
      "This class does not have an assigned shadow coach",
      { scid }
    );
  }

  // Verify access: Lead coach on this class OR managing coach
  const isAssignedLeadCoach = await isAssignedLeadCoachOfClass(cls, coachReq);
  const isManaging = coachReq.userRole === "managing_coach";

  if (!isAssignedLeadCoach && !isManaging) {
    throw new ForbiddenError(
      "INSUFFICIENT_PERMISSIONS",
      "Only the lead coach of this class or a managing coach can view the shadow coach checklist"
    );
  }

  const progress = await ShadowCoachService.getProgress(cls.shadowCoachId);
  return new SuccessResponse("Shadow coach checklist found", {
    scheduledClassId: scid,
    shadowCoach: {
      id: progress.coachId,
      name: progress.coachName,
      currentPhase: progress.currentPhase,
      phaseLabel: progress.phaseLabel,
      status: progress.status,
    },
    progress,
  }).send(res);
});

/**
 * PATCH /api/coach/classes/:scid/shadow-checklist
 * Marks or unmarks a checklist item on the shadow coach's curriculum.
 * Accessible by the assigned lead coach(es) or managing coach.
 */
export const updateClassShadowChecklist = asyncHandler(async (req: Request, res: Response) => {
  const coachReq = req as CoachAuthRequest;
  const { scid } = req.params;
  const { itemKey, isDone, notes } = req.body;

  if (!scid || !Types.ObjectId.isValid(scid)) {
    throw new BadRequestError("INVALID_ID", "Invalid class ID format");
  }
  if (!itemKey) {
    throw new BadRequestError("MISSING_ITEM_KEY", "itemKey is required");
  }
  if (typeof isDone !== "boolean") {
    throw new BadRequestError("INVALID_IS_DONE", "isDone must be a boolean");
  }

  const cls = await ScheduledClass.findById(scid);
  if (!cls) {
    throw new NotFoundError("CLASS_NOT_FOUND", "Class not found", { scid });
  }

  if (!cls.shadowCoachId) {
    throw new NotFoundError(
      "NO_SHADOW_COACH",
      "This class does not have an assigned shadow coach",
      { scid }
    );
  }

  // Verify access: Lead coach of this class (does not require managing coach) or managing coach
  const isAssignedLeadCoach = await isAssignedLeadCoachOfClass(cls, coachReq);
  const isManaging = coachReq.userRole === "managing_coach";

  if (!isAssignedLeadCoach && !isManaging) {
    throw new ForbiddenError(
      "INSUFFICIENT_PERMISSIONS",
      "Only the lead coach of this class or a managing coach can update the shadow coach checklist"
    );
  }

  const viewerCoach = await Coach.findById(coachReq.coachDocId);
  let signerName = viewerCoach?.coachName;
  if (!signerName && coachReq.coachId) {
    const userDoc = await User.findById(coachReq.coachId).select("name");
    signerName = userDoc?.name;
  }

  const updatedProgress = await ShadowCoachService.markChecklistItem(
    cls.shadowCoachId,
    itemKey,
    isDone,
    {
      _id: coachReq.coachDocId,
      coachName: signerName || "Lead Coach",
    },
    scid,
    notes
  );

  return new SuccessResponse("Checklist item updated", updatedProgress).send(res);
});

/**
 * GET /api/coach/managing/shadow-coaches
 * Lists all shadow coaches, their phases, and training progress.
 * Restricted to managing coaches.
 */
export const getManagingShadowCoaches = asyncHandler(async (req: Request, res: Response) => {
  const category = typeof req.query.category === "string" ? req.query.category : undefined;
  const shadowCoaches = await ShadowCoachService.listShadowCoaches(category);
  return new SuccessResponse("Shadow coaches retrieved", shadowCoaches).send(res);
});

/**
 * GET /api/coach/managing/shadow-coaches/:coachId
 * Detailed curriculum progress for a specific shadow coach.
 * Restricted to managing coaches.
 */
export const getManagingShadowCoachDetail = asyncHandler(async (req: Request, res: Response) => {
  const { coachId } = req.params;
  if (!coachId || !Types.ObjectId.isValid(coachId)) {
    throw new BadRequestError("INVALID_ID", "Invalid coach ID format");
  }
  const progress = await ShadowCoachService.getProgress(coachId);
  return new SuccessResponse("Shadow coach progress retrieved", progress).send(res);
});

/**
 * PATCH /api/coach/managing/shadow-coaches/:coachId/phase
 * Updates the current phase for a shadow coach (1, 2, or 3).
 * Restricted to managing coaches.
 */
export const updateManagingShadowCoachPhase = asyncHandler(async (req: Request, res: Response) => {
  const { coachId } = req.params;
  const { phase } = req.body;

  if (!coachId || !Types.ObjectId.isValid(coachId)) {
    throw new BadRequestError("INVALID_ID", "Invalid coach ID format");
  }
  const numericPhase = Number(phase);
  if (isNaN(numericPhase) || numericPhase < 1 || numericPhase > 3) {
    throw new BadRequestError("INVALID_PHASE", "Phase must be 1, 2, or 3");
  }

  const updated = await ShadowCoachService.setPhase(coachId, numericPhase);
  return new SuccessResponse("Shadow coach phase updated", updated).send(res);
});

/**
 * POST /api/coach/managing/shadow-coaches/:coachId/decision
 * Submits the managing coach decision: promote to coach or retain as shadow coach.
 * Restricted to managing coaches.
 */
export const evaluateManagingShadowCoach = asyncHandler(async (req: Request, res: Response) => {
  const coachReq = req as CoachAuthRequest;
  const { coachId } = req.params;
  const { decision, notes } = req.body;

  if (!coachId || !Types.ObjectId.isValid(coachId)) {
    throw new BadRequestError("INVALID_ID", "Invalid coach ID format");
  }
  if (decision !== "promote" && decision !== "retain") {
    throw new BadRequestError("INVALID_DECISION", "Decision must be 'promote' or 'retain'");
  }

  const managingUser = await User.findById(coachReq.coachId);
  if (!managingUser || !["managing_coach", "management", "branch_admin"].includes(managingUser.role)) {
    throw new ForbiddenError(
      "INSUFFICIENT_PERMISSIONS",
      "Only managing coaches and management staff can evaluate shadow coaches"
    );
  }

  const result = await ShadowCoachService.evaluateCandidate(
    coachId,
    managingUser,
    decision,
    notes
  );

  const message =
    decision === "promote"
      ? "Shadow coach successfully promoted to Coach"
      : "Shadow coach retained in training program";

  return new SuccessResponse(message, result).send(res);
});

/**
 * GET /api/coach/shadow/my-checklist
 * Allows the logged-in coach (specifically shadow coaches) to track their own 3-month curriculum,
 * current month target checklist, completed competencies with verifying lead coach signatures,
 * and remaining competencies for the current month.
 */
export const getMyShadowChecklist = asyncHandler(async (req: Request, res: Response) => {
  const coachReq = req as CoachAuthRequest;
  let coachDocId = coachReq.coachDocId;

  if (!coachDocId && coachReq.coachId) {
    const coachDoc = await Coach.findOne({ userId: coachReq.coachId });
    if (coachDoc) {
      coachDocId = coachDoc._id as Types.ObjectId;
    }
  }

  if (!coachDocId) {
    throw new NotFoundError("COACH_NOT_FOUND", "Coach profile not found");
  }

  const progress = await ShadowCoachService.getProgress(coachDocId);

  const currentPhaseNum = progress.currentPhase || 1;
  const currentPhaseData = progress.phases.find((p) => p.phaseNumber === currentPhaseNum) || progress.phases[0];

  const checkedItems = (currentPhaseData?.checklist || []).filter((i: any) => i.isDone);
  const remainingItems = (currentPhaseData?.checklist || []).filter((i: any) => !i.isDone);

  const currentMonthTotal = currentPhaseData?.checklist?.length || 0;
  const currentMonthDone = checkedItems.length;
  const currentMonthPercent = currentMonthTotal > 0 ? Math.round((currentMonthDone / currentMonthTotal) * 100) : 0;

  const { objectIds, stringIds } = await CoachService.getCoachLookupIds(coachDocId, coachReq.coachId);
  const coachIdFilter = {
    $or: [
      { shadowCoachId: { $in: objectIds } },
      { shadowCoachId: { $in: stringIds } },
    ],
  };

  const cairoNow = new Date();
  const startOfToday = startOfDateCairo(cairoNow);
  const recentWindow = new Date(startOfToday.getTime() - 14 * 24 * 60 * 60 * 1000);

  let assignedClassDocs = await ScheduledClass.find({
    ...coachIdFilter,
    startTime: { $gte: recentWindow },
  })
    .sort({ startTime: 1 })
    .limit(50)
    .populate("cid", "name title description")
    .populate("locationId", "name branchName address location")
    .populate("coachId", "coachName phoneNumber email");

  if (assignedClassDocs.length === 0) {
    assignedClassDocs = await ScheduledClass.find(coachIdFilter)
      .sort({ startTime: -1 })
      .limit(20)
      .populate("cid", "name title description")
      .populate("locationId", "name branchName address location")
      .populate("coachId", "coachName phoneNumber email");
    assignedClassDocs.reverse();
  }

  const assignedClasses = assignedClassDocs.map((cls: any) => {
    const start = new Date(cls.startTime);
    const end = new Date(cls.endTime);
    const isPast = end.getTime() < cairoNow.getTime();
    const isToday = isSameCairoDay(start, cairoNow);
    const status = isToday ? "today" : isPast ? "completed" : "upcoming";

    return {
      scheduledClassId: cls._id.toString(),
      classTitle: cls.cid?.title || cls.cid?.name || cls.className || "Class Session",
      startTime: cls.startTime.toISOString(),
      endTime: cls.endTime.toISOString(),
      location: cls.locationId?.name || cls.locationId?.branchName || "Main Branch",
      leadCoaches: Array.isArray(cls.coachId)
        ? cls.coachId.map((c: any) => c.coachName || "Coach").join(", ")
        : cls.coachName || "Lead Coach",
      status,
      shadowAttendanceConfirmed: Boolean(cls.shadowCoachAttendance?.confirmed),
      shadowAttendanceConfirmedAt: cls.shadowCoachAttendance?.confirmedAt
        ? cls.shadowCoachAttendance.confirmedAt.toISOString()
        : undefined,
      shadowAttendanceConfirmedBy: cls.shadowCoachAttendance?.confirmedByCoachName,
    };
  });

  return new SuccessResponse("My shadow checklist retrieved", {
    ...progress,
    assignedClasses,
    currentMonth: {
      phaseNumber: currentPhaseNum,
      title: currentPhaseData?.title || "",
      guidelines: currentPhaseData?.guidelines || "",
      isPhaseComplete: currentPhaseData?.isPhaseComplete || false,
      totalCount: currentMonthTotal,
      completedCount: currentMonthDone,
      progressPercent: currentMonthPercent,
      checkedItems,
      remainingItems,
    },
  }).send(res);
});

/**
 * PATCH /api/coach/managing/classes/:scid/shadow-coach
 * Allows managing coaches to assign, update, or remove a shadow coach for an existing scheduled class.
 * Body: { shadowCoachId?: string | null }
 */
export const assignClassShadowCoach = asyncHandler(async (req: Request, res: Response) => {
  const coachReq = req as CoachAuthRequest;
  const { scid } = req.params;
  const { shadowCoachId } = req.body;

  if (!scid || !Types.ObjectId.isValid(scid)) {
    throw new BadRequestError("INVALID_ID", "Invalid scheduled class ID format");
  }

  const updated = await SchedulerService.editClass(
    { shadowCoachId: shadowCoachId === "none" || !shadowCoachId ? null : shadowCoachId },
    scid,
    null,
    coachReq.userRole
  );

  return new SuccessResponse("Shadow coach assigned to class successfully", updated).send(res);
});

/**
 * GET /api/coach/managing/classes/upcoming
 * Returns upcoming scheduled classes with lead coaches, location, and currently assigned shadow coach.
 * Allows managing coaches to quickly browse classes and assign shadow coaches.
 */
export const getUpcomingClassesForAssignment = asyncHandler(async (req: Request, res: Response) => {
  const { date } = req.query;

  let query: any = {};
  if (date && typeof date === "string" && date.trim()) {
    const startOfDay = startOfDateCairo(date.trim());
    const endOfDay = endOfDateCairo(date.trim());
    query.startTime = { $gte: startOfDay, $lte: endOfDay };
  } else {
    const startOfDay = startOfDateCairo(new Date());
    query.startTime = { $gte: startOfDay };
  }

  const classes = await ScheduledClass.find(query)
    .sort({ startTime: 1 })
    .limit(100)
    .populate("cid", "name title description category")
    .populate("locationId", "name branchName address location")
    .populate("coachId", "coachName email phone profilePicture")
    .populate("shadowCoachId", "coachName email phone profilePicture shadowCategory currentPhase");

  return new SuccessResponse("Upcoming classes retrieved", classes).send(res);
});

/**
 * PATCH /api/coach/classes/:scid/shadow-attendance
 * Lead coach or managing coach confirms/unconfirms attendance for a Studio shadow coach.
 */
export const markClassShadowAttendance = asyncHandler(async (req: Request, res: Response) => {
  const coachReq = req as CoachAuthRequest;
  const { scid } = req.params;
  const { attended, notes } = req.body;

  if (!scid || !Types.ObjectId.isValid(scid)) {
    throw new BadRequestError("INVALID_ID", "Invalid class ID format");
  }
  if (typeof attended !== "boolean") {
    throw new BadRequestError("INVALID_ATTENDED", "attended must be a boolean");
  }

  const cls = await ScheduledClass.findById(scid);
  if (!cls) {
    throw new NotFoundError("CLASS_NOT_FOUND", "Class not found", { scid });
  }
  if (!cls.shadowCoachId) {
    throw new NotFoundError("NO_SHADOW_COACH", "This class does not have an assigned shadow coach", { scid });
  }

  const isAssignedLeadCoach = await isAssignedLeadCoachOfClass(cls, coachReq);
  const isManaging = coachReq.userRole === "managing_coach";
  if (!isAssignedLeadCoach && !isManaging) {
    throw new ForbiddenError(
      "INSUFFICIENT_PERMISSIONS",
      "Only the lead coach of this class or a managing coach can mark shadow coach attendance"
    );
  }

  const viewerCoach = await Coach.findById(coachReq.coachDocId);
  let signerName = viewerCoach?.coachName;
  if (!signerName && coachReq.coachId) {
    const userDoc = await User.findById(coachReq.coachId).select("name");
    signerName = userDoc?.name;
  }

  const updated = await ShadowCoachService.markStudioAttendance(
    scid,
    attended,
    { _id: coachReq.coachDocId, coachName: signerName || "Lead Coach" },
    notes
  );

  return new SuccessResponse("Shadow coach attendance updated", updated).send(res);
});

/**
 * PATCH /api/coach/managing/shadow-coaches/:coachId/category
 * Updates a shadow coach's classification category.
 */
export const updateManagingShadowCoachCategory = asyncHandler(async (req: Request, res: Response) => {
  const { coachId } = req.params;
  const { shadowCategory } = req.body;

  if (!coachId || !Types.ObjectId.isValid(coachId)) {
    throw new BadRequestError("INVALID_ID", "Invalid coach ID format");
  }
  if (!isValidShadowCategory(shadowCategory)) {
    throw new BadRequestError("INVALID_SHADOW_CATEGORY", "Invalid shadow coach category");
  }

  const updated = await ShadowCoachService.updateShadowCategory(coachId, shadowCategory);
  return new SuccessResponse("Shadow coach category updated", updated).send(res);
});

/**
 * GET /api/coach/pt-shadow-coaches
 * Lists active Personal Training (PT) shadow coaches so PT coaches can log shadowed hours.
 */
export const getPtShadowCoaches = asyncHandler(async (_req: Request, res: Response) => {
  const list = await ShadowCoachService.listPtShadowCoaches();
  return new SuccessResponse("PT shadow coaches retrieved", list).send(res);
});

/**
 * GET /api/coach/pt-shadow-clients
 * Lists clients for the logged-in PT coach (or all active members for managing coach).
 */
export const getPtShadowClients = asyncHandler(async (req: Request, res: Response) => {
  const coachReq = req as CoachAuthRequest;
  const search = typeof req.query.search === "string" ? req.query.search.trim().toLowerCase() : "";

  const clientsRes = await CoachService.getClients(coachReq.coachDocId, {
    status: "all",
    limit: 200,
    page: 1,
    search: search || undefined,
  });

  const clients = (clientsRes.clients || []).map((c) => ({
    memberId: c.memberId,
    name: c.name,
    phoneNumber: c.phoneNumber,
  }));

  return new SuccessResponse("PT shadow clients retrieved", clients).send(res);
});

/**
 * GET /api/coach/pt-shadow-logs
 * Lists PT shadow logs (filtered by shadowCoachId, or own logs if shadow_coach, or leadCoachId).
 */
export const getPtShadowLogs = asyncHandler(async (req: Request, res: Response) => {
  const coachReq = req as CoachAuthRequest;
  const shadowCoachId = typeof req.query.shadowCoachId === "string" ? req.query.shadowCoachId : undefined;
  const clientId = typeof req.query.clientId === "string" ? req.query.clientId : undefined;

  if (coachReq.userRole === "shadow_coach") {
    const logs = await ShadowCoachService.listPtShadowLogs({
      shadowCoachId: coachReq.coachDocId.toString(),
      clientId,
    });
    return new SuccessResponse("PT shadow logs retrieved", logs).send(res);
  }

  const isManager = ["managing_coach", "management", "branch_admin"].includes(coachReq.userRole || "");
  const logs = await ShadowCoachService.listPtShadowLogs({
    shadowCoachId,
    leadCoachId: isManager ? undefined : coachReq.coachDocId,
    clientId,
  });

  return new SuccessResponse("PT shadow logs retrieved", logs).send(res);
});

/**
 * POST /api/coach/pt-shadow-logs
 * Lead PT coach (or managing coach) logs shadowed hours for a PT shadow coach with a client.
 */
export const createPtShadowLog = asyncHandler(async (req: Request, res: Response) => {
  const coachReq = req as CoachAuthRequest;
  if (coachReq.userRole === "shadow_coach") {
    throw new ForbiddenError("INSUFFICIENT_PERMISSIONS", "Shadow coaches cannot log their own PT hours");
  }

  const { shadowCoachId, clientId, sessionDate, hours, notes } = req.body;
  if (!shadowCoachId || !clientId || !sessionDate || hours === undefined) {
    throw new BadRequestError(
      "MISSING_FIELDS",
      "shadowCoachId, clientId, sessionDate, and hours are required"
    );
  }

  const viewerCoach = await Coach.findById(coachReq.coachDocId);
  let leadCoachName = viewerCoach?.coachName;
  if (!leadCoachName && coachReq.coachId) {
    const userDoc = await User.findById(coachReq.coachId).select("name");
    leadCoachName = userDoc?.name;
  }

  const created = await ShadowCoachService.createPtShadowLog({
    shadowCoachId,
    leadCoachDocId: coachReq.coachDocId,
    leadCoachName: leadCoachName || "PT Coach",
    loggedByUserId: coachReq.coachId,
    clientId,
    sessionDate,
    hours: Number(hours),
    notes,
  });

  return new SuccessResponse("PT shadow hours logged", created).send(res);
});

/**
 * DELETE /api/coach/pt-shadow-logs/:logId
 * Deletes a PT shadow log (logger or managing coach).
 */
export const deletePtShadowLog = asyncHandler(async (req: Request, res: Response) => {
  const coachReq = req as CoachAuthRequest;
  const { logId } = req.params;
  const result = await ShadowCoachService.deletePtShadowLog(logId, {
    userId: coachReq.coachId,
    role: coachReq.userRole,
  });
  return new SuccessResponse("PT shadow log deleted", result).send(res);
});

