/**
 * syncEmails is shared: a call made while a sync is running waits for that
 * sync instead of opening a second IMAP download. syncEmailsIfStale (the inbox
 * page's 40 s poll) skips the download entirely right after a good sync.
 */
jest.mock("imap-simple", () => ({ __esModule: true, default: { connect: jest.fn() } }));
jest.mock("mailparser", () => ({ simpleParser: jest.fn() }));
jest.mock("../models/receivedEmail", () => ({ __esModule: true, default: jest.fn() }));
jest.mock("../models/user", () => ({ __esModule: true, default: { find: jest.fn(), findOne: jest.fn() } }));
jest.mock("./notifications-service", () => ({ NotificationsService: { notifyUsers: jest.fn() } }));
jest.mock("../config/socket", () => ({ getIO: () => null }));

import imaps from "imap-simple";
import {
  AUTO_SYNC_FRESH_MS,
  SYNC_STALE_AFTER_MS,
  resetSyncStateForTests,
  syncEmails,
  syncEmailsIfStale,
} from "./imap-service";

const connect = (imaps as unknown as { connect: jest.Mock }).connect;

function fakeConnection() {
  return {
    getBoxes: jest.fn().mockResolvedValue({}),
    openBox: jest.fn().mockResolvedValue(undefined),
    search: jest.fn().mockResolvedValue([]),
    end: jest.fn(),
  };
}

/** A connect() that only resolves when the test says so. */
function heldConnect() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  connect.mockImplementationOnce(async () => {
    await gate;
    return fakeConnection();
  });
  return release;
}

let clock = 1_000_000;

beforeEach(() => {
  process.env.MAIL_USER = "inbox@example.test";
  process.env.MAIL_APP_PASSWORD = "app-password";
  connect.mockReset();
  connect.mockImplementation(async () => fakeConnection());
  resetSyncStateForTests();
  clock = 1_000_000;
  jest.spyOn(Date, "now").mockImplementation(() => clock);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("shared IMAP sync", () => {
  it("runs one download for calls made while a sync is in progress", async () => {
    const release = heldConnect();
    const first = syncEmails();
    const second = syncEmails();
    const auto = syncEmailsIfStale();
    release();
    await Promise.all([first, second, auto]);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("starts a new download for a call made after the previous one finished", async () => {
    await syncEmails();
    await syncEmails();
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("skips the inbox poll right after a good sync, and runs it once that is old", async () => {
    await syncEmails();
    clock += AUTO_SYNC_FRESH_MS - 1;
    await syncEmailsIfStale();
    expect(connect).toHaveBeenCalledTimes(1);
    clock += 2;
    await syncEmailsIfStale();
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("does not skip the inbox poll after a failed sync", async () => {
    connect.mockRejectedValueOnce(new Error("imap down"));
    await syncEmails();
    await syncEmailsIfStale();
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("does not let a hung sync block later ones", async () => {
    heldConnect(); // never released
    void syncEmails();
    clock += SYNC_STALE_AFTER_MS;
    await syncEmails();
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("an explicit sync is never skipped for being recent", async () => {
    await syncEmails();
    clock += 1000;
    await syncEmails();
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("still skips cleanly when mail is not configured", async () => {
    delete process.env.MAIL_USER;
    await expect(syncEmails()).resolves.toBeUndefined();
    expect(connect).not.toHaveBeenCalled();
  });
});
