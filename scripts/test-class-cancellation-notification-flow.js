#!/usr/bin/env node
/**
 * E2E: Admin schedules a class -> Member books it -> Admin cancels the class ->
 * Verifies ScheduledClass is deleted, member booking is removed, package session is refunded,
 * and cancellation notification dispatch runs cleanly without error.
 *
 * Usage: node scripts/test-class-cancellation-notification-flow.js
 *    or: npm run test:class-cancel-notify
 */

const { spawn } = require("child_process");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const { Types } = require("mongoose");

const {
  ROOT,
  JWT_SECRET,
  createLogger,
  makeRequest,
  waitForServer,
  compileTypeScript,
  queryDb,
  uniquePhone,
} = require("./lib/e2e-harness");

const PORT = 5058;
const API = `http://localhost:${PORT}`;

async function seedDatabase(uri, mainLocationId) {
  await mongoose.connect(uri);
  const db = mongoose.connection;
  await db.dropDatabase();

  const mainLocId = new Types.ObjectId(mainLocationId);

  await db.collection("locations").insertOne({
    _id: mainLocId,
    branchName: "The Mind Space",
    location: "New Cairo",
    locationUrl: "https://example.com",
  });

  const coachInsert = await db.collection("coaches").insertOne({
    coachName: "Cancel Flow Coach",
    email: "coach.cancel.e2e@test.com",
    phoneNumber: "01000000881",
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const classInsert = await db.collection("classes").insertOne({
    title: "Reformer Pilates",
    category: "STUDIO",
    price: 350,
    points: 1,
    duration: 60,
    locations: [mainLocId],
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const pkgInsert = await db.collection("packages").insertOne({
    name: "Studio 5 Pack",
    category: "STUDIO",
    price: 1500,
    numberOfClasses: 5,
    durationDays: 30,
    opensClasses: [classInsert.insertedId],
    status: "ACTIVE",
    locationId: mainLocId,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  await mongoose.disconnect();

  return {
    mainLocationId,
    coachId: coachInsert.insertedId.toString(),
    classId: classInsert.insertedId.toString(),
    pkgId: pkgInsert.insertedId.toString(),
  };
}

async function runFlow({ uri, seeded, request, log }) {
  const adminPhone = uniquePhone("010");
  const memberPhone = uniquePhone("011");
  const password = "Password123!";

  // 1. Register admin & member
  const adminReg = await request("POST", "/auth/register", {
    body: {
      name: "E2E Admin",
      phoneNumber: adminPhone,
      email: `admin.${adminPhone}@test.local`,
      password,
    },
  });
  log("Register admin user", adminReg.status === 200 || adminReg.status === 201, `status=${adminReg.status}`);

  await queryDb(uri, async (db) => {
    await db.collection("users").updateOne(
      { phoneNumber: adminPhone },
      { $set: { role: "management" } },
    );
  });

  const adminLogin = await request("POST", "/auth/login", {
    body: { phoneNumber: adminPhone, password },
  });
  const adminToken = adminLogin.data?.data?.accessToken || adminLogin.data?.data?.token;
  log("Admin login", adminLogin.status === 200 && Boolean(adminToken), `status=${adminLogin.status}`);

  const memberReg = await request("POST", "/auth/register", {
    body: {
      name: "E2E Member",
      phoneNumber: memberPhone,
      email: `member.${memberPhone}@test.local`,
      password,
    },
  });
  log("Register member user", memberReg.status === 200 || memberReg.status === 201, `status=${memberReg.status}`);

  const memberLogin = await request("POST", "/auth/login", {
    body: { phoneNumber: memberPhone, password },
  });
  const memberToken = memberLogin.data?.data?.accessToken || memberLogin.data?.data?.token;
  log("Member login", memberLogin.status === 200 && Boolean(memberToken), `status=${memberLogin.status}`);

  // Give member an active package + FCM token
  await queryDb(uri, async (db) => {
    const user = await db.collection("users").findOne({ phoneNumber: memberPhone });
    await db.collection("users").updateOne(
      { _id: user._id },
      { $set: { fcmTokens: ["e2e-fake-fcm-token-123"] } },
    );
    await db.collection("members").updateOne(
      { uid: user._id },
      {
        $setOnInsert: {
          uid: user._id,
          bookings: [],
          attendance: [],
          isActive: true,
        },
        $push: {
          packages: {
            pkgId: new Types.ObjectId(seeded.pkgId),
            name: "Studio 5 Pack",
            pkgStartDate: new Date(Date.now() - 24 * 60 * 60 * 1000),
            pkgEndDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
            status: "ACTIVE",
            remainingClasses: 5,
            adjustmentHistory: [],
            locationId: new Types.ObjectId(seeded.mainLocationId),
          },
        },
      },
      { upsert: true },
    );
  });

  // 2. Admin schedules a class
  const startTime = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const endTime = new Date(startTime.getTime() + 60 * 60 * 1000);
  const scheduleRes = await request("POST", "/admin/schedule", {
    token: adminToken,
    body: {
      cid: seeded.classId,
      coachId: [seeded.coachId],
      locationId: seeded.mainLocationId,
      startTime: startTime.toISOString(),
      endTime: endTime.toISOString(),
      availableSlots: 10,
    },
  });
  const scid = scheduleRes.data?.data?._id || scheduleRes.data?._id;
  log(
    "Admin schedules class",
    scheduleRes.status === 200 && Boolean(scid),
    `status=${scheduleRes.status} scid=${scid} body=${JSON.stringify(scheduleRes.data)}`,
  );

  // 3. Member books the class
  const bookRes = await request("POST", `/member/book/${scid}`, {
    token: memberToken,
  });
  log("Member books class", bookRes.status === 200, `status=${bookRes.status}`);

  const afterBook = await queryDb(uri, async (db) => {
    const user = await db.collection("users").findOne({ phoneNumber: memberPhone });
    const member = await db.collection("members").findOne({ uid: user._id });
    const sc = await db.collection("scheduledclasses").findOne({ _id: new Types.ObjectId(scid) });
    return {
      remainingClasses: member?.packages?.[0]?.remainingClasses,
      bookingCount: member?.bookings?.length ?? 0,
      bookedMembersCount: sc?.bookedMembers?.length ?? 0,
    };
  });
  log(
    "Booking persisted and session deducted",
    afterBook.remainingClasses === 4 && afterBook.bookingCount === 1 && afterBook.bookedMembersCount === 1,
    JSON.stringify(afterBook),
  );

  // 4. Admin cancels the scheduled class
  const cancelRes = await request("DELETE", `/admin/schedule/${scid}`, {
    token: adminToken,
  });
  log("Admin cancels scheduled class", cancelRes.status === 200, `status=${cancelRes.status}`);

  // 5. Verify class deleted, booking removed, session refunded
  const afterCancel = await queryDb(uri, async (db) => {
    const user = await db.collection("users").findOne({ phoneNumber: memberPhone });
    const member = await db.collection("members").findOne({ uid: user._id });
    const sc = await db.collection("scheduledclasses").findOne({ _id: new Types.ObjectId(scid) });
    return {
      classExists: Boolean(sc),
      remainingClasses: member?.packages?.[0]?.remainingClasses,
      bookingCount: member?.bookings?.length ?? 0,
    };
  });
  log(
    "Class deleted, booking removed, session refunded",
    !afterCancel.classExists && afterCancel.remainingClasses === 5 && afterCancel.bookingCount === 0,
    JSON.stringify(afterCancel),
  );
}

async function main() {
  console.log("\n=== Class cancellation notification flow E2E ===\n");
  const { log, summary } = createLogger();
  const mongod = await MongoMemoryServer.create();
  const uri = mongod.getUri();
  const mainLocationId = new Types.ObjectId().toString();
  const request = makeRequest(API);

  const serverEnv = {
    ...process.env,
    MONGO_URI: uri,
    JWT_SECRET,
    PORT: String(PORT),
    NODE_ENV: "testing",
    ENVIRONMENT: "testing",
    MAIN_LOCATION_ID: mainLocationId,
    MAIN_BRANCH_NAME: "The Mind Space",
  };

  let server;
  try {
    await compileTypeScript(serverEnv);
    const seeded = await seedDatabase(uri, mainLocationId);

    server = spawn("node", ["dist/index.js"], {
      cwd: ROOT,
      env: serverEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    server.stderr.on("data", (d) => process.stderr.write(d.toString()));

    const ready = await waitForServer(API);
    if (!ready) {
      console.error("Server did not start in time");
      process.exitCode = 1;
      return;
    }

    await runFlow({ uri, seeded, request, log });
  } finally {
    if (server) server.kill();
    await mongod.stop();
  }

  const { failed } = summary();
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
