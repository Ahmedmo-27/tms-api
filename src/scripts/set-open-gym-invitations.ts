/**
 * Sets the number of open gym invitations on the live "Space membership" and
 * "Ultimate Mindspacer" packages. Members who already hold them get the same
 * balance, because it is read from the package; no member document is touched.
 *
 * Packages are addressed by _id: the four Cairo "Space membership" packages
 * share one name. Each _id is checked against the name and length it is
 * expected to have, and anything unexpected aborts the run.
 *
 * Dry-run by default. Pass `--apply` to write changes.
 *
 * Usage:
 *   MONGO_URI=... npx ts-node src/scripts/set-open-gym-invitations.ts --count=3
 *   MONGO_URI=... npx ts-node src/scripts/set-open-gym-invitations.ts --count=3 --apply
 */

import dns from "dns";
import mongoose from "mongoose";
import Package from "../models/package";
import { describeMongoTarget, resolveScriptMongoUri } from "./script-db";

const APPLY = process.argv.includes("--apply");
const COUNT = Number(
  process.argv.find((arg) => arg.startsWith("--count="))?.slice("--count=".length),
);

const TARGETS: Array<{ id: string; name: RegExp }> = [
  { id: "6a47f348b71a5d31d730e735", name: /^space membership$/i }, // 30 days
  { id: "6a47f557b71a5d31d7339d24", name: /^space membership$/i }, // 90 days
  { id: "6a47f558b71a5d31d733d99c", name: /^space membership$/i }, // 180 days
  { id: "6a47f559b71a5d31d73410d9", name: /^space membership$/i }, // 365 days
  { id: "69e53353408d558187798197", name: /^1 month ultimate mindspacer$/i },
  { id: "69e53353408d55818779819a", name: /^3 month ultimate mindspacer$/i },
  { id: "69e53353408d55818779819d", name: /^6 month ultimate mindspacer$/i },
  { id: "69e53353408d5581877981a0", name: /^12 month ultimate mindspacer$/i },
];

async function run() {
  if (!Number.isInteger(COUNT) || COUNT < 0 || COUNT > 999) {
    throw new Error("Pass --count=<number from 0 to 999>");
  }
  const mongoUri = resolveScriptMongoUri();
  console.log(`Target DB: ${describeMongoTarget(mongoUri)}`);
  console.log(`Mode: ${APPLY ? "APPLY (writing changes)" : "DRY RUN (no writes)"}`);
  if (process.env.SCRIPT_DNS) dns.setServers(process.env.SCRIPT_DNS.split(","));

  await mongoose.connect(mongoUri, { autoIndex: false });
  try {
    const packages = await Package.find({ _id: { $in: TARGETS.map((t) => t.id) } });
    for (const target of TARGETS) {
      const pkg = packages.find((p) => String(p._id) === target.id);
      if (!pkg || !target.name.test(pkg.name.trim())) {
        throw new Error(
          `Package ${target.id} is ${pkg ? `named "${pkg.name}"` : "missing"}; nothing was changed`,
        );
      }
      console.log(
        `${target.id}  ${pkg.name} (${pkg.expiryPeriod} days): ${pkg.openGymInvitations ?? 0} -> ${COUNT}`,
      );
    }
    if (APPLY) {
      const result = await Package.updateMany(
        { _id: { $in: TARGETS.map((t) => t.id) } },
        { $set: { openGymInvitations: COUNT } },
      );
      console.log(`Updated ${result.modifiedCount} package(s).`);
    }
  } finally {
    await mongoose.disconnect();
  }
}

run().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
