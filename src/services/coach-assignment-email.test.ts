import { Types } from "mongoose";
import Package from "../models/package";
import { SubscriptionsService } from "./subscriptions-service";
import {
  sendPasswordResetEmail,
  sendPtPackageRenewalCoachEmail,
  TICKET_EMAIL_SENDER_ADDRESS,
} from "./email-service";

const mockBrevoSend = jest.fn();
jest.mock("@getbrevo/brevo", () => ({
  BrevoClient: jest.fn().mockImplementation(() => ({
    transactionalEmails: { sendTransacEmail: mockBrevoSend },
  })),
}));

const mockSendMail = jest.fn();
jest.mock("nodemailer", () => ({
  __esModule: true,
  default: {
    createTransport: jest.fn(() => ({
      sendMail: mockSendMail,
    })),
  },
}));

describe("sendPasswordResetEmail", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv, BREVO_API_KEY: "mock_key" };
    delete process.env.TICKET_SENDER_EMAIL;
    delete process.env.TICKET_SENDER_NAME;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("sends the code through Brevo from the-mind-space.com", async () => {
    mockBrevoSend.mockResolvedValue({});

    await sendPasswordResetEmail("member@example.com", "012345");

    expect(mockBrevoSend).toHaveBeenCalledWith(
      expect.objectContaining({
        sender: { email: "admin@the-mind-space.com", name: "The Mind Space" },
        to: [{ email: "member@example.com" }],
        htmlContent: expect.stringContaining("012345"),
      })
    );
  });

  it("reports a failure when Brevo rejects the email", async () => {
    mockBrevoSend.mockRejectedValue(new Error("rejected"));

    await expect(
      sendPasswordResetEmail("member@example.com", "012345")
    ).rejects.toThrow("Failed to send password reset email");
  });
});

describe("PT renewal detection and coach email dispatch", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe("isPtPackageRenewal", () => {
    const coachId = new Types.ObjectId();
    const pkgId1 = new Types.ObjectId();
    const pkgId2 = new Types.ObjectId();
    const otherPkgId = new Types.ObjectId();

    it("returns false for a brand-new client with no packages", async () => {
      const result = await SubscriptionsService.isPtPackageRenewal([], {
        _id: pkgId1,
        category: "PERSONAL_TRAINING",
        coachId,
      });
      expect(result).toBe(false);
    });

    it("returns true when member purchases the same package again (even if expired)", async () => {
      const result = await SubscriptionsService.isPtPackageRenewal(
        [
          {
            pkgId: pkgId1,
            name: "PT 12",
            pkgStartDate: new Date("2026-01-01"),
            pkgEndDate: new Date("2026-02-01"),
            remainingClasses: 0,
            status: "EXPIRED",
          } as any,
        ],
        {
          _id: pkgId1,
          category: "PERSONAL_TRAINING",
          coachId,
        }
      );
      expect(result).toBe(true);
    });

    it("returns true when member purchases a different package with the same coach", async () => {
      jest.spyOn(Package, "find").mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([{ _id: pkgId1 }, { _id: pkgId2 }]),
        }),
      } as any);

      const result = await SubscriptionsService.isPtPackageRenewal(
        [
          {
            pkgId: pkgId1,
            name: "PT 8",
            pkgStartDate: new Date("2026-01-01"),
            pkgEndDate: new Date("2026-02-01"),
            remainingClasses: 0,
            status: "EXPIRED",
          } as any,
        ],
        {
          _id: pkgId2,
          category: "PERSONAL_TRAINING",
          coachId,
        }
      );
      expect(result).toBe(true);
    });

    it("returns false when member only had a package with a different coach", async () => {
      jest.spyOn(Package, "find").mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([{ _id: pkgId1 }]),
        }),
      } as any);

      const result = await SubscriptionsService.isPtPackageRenewal(
        [
          {
            pkgId: otherPkgId,
            name: "Other Coach PT",
            pkgStartDate: new Date("2026-01-01"),
            pkgEndDate: new Date("2026-02-01"),
            remainingClasses: 4,
            status: "ACTIVE",
          } as any,
        ],
        {
          _id: pkgId1,
          category: "PERSONAL_TRAINING",
          coachId,
        }
      );
      expect(result).toBe(false);
    });
  });

  describe("sendPtPackageRenewalCoachEmail", () => {
    it("uses the corrected sender domain", () => {
      expect(TICKET_EMAIL_SENDER_ADDRESS).toBe("admin@the-mind-space.com");
    });

    it("sends a new-client assignment email via Brevo when isRenewal is false", async () => {
      process.env.BREVO_API_KEY = "mock_key";
      mockBrevoSend.mockResolvedValue({});

      const ok = await sendPtPackageRenewalCoachEmail({
        coachEmail: "coach@example.com",
        coachName: "Coach John",
        memberName: "Jane Doe",
        memberPhone: "+201000000000",
        packageName: "PT 12 Sessions",
        sessionCount: 12,
        startDate: "2026-12-05T10:00:00.000Z",
        isRenewal: false,
      });

      expect(ok).toBe(true);
      expect(mockBrevoSend).toHaveBeenCalledWith(
        expect.objectContaining({
          to: [{ email: "coach@example.com" }],
          subject: "[TMS] New PT Client Assigned: Jane Doe (PT 12 Sessions)",
          htmlContent: expect.stringContaining("New Personal Training Client"),
        })
      );
    });

    it("sends a renewal email via Gmail SMTP fallback when BREVO_API_KEY is FILL_IN", async () => {
      process.env.BREVO_API_KEY = "FILL_IN";
      process.env.MAIL_USER = "tms@gmail.com";
      process.env.MAIL_APP_PASSWORD = "app-password";
      mockSendMail.mockResolvedValue({ accepted: ["coach@example.com"] });

      const ok = await sendPtPackageRenewalCoachEmail({
        coachEmail: "coach@example.com",
        coachName: "Coach John",
        memberName: "Jane Doe",
        packageName: "PT 12 Sessions",
        sessionCount: 12,
        startDate: "2026-12-05T10:00:00.000Z",
        isRenewal: true,
      });

      expect(ok).toBe(true);
      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: "coach@example.com",
          subject: "[TMS] PT Package Renewal: Jane Doe has renewed PT 12 Sessions",
          html: expect.stringContaining("Personal Training Package Renewal"),
        })
      );
    });
  });
});
