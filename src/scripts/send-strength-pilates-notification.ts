import dotenv from "dotenv";
import path from "path";

// 1. Determine environment before importing modules that depend on env vars
const args = process.argv.slice(2);
const isDev = args.includes("--dev");
const isApply = args.includes("--apply");
const includePast = args.includes("--include-past");
const envFile = isDev ? "dev.env" : "prod.env";

dotenv.config({ path: path.join(__dirname, `../../${envFile}`) });

import mongoose, { Types } from "mongoose";
import * as admin from "firebase-admin";
import { formatInTimeZone } from "date-fns-tz";
import Class from "../models/class";
import ScheduledClass from "../models/scheduledClass";
import "../models/location";
import User from "../models/user";
import { CAIRO_TZ } from "../utils/timezone";

// Ensure Firebase Admin is initialized
function ensureFirebaseInitialized() {
  if (!admin.apps.length) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_BASE64;
    if (!raw || raw === "FILL_IN") {
      throw new Error(`FIREBASE_SERVICE_ACCOUNT_BASE64 not found or not set in ${envFile}`);
    }
    const serviceAccountKey = JSON.parse(Buffer.from(raw, "base64").toString());
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccountKey),
    });
  }
}

// Parse command line arguments
function getArgValue(flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index !== -1 && index + 1 < args.length) {
    return args[index + 1];
  }
  return undefined;
}

const DEFAULT_CLASS_NAME = "Strength x Pilates";
const DEFAULT_TITLE = "THE MIND SPACE.";
const DEFAULT_BODY =
  "Festive Strength x Pilates alert! 🎄✨ Try your best to wear red, white, or green to our session and celebrate the Christmas spirit together";

const classNameFilter = getArgValue("--class-name") || DEFAULT_CLASS_NAME;
const customTitle = getArgValue("--title") || DEFAULT_TITLE;
const customBody = getArgValue("--body") || DEFAULT_BODY;
const scidFilter = getArgValue("--scid");
const testPhone = getArgValue("--test-phone");
const testToken = getArgValue("--test-token");
const shouldCleanupInvalid = args.includes("--cleanup-invalid") || isApply;

const FCM_MAX_TOKENS = 500;

