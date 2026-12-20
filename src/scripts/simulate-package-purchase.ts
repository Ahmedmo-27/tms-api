/**
 * Buys an EGP 5 test package the way app 1.0.13 (commit 8d56396) does, through this API.
 * The database is in memory. Geidea is LIVE: paying on its page takes real money, so refund it after.
 *
 *   npx ts-node src/scripts/simulate-package-purchase.ts     then open http://localhost:4599
 *   ... --app   serves port 5000 instead, where a debug build of the app on the Android emulator looks
 */
import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import crypto from "crypto";

// Only Geidea's settings: the production database address must never be loaded here
const prod = dotenv.parse(fs.readFileSync(path.join(__dirname, "../../prod.env")));
const KEY = prod.GEIDEA_MERCHANT_KEY, PASSWORD = prod.GEIDEA_API_PASSWORD;
const OFF = "http://127.0.0.1:9";
Object.assign(process.env, {
  NODE_ENV: "test", ENVIRONMENT: "testing", JWT_SECRET: "simulation", MONGO_URI: "mongodb://127.0.0.1:9/none",
  GEIDEA_URL: prod.GEIDEA_URL, GEIDEA_MERCHANT_KEY: KEY, GEIDEA_API_PASSWORD: PASSWORD,
  EGYGAP_ERP_BASE_URL: OFF, EGYGAP_ERP_LOGIN_URL: OFF, EGYGAP_ERP_SALES_URL: OFF, RESEND_API_KEY: "re_off",
  MIN_REQUIRED_APP_VERSION: "", LATEST_APP_VERSION: "", MAIN_BRANCH_NAME: "The Mind Space",
});

import axios from "axios";
import express from "express";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";

const PORT = 4599;
const PRICE = 5;
const BASE = `http://127.0.0.1:${PORT}/api-under-test`;
const ID = { short: "SHORT_PACKAGE_IDS=true", long: "as production is today" };
type Kind = keyof typeof ID;
type Run = { kind: Kind; pkgId: string; ref: string; link?: string; geidea: string; api: string };
const runs: Run[] = [];

