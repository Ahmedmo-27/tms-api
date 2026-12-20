import axios from "axios";
import { Types } from "mongoose";
import logger from "../config/logger";
import {
  invalidateMemberPackageCache,
  invalidateMemberReadCache,
} from "../cache/response-cache";
import Package from "../models/package";
import Payment from "../models/payment";
import ScheduledClass from "../models/scheduledClass";
import User from "../models/user";
import { syncPaymentToErp } from "../utils/erp-sync";
import { toFullId } from "../utils/package-alias";
import { BookingsService } from "./bookings-service";
import { NotificationsService } from "./notifications-service";
import { PaymentsService } from "./payments-service";
import { SubscriptionsService } from "./subscriptions-service";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const PAGE = 100;

/** <class or package id><last 4 of user id>, or <package id>_<last 4>_<timestamp>. */
const REFERENCE = /^([0-9a-f]{24}|[0-9A-Za-z]{16})_?([0-9a-f]{4})(?:_\d{13})?$/;

export interface PaidOrder {
  orderId: string;
  merchantReferenceId: string;
  amount: number;
  paidAt: Date;
}

/**
 * The app tells us about a payment only after its gateway page closes cleanly.
 * This asks Geidea for paid orders we never heard about and finishes them.
 */
export class GeideaReconciliationService {
  private static running = false;
  private static reported = new Set<string>();

  /** Every paid, unrefunded order in the period, recorded here or not. */
  static async listPaidOrders(from: Date, to: Date): Promise<PaidOrder[]> {
    const day = (time: number) => new Date(time).toISOString().slice(0, 10);
    const raw = new Map<string, any>();
    for (let skip = 0; ; ) {
      const { data } = await PaymentsService.geidea.get("/order", {
        params: {
          // A day wider each side, as Geidea's days are not UTC days, but it refuses a future date
          FromDate: day(from.getTime() - DAY),
          ToDate: day(Math.min(to.getTime() + DAY, Date.now())),
          Status: "Success",
          Skip: skip,
          Take: PAGE,
        },
      });
      // An error body also answers 200; reading it as "no orders" would hide it
      if (!Array.isArray(data?.orders))
        throw new Error(`Geidea order search failed: ${data?.detailedResponseMessage ?? "no orders list"}`);
      // Its totalCount only counts this page, so read on until a page is empty
      if (!data.orders.length) break;
      const before = raw.size;
      for (const o of data.orders) raw.set(String(o.orderId), o);
      if (raw.size === before) throw new Error("Geidea order search keeps returning the same page");
      skip += data.orders.length;
    }
    return [...raw.values()]
      .filter((o) => o.orderId && o.status === "Success" && (o.currency ?? "EGP") === "EGP" && !(o.totalRefundedAmount > 0))
      .map((o) => {
        const time = String(o.updatedDate ?? o.createdDate);
        return {
          orderId: String(o.orderId),
          merchantReferenceId: String(o.merchantReferenceId ?? ""),
          amount: Number(o.totalAmount),
          paidAt: new Date(/Z$|[+-]\d\d:\d\d$/.test(time) ? time : `${time}Z`),
        };
      })
      .filter((o) => o.paidAt >= from && o.paidAt <= to);
  }

  static async withoutPayment(orders: PaidOrder[]): Promise<PaidOrder[]> {
    const known = new Set(
      await Payment.distinct("orderId", { orderId: { $in: orders.map((o) => o.orderId) } }),
    );
    return orders.filter((o) => !known.has(o.orderId));
  }

