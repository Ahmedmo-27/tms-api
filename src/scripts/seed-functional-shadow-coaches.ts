import crypto from "crypto";
import fs from "fs";
import mongoose from "mongoose";
import User from "../models/user";
import Coach from "../models/coach";
import { ShadowCoachService } from "../services/shadow-coach-service";
import { ShadowCategory } from "../utils/shadowCoachCategories";
import { describeMongoTarget, resolveScriptMongoUri } from "./script-db";

interface ShadowCoachSeedInput {
  name: string;
  phoneNumber: string;
  email?: string;
  password?: string;
  shadowCategory?: ShadowCategory;
}

const SHADOW_COACHES: ShadowCoachSeedInput[] = [
  { name: "Hla Osman", phoneNumber: "01101439542" },
  { name: "Kareem Mounir", phoneNumber: "01064214047" },
  { name: "Malak Sharkawy", phoneNumber: "01000054778" },
  { name: "Jomana Ismail", phoneNumber: "01000850001" },
  { name: "Maha Issa", phoneNumber: "01228862345" },
  { name: "Khaled Mohy", phoneNumber: "01095083743" },
];

function generateRandomEmail(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ".")
    .replace(/^\.+|\.+$/g, "");
  const suffix = crypto.randomBytes(3).toString("hex");
  return `${slug}.${suffix}@themindspace.fit`;
}

function generatePassword(length = 12): string {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnopqrstuvwxyz";
  const digits = "23456789";
  const symbols = "!@#$%&*";
  const all = upper + lower + digits + symbols;

  const chars = [
    upper[crypto.randomInt(upper.length)],
    lower[crypto.randomInt(lower.length)],
    digits[crypto.randomInt(digits.length)],
    symbols[crypto.randomInt(symbols.length)],
  ];

  while (chars.length < length) {
    chars.push(all[crypto.randomInt(all.length)]);
  }

  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }

  return chars.join("");
}

async function runDuplicateCheck(entries: ShadowCoachSeedInput[]) {
  for (const entry of entries) {
    const last10 = entry.phoneNumber.slice(-10);
    const phoneRegex = new RegExp(`${last10.split("").join("\\s*")}$`);
    const users = await User.find({ phoneNumber: phoneRegex })
      .select("_id name phoneNumber email role")
      .lean();
    const coaches = await Coach.find({ phoneNumber: phoneRegex })
      .select("_id coachName phoneNumber userId isShadowCoach shadowCategory")
      .lean();

    console.log(
      JSON.stringify({
        name: entry.name,
        phoneNumber: entry.phoneNumber,
        userCount: users.length,
        coachCount: coaches.length,
        users,
        coaches,
      })
    );
  }
}

async function runCheck(entries: ShadowCoachSeedInput[]) {
  for (const entry of entries) {
    const existingUser = await User.findOne({ phoneNumber: entry.phoneNumber })
      .select("_id name phoneNumber email role")
      .lean();
    const existingCoach = await Coach.findOne({
      $or: [{ phoneNumber: entry.phoneNumber }, { coachName: entry.name }],
    })
      .select("_id coachName phoneNumber userId isShadowCoach shadowCategory")
      .lean();

    console.log(
      JSON.stringify({
        name: entry.name,
        phoneNumber: entry.phoneNumber,
        existingUser: existingUser || null,
        existingCoach: existingCoach || null,
      })
    );
  }
}

async function seedCoaches(entries: ShadowCoachSeedInput[]) {
  const results: Array<{
    name: string;
    phoneNumber: string;
    email: string;
    password: string;
    userAction: string;
    coachAction: string;
    userId: string;
    coachId: string;
  }> = [];

  for (const entry of entries) {
    const email = entry.email || generateRandomEmail(entry.name);
    const password = entry.password || generatePassword();
    const shadowCategory: ShadowCategory = entry.shadowCategory || "FUNCTIONAL_TRAINING";

    let user = await User.findOne({ phoneNumber: entry.phoneNumber });
    let userAction = "created";

    if (user) {
      userAction = `updated (was ${user.role})`;
      user.role = "shadow_coach";
      user.name = entry.name;
      if (!user.email) {
        user.email = email;
      }
      user.password = password;
      await user.save();
    } else {
      user = new User({
        name: entry.name,
        phoneNumber: entry.phoneNumber,
        email,
        password,
        role: "shadow_coach",
      });
      await user.save();
    }

    let coach = await Coach.findOne({
      $or: [
        { userId: user._id },
        { phoneNumber: entry.phoneNumber },
        { coachName: entry.name },
      ],
    });
    let coachAction = "created";

    if (coach) {
      coachAction = "updated";
      coach.coachName = entry.name;
      coach.phoneNumber = entry.phoneNumber;
      coach.userId = user._id as mongoose.Types.ObjectId;
      coach.canViewPtReports = false;
      coach.isShadowCoach = true;
      coach.shadowCategory = shadowCategory;
      coach.currentPhase = coach.currentPhase || 1;
      coach.trainingStartDate = coach.trainingStartDate || new Date();
      await coach.save();
    } else {
      coach = await Coach.create({
        coachName: entry.name,
        phoneNumber: entry.phoneNumber,
        userId: user._id,
        canViewPtReports: false,
        isShadowCoach: true,
        shadowCategory,
        currentPhase: 1,
        trainingStartDate: new Date(),
      });
    }

    await ShadowCoachService.initializeProgress(
      coach._id as mongoose.Types.ObjectId,
      user._id as mongoose.Types.ObjectId,
      null,
      shadowCategory
    );

    results.push({
      name: entry.name,
      phoneNumber: entry.phoneNumber,
      email: user.email || email,
      password,
      userAction,
      coachAction,
      userId: String(user._id),
      coachId: String(coach._id),
    });
  }

  console.log("SEED_RESULTS_START");
  console.log(JSON.stringify(results, null, 2));
  console.log("SEED_RESULTS_END");
}

async function main() {
  const args = process.argv.slice(2);
  const isCheck = args.includes("--check");
  const isDupCheck = args.includes("--check-duplicates");
  const jsonArgIndex = args.indexOf("--credentials-json");
  const fileArgIndex = args.indexOf("--credentials-file");
  let entries = SHADOW_COACHES;

  if (fileArgIndex !== -1 && args[fileArgIndex + 1]) {
    const raw = fs.readFileSync(args[fileArgIndex + 1], "utf8");
    entries = JSON.parse(raw) as ShadowCoachSeedInput[];
  } else if (jsonArgIndex !== -1 && args[jsonArgIndex + 1]) {
    const parsed = JSON.parse(args[jsonArgIndex + 1]) as ShadowCoachSeedInput[];
    entries = parsed;
  }

  const mongoUri = resolveScriptMongoUri();
  console.log(`Connecting to ${describeMongoTarget(mongoUri)}...`);
  await mongoose.connect(mongoUri);

  try {
    if (isDupCheck) {
      await runDuplicateCheck(entries);
    } else if (isCheck) {
      await runCheck(entries);
    } else {
      await seedCoaches(entries);
    }
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error("Failed:", err);
  process.exit(1);
});