async function main() {
  const db = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(db.getUri());
  if (mongoose.connection.host !== "127.0.0.1") throw new Error("Refusing to run: not the in-memory database");
  /* eslint-disable @typescript-eslint/no-require-imports */
  const api = require("../app");
  const [User, Member, Package, Payment, Location] = ["user", "member", "package", "payment", "location"].map((m) => require(`../models/${m}`).default);
  const { PaymentsService } = require("../services/payments-service");
  const { clearResponseCache } = require("../cache/response-cache");
  /* eslint-enable @typescript-eslint/no-require-imports */

  await Location.create({ branchName: "The Mind Space", location: "New Cairo", locationUrl: "https://example.test" });
  const login = { phoneNumber: "01150000001", password: "Simulate123!" };
  const user = await User.create({ name: "Simulation Test", email: "simulation@example.test", role: "member", ...login });
  await Member.create({ uid: user._id, packages: [] });
  const realId = String((await Package.create({
    name: "Simulation package", category: "STUDIO", numberOfSessions: 1, price: PRICE, expiryPeriod: 45,
  }))._id);

  if (process.argv.includes("--app")) {
    process.env.SHORT_PACKAGE_IDS = "true";
    const forApp = express();
    forApp.use((req, res, next) => {
      const body = req.method === "POST" && req.path === "/member/packages";
      res.on("finish", async () => {
        console.log("RESULT", new Date().toISOString().slice(11, 19), req.method, req.path, res.statusCode, `app ${req.get("x-app-version") ?? "no version"}`);
        if (!body) return;
        const { pkgId, merchantReferenceId: ref } = req.body ?? {};
        const saved = await Payment.findOne({ merchantReferenceId: String(ref) });
        const member = await Member.findOne({ uid: user._id });
        console.log("RESULT PURCHASE", JSON.stringify({
          pkgId, ref, length: ref?.length, status: res.statusCode, packages: member.packages.length,
          order: saved?.orderId, amount: saved?.amount, rightPackage: String(saved?.pkgId) === realId,
        }));
      });
      next();
    });
    forApp.use(api);
    forApp.listen(5000, "127.0.0.1", () => console.log(`RESULT app server ready; log in with ${login.phoneNumber}`));
    return;
  }

  const web = express();
  web.use("/api-under-test", api);
  const server = web.listen(PORT, "127.0.0.1");
  const version = { "x-app-version": "1.0.13" };
  const token = (await axios.post(`${BASE}/auth/login`, { ...login, appVersion: "1.0.13" }, { headers: version })).data.data.token;
  const call = axios.create({ baseURL: BASE, headers: { Authorization: `Bearer ${token}` }, validateStatus: () => true });

  // knowpackages.dart _processPayment, then GeideaService and the SDK's session request
  async function start(kind: Kind): Promise<Run> {
    process.env.SHORT_PACKAGE_IDS = String(kind === "short");
    clearResponseCache();
    const pkg = (await call.get("/member/packages")).data.data[0];
    const ref = `${pkg._id}_${String(user._id).slice(-4)}_${Date.now()}`;
    const run: Run = { kind, pkgId: pkg._id, ref, geidea: "not paid yet", api: "-" };
    runs.unshift(run);
    const now = new Date();
    const two = (n: number) => String(n).padStart(2, "0");
    const timestamp = `${two(now.getMonth() + 1)}/${two(now.getDate())}/${now.getFullYear()} ${two(now.getHours() % 12 || 12)}:${two(now.getMinutes())}:${two(now.getSeconds())} ${now.getHours() < 12 ? "AM" : "PM"}`;
    const { data } = await axios.post("https://api.merchant.geidea.net/payment-intent/api/v2/direct/session", {
      amount: pkg.price, currency: "EGP", timestamp, merchantReferenceID: ref,
      signature: crypto.createHmac("sha256", PASSWORD).update(`${KEY}${pkg.price.toFixed(2)}EGP${ref}${timestamp}`).digest("base64"),
      callbackUrl: "https://returnurl.com", returnUrl: "https://returnurl.com", paymentOperation: "Pay", language: "EN", cardOnFile: false,
      appearance: { showEmail: false, showAddress: false },
    }, { auth: { username: KEY, password: PASSWORD }, validateStatus: () => true, timeout: 20000 });
    if (data.session?.id) run.link = `https://www.merchant.geidea.net/hpp/checkout/?${data.session.id}`;
    run.geidea = `session: ${data.detailedResponseMessage ?? data.responseMessage ?? JSON.stringify(data).slice(0, 150)}`;
    return run;
  }

  async function refresh(run: Run) {
    if (run.api !== "-") return;
    const { data } = await PaymentsService.geidea.get("/order", { params: { MerchantReferenceId: run.ref } });
    const order = data.orders?.[0];
    if (!order) return;
    const pay = order.transactions?.filter((t: any) => t.type === "Pay").pop();
    run.geidea = `${order.status}/${order.detailedStatus}: ${pay?.codes?.detailedResponseMessage ?? "no charge attempted"} (order ${order.orderId})`;
    if (order.status !== "Success") return;
    const res = await call.post("/member/packages", { pkgId: run.pkgId, merchantReferenceId: run.ref });
    const member = await Member.findOne({ uid: user._id });
    const saved = await Payment.findOne({ merchantReferenceId: run.ref });
    run.api = `${res.status} ${res.data.message}; member has ${member.packages.length} package(s); payment saved for the right package: ${String(saved?.pkgId) === realId}`;
    console.log("RESULT", JSON.stringify(run));
  }

  web.get("/start/:kind", async (req, res) => {
    const run = await start(req.params.kind === "short" ? "short" : "long");
    if (run.link) res.redirect(run.link);
    else res.send(run.geidea);
  });
  web.get("/", async (_req, res) => {
    await Promise.all(runs.map((r) => refresh(r).catch((e) => { r.geidea = e.message; })));
    res.send(`<meta name=viewport content="width=device-width"><meta http-equiv=refresh content=10><title>Package test</title>
<body style="font:16px system-ui;max-width:760px;margin:40px auto;padding:0 16px"><h1>Package purchase test</h1>
<p>Geidea is live. A payment that goes through takes a real EGP ${PRICE}; refund it in the Geidea portal.</p>
<p><a target=_blank href=/start/short>1. Buy with the fix (${ID.short})</a></p>
<p><a target=_blank href=/start/long>2. Buy ${ID.long} (expected to be refused)</a></p>
${runs.map((r) => `<hr><b>${ID[r.kind]}</b><br>Reference: ${r.ref.length} characters<br>Geidea: ${r.geidea}<br>API: ${r.api}`).join("")}`);
  });

  if (process.argv.includes("--dry")) {
    for (const kind of ["long", "short"] as Kind[]) {
      const run = await start(kind);
      const early = await call.post("/member/packages", { pkgId: run.pkgId, merchantReferenceId: run.ref });
      console.log("RESULT", JSON.stringify({ ...run, link: !!run.link, length: run.ref.length, confirmWithoutPaying: `${early.status} ${early.data.message}` }));
    }
    console.log("RESULT payments saved without paying:", await Payment.countDocuments());
    server.close();
    await mongoose.disconnect();
    await db.stop();
    process.exit(0);
  }
  console.log(`RESULT ready on http://localhost:${PORT}`);
}

main().catch((err) => { console.error("RESULT failed:", err.message); process.exit(1); });