  /** What was bought and every account whose id ends the way the reference does. */
  static async identify(merchantReferenceId: string): Promise<{
    scid?: string;
    pkgId?: string;
    candidates: string[];
  }> {
    const match = REFERENCE.exec(merchantReferenceId);
    if (!match) return { candidates: [] };
    const id = String(toFullId(match[1]));
    const [cls, pkg, users] = await Promise.all([
      ScheduledClass.exists({ _id: id }),
      Package.exists({ _id: id }),
      User.aggregate<{ _id: Types.ObjectId }>([
        { $match: { role: { $in: ["member", "user"] } } },
        { $match: { $expr: { $eq: [{ $substrBytes: [{ $toString: "$_id" }, 20, 4] }, match[2]] } } },
        { $project: { _id: 1 } },
      ]),
    ]);
    return {
      scid: cls ? id : undefined,
      pkgId: pkg ? id : undefined,
      candidates: users.map((u) => String(u._id)),
    };
  }

  static async run(now = new Date()): Promise<void> {
    if (GeideaReconciliationService.running) return;
    GeideaReconciliationService.running = true;
    try {
      // The app gets 10 minutes to confirm on its own first
      const paid = await GeideaReconciliationService.listPaidOrders(
        new Date(now.getTime() - DAY),
        new Date(now.getTime() - 10 * MINUTE),
      );
      for (const order of await GeideaReconciliationService.withoutPayment(paid)) {
        try {
          await GeideaReconciliationService.settle(order, now);
        } catch (err) {
          logger.error(`Could not settle paid Geidea order ${order.orderId}; the next run retries it`, err);
        }
      }
    } finally {
      GeideaReconciliationService.running = false;
    }
  }

  private static async settle(order: PaidOrder, now: Date): Promise<void> {
    const { merchantReferenceId: ref, orderId } = order;
    const { scid, pkgId, candidates } = await GeideaReconciliationService.identify(ref);
    if (!scid && !pkgId) {
      // Not sold by this database, such as a payment link or another environment
      if (!GeideaReconciliationService.reported.has(orderId)) {
        GeideaReconciliationService.reported.add(orderId);
        logger.error(`Paid Geidea order ${orderId} (${ref}) matches no class or package; check it by hand`);
      }
      return;
    }

    const uid = candidates.length === 1 ? candidates[0] : undefined;
    // Later than this the desk has probably dealt with it, so only report it
    const fresh = now.getTime() - order.paidAt.getTime() <= 2 * HOUR;
    let reason = uid ? "FOUND_LATE" : `MEMBER UNCLEAR: ${candidates.join(", ") || "no match"}`;
    if (uid && fresh) {
      try {
        if (scid) await BookingsService.bookDropIn(uid, scid, ref);
        else await SubscriptionsService.subscribeToPackage(uid, pkgId!, now.toISOString(), "APP", ref);
      } catch (err) {
        if (axios.isAxiosError(err)) throw err;
        reason = (err as { code?: string }).code ?? "ERROR";
      }
      invalidateMemberReadCache(uid);
      invalidateMemberPackageCache(uid);
    }

    // The purchase above saves its own payment, completed or refused
    const saved = await Payment.findOne({ orderId });
    if (saved) {
      if (/NOT FULFILLED/.test(saved.note ?? "")) return;
      logger.info(`Completed paid Geidea order ${orderId} that the app never confirmed`, { uid, scid, pkgId });
      await NotificationsService.notifyUsers(
        [uid!],
        "Payment received",
        scid ? "Your payment went through and your class is booked." : "Your payment went through and your package is active.",
      ).catch((err) => logger.warn("Could not notify member of a completed payment", err));
      return;
    }

    const payment = await PaymentsService.savePayment(
      uid, order.amount, "APP", scid ? "DROPIN" : "PACKAGE", undefined, orderId, ref,
      scid ? new Types.ObjectId(scid) : undefined,
      pkgId ? new Types.ObjectId(pkgId) : undefined,
      order.paidAt.toISOString(),
      `PAID BUT NOT FULFILLED (${reason}) - refund or rebook`,
      uid ? undefined : "Unclear app payment",
    );
    syncPaymentToErp(payment);
    logger.error("Member paid but was not given the purchase", { orderId, ref, uid, reason });
  }
}
