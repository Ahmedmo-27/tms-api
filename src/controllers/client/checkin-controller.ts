import { Request, Response } from "express";
import { AuthRequest } from "../../middlewares/auth.middleware";
import { SuccessResponse } from "../../core/ApiResponse";
import asyncHandler from "../../utils/asyncHandler";
import { CardCheckInService } from "../../services/card-checkin-service";
import { invalidateScanReadCache } from "../../cache/response-cache";

function uidOf(req: Request): string {
  return String((req as AuthRequest).user._id);
}

/** GET /member/checkin/pending: the open "what are you attending?" question, or null. */
export const getMyPendingCheckIn = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const pending = await CardCheckInService.getMemberPending(uidOf(req));
    new SuccessResponse("Pending check-in", pending).send(res);
  },
);

/** POST /member/checkin/:entryId/choose {key} */
export const chooseMyCheckIn = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const uid = uidOf(req);
    try {
      const result = await CardCheckInService.resolveEntry({
        entryId: req.params.entryId,
        key: req.body?.key,
        resolvedBy: "MEMBER",
        byUid: uid,
        io: req.app.get("io"),
      });
      new SuccessResponse("Check-in recorded", result).send(res);
    } finally {
      invalidateScanReadCache(uid);
    }
  },
);
