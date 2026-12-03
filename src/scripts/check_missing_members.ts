import mongoose from "mongoose";

const PROD_URI: string = (() => {
  const uri = process.env.MONGO_URI;
  if (!uri) {
    throw new Error(
      "MONGO_URI is not set. This script reads a live database, so the " +
        "connection string must come from the environment: " +
        "MONGO_URI=... npx ts-node ./src/scripts/check_missing_members.ts",
    );
  }
  return uri;
})();

async function checkMissingMembers() {
  try {
    await mongoose.connect(PROD_URI);
    const db = mongoose.connection.db!;
    const usersCollection = db.collection("users");
    const membersCollection = db.collection("members");

    const usersWithMemberRole = await usersCollection.find({ role: "member" }).toArray();
    console.log(`Total users with role 'member': ${usersWithMemberRole.length}`);

    let missingCount = 0;
    const missingUsers = [];
    for (const u of usersWithMemberRole) {
      const memberDoc = await membersCollection.findOne({ uid: u._id });
      if (!memberDoc) {
        missingCount++;
        missingUsers.push({ id: u._id, name: u.name, phone: u.phoneNumber });
      }
    }
    console.log(`Users with role 'member' but NO Member doc: ${missingCount}`);
    if (missingCount > 0) {
      console.log("Sample missing:", missingUsers.slice(0, 10));
    }
  } catch (err) {
    console.error(err);
  } finally {
    await mongoose.disconnect();
  }
}

checkMissingMembers();
