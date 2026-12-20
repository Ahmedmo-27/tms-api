import logger from "../config/logger";
import { IPayment } from "../models/payment";
import { sendPaymentToRentalSystem } from "../services/egygap-erp-service";

/** Runs in the background: a slow or failing ERP must not delay or undo a paid purchase. */
export function syncPaymentToErp(payment: IPayment): void {
  Promise.resolve(sendPaymentToRentalSystem(payment)).catch((err) =>
    logger.error(`Failed to send payment ${payment._id} to ERP`, err),
  );
}
