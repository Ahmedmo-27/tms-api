import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import { defaultLimiterKey } from "./rateLimiter";

const SECRET = process.env.JWT_SECRET as string;
const sign = (uid: string, secret = SECRET, opts = {}) =>
  jwt.sign({ uid, role: "member" }, secret, opts);
const key = (authorization?: string, ip = "1.2.3.4") =>
  defaultLimiterKey({ headers: { authorization }, ip, socket: {} } as any);

describe("defaultLimiterKey", () => {
  it("gives each signed-in user their own bucket, even on the same Wi-Fi", () => {
    const a = sign("a");
    const b = sign("b");
    // What went wrong before: the tokens share their first 32 characters.
    expect(a.slice(0, 32)).toBe(b.slice(0, 32));
    expect(key(`Bearer ${a}`)).not.toBe(key(`Bearer ${b}`));
  });

  it("keeps one user in one bucket across networks", () => {
    const a = `Bearer ${sign("a")}`;
    expect(key(a, "1.1.1.1")).toBe(key(a, "2.2.2.2"));
  });

  it("still recognises an expired token", () => {
    expect(key(`Bearer ${sign("a", SECRET, { expiresIn: -10 })}`)).toMatch(/^token:/);
  });

  it("counts forged tokens and guests by IP", () => {
    expect(key(`Bearer ${sign("a", "wrong-secret")}`)).toBe("1.2.3.4");
    expect(key("Bearer nonsense")).toBe("1.2.3.4");
    expect(key(undefined)).toBe("1.2.3.4");
  });
});

it("one user's requests do not use up another's allowance", async () => {
  let limiter: any;
  const env = process.env.NODE_ENV;
  process.env.NODE_ENV = "production"; // the limiter is a no-op under test
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    limiter = require("./rateLimiter").defaultLimiter;
  });
  process.env.NODE_ENV = env;
  const app = express();
  app.use(limiter);
  app.get("/", (_req, res) => {
    res.send("ok");
  });
  const remaining = async (token: string) =>
    (await request(app).get("/").set("Authorization", `Bearer ${token}`)).headers[
      "ratelimit-remaining"
    ];
  const a = sign("a");
  expect(await remaining(a)).toBe("2499");
  expect(await remaining(a)).toBe("2498");
  expect(await remaining(sign("b"))).toBe("2499");
});
