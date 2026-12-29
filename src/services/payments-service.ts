import Payment from "../models/payment";
import Refund, { IRefund } from "../models/refund";
import Member from "../models/member";
import { ClientSession, Types } from "mongoose";
import axios from "axios";
import { ApiError, BadRequestError, ConflictError, NotFoundError } from "../core/ApiError";
import { IPayment } from "../models/payment";

export interface UpdatePaymentInput {
  amount?: number;
  paymentMethod?: "APP" | "VISA" | "CASH" | "INSTAPAY" | "VALU" | "PAYMENT_LINK" | "DEDUCTED" | "COACHERA";
  paymentTime?: Date | string;
  purpose?:
    | "DROPIN"
    | "PACKAGE"
    | "WALKIN"
    | "NON_USER_BOOKING"
    | "NON_USER_PACKAGE"
    | "ONLINE_CLASS"
    | "OTHER";
  note?: string;
  nonMemberName?: string;
  nonMemberPhone?: string;
  locationId?: string | Types.ObjectId;
}
import logger from "../config/logger";
import { refundPaymentToRentalSystem } from "./egygap-erp-service";
import { syncPaymentToErp } from "../utils/erp-sync";
import { startOfDay, endOfDay, startOfMonth, endOfMonth } from "date-fns";
import { buildCairoDateRangeQuery } from "../utils/date-range-query";
import { resolveOpenGymPaymentPurposeLabel } from "../utils/open-gym-payment-purpose";
import { resolvePtPaymentPurposeLabel } from "../utils/pt-payment-purpose";
import { locationIdScalarQuery, locationIdsArrayQuery, toObjectId } from "../utils/location-scope";
import { getMainBranchLocationId } from "../utils/app-package-location";

export type PaymentListEntry = IPayment & {
  entryType?: "REFUND" | "CASHOUT";
  isMoneyOut?: boolean;
  refundId?: Types.ObjectId;
  linkedPaymentId?: Types.ObjectId | null;
  paymentLabel?: string | null;
};

function mapRefundToPaymentEntry(refund: IRefund): PaymentListEntry {
  const isCashOut = refund.type === "CASHOUT";

  return {
    _id: refund._id as Types.ObjectId,
    uid: refund.memberId ?? undefined,
    nonMemberName: isCashOut ? "Cash Out" : (refund.memberName ?? ""),
    nonMemberPhone: "",
    // Negative amount so daily revenue totals subtract cash outs and refunds
    amount: -refund.amount,
    paymentMethod: "CASH",
    paymentTime: refund.createdAt,
    purpose: "OTHER",
    isRefunded: !isCashOut,
    refundReason: refund.reason,
    note: refund.reason,
    entryType: refund.type,
    isMoneyOut: true,
    refundId: refund._id as Types.ObjectId,
    linkedPaymentId: refund.paymentId,
    locationId: refund.locationId ?? undefined,
  } as PaymentListEntry;
}

type GeideaTransaction = {
  type?: string;
  status?: string;
  codes?: {
    acquirerMessage?: string | null;
    responseMessage?: string | null;
    detailedResponseMessage?: string | null;
  } | null;
};

type GeideaOrder = {
  orderId?: string;
  currency?: string;
  totalAmount?: number;
  status?: string;
  detailedStatus?: string;
  transactions?: GeideaTransaction[] | null;
};

/**
 * Bank / gateway reason for the latest failed transaction on a Geidea order
 * (e.g. "Insufficient funds"), so the app can tell the member why it failed
 * instead of a generic message.
 */
export function getGeideaDeclineReason(order?: GeideaOrder): string | null {
  const failed = (order?.transactions ?? []).filter(
    (t) => t?.status && t.status.toLowerCase() !== "success",
  );
  const last = failed[failed.length - 1];
  const reason =
    last?.codes?.detailedResponseMessage ||
    last?.codes?.acquirerMessage ||
    last?.codes?.responseMessage;
  return reason ? String(reason).trim() || null : null;
}

/** Also blocks query objects such as {"$ne": null} sent in place of a string. */
function assertMerchantReference(value: unknown): void {
  if (typeof value !== "string" || !value.trim()) {
    throw new BadRequestError("INVALID_PAYMENT", "Payment reference is required");
  }
}