function chunkTokens(tokens: string[], size: number): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < tokens.length; i += size) {
    chunks.push(tokens.slice(i, i + size));
  }
  return chunks;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function main() {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`
Usage: npx ts-node src/scripts/send-strength-pilates-notification.ts [options]

Options:
  --apply                Actually dispatch notifications to Firebase (default is dry-run preview)
  --dev                  Use dev.env instead of prod.env
  --prod                 Use prod.env (default)
  --class-name "<name>"  Class title to match (default: "${DEFAULT_CLASS_NAME}")
  --scid <id>            Target only a specific ScheduledClass ID
  --include-past         Include past scheduled classes (default: upcoming only, startTime >= now)
  --test-phone <phone>   Send only to the user with the specified phone number (e.g. 01222222222)
  --test-token <token>   Send directly to a specific FCM device token
  --title "<title>"      Override notification title (default: "${DEFAULT_TITLE}")
  --body "<body>"        Override notification body
  --cleanup-invalid      Remove expired/invalid FCM tokens from DB (enabled automatically on --apply)
  -h, --help             Show this help screen
`);
    return;
  }

  console.log("=".repeat(80));
  console.log("TMS CLASS BOOKING PUSH NOTIFICATION SCRIPT");
  console.log("=".repeat(80));
  console.log(`Environment       : ${envFile}`);
  console.log(`Mode              : ${isApply ? "🚀 APPLY (LIVE SEND)" : "🔍 DRY RUN (Preview only)"}`);
  console.log(`Notification Title: ${customTitle}`);
  console.log(`Notification Body : ${customBody}`);
  if (testPhone) {
    console.log(`Target Filter     : Single test user with phone ${testPhone}`);
  } else if (testToken) {
    console.log(`Target Filter     : Single direct FCM token`);
  } else if (scidFilter) {
    console.log(`Target Filter     : Booked members of ScheduledClass ${scidFilter}`);
  } else {
    console.log(
      `Target Filter     : Booked members of "${classNameFilter}" (${includePast ? "all dates" : "upcoming sessions only"})`
    );
  }
  console.log("=".repeat(80));

  ensureFirebaseInitialized();

  const mongoUri = process.env.MONGO_URI;
  if (!mongoUri) {
    console.error(`❌ MONGO_URI is missing in ${envFile}!`);
    process.exit(1);
  }

  console.log("\nConnecting to MongoDB...");
  await mongoose.connect(mongoUri);
  console.log("✅ Connected to MongoDB.");

  let recipientTokens: string[] = [];
  let targetedUsersCount = 0;

  if (testToken) {
    recipientTokens = [testToken.trim()];
    targetedUsersCount = 1;
    console.log(`\nDirect test token provided: ${testToken.substring(0, 30)}...`);
  } else if (testPhone) {
    const user = await User.findOne({ phoneNumber: testPhone.trim() }).select(
      "name phoneNumber role fcmTokens"
    );
    if (!user) {
      console.log(`\n⚠️ No user found with phone number ${testPhone}. Exiting.`);
      await mongoose.disconnect();
      return;
    }
    targetedUsersCount = 1;
    recipientTokens = [
      ...new Set(
        (user.fcmTokens ?? []).filter((t): t is string => typeof t === "string" && t.trim() !== "")
      ),
    ];
    console.log(`\nTest user: ${user.name} (${user.phoneNumber}) — ${recipientTokens.length} token(s).`);
  } else {
    // 1. Find matching Class definitions
    let scheduledQuery: Record<string, any> = {};

    if (scidFilter) {
      if (!Types.ObjectId.isValid(scidFilter)) {
        throw new Error(`Invalid --scid ObjectId: ${scidFilter}`);
      }
      scheduledQuery._id = new Types.ObjectId(scidFilter);
    } else {
      const flexiblePattern = escapeRegex(classNameFilter.trim()).replace(/\\\s+/g, "\\s*");
      const classRegex = new RegExp(`^${flexiblePattern}$`, "i");
      const matchingClasses = await Class.find({ title: classRegex }).select("_id title category");

      if (matchingClasses.length === 0) {
        // Fallback to partial match if exact regex yields nothing
        const partialRegex = new RegExp(flexiblePattern, "i");
        const partialMatches = await Class.find({ title: partialRegex }).select("_id title category");
        if (partialMatches.length === 0) {
          console.log(`\n⚠️ No Class found matching "${classNameFilter}". Exiting.`);
          await mongoose.disconnect();
          return;
        }
        matchingClasses.push(...partialMatches);
      }

      console.log(`\nMatched ${matchingClasses.length} Class definition(s):`);
      matchingClasses.forEach((c) => {
        console.log(`  - ${c.title} (${c.category}) [cid: ${c._id}]`);
      });

      scheduledQuery.cid = { $in: matchingClasses.map((c) => c._id) };
      if (!includePast) {
        scheduledQuery.startTime = { $gte: new Date() };
      }
    }

    // 2. Find matching ScheduledClass sessions
    const scheduledClasses = await ScheduledClass.find(scheduledQuery)
      .populate("cid", "title")
      .populate("locationId", "name")
      .sort({ startTime: 1 })
      .lean();

    if (scheduledClasses.length === 0) {
      console.log("\n⚠️ No matching scheduled classes found. Exiting.");
      await mongoose.disconnect();
      return;
    }

    console.log(`\nFound ${scheduledClasses.length} scheduled session(s):`);
    const bookedUserIdSet = new Set<string>();

    for (const sc of scheduledClasses) {
      const classTitle = (sc.cid as any)?.title ?? "Unknown Class";
      const locationName = (sc.locationId as any)?.name ?? "Unknown Location";
      const cairoTime = formatInTimeZone(new Date(sc.startTime), CAIRO_TZ, "EEE, MMM d yyyy 'at' h:mm a");
      const bookedCount = (sc.bookedMembers ?? []).length;

      console.log(
        `  - [${sc._id}] ${classTitle} | ${cairoTime} (${CAIRO_TZ}) | ${locationName} | ${bookedCount} booked`
      );

      for (const booking of sc.bookedMembers ?? []) {
        if (booking?.uid) {
          bookedUserIdSet.add(String(booking.uid));
        }
      }
    }

    const bookedUserIds = [...bookedUserIdSet].map((id) => new Types.ObjectId(id));
    console.log(`\nTotal unique booked members across session(s): ${bookedUserIds.length}`);

    if (bookedUserIds.length === 0) {
      console.log("\n⚠️ No booked members found in the matched session(s). Exiting.");
      await mongoose.disconnect();
      return;
    }

    // 3. Look up Users and their FCM tokens
    const users = await User.find({ _id: { $in: bookedUserIds } }).select(
      "name phoneNumber role fcmTokens"
    );

    const usersWithTokens = users.filter(
      (u) => Array.isArray(u.fcmTokens) && u.fcmTokens.some((t) => typeof t === "string" && t.trim() !== "")
    );
    const usersWithoutTokens = users.filter(
      (u) => !Array.isArray(u.fcmTokens) || !u.fcmTokens.some((t) => typeof t === "string" && t.trim() !== "")
    );

    targetedUsersCount = usersWithTokens.length;

    console.log(`Booked members with active FCM tokens   : ${usersWithTokens.length}`);
    console.log(`Booked members WITHOUT FCM tokens       : ${usersWithoutTokens.length}`);

    console.log("\nTarget members preview:");
    users.forEach((u, i) => {
      const tokenCount = (u.fcmTokens ?? []).filter((t) => typeof t === "string" && t.trim() !== "").length;
      console.log(
        `  [${i + 1}] ${u.name} (${u.phoneNumber}) — ${tokenCount > 0 ? `${tokenCount} token(s)` : "NO FCM TOKEN"}`
      );
    });

    const allTokens = usersWithTokens.flatMap((u) => u.fcmTokens ?? []);
    recipientTokens = [
      ...new Set(allTokens.filter((t): t is string => typeof t === "string" && t.trim() !== "")),
    ];
  }

  console.log(`\nTotal valid, unique FCM device tokens: ${recipientTokens.length}`);

  if (recipientTokens.length === 0) {
    console.log("\n⚠️ No registered device tokens found. Exiting.");
    await mongoose.disconnect();
    return;
  }

  const chunks = chunkTokens(recipientTokens, FCM_MAX_TOKENS);
  console.log(`Tokens split into ${chunks.length} batch(es) (max ${FCM_MAX_TOKENS} per batch).`);

  if (!isApply) {
    console.log("\n" + "#".repeat(80));
    console.log("ℹ️  DRY RUN COMPLETE — NO NOTIFICATIONS WERE SENT");
    console.log("#".repeat(80));
    console.log(`If you run this with --apply, ${recipientTokens.length} device(s) will receive:`);
    console.log(`  TITLE: ${customTitle}`);
    console.log(`  BODY : ${customBody}`);
    console.log("\nTo test sending to a single user first, run:");
    console.log(
      `  npx ts-node src/scripts/send-strength-pilates-notification.ts ${isDev ? "--dev " : ""}--test-phone <PHONE_NUMBER> --apply`
    );
    console.log("\nTo send to all booked Strength x Pilates members, run:");
    console.log(
      `  npx ts-node src/scripts/send-strength-pilates-notification.ts ${isDev ? "--dev " : ""}--apply`
    );
    console.log("#".repeat(80) + "\n");
    await mongoose.disconnect();
    return;
  }

  // Apply mode: send notifications
  console.log("\n" + "=".repeat(80));
  console.log("🚀 SENDING PUSH NOTIFICATIONS...");
  console.log("=".repeat(80));

  let totalSuccessful = 0;
  let totalFailed = 0;
  const invalidTokens: string[] = [];

  const dataPayload: Record<string, string> = {
    type: "ANNOUNCEMENT",
    category: "CLASS_ALERT",
    className: classNameFilter,
    title: customTitle,
    body: customBody,
    sentAt: new Date().toISOString(),
  };

  for (let bIndex = 0; bIndex < chunks.length; bIndex++) {
    const batch = chunks[bIndex];
    console.log(`\nSending Batch ${bIndex + 1}/${chunks.length} (${batch.length} tokens)...`);

    const message: admin.messaging.MulticastMessage = {
      tokens: batch,
      notification: {
        title: customTitle,
        body: customBody,
      },
      data: dataPayload,
      android: {
        priority: "high" as const,
        notification: {
          sound: "default",
          channelId: "default",
          priority: "high" as const,
        },
      },
      apns: {
        headers: {
          "apns-priority": "10",
        },
        payload: {
          aps: {
            sound: "default",
            badge: 1,
            contentAvailable: true,
          },
        },
      },
    };

    try {
      const response = await admin.messaging().sendEachForMulticast(message);
      totalSuccessful += response.successCount;
      totalFailed += response.failureCount;

      console.log(` Batch ${bIndex + 1} result: ${response.successCount} succeeded, ${response.failureCount} failed.`);

      if (response.failureCount > 0) {
        response.responses.forEach((resp, idx) => {
          if (!resp.success) {
            const errorCode = resp.error?.code;
            if (
              errorCode === "messaging/registration-token-not-registered" ||
              errorCode === "messaging/invalid-registration-token"
            ) {
              invalidTokens.push(batch[idx]);
            }
          }
        });
      }
    } catch (err: any) {
      console.error(`❌ Batch ${bIndex + 1} fatal send error:`, err?.message || err);
      totalFailed += batch.length;
    }
  }

  // Cleanup invalid tokens from DB if any were found
  if (shouldCleanupInvalid && invalidTokens.length > 0) {
    console.log(`\n🧹 Cleaning up ${invalidTokens.length} expired/invalid FCM token(s) from database...`);
    try {
      const updateResult = await User.updateMany(
        { fcmTokens: { $in: invalidTokens } },
        { $pull: { fcmTokens: { $in: invalidTokens } } }
      );
      console.log(` Cleaned up invalid tokens across ${updateResult.modifiedCount} user record(s).`);
    } catch (err: any) {
      console.error("⚠️ Failed to clean up invalid tokens:", err?.message || err);
    }
  }

  console.log("\n" + "=".repeat(80));
  console.log("BROADCAST RESULTS SUMMARY");
  console.log("=".repeat(80));
  console.log(`Target Users Count : ${targetedUsersCount}`);
  console.log(`Total Tokens Sent  : ${recipientTokens.length}`);
  console.log(`Successfully Sent  : ${totalSuccessful}`);
  console.log(`Failed Tokens      : ${totalFailed}`);
  if (invalidTokens.length > 0) {
    console.log(`Stale/Invalid Tokens: ${invalidTokens.length} (cleaned up from DB)`);
  }
  console.log("=".repeat(80) + "\n");

  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error("\n❌ Fatal script error:", err);
  try {
    await mongoose.disconnect();
  } catch {}
  process.exit(1);
});
