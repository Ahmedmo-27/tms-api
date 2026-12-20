import { Request, Response, NextFunction } from "express";
import logger from "../config/logger";
import ScheduledClass from "../models/scheduledClass";
import { WaitlistService } from "../services/waitlist-service";
import { AuthRequest } from "./auth.middleware";

/**
 * Rewrites availableSlots in the schedule for the member who asked. The app opens
 * the payment gateway from this number alone, so a spot held for the waitlist
 * must read as full to everyone except the member whose turn it is.
 * Place it before the shared schedule cache, so cached bodies are adjusted too.
 */
export function memberSpotAvailability(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const send = res.json.bind(res);
  res.json = ((body: any) => {
    if (res.statusCode !== 200 || !Array.isArray(body?.data) || !body.data.length)
      return send(body);
    adjust(body, (req as AuthRequest).user)
      .catch((err) => {
        logger.error("Could not apply waitlist holds to the schedule", err);
        return body;
      })
      .then(send);
    return res;
  }) as Response["json"];
  next();
}

async function adjust(body: any, user: { _id?: unknown; role?: string }) {
  const uid = String(user._id);
  const classes = await ScheduledClass.find({
    _id: { $in: body.data.map((c: any) => c._id) },
  }).select("availableSlots startTime bookedMembers.uid");
  const access = await WaitlistService.getSpotAccess(classes, uid);
  const slots = new Map<string, number>();
  for (const cls of classes) {
    const id = String(cls._id);
    const { publicSlots, hasTurn } = access.get(id)!;
    // Non-members go straight to payment, so a class they hold must not be sold again
    const alreadyBought =
      user.role === "user" &&
      cls.bookedMembers.some((m) => String(m.uid) === uid);
    slots.set(id, alreadyBought ? 0 : Math.max(publicSlots, hasTurn ? 1 : 0));
  }
  return {
    ...body,
    data: body.data.map((c: any) => ({
      ...c,
      availableSlots: slots.get(String(c._id)) ?? c.availableSlots,
    })),
  };
}
