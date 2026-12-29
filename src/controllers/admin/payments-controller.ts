import asyncHandler from "../../utils/asyncHandler";
import { Request, Response } from "express";
import { SuccessResponse } from "../../core/ApiResponse";
import { PaymentsService } from "../../services/payments-service";
import { BadRequestError, ForbiddenError, InternalError, NotFoundError } from "../../core/ApiError";
import { resolveLocationFilter, normalizeRole, isBranchScopedRole } from "../../utils/location-scope";
import { getMainBranchLocationId } from "../../utils/app-package-location";
import { Types } from "mongoose";
import * as XLSX from "xlsx";
import Payment from "../../models/payment";
import { startOfDateCairo, cairoDayRange } from "../../utils/timezone";
import { buildPaymentsNationalIdExport } from "../../services/payments-national-id-export";

export const getPayments = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const date = req.query.date as string | undefined;
    const startDate = (req.query.startDate || req.query.from) as string | undefined;
    const endDate = (req.query.endDate || req.query.to) as string | undefined;
    const month = req.query.month;
    const year = req.query.year;
    const targetLocationId = resolveLocationFilter(req);

    const payments = await PaymentsService.getPayments(
      date,
      month ? Number(month) : undefined,
      year ? Number(year) : undefined,
      targetLocationId,
      startDate,
      endDate
    );
    new SuccessResponse("Fetched Payments!", payments).send(res);
  }
);

/**
 * Legacy external payments endpoint (not mounted by default).
 * Requires EXPOSED_PAYMENTS_API_KEY from environment — never hardcode keys.
 */
export const exposedGetPayments = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const expectedKey = process.env.EXPOSED_PAYMENTS_API_KEY;
    if (!expectedKey) {
      throw new InternalError(
        "API_KEY_NOT_CONFIGURED",
        "Exposed payments API key is not configured",
      );
    }

    const key = req.query.key;
    const date = req.query.date;
    const month = req.query.month;
    const year = req.query.year;
    if (key !== expectedKey) {
      throw new ForbiddenError("INVALID_API_KEY", "Please provide a valid API key");
    }

    if (
      (year && year !== "" && year !== "2025") ||
      (month && year === "2025" && Number(month) < 11) ||
      (date && new Date(date as string) < new Date("11/1/2025"))
    ) {
      throw new ForbiddenError(
        "INVALID_DATE",
        "Please provide a valid date starting November 2025",
      );
    }

    const payments = await PaymentsService.getExposedPayments(
      date as string,
      month ? Number(month) : undefined,
      year ? Number(year) : undefined
    );
    new SuccessResponse("Fetched Payments!", payments).send(res);
  }
);

export const updatePayment = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params;
    if (!id || !Types.ObjectId.isValid(id)) {
      throw new BadRequestError("INVALID_PAYMENT_ID", "Please provide a valid payment ID");
    }

    const user = (req as any).user;
    const callerRole = normalizeRole(user?.role);
    const userLocationId = user?.locationId?.toString() ?? null;

    if (isBranchScopedRole(callerRole)) {
      if (!userLocationId) {
        throw new ForbiddenError("FORBIDDEN", "No branch assigned to this account");
      }
      const existingPayment = await Payment.findById(id).select("locationId");
      if (!existingPayment) {
        throw new NotFoundError("PAYMENT_NOT_FOUND", "Payment not found");
      }
      const mainBranchId = await getMainBranchLocationId();
      const isMainBranchUser =
        Boolean(mainBranchId) && userLocationId === mainBranchId?.toString();
      const paymentLoc = existingPayment.locationId?.toString() ?? null;
      const isAllowed =
        paymentLoc === userLocationId ||
        (paymentLoc === null && isMainBranchUser);

      if (!isAllowed) {
        throw new ForbiddenError(
          "INSUFFICIENT_PERMISSIONS",
          "You can only edit payments belonging to your assigned branch"
        );
      }
      if (
        req.body?.locationId !== undefined &&
        req.body?.locationId !== null &&
        req.body?.locationId !== "" &&
        req.body?.locationId.toString() !== userLocationId
      ) {
        throw new ForbiddenError(
          "INSUFFICIENT_PERMISSIONS",
          "You cannot reassign payments to another branch"
        );
      }
    }

    const {
      amount,
      paymentMethod,
      paymentTime,
      purpose,
      note,
      nonMemberName,
      nonMemberPhone,
      locationId,
    } = req.body;

    if (amount !== undefined) {
      if (typeof amount !== "number" || isNaN(amount) || amount <= 0) {
        throw new BadRequestError("INVALID_AMOUNT", "Amount must be a positive number");
      }
    }

    const VALID_METHODS = ["APP", "VISA", "CASH", "INSTAPAY", "VALU", "PAYMENT_LINK", "DEDUCTED", "COACHERA"];
    if (paymentMethod !== undefined && !VALID_METHODS.includes(paymentMethod)) {
      throw new BadRequestError(
        "INVALID_PAYMENT_METHOD",
        `Payment method must be one of: ${VALID_METHODS.join(", ")}`
      );
    }

    const VALID_PURPOSES = [
      "DROPIN",
      "PACKAGE",
      "WALKIN",
      "NON_USER_BOOKING",
      "NON_USER_PACKAGE",
      "ONLINE_CLASS",
      "OTHER",
    ];
    if (purpose !== undefined && !VALID_PURPOSES.includes(purpose)) {
      throw new BadRequestError(
        "INVALID_PURPOSE",
        `Purpose must be one of: ${VALID_PURPOSES.join(", ")}`
      );
    }

    if (paymentTime !== undefined) {
      const parsed = new Date(paymentTime);
      if (isNaN(parsed.getTime())) {
        throw new BadRequestError("INVALID_PAYMENT_TIME", "Invalid payment date/time format");
      }
    }

    if (locationId !== undefined && locationId !== null && locationId !== "") {
      if (!Types.ObjectId.isValid(locationId)) {
        throw new BadRequestError("INVALID_LOCATION_ID", "Invalid location ID");
      }
    }

    const effectiveLocationId =
      locationId !== undefined
        ? locationId
        : isBranchScopedRole(callerRole)
        ? userLocationId
        : undefined;

    const updated = await PaymentsService.updatePayment(id, {
      amount,
      paymentMethod,
      paymentTime,
      purpose,
      note,
      nonMemberName,
      nonMemberPhone,
      locationId: effectiveLocationId,
    });

    new SuccessResponse("Payment Updated!", updated).send(res);
  }
);

