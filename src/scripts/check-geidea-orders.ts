/**
 * READ-ONLY. Lists orders Geidea was paid for that have no payment in our database.
 * Reads production: needs prod.env with the database and Geidea settings.
 *
 *   npx ts-node src/scripts/check-geidea-orders.ts --days=29
 */
import dotenv from "dotenv";
import path from "path";
dotenv.config({ path: path.join(__dirname, "../../prod.env") });

import mongoose from "mongoose";
import Payment from "../models/payment";
import { GeideaReconciliationService as Geidea } from "../services/geidea-reconciliation-service";

async function main() {
  const days = Number(process.argv.find((a) => a.startsWith("--days="))?.slice(7) ?? 29);
  if (!(days > 0 && days <= 29)) throw new Error("--days must be 1 to 29: Geidea allows 30 days and we add one");
  const uri = process.env.MONGO_URI;
  if (!uri || !process.env.GEIDEA_URL) throw new Error("prod.env needs MONGO_URI and GEIDEA_URL");
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, readPreference: "secondaryPreferred" });

  const paid = await Geidea.listPaidOrders(new Date(Date.now() - days * 864e5), new Date());
  const missing = await Geidea.withoutPayment(paid);
  const longRefs = paid.filter((o) => /_\d{13}$/.test(o.merchantReferenceId)).length;
  console.log(`${paid.length} paid orders in ${days} days; ${missing.length} have no payment in our database.`);
  console.log(`${longRefs} package payments came from the current app (reference ends in a timestamp).`);

  // The app confirms within seconds, so a typical gap of 2 or 3 hours means Geidea's times are not UTC
  const recorded = await Payment.find({ orderId: { $in: paid.map((o) => o.orderId) } }).select("orderId paymentTime").lean();
  const paidAt = new Map(paid.map((o) => [o.orderId, o.paidAt.getTime()]));
  const gaps = recorded
    .map((p) => Math.round((new Date(p.paymentTime).getTime() - paidAt.get(p.orderId!)!) / 60000))
    .sort((a, b) => a - b);
  console.log(`Typical gap between Geidea's time and ours: ${gaps[gaps.length >> 1] ?? "unknown"} minutes (should be near 0).`);

  for (const order of missing) {
    const { scid, pkgId, candidates } = await Geidea.identify(order.merchantReferenceId);
    console.log([
      order.paidAt.toISOString(), `EGP ${order.amount}`, order.merchantReferenceId || "no reference", `order ${order.orderId}`,
      scid ? "drop-in" : pkgId ? "package" : "unknown item", `accounts: ${candidates.join(", ") || "none"}`,
    ].join(" | "));
  }
}

main()
  .catch((err) => { console.error(err.message); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
