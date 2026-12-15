import dotenv from "dotenv";
import path from "path";

const isProd = process.argv.includes("--prod");
dotenv.config({ path: path.join(__dirname, isProd ? "../../prod.env" : "../../dev.env") });

import mongoose from "mongoose";
import { formatInTimeZone } from "date-fns-tz";
import connectDB from "../config/db";
import User from "../models/user";
import Member from "../models/member";
import Package from "../models/package";
import Class from "../models/class";
import Location from "../models/location";
import ScheduledClass from "../models/scheduledClass";
import { SchedulerService } from "../services/scheduler-service";
import { CAIRO_TZ } from "../utils/timezone";

const DEFAULT_PHONE = "01222222222";
const DEFAULT_PASSWORD = "tms@member";

function getPhoneArg(): string {
  const idx = process.argv.indexOf("--phone");
  if (idx !== -1 && process.argv[idx + 1]) {
    return process.argv[idx + 1].trim();
  }
  return DEFAULT_PHONE;
}

async function main() {
  const phoneNumber = getPhoneArg();

  console.log("=".repeat(80));
  console.log(`TMS Class-Cancelled Live Push Notification Test Script (${isProd ? "PROD" : "DEV"})`);
  console.log("=".repeat(80));

  await connectDB();

  // 1. Verify User
  let user = await User.findOne({ phoneNumber });
  if (!user) {
    if (isProd) {
      console.error(`[ERROR] User with phoneNumber ${phoneNumber} not found in prod.env.`);
      await mongoose.disconnect();
      process.exit(1);
    }
    user = await User.create({
      phoneNumber,
      password: DEFAULT_PASSWORD,
      name: "TMS Test Member",
      email: `member${phoneNumber}@test.local`,
      role: "member",
      fcmTokens: [],
    });
    console.log(`[USER] Created user: ${user.name} (${phoneNumber})`);
  } else {
    console.log(`[USER] Found user: ${user.name} (${user.phoneNumber}, ID: ${user._id})`);
  }

  const fcmTokens = (user.fcmTokens ?? []).filter(
    (t) => typeof t === "string" && t.trim().length > 0,
  );
  console.log(`[FCM] Registered device tokens count: ${fcmTokens.length}`);

  if (fcmTokens.length === 0) {
    console.log("\n" + "!".repeat(80));
    console.log("NO FCM TOKEN FOUND FOR THIS USER IN THE DATABASE!");
    console.log("To receive the push notification on your device/emulator:");
    console.log("   1. Open The Mind Space app.");
    console.log(`   2. Log in with Phone Number: ${phoneNumber} / Password: ${DEFAULT_PASSWORD}`);
    console.log("   3. Re-run: npx ts-node src/scripts/send-class-cancelled-test-notification.ts");
    console.log("!".repeat(80) + "\n");
  } else {
    console.log(`[FCM] Active device token: ${fcmTokens[0].substring(0, 30)}...`);
  }

  // 2. Verify / Create Member Document
  let member = await Member.findOne({ uid: user._id });
  if (!member) {
    member = await Member.create({
      uid: user._id,
      packages: [],
      bookings: [],
      attendance: [],
      isActive: true,
    });
    console.log(`[MEMBER] Created Member record for user ID ${user._id}`);
  }

  const originalPackagesSnapshot = member.packages.map((p) =>
    typeof (p as any).toObject === "function" ? (p as any).toObject() : { ...p },
  );

  // 3. Find an actual Package and Class in the DB
  const realPackage = await Package.findOne({
    status: { $ne: "DEPRECATED" },
    category: { $in: ["STUDIO", "FITNESS", "CLASS", "MIXED"] },
    opensClasses: { $exists: true, $not: { $size: 0 } },
  });

  if (!realPackage) {
    console.error("[ERROR] No real active package found in the database.");
    await mongoose.disconnect();
    process.exit(1);
  }

  const locationId = realPackage.locationId || (await Location.findOne())?._id;
  if (!locationId) {
    console.error("[ERROR] No location found in the database.");
    await mongoose.disconnect();
    process.exit(1);
  }

  // 4. Ensure member has this package active with sessions (in dev)
  let memberPkg = member.packages.find(
    (p) =>
      String(p.pkgId) === String(realPackage._id) &&
      p.status === "ACTIVE" &&
      p.remainingClasses > 0,
  );

  if (!memberPkg && !isProd) {
    await Member.updateOne(
      { uid: user._id },
      {
        $push: {
          packages: {
            pkgId: realPackage._id,
            name: realPackage.name,
            pkgStartDate: new Date(Date.now() - 24 * 60 * 60 * 1000),
            pkgEndDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
            status: "ACTIVE",
            remainingClasses: 10,
            adjustmentHistory: [],
            locationId,
          },
        },
      },
    );
    member = (await Member.findOne({ uid: user._id }))!;
    memberPkg = member.packages.find((p) => String(p.pkgId) === String(realPackage._id));
  }

  const sessionsBefore = memberPkg?.remainingClasses ?? 0;
  console.log(`[MEMBER PACKAGE] "${realPackage.name}" remaining classes before: ${sessionsBefore}`);

  // 5. Select an actual class covered by this package
  const actualClassDoc = await Class.findById(realPackage.opensClasses[0]);
  if (!actualClassDoc) {
    console.error("[ERROR] Could not find linked class document.");
    await mongoose.disconnect();
    process.exit(1);
  }

  // 6. Create a future ScheduledClass (tomorrow) and book the member into it
  const startTime = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const endTime = new Date(startTime.getTime() + 60 * 60 * 1000);

  const scheduledClass = await ScheduledClass.create({
    cid: actualClassDoc._id,
    locationId,
    startTime,
    endTime,
    availableSlots: 9,
    bookedMembers: [
      {
        uid: user._id,
        method: realPackage.name,
        packageName: realPackage.name,
        bookingTime: new Date(),
      },
    ],
    scans: [],
  });

  await Member.updateOne(
    { uid: user._id },
    {
      $push: {
        bookings: {
          scid: scheduledClass._id,
          bookingTime: new Date(),
          isDropIn: false,
        },
      },
    },
  );

  const dateStr = formatInTimeZone(startTime, CAIRO_TZ, "EEE, MMM d");
  const timeStr = formatInTimeZone(startTime, CAIRO_TZ, "h:mm a");

  console.log(`\n[SCHEDULED CLASS] Created & booked test class:`);
  console.log(`   ID        : ${scheduledClass._id}`);
  console.log(`   Class     : ${actualClassDoc.title}`);
  console.log(`   When      : ${dateStr} at ${timeStr} (Cairo time)`);

  // 7. Cancel the class via SchedulerService.cancelClass
  console.log(`\n[TRIGGER] Running SchedulerService.cancelClass("${scheduledClass._id}")...`);
  await SchedulerService.cancelClass(String(scheduledClass._id));

  // Restore original packages in --prod so the test member's package balance is untouched
  if (isProd) {
    await Member.updateOne({ uid: user._id }, { $set: { packages: originalPackagesSnapshot } });
  }

  // 8. Verify DB state after cancellation
  const deletedClass = await ScheduledClass.findById(scheduledClass._id);
  const updatedMember = await Member.findOne({ uid: user._id });
  const stillBooked = updatedMember?.bookings.some(
    (b) => String(b.scid) === String(scheduledClass._id),
  );
  const updatedPkg = updatedMember?.packages.find(
    (p) => String(p.pkgId) === String(realPackage._id),
  );

  console.log("\n" + "=".repeat(80));
  console.log("RESULT SUMMARY");
  console.log("=".repeat(80));
  console.log(`ScheduledClass deleted : ${deletedClass === null}`);
  console.log(`Member booking removed : ${!stillBooked}`);
  console.log(`Remaining classes after: ${updatedPkg?.remainingClasses ?? "N/A"}`);

  if (fcmTokens.length > 0) {
    console.log(`\nPush notification dispatched via Firebase Cloud Messaging:`);
    console.log(`   Title : Class Cancelled`);
    console.log(`   Body  : Unfortunately your ${actualClassDoc.title} on ${dateStr} at ${timeStr} has been cancelled. See you very soon 🙏🏻`);
  } else {
    console.log(`\nBackend cancellation logic succeeded (no FCM token on user to receive push).`);
  }
  console.log("=".repeat(80));

  await mongoose.disconnect();
}

main().catch((err) => {
  console.error("Error executing script:", err);
  process.exit(1);
});
