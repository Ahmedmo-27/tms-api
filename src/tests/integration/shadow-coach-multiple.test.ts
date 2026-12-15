import { Types } from "mongoose";
import { formatInTimeZone } from "date-fns-tz";
import { startHarness, stopHarness } from "./harness";
import User from "../../models/user";
import Coach from "../../models/coach";
import Class from "../../models/class";
import Location from "../../models/location";
import Schedule from "../../models/schedule";
import ScheduledClass from "../../models/scheduledClass";
import CoachNotification from "../../models/coachNotification";
import { ShadowCoachService } from "../../services/shadow-coach-service";
import { SchedulerService } from "../../services/scheduler-service";
import { CoachService } from "../../services/coach-service";
import {
  getClassShadowChecklist,
  getMyShadowChecklist,
  updateClassShadowChecklist,
} from "../../controllers/coach/shadow-coach-controller";

const TITLE = "Multi Shadow Test Class";

jest.setTimeout(180000);

describe("Multiple shadow coaches on one class", () => {
  let lead: any, ann: any, ben: any, cat: any, ftCoach: any;
  let location: any, cls: any, scheduled: any;

  const makeCoach = async (n: number, name: string, role: string, shadowCategory?: string) => {
    const user = await User.create({
      name,
      email: `test-sc-multi-${n}@test.com`,
      phoneNumber: `0177777777${n}`,
      role,
      tokens: [{ token: `jwt-multi-${n}`, device: "web" }],
    });
    return Coach.create({
      coachName: name,
      phoneNumber: `0177777777${n}`,
      userId: user._id,
      isShadowCoach: role === "shadow_coach",
      shadowCategory,
    } as any) as any;
  };

  const notifCount = (coach: any) =>
    CoachNotification.countDocuments({ coachId: coach._id, scheduledClassId: scheduled._id });

  const edit = (shadowCoachId: any, extra = {}, scid = scheduled._id.toString()) =>
    SchedulerService.editClass({ shadowCoachId, ...extra }, scid, null, "managing_coach");

  const call = async (handler: any, coach: any, req: any = {}) => {
    let body: any;
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn((b) => (body = b)) };
    const next = jest.fn();
    await handler(
      { coachDocId: coach._id, coachId: coach.userId, userRole: "coach", query: {}, ...req },
      res,
      next
    );
    return { data: body?.data, error: next.mock.calls[0]?.[0] };
  };

  const scheduleOf = async (coach: any, at: Date) => {
    const weekStart = new Date(new Date(at).setUTCHours(0, 0, 0, 0));
    const week = await CoachService.getSchedule(coach._id, weekStart);
    return week.days.flatMap((d) => d.sessions);
  };

  beforeAll(async () => {
    await startHarness();
    location = await Location.create({
      branchName: "Multi Shadow Branch",
      location: "Cairo",
      locationUrl: "https://example.test",
    });
    cls = await Class.create({ title: TITLE, category: "STUDIO", price: 100, locations: [location._id] });
    lead = await makeCoach(1, "Multi Lead", "coach");
    ann = await makeCoach(2, "Shadow Ann", "shadow_coach", "STUDIO");
    ben = await makeCoach(3, "Shadow Ben", "shadow_coach", "STUDIO");
    cat = await makeCoach(4, "Shadow Cat", "shadow_coach", "STUDIO");
    ftCoach = await makeCoach(5, "Shadow Fay", "shadow_coach", "FUNCTIONAL_TRAINING");

    const start = new Date(Date.now() + 86400000);
    scheduled = await SchedulerService.scheduleClass(
      cls._id.toString(),
      start.toISOString(),
      new Date(start.getTime() + 3600000).toISOString(),
      "10",
      lead._id.toString(),
      location._id.toString(),
      [ann._id.toString(), ben._id.toString(), ann._id.toString()],
      "managing_coach"
    );
  });

  afterAll(async () => {
    await stopHarness();
  });

  it("stores every coach once and notifies each", async () => {
    expect(ShadowCoachService.getClassShadowCoachIds(scheduled)).toEqual([
      ann._id.toString(),
      ben._id.toString(),
    ]);
    expect(scheduled.shadowCoachName).toBe("Shadow Ann, Shadow Ben");
    expect(await notifCount(ann)).toBe(1);
    expect(await notifCount(ben)).toBe(1);
  });

  it("puts the class on every shadow coach's schedule, the lead's, and the admin's", async () => {
    for (const coach of [lead, ann, ben]) {
      const session = (await scheduleOf(coach, scheduled.startTime)).find(
        (s) => s.scheduledClassId === scheduled._id.toString()
      );
      expect(session?.shadowCoaches?.map((c) => c.name)).toEqual(["Shadow Ann", "Shadow Ben"]);
    }
    expect(await scheduleOf(cat, scheduled.startTime)).toHaveLength(0);

    for (const coach of [ann, ben]) {
      const { data } = await call(getMyShadowChecklist, coach);
      expect(data.assignedClasses).toHaveLength(1);
    }

    const day = formatInTimeZone(scheduled.startTime, "Africa/Cairo", "yyyy-MM-dd");
    const [admin]: any[] = await SchedulerService.getSchedule(day, location._id.toString());
    expect(admin.shadowCoaches).toHaveLength(2);
    const [client]: any[] = await SchedulerService.getSchedule(day, location._id.toString(), true);
    expect(Object.keys(client).filter((k) => /shadow/i.test(k))).toEqual([]);
  });

  it("notifies only newly added coaches, and everyone when the time changes", async () => {
    const all = [ann, ben, cat].map((c) => c._id.toString());
    await edit(all);
    expect(await Promise.all([ann, ben, cat].map(notifCount))).toEqual([1, 1, 1]);

    const start = new Date(scheduled.startTime.getTime() + 600000);
    await edit(all, {
      startTime: start.toISOString(),
      endTime: new Date(start.getTime() + 3600000).toISOString(),
    });
    expect(await Promise.all([ann, ben, cat].map(notifCount))).toEqual([2, 2, 2]);
  });

  it("rejects the whole list when one coach has the wrong category", async () => {
    await expect(edit([ann._id.toString(), ftCoach._id.toString()])).rejects.toThrow(/cannot be assigned/);
    const after = await ScheduledClass.findById(scheduled._id);
    expect(after!.shadowCoachId).toHaveLength(3);
  });

  it("confirms attendance per coach", async () => {
    const scid = scheduled._id.toString();
    const signer = { _id: lead._id, coachName: "Multi Lead" };
    await expect(ShadowCoachService.markStudioAttendance(scid, true, signer)).rejects.toThrow(
      /shadowCoachId is required/
    );
    await expect(
      ShadowCoachService.markStudioAttendance(scid, true, signer, undefined, ftCoach._id.toString())
    ).rejects.toThrow(/not assigned/);

    await Promise.all(
      [ann, ben].map((c) =>
        ShadowCoachService.markStudioAttendance(scid, true, signer, undefined, c._id.toString())
      )
    );
    const undone = await ShadowCoachService.markStudioAttendance(
      scid, false, signer, undefined, ben._id.toString()
    );
    expect(undone.attendedClassesCount).toBe(0);

    const counts = new Map(
      (await ShadowCoachService.listShadowCoaches()).map((c) => [c.coachName, c.attendedClassesCount])
    );
    expect(counts.get("Shadow Ann")).toBe(1);
    expect(counts.get("Shadow Ben")).toBe(0);
    expect((await call(getMyShadowChecklist, ann)).data.assignedClasses[0].shadowAttendanceConfirmed).toBe(true);
    expect((await call(getMyShadowChecklist, ben)).data.assignedClasses[0].shadowAttendanceConfirmed).toBe(false);
  });

  it("opens the checklist for the requested coach and refuses ambiguous writes", async () => {
    const params = { scid: scheduled._id.toString() };
    const first = await call(getClassShadowChecklist, lead, { params });
    expect(first.data.shadowCoach.name).toBe("Shadow Ann");
    expect(first.data.shadowCoaches).toHaveLength(3);
    const second = await call(getClassShadowChecklist, lead, {
      params,
      query: { shadowCoachId: ben._id.toString() },
    });
    expect(second.data.shadowCoach.name).toBe("Shadow Ben");

    const write = await call(updateClassShadowChecklist, lead, {
      params,
      body: { itemKey: "m1_equip", isDone: true },
    });
    expect(write.error.message).toMatch(/shadowCoachId is required/);
  });

  it("removing one coach takes the class off only their schedule", async () => {
    const updated = await edit([ann._id.toString(), cat._id.toString()]);
    expect(updated!.shadowCoachName).toBe("Shadow Ann, Shadow Cat");
    expect(await scheduleOf(ben, scheduled.startTime)).toHaveLength(0);
    expect(await scheduleOf(ann, scheduled.startTime)).toHaveLength(1);
    expect((await ShadowCoachService.getProgress(ann._id)).attendedClassesCount).toBe(1);
  });

  it("keeps classes stored with a single shadow coach working", async () => {
    const start = new Date(Date.now() + 2 * 86400000);
    const _id = new Types.ObjectId();
    // Raw insert: the shape written before multi-assignment.
    await ScheduledClass.collection.insertOne({
      _id,
      cid: cls._id,
      className: TITLE,
      locationId: location._id,
      startTime: start,
      endTime: new Date(start.getTime() + 3600000),
      availableSlots: 5,
      bookedMembers: [],
      scans: [],
      waitingList: [],
      waitlistedMembers: [],
      coachId: [lead._id],
      shadowCoachId: ben._id,
      shadowCoachName: "Shadow Ben",
      shadowCoachAttendance: { confirmed: true, confirmedAt: new Date(), confirmedByCoachName: "Multi Lead" },
      __v: 0,
    } as any);
    await Schedule.scheduleClass(_id.toString());

    const sees = async (c: any) =>
      (await scheduleOf(c, start)).find((s) => s.scheduledClassId === _id.toString());
    expect((await sees(ben))?.shadowCoaches?.map((c) => c.name)).toEqual(["Shadow Ben"]);
    const day = formatInTimeZone(start, "Africa/Cairo", "yyyy-MM-dd");
    const [admin]: any[] = await SchedulerService.getSchedule(day, location._id.toString());
    expect(admin.shadowCoaches.map((c: any) => c.name)).toEqual(["Shadow Ben"]);
    expect((await ShadowCoachService.getProgress(ben._id)).attendedClassesCount).toBe(1);

    // Two unrelated saves racing on an old class must both succeed.
    const [a, b] = await Promise.all([ScheduledClass.findById(_id), ScheduledClass.findById(_id)]);
    a!.availableSlots = 4;
    b!.waitingList = ["x"];
    await a!.save();
    await b!.save();

    await edit([ben._id.toString(), cat._id.toString()], {}, _id.toString());
    expect(await sees(cat)).toBeDefined();
    expect((await ShadowCoachService.getProgress(ben._id)).attendedClassesCount).toBe(1);
    expect((await ShadowCoachService.getProgress(cat._id)).attendedClassesCount).toBe(0);
  });
});
