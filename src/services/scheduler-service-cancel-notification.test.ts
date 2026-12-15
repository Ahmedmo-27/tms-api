import { Types } from "mongoose";
import { SchedulerService } from "./scheduler-service";
import { NotificationsService } from "./notifications-service";
import ScheduledClass from "../models/scheduledClass";
import Schedule from "../models/schedule";
import Member from "../models/member";
import Package from "../models/package";
import Payment from "../models/payment";
import { runInTransaction } from "../utils/transaction";

jest.mock("../models/scheduledClass");
jest.mock("../models/schedule");
jest.mock("../models/member");
jest.mock("../models/package");
jest.mock("../models/payment");
jest.mock("../utils/transaction");
jest.mock("./notifications-service");
jest.mock("../config/logger", () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

describe("SchedulerService.cancelClass notifications", () => {
  const scid = new Types.ObjectId().toString();
  const cid = new Types.ObjectId();
  const userA = new Types.ObjectId();
  const userB = new Types.ObjectId();
  // 2026-12-03T16:30:00.000Z => 6:30 PM in Africa/Cairo (UTC+2 in Dec)
  const startTime = new Date("2026-12-03T16:30:00.000Z");

  beforeEach(() => {
    jest.clearAllMocks();
    (runInTransaction as jest.Mock).mockImplementation(async (fn) =>
      fn({} as any),
    );
    (Package.find as jest.Mock).mockResolvedValue([]);
    (Member.findOne as jest.Mock).mockReturnValue({
      session: jest.fn().mockResolvedValue({ _id: new Types.ObjectId() }),
    });
    (Member.removeBooking as jest.Mock).mockResolvedValue(undefined);
    (Schedule.cancelClass as jest.Mock).mockResolvedValue(undefined);
    (ScheduledClass.deleteOne as jest.Mock).mockResolvedValue({ deletedCount: 1 });
    (Payment.find as jest.Mock).mockReturnValue({
      session: jest.fn().mockResolvedValue([]),
    });
    (NotificationsService.notifyUsers as jest.Mock).mockResolvedValue(undefined);
  });

  it("notifies all booked members with class name and Cairo time after cancellation", async () => {
    (ScheduledClass.findById as jest.Mock).mockReturnValue({
      populate: jest.fn().mockResolvedValue({
        _id: scid,
        cid: { _id: cid, title: "Pilates Flow", category: "CLASS", price: 300, points: 1 },
        startTime,
        bookedMembers: [
          { uid: userA, method: "package" },
          { uid: userB, method: "package" },
          { uid: userA, method: "package" },
        ],
      }),
    });

    await SchedulerService.cancelClass(scid);

    expect(NotificationsService.notifyUsers).toHaveBeenCalledTimes(1);
    expect(NotificationsService.notifyUsers).toHaveBeenCalledWith(
      [userA.toString(), userB.toString()],
      "Class Cancelled",
      "Unfortunately your Pilates Flow on Thu, Dec 3 at 6:30 PM has been cancelled. See you very soon 🙏🏻",
      {
        type: "CLASS_CANCELLED",
        scid,
        className: "Pilates Flow",
        startTime: startTime.toISOString(),
      },
    );
  });

  it("does not send notifications when there are no booked members", async () => {
    (ScheduledClass.findById as jest.Mock).mockReturnValue({
      populate: jest.fn().mockResolvedValue({
        _id: scid,
        cid: { _id: cid, title: "Yoga", category: "CLASS", price: 200, points: 1 },
        startTime,
        bookedMembers: [],
      }),
    });

    await SchedulerService.cancelClass(scid);

    expect(NotificationsService.notifyUsers).not.toHaveBeenCalled();
  });

  it("does not fail class cancellation if sending notifications throws", async () => {
    (ScheduledClass.findById as jest.Mock).mockReturnValue({
      populate: jest.fn().mockResolvedValue({
        _id: scid,
        cid: { _id: cid, title: "HIIT", category: "CLASS", price: 200, points: 1 },
        startTime,
        bookedMembers: [{ uid: userA, method: "package" }],
      }),
    });
    (NotificationsService.notifyUsers as jest.Mock).mockRejectedValue(
      new Error("FCM unavailable"),
    );

    await expect(SchedulerService.cancelClass(scid)).resolves.toBeUndefined();
    expect(NotificationsService.notifyUsers).toHaveBeenCalledTimes(1);
  });

  it("does not notify members if the cancellation transaction fails", async () => {
    (ScheduledClass.findById as jest.Mock).mockReturnValue({
      populate: jest.fn().mockResolvedValue({
        _id: scid,
        cid: { _id: cid, title: "HIIT", category: "CLASS", price: 200, points: 1 },
        startTime,
        bookedMembers: [{ uid: userA, method: "package" }],
      }),
    });
    (runInTransaction as jest.Mock).mockRejectedValue(new Error("DB error"));

    await expect(SchedulerService.cancelClass(scid)).rejects.toThrow("DB error");
    expect(NotificationsService.notifyUsers).not.toHaveBeenCalled();
  });
});
