import { Request, Response } from "express";
import { AuthRequest } from "../../middlewares/auth.middleware";
import { SuccessResponse } from "../../core/ApiResponse";
import asyncHandler from "../../utils/asyncHandler";
import { CardCheckInService } from "../../services/card-checkin-service";
import { invalidateMemberReadCache } from "../../cache/response-cache";

function staffIdOf(req: Request): string | undefined {
  const id = (req as AuthRequest).user?._id;
  return id ? String(id) : undefined;
}

/**
 * POST /admin/checkin/scan {code, locationId, door?: "ENTRANCE" | "CLASS"}
 * Called for each card tap (by the access-control connector, or a desk reader).
 * door is the reader that was tapped; it defaults to the entrance.
 * A refused check-in (no package, too late…) is a normal result with status
 * FAILED. HTTP errors are only for an unknown or revoked card, or a branch
 * that does not use cards.
 */
export const scanAccessCard = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const { code, locationId, door } = req.body ?? {};
    const result = await CardCheckInService.scanCard({
      code,
      locationId: typeof locationId === "string" ? locationId : "",
      door,
      io: req.app.get("io"),
    });
    if (result.status === "SUCCESS") invalidateMemberReadCache(result.member.uid);
    new SuccessResponse("Card scanned", result).send(res);
  },
);

/** GET /admin/checkin/entries?locationId=&date=YYYY-MM-DD */
export const listCardEntries = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const entries = await CardCheckInService.listEntries(
      String(req.query.locationId ?? ""),
      typeof req.query.date === "string" ? req.query.date : undefined,
    );
    new SuccessResponse("Card entries", entries).send(res);
  },
);

/** POST /admin/checkin/entries/:id/resolve {key}: staff answer for the member. */
export const resolveCardEntry = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const result = await CardCheckInService.resolveEntry({
      entryId: req.params.id,
      key: req.body?.key,
      resolvedBy: "STAFF",
      staffId: staffIdOf(req),
      io: req.app.get("io"),
    });
    invalidateMemberReadCache(result.member.uid);
    new SuccessResponse("Check-in recorded", result).send(res);
  },
);

/** POST /admin/checkin/entries/:id/cancel */
export const cancelCardEntry = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    await CardCheckInService.cancelEntry(req.params.id, req.app.get("io"));
    new SuccessResponse("Check-in dismissed").send(res);
  },
);

/** GET /admin/members/:uid/access-cards */
export const listMemberAccessCards = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const cards = await CardCheckInService.listMemberCards(req.params.uid);
    new SuccessResponse("Access cards", cards).send(res);
  },
);

/** POST /admin/members/:uid/access-cards {code?} */
export const issueMemberAccessCard = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const card = await CardCheckInService.issueCard({
      uid: req.params.uid,
      code: req.body?.code,
      staffId: staffIdOf(req),
    });
    new SuccessResponse("Access card issued", card).send(res);
  },
);

/** DELETE /admin/access-cards/:cardId {reason?} */
export const revokeAccessCard = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const card = await CardCheckInService.revokeCard({
      cardId: req.params.cardId,
      staffId: staffIdOf(req),
      reason: req.body?.reason,
    });
    new SuccessResponse("Access card revoked", card).send(res);
  },
);