export const deletePayment = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params;
    if (!id || !Types.ObjectId.isValid(id)) {
      throw new BadRequestError("INVALID_PAYMENT_ID", "Please provide a valid payment ID");
    }

    const user = (req as any).user;
    const callerRole = normalizeRole(user?.role);
    const userLocationId = user?.locationId?.toString() ?? null;

    if (isBranchScopedRole(callerRole)) {
      if (!userLocationId) {
        throw new ForbiddenError("FORBIDDEN", "No branch assigned to this account");
      }
      const existingPayment = await Payment.findById(id).select("locationId");
      if (!existingPayment) {
        throw new NotFoundError("PAYMENT_NOT_FOUND", "Payment not found");
      }
      const mainBranchId = await getMainBranchLocationId();
      const isMainBranchUser =
        Boolean(mainBranchId) && userLocationId === mainBranchId?.toString();
      const paymentLoc = existingPayment.locationId?.toString() ?? null;
      const isAllowed =
        paymentLoc === userLocationId ||
        (paymentLoc === null && isMainBranchUser);

      if (!isAllowed) {
        throw new ForbiddenError(
          "INSUFFICIENT_PERMISSIONS",
          "You can only delete payments belonging to your assigned branch"
        );
      }
    }

    await PaymentsService.deletePayment(id);
    new SuccessResponse("Payment Deleted!", { id }).send(res);
  }
);

export const syncPaymentToCoachera = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params;
    if (!id || !Types.ObjectId.isValid(id)) {
      throw new BadRequestError("INVALID_PAYMENT_ID", "Please provide a valid payment ID");
    }

    const existingPayment = await Payment.findById(id).lean();
    if (!existingPayment) {
      throw new NotFoundError("PAYMENT_NOT_FOUND", "Payment not found");
    }

    const { notifyCoacheraOfPurchase } = await import("../../services/coachera-service");
    const result = await notifyCoacheraOfPurchase({
      payment: existingPayment as any,
      fallbackClient: req.body?.client,
    });

    const updatedPayment = await Payment.findById(id)
      .populate({ path: "uid", select: "-password -tokens -resetCode -fcmTokens" })
      .populate("pkgId")
      .populate("coachId")
      .lean();

    new SuccessResponse(
      result.success
        ? "Payment synced to Coachera!"
        : `Coachera sync status: ${result.status}`,
      {
        result,
        payment: updatedPayment,
      }
    ).send(res);
  }
);

export const exportPaymentsWithNationalId = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const startDate = String(req.query.startDate || "").trim();
    const endDate = String(req.query.endDate || "").trim();
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;

    if (!datePattern.test(startDate) || !datePattern.test(endDate)) {
      throw new BadRequestError(
        "INVALID_DATE_RANGE",
        "startDate and endDate must be provided in YYYY-MM-DD format"
      );
    }

    const start = startOfDateCairo(startDate);
    const { end } = cairoDayRange(endDate);
    if (start >= end) {
      throw new BadRequestError(
        "INVALID_DATE_RANGE",
        "startDate must be before or equal to endDate"
      );
    }

    const { workbook } = await buildPaymentsNationalIdExport({
      startDate: start,
      endDate: end,
      sheetName: "Payments National ID",
    });

    const buffer = XLSX.write(workbook, {
      type: "buffer",
      bookType: "xlsx",
    }) as Buffer;

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="payments-national-id-${startDate}-to-${endDate}.xlsx"`
    );
    res.status(200).send(buffer);
  }
);

