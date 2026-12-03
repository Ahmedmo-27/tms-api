/**
 * sync-indexes.ts
 *
 * Audits and synchronizes Mongoose schema indexes against MongoDB collections.
 * Defaults to --dry-run (read-only diff). Use --apply to create missing indexes
 * additively, and optionally --drop-extra to drop redundant/unmanaged indexes.
 *
 * Usage:
 *   npm run sync-indexes                  # dry-run on dev.env
 *   npm run sync-indexes:apply            # additive createIndexes() on dev.env
 *   npx ts-node ./src/scripts/sync-indexes.ts --apply --drop-extra
 *   npx ts-node ./src/scripts/sync-indexes.ts --prod          # dry-run on prod.env
 */

import dotenv from "dotenv";
import path from "path";
import mongoose, { Model } from "mongoose";

import ChallengeRecord from "../models/challengeRecord";
import { CharityPlace } from "../models/charityPlace";
import Class from "../models/class";
import Coach from "../models/coach";
import CoachNotification from "../models/coachNotification";
import DailyAttendance from "../models/dailyAttendance";
import DeductionLog from "../models/deductionLog";
import MemberNote from "../models/memberNote";
import EmailLog from "../models/emailLog";
import FreezeRequest from "../models/freezeRequest";
import Location from "../models/location";
import Member from "../models/member";
import NonUserBooking from "../models/nonUserBookings";
import NonUserPackage from "../models/nonUserPackage";
import NotificationLog from "../models/notificationLog";
import { NotificationTemplate } from "../models/notificationTemplate";
import Order from "../models/order";
import OwedPtSession from "../models/owedPtSession";
import Package from "../models/package";
import Payment from "../models/payment";
import Product from "../models/product";
import PromoCode from "../models/promoCode";
import RamadanPost from "../models/ramadanPost";
import ReceivedEmail from "../models/receivedEmail";
import Refund from "../models/refund";
import Reservation from "../models/reservation";
import Schedule from "../models/schedule";
import ScheduledClass from "../models/scheduledClass";
import ShadowCoachProgress from "../models/shadowCoachProgress";
import SpaceMaintenanceLog from "../models/spaceMaintenanceLog";
import Ticket from "../models/ticket";
import TicketCategory from "../models/ticketCategory";
import User from "../models/user";
import WaitlistEntry from "../models/waitlistEntry";

export const ALL_MODELS: Model<any>[] = [
  ChallengeRecord,
  CharityPlace as unknown as Model<any>,
  Class,
  Coach,
  CoachNotification,
  DailyAttendance,
  DeductionLog,
  MemberNote,
  EmailLog,
  FreezeRequest,
  Location,
  Member,
  NonUserBooking,
  NonUserPackage,
  NotificationLog,
  NotificationTemplate,
  Order,
  OwedPtSession,
  Package,
  Payment,
  Product,
  PromoCode,
  RamadanPost,
  ReceivedEmail,
  Refund,
  Reservation,
  Schedule,
  ScheduledClass,
  ShadowCoachProgress,
  SpaceMaintenanceLog,
  Ticket,
  TicketCategory,
  User,
  WaitlistEntry,
];

export interface IndexSyncOptions {
  apply: boolean;
  dropExtra: boolean;
}

export interface ModelSyncReport {
  modelName: string;
  collectionName: string;
  toCreateCount: number;
  toDropCount: number;
  toCreate: unknown[];
  toDrop: string[];
  dropped: string[];
  created: boolean;
  error?: string;
}

async function checkDailyAttendanceDuplicates(): Promise<number> {
  const dupes = await DailyAttendance.aggregate([
    { $group: { _id: "$date", count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 10 },
  ]);
  return dupes.length;
}

export async function syncModelIndexes(
  models: Model<any>[],
  options: IndexSyncOptions,
): Promise<ModelSyncReport[]> {
  const reports: ModelSyncReport[] = [];

  for (const model of models) {
    const report: ModelSyncReport = {
      modelName: model.modelName,
      collectionName: model.collection.collectionName,
      toCreateCount: 0,
      toDropCount: 0,
      toCreate: [],
      toDrop: [],
      dropped: [],
      created: false,
    };

    try {
      const diff = await model.diffIndexes();
      report.toCreate = diff.toCreate ?? [];
      report.toDrop = (diff.toDrop ?? []).map((item: any) =>
        typeof item === "string" ? item : item?.name ?? JSON.stringify(item),
      );
      report.toCreateCount = report.toCreate.length;
      report.toDropCount = report.toDrop.length;

      if (options.apply) {
        if (options.dropExtra && report.toDrop.length > 0) {
          report.dropped = await model.cleanIndexes();
        }
        if (report.toCreateCount > 0) {
          await model.createIndexes();
          report.created = true;
        }
      }
    } catch (err) {
      report.error = (err as Error).message;
    }

    reports.push(report);
  }

  return reports;
}

function parseCliFlags(argv: string[]): IndexSyncOptions {
  const apply = argv.includes("--apply");
  const dropExtra = argv.includes("--drop-extra");
  if (dropExtra && !apply) {
    throw new Error("--drop-extra requires --apply");
  }
  return { apply, dropExtra };
}

async function main() {
  const useProd = process.argv.includes("--prod");
  const envFile = useProd ? "prod.env" : "dev.env";
  dotenv.config({ path: path.join(__dirname, "../../", envFile) });

  const options = parseCliFlags(process.argv.slice(2));
  const modeLabel = !options.apply
    ? "DRY-RUN"
    : options.dropExtra
      ? "APPLY (CREATE + DROP EXTRA)"
      : "APPLY (ADDITIVE ONLY)";

  console.log(`--- MongoDB Index Sync [${modeLabel}] (${envFile}) ---`);
  const mongoUri = process.env.MONGO_URI;
  if (!mongoUri) {
    throw new Error(`MONGO_URI is not defined in ${envFile}`);
  }
  await mongoose.connect(mongoUri, { autoIndex: false });

  const dailyDupes = await checkDailyAttendanceDuplicates();
  if (dailyDupes > 0) {
    console.warn(
      `WARNING: Detected ${dailyDupes}+ duplicate date groups in dailyattendances; unique index on { date: 1 } will fail until deduplicated.`,
    );
  }

  const reports = await syncModelIndexes(ALL_MODELS, options);

  let totalCreate = 0;
  let totalDrop = 0;
  let totalErrors = 0;

  for (const r of reports) {
    totalCreate += r.toCreateCount;
    totalDrop += r.toDropCount;
    if (r.error) totalErrors += 1;

    if (r.toCreateCount > 0 || r.toDropCount > 0 || r.error) {
      console.log(`\n[${r.modelName}] (${r.collectionName})`);
      if (r.toCreateCount > 0) {
        const label = r.created ? "Created" : options.apply ? "Pending/Failed" : "To create";
        console.log(
          `  ${label} (${r.toCreateCount}): ${JSON.stringify(r.toCreate)}`,
        );
      }
      if (r.toDropCount > 0) {
        const label = r.dropped.length > 0 ? "Dropped" : "Extra in DB";
        console.log(
          `  ${label} (${r.toDropCount}): ${r.toDrop.join(", ")}`,
        );
      }
      if (r.error) {
        console.error(`  ERROR: ${r.error}`);
      }
    }
  }

  console.log(
    `\nSummary: ${reports.length} models checked | pending creates: ${totalCreate} | extra/unmanaged in DB: ${totalDrop} | errors: ${totalErrors}`,
  );

  await mongoose.disconnect();
  if (totalErrors > 0) {
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Index sync failed:", err);
    process.exit(1);
  });
}