export class PaymentsService {
  static token = Buffer.from(
    `${process.env.GEIDEA_MERCHANT_KEY}:${process.env.GEIDEA_API_PASSWORD}`
  ).toString("base64");
  static geidea = axios.create({
    baseURL: process.env.GEIDEA_URL,
    // The app gives up after 15s, so answer before that
    timeout: 10_000,
    withCredentials: true,
    headers: {
      Authorization: `Basic ${this.token}`,
      "Content-Type": "application/json",
    },
  });

  static async getPayments(
    dateString?: string,
    month?: number,
    year?: number,
    locationId?: string | null,
    startDate?: string,
    endDate?: string,
  ): Promise<PaymentListEntry[]> {
    const paymentQuery = buildCairoDateRangeQuery(
      "paymentTime",
      dateString,
      month,
      year,
      startDate,
      endDate
    );
    const refundQuery = {
      ...buildCairoDateRangeQuery(
        "createdAt",
        dateString,
        month,
        year,
        startDate,
        endDate
      ),
      // Include ALL refunds (both standalone and linked to a payment) so each
      // refund appears as its own negative row alongside the original purchase.
    };

    if (locationId) {
      const mainBranchId = await getMainBranchLocationId();
      const isMainBranch =
        Boolean(mainBranchId) &&
        locationId.toString() === mainBranchId?.toString();

      if (isMainBranch) {
        const cairoBranchFilter = {
          $or: [
            locationIdScalarQuery(locationId),
            { locationId: { $exists: false } },
            { locationId: null },
          ],
        };
        Object.assign(paymentQuery, cairoBranchFilter);
        Object.assign(refundQuery, cairoBranchFilter);
      } else {
        Object.assign(paymentQuery, locationIdScalarQuery(locationId));
        Object.assign(refundQuery, locationIdScalarQuery(locationId));
      }
    }

    const [payments, refunds] = await Promise.all([
      Payment.find(paymentQuery)
        // Lean rows skip the model's own clean-up, so leave credentials out here.
        .populate({ path: "uid", select: "-password -tokens -resetCode -fcmTokens" })
        .populate("locationId")
        .populate({
          path: "scid",
          populate: [
            { path: "cid", populate: { path: "locations" } },
            { path: "locationId" },
          ],
        })
        .populate({
          path: "pkgId",
          select: "name category renewalPeriod locationId",
          populate: { path: "locationId" },
        })
        .lean(),
      Refund.find(refundQuery)
        .populate("memberId", "name phoneNumber email")
        .populate("locationId")
        .sort({ createdAt: -1 })
        .lean(),
    ]);

    const purposeLabels: Record<string, string> = {
      DROPIN: "Drop-in",
      PACKAGE: "Package",
      WALKIN: "Walk-in",
      NON_USER_BOOKING: "Non-user booking",
      NON_USER_PACKAGE: "Non-user package",
      ONLINE_CLASS: "Online Class",
      OTHER: "Other",
    };

    function buildPaymentLabel(p: IPayment | any): string {
      const openGymPurpose = resolveOpenGymPaymentPurposeLabel(p);
      const ptPurpose = resolvePtPaymentPurposeLabel(p);
      let itemName: string =
        openGymPurpose ?? ptPurpose ?? purposeLabels[p.purpose] ?? p.purpose;
      if (p.paymentMethod === "COACHERA" || p.purpose === "ONLINE_CLASS") {
        itemName = p.coachName ? `Coach ${p.coachName}` : "Coachera";
      } else if (!openGymPurpose && !ptPurpose && p.purpose === "PACKAGE" && p.pkgId) {
        const pkg = p.pkgId as unknown as { name: string };
        itemName = pkg.name;
      } else if (!openGymPurpose && !ptPurpose && p.scid) {
        const sc = p.scid as unknown as { cid?: { title?: string } };
        if (sc.cid?.title) itemName = sc.cid.title;
      }
      const paymentDate = p.paymentTime instanceof Date ? p.paymentTime : new Date(p.paymentTime);
      const dateStr = !isNaN(paymentDate.getTime())
        ? paymentDate.toLocaleDateString("en-GB", {
            day: "2-digit",
            month: "short",
            year: "numeric",
          })
        : "";
      return `${purposeLabels[p.purpose] ?? p.purpose}: ${itemName} · EGP ${p.amount} · ${dateStr}`;
    }

    // Build a quick lookup map from the already-fetched payments (same date window)
    const paymentMap = new Map<string, any>(
      payments.map((p) => [(p._id as Types.ObjectId | string).toString(), p])
    );

    // First pass: stamp labels for refunds whose linked payment is in the current window
    const missingPaymentIds: Types.ObjectId[] = [];
    const refundEntries = refunds.map((refund: any) => {
      const entry = mapRefundToPaymentEntry(refund);
      if (refund.memberId) {
        entry.uid = refund.memberId as Types.ObjectId;
      }

      if (refund.paymentId) {
        const linked = paymentMap.get(refund.paymentId.toString());
        if (linked) {
          entry.paymentLabel = buildPaymentLabel(linked);
        } else {
          // Linked payment is outside the current date window — resolve later
          missingPaymentIds.push(refund.paymentId);
        }
      }

      return entry;
    });

    // Second pass: fetch any cross-date linked payments in one extra query
    if (missingPaymentIds.length > 0) {
      const extraPayments = await Payment.find({ _id: { $in: missingPaymentIds } })
        .populate({
          path: "scid",
          populate: [
            { path: "cid", populate: { path: "locations" } },
            { path: "locationId" },
          ],
        })
        .populate("pkgId")
        .lean();

      const extraMap = new Map<string, any>(
        extraPayments.map((p) => [(p._id as Types.ObjectId | string).toString(), p])
      );

      for (const entry of refundEntries) {
        if (!entry.paymentLabel && entry.linkedPaymentId) {
          const linked = extraMap.get(entry.linkedPaymentId.toString());
          if (linked) {
            entry.paymentLabel = buildPaymentLabel(linked);
          }
        }
      }
    }

    return ([...payments, ...refundEntries] as PaymentListEntry[]).sort(
      (a, b) =>
        new Date(b.paymentTime).getTime() - new Date(a.paymentTime).getTime()
    );
  }

