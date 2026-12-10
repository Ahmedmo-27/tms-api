import { Types } from "mongoose";
import {
  CacheTags,
  buildCacheKey,
  cacheGet,
  cacheSet,
  clearResponseCache,
  memberTag,
} from "../../cache/response-cache";
import { attendClass } from "../../controllers/client/class-controller";
import { getMemberProfile } from "../../controllers/client/member-controller";
import { BookingsService } from "../../services/bookings-service";
import Member from "../../models/member";
import { ForbiddenError } from "../../core/ApiError";

function seedCaches(uid: string) {
  const scheduleKey = buildCacheKey(
    { baseUrl: "/admin", path: "/schedule", query: {}, user: { _id: "admin-1", role: "management" } } as any,
    "user",
  )!;
  const attendanceKey = buildCacheKey(
    { baseUrl: "/admin", path: "/daily-attendance", query: {}, user: { _id: "admin-1", role: "management" } } as any,
    "user",
  )!;
  const profileKey = buildCacheKey(
    { baseUrl: "/member", path: "/profile", query: {}, user: { _id: uid, role: "member" } } as any,
    "user",
  )!;

  cacheSet(scheduleKey, { cached: true }, 20_000, [CacheTags.schedule]);
  cacheSet(attendanceKey, { cached: true }, 15_000, [CacheTags.attendance]);
  cacheSet(profileKey, { cached: true }, 60_000, [memberTag(uid)]);

  return { scheduleKey, attendanceKey, profileKey };
}

function mockRes() {
  const res: any = {
    statusCode: 200,
    headers: {},
    body: undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
    set(k: string, v: string) {
      this.headers[k] = v;
      return this;
    },
  };
  return res;
}

describe("scan cache invalidation and profile payload trimming", () => {
  beforeEach(() => {
    clearResponseCache();
    jest.restoreAllMocks();
  });

  afterEach(() => {
    clearResponseCache();
    jest.restoreAllMocks();
  });

  it("attendClass invalidates schedule, attendance, and member caches on successful PT scan", async () => {
    const uid = new Types.ObjectId().toString();
    const { scheduleKey, attendanceKey, profileKey } = seedCaches(uid);

    jest.spyOn(BookingsService, "runMemberScan").mockImplementation(async (_u, _p, _io, record) => {
      await record();
    });
    jest.spyOn(BookingsService, "recordPtAttendance").mockResolvedValue(undefined);

    const req: any = {
      user: { _id: uid, role: "member" },
      params: { attendanceId: "pt" },
      app: { get: () => ({ emit: jest.fn() }) },
    };
    const res = mockRes();
    const next = jest.fn();

    await attendClass(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(cacheGet(scheduleKey)).toBeUndefined();
    expect(cacheGet(attendanceKey)).toBeUndefined();
    expect(cacheGet(profileKey)).toBeUndefined();
  });

  it("attendClass invalidates schedule, attendance, and member caches when a scan fails (FAILED-SCAN)", async () => {
    const uid = new Types.ObjectId().toString();
    const { scheduleKey, attendanceKey, profileKey } = seedCaches(uid);

    jest
      .spyOn(BookingsService, "runMemberScan")
      .mockRejectedValue(new ForbiddenError("NO_ACTIVE_PACKAGE_FOUND", "No active package"));

    const req: any = {
      user: { _id: uid, role: "member" },
      params: { attendanceId: "pt" },
      app: { get: () => ({ emit: jest.fn() }) },
    };
    const res = mockRes();
    const next = jest.fn();

    await attendClass(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(cacheGet(scheduleKey)).toBeUndefined();
    expect(cacheGet(attendanceKey)).toBeUndefined();
    expect(cacheGet(profileKey)).toBeUndefined();
  });

  it("getMemberProfile omits packages[].adjustmentHistory while preserving package fields", async () => {
    const uid = new Types.ObjectId();
    const futureEnd = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const mockMemberDoc: any = {
      uid: { _id: uid, name: "Member", role: "member" },
      packages: [
        {
          pkgId: { _id: new Types.ObjectId(), name: "10 Classes", category: "CLASSES" },
          status: "ACTIVE",
          pkgStartDate: new Date(Date.now() - 86400_000),
          pkgEndDate: futureEnd,
          remainingClasses: 5,
          adjustmentHistory: [{ reason: "Booked class", amount: 1, type: "DEDUCT" }],
        },
      ],
      bookings: [],
      attendance: [],
      isActive: true,
    };

    const selectSpy = jest.fn().mockReturnThis();
    jest.spyOn(Member, "findOne").mockReturnValue({
      populate: jest.fn().mockReturnValue({
        populate: jest.fn().mockReturnValue({
          select: selectSpy,
          then: (resolve: any) => Promise.resolve(mockMemberDoc).then(resolve),
        }),
      }),
    } as any);
    jest.spyOn(Member, "populate").mockResolvedValue(mockMemberDoc);

    const req: any = {
      user: { _id: uid.toString(), role: "member" },
      query: {},
    };
    const res = mockRes();
    const next = jest.fn();

    await getMemberProfile(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(selectSpy).toHaveBeenCalledWith("-packages.adjustmentHistory");
    expect(res.body.data.packages).toHaveLength(1);
    expect(res.body.data.packages[0].remainingClasses).toBe(5);
    expect(res.body.data.packages[0].adjustmentHistory).toBeUndefined();
  });
});