  static async getExposedPayments(
    dateString?: string,
    month?: number,
    year?: number
  ): Promise<any> {
    const query: Record<string, any> = buildCairoDateRangeQuery(
      "paymentTime",
      dateString,
      month,
      year
    );

    // Fetch all payments with populated package data
    const allPayments = await Payment.find(query)
      .populate("pkgId")
      .select("purpose amount paymentMethod paymentTime isRefunded");

    // Filter out payments where package name contains "PT"
    const filteredPayments = allPayments.filter(payment => {
      // remove deducted from package payments
      if(payment.paymentMethod === "DEDUCTED") return false;

      // If there's no package associated, include the payment
      if (!payment.pkgId) {
        return true;
      }

      // If package exists, check if name contains "PT" (case insensitive)
      const packageName = (payment.pkgId as any).name;
      if (packageName && typeof packageName === 'string') {
        return !packageName.toUpperCase().includes('PT');
      }

      // If package name is not available, include the payment
      return true;
    });

    // Remove the populated pkgId data from the final payments
    const finalPayments = filteredPayments.map(payment => {
      const { pkgId, ...paymentWithoutPkg } = payment.toObject();
      return paymentWithoutPkg;
    });
    let total = 0;
    filteredPayments.forEach((payment) => {
      if (!payment.isRefunded) {
        total = total + payment.amount;
      }
    });
    return {payments: finalPayments, total};
  }

  static async checkPayment(
    merchantReferenceId: string,
    amount: number
  ): Promise<string> {
    assertMerchantReference(merchantReferenceId);
    const response = await this.geidea.get("/order", {
      params: { MerchantReferenceId: merchantReferenceId },
    });
    logger.info(`Geidea response for reference ${merchantReferenceId}:`, response.data);
    const orders: GeideaOrder[] = response.data?.orders || [];

    if (orders.length > 1) {
      logger.warn(
        `Multiple Geidea orders for merchantReferenceId ${merchantReferenceId}: count=${orders.length} totalAmount=${response.data?.totalAmount}`,
      );
    }

    if (orders.length === 0) {
      throw new NotFoundError("INVALID_PAYMENT", "Payment not found");
    }

    const matchingSuccess = orders.filter((order) => {
      if (order.currency && order.currency !== "EGP") return false;
      if (order.totalAmount !== amount) return false;
      return order.status === "Success";
    });

    if (matchingSuccess.length === 0) {
      const first = orders[0];
      if (first.currency && first.currency !== "EGP") {
        throw new BadRequestError(
          "UNSUPPORTED_CURRENCY",
          "All payments should be in egyptian pounds",
        );
      }
      if (first.totalAmount !== amount) {
        throw new BadRequestError(
          "INVALID_PAYMENT_AMOUNT",
          "Payment amount doesn't match required amount",
        );
      }
      const declineReason = getGeideaDeclineReason(first);
      throw new BadRequestError(
        "PAYMENT_FAILED",
        declineReason
          ? `Payment was declined: ${declineReason}`
          : "Payment is not completed",
        declineReason ? { declineReason } : {},
      );
    }

    const orderIds = matchingSuccess
      .map((o) => o.orderId)
      .filter((id): id is string => !!id);

    const alreadySaved = await Payment.find({
      orderId: { $in: orderIds },
    }).select("orderId");
    const usedOrderIds = new Set(
      alreadySaved.map((p) => p.orderId).filter((id): id is string => !!id),
    );

    const unused = matchingSuccess.find(
      (o) => o.orderId && !usedOrderIds.has(o.orderId),
    );
    if (unused?.orderId) {
      return unused.orderId;
    }

    // Every matching Success order is already recorded — caller should fulfill idempotently
    throw new ConflictError(
      "PAYMENT_ALREADY_RECORDED",
      "Payment already recorded for this merchant reference",
      { merchantReferenceId, orderIds },
    );
  }

  /**
   * Money reached Geidea but the booking or package could not be given.
   * Saves the payment so staff can see it and refund or rebook. Never throws.
   */
  static async recordUnfulfilledPayment(params: {
    uid: string;
    amount: number;
    merchantReferenceId: string;
    purpose: "DROPIN" | "PACKAGE";
    /** The refusal that followed the payment. */
    cause: unknown;
    scid?: string;
    pkgId?: string;
    locationId?: string;
  }): Promise<void> {
    const { uid, amount, merchantReferenceId, purpose, cause, scid, pkgId, locationId } = params;
    if (axios.isAxiosError(cause)) {
      // Asking again now would outlast the app's 15s wait
      logger.error(`Geidea unreachable; check payment ${merchantReferenceId} by hand`, { uid, scid, pkgId });
      return;
    }
    const reason = (cause as { code?: string })?.code ?? "ERROR";
    try {
      const orderId = await this.checkPayment(merchantReferenceId, amount);
      const payment = await this.savePayment(
        uid,
        amount,
        "APP",
        purpose,
        undefined,
        orderId,
        merchantReferenceId,
        scid ? new Types.ObjectId(scid) : undefined,
        pkgId ? new Types.ObjectId(pkgId) : undefined,
        undefined,
        `PAID BUT NOT FULFILLED (${reason}) - refund or rebook`,
        undefined,
        undefined,
        locationId,
      );
      logger.error("Member paid but was not given the purchase", {
        paymentId: payment._id,
        uid,
        merchantReferenceId,
        orderId,
        reason,
      });
      syncPaymentToErp(payment);
    } catch (err) {
      if (err instanceof ApiError) {
        // No completed, unrecorded order: the member was not charged
        logger.info(`No unfulfilled payment for ${merchantReferenceId}: ${err.code}`);
        return;
      }
      logger.error(`Could not check or record a possible unfulfilled payment ${merchantReferenceId}`, err);
    }
  }

  /** Non-refunded APP payment already saved for this Geidea merchant reference. */
  static async findPaymentByMerchantReference(
    merchantReferenceId: string,
    purpose?: string,
    maxAgeMinutes?: number,
    /** Who and what was paid for; a reference must not unlock anything else. */
    paidFor: { uid?: string; scid?: string; pkgId?: string } = {},
  ): Promise<IPayment | null> {
    assertMerchantReference(merchantReferenceId);
    const query: Record<string, unknown> = {
      merchantReferenceId,
      isRefunded: { $ne: true },
      ...paidFor,
    };
    if (purpose) query.purpose = purpose;
    if (maxAgeMinutes != null && maxAgeMinutes > 0) {
      query.paymentTime = {
        $gte: new Date(Date.now() - maxAgeMinutes * 60 * 1000),
      };
    }
    return Payment.findOne(query).sort({ paymentTime: -1 });
  }

  static async savePayment(
    uid: string | undefined,
    amount: number,
    paymentMethod: string,
    purpose: string,
    session: ClientSession | undefined,
    orderId?: string,
    merchantReferenceId?: string,
    scid?: Types.ObjectId,
    pkgId?: Types.ObjectId,
    paymentDate?: string,
    note?: string,
    nonMemberName?: string,
    nonMemberPhone?: string,
    locationId?: string,
    coachId?: string | Types.ObjectId,
    coachName?: string,
  ): Promise<IPayment> {
    let resolvedLocationId = locationId;
    if (!resolvedLocationId && (purpose === "PACKAGE" || pkgId)) {
      resolvedLocationId = (await getMainBranchLocationId()) ?? undefined;
    }

    const payment = new Payment({
      uid,
      amount,
      paymentMethod,
      paymentTime: paymentDate ? new Date(paymentDate) : new Date(),
      purpose,
      orderId,
      merchantReferenceId,
      scid,
      pkgId,
      note,
      isRefunded: false,
      nonMemberName,
      nonMemberPhone,
      locationId: resolvedLocationId ? (toObjectId(resolvedLocationId) ?? undefined) : undefined,
      coachId: coachId ? (toObjectId(coachId) ?? undefined) : undefined,
      coachName,
    });
    await payment.save(session ? { session } : {});
    return payment;
  }

  static async refundPayment(
    paymentId: string,
    session: ClientSession,
    refundReason?: string
  ): Promise<void> {
    const update: Record<string, unknown> = { isRefunded: true };
    if (refundReason) {
      update.refundReason = refundReason;
    }
    const result = await Payment.findByIdAndUpdate(
      paymentId,
      {
        $set: update,
      },
      { new: true, session }
    );
    if (!result)
      throw new NotFoundError("PAYMENT_NOT_FOUND", "Payment not found");
      
    // Send refund to ERP
    try {
      await refundPaymentToRentalSystem(result);
    } catch (error) {
      logger.error(`Failed to send refund for payment ${paymentId} to ERP`, error);
      // We do not throw an error here to prevent blocking the refund if ERP is down
    }
  }

  static async updatePayment(
    id: string,
    data: UpdatePaymentInput
  ): Promise<IPayment> {
    const payment = await Payment.findById(id);
    if (!payment) {
      throw new NotFoundError("PAYMENT_NOT_FOUND", "Payment not found", { id });
    }

    if (data.amount !== undefined) {
      payment.amount = data.amount;
    }
    if (data.paymentMethod !== undefined) {
      payment.paymentMethod = data.paymentMethod;
    }
    if (data.paymentTime !== undefined) {
      payment.paymentTime = new Date(data.paymentTime);
    }
    if (data.purpose !== undefined) {
      payment.purpose = data.purpose;
    }
    if (data.note !== undefined) {
      payment.note = data.note;
    }
    if (data.nonMemberName !== undefined) {
      payment.nonMemberName = data.nonMemberName;
    }
    if (data.nonMemberPhone !== undefined) {
      payment.nonMemberPhone = data.nonMemberPhone;
    }
    if (data.locationId !== undefined) {
      const resolvedLoc = data.locationId
        ? (toObjectId(data.locationId as string) ?? undefined)
        : undefined;
      if (resolvedLoc) {
        payment.locationId = resolvedLoc;
      }
    }

    await payment.save();

    const populated = await Payment.findById(payment._id)
      .populate("uid")
      .populate("locationId")
      .populate({
        path: "scid",
        populate: [
          { path: "cid", populate: { path: "locations" } },
          { path: "locationId" },
        ],
      })
      .populate({
        path: "pkgId",
        select: "name category renewalPeriod locationId",
        populate: { path: "locationId" },
      });

    return populated ?? payment;
  }

  static async deletePayment(id: string): Promise<void> {
    const payment = await Payment.findById(id);
    if (!payment) {
      throw new NotFoundError("PAYMENT_NOT_FOUND", "Payment not found", { id });
    }

    if (payment.isRefunded) {
      throw new BadRequestError(
        "CANNOT_DELETE_REFUNDED_PAYMENT",
        "Cannot delete a payment that has been refunded"
      );
    }

    const linkedRefund = await Refund.findOne({ paymentId: payment._id });
    if (linkedRefund) {
      throw new BadRequestError(
        "CANNOT_DELETE_REFUNDED_PAYMENT",
        "Cannot delete a payment that has a linked refund record"
      );
    }

    await Payment.findByIdAndDelete(payment._id);

    try {
      await Member.updateMany(
        { "bookings.paymentId": payment._id },
        { $unset: { "bookings.$.paymentId": "" } }
      );
    } catch (err) {
      logger.warn(`Failed to clean up booking paymentId references for payment ${id}`, err);
    }
  }
}
