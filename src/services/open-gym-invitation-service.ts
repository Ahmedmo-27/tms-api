import { ClientSession, Types } from "mongoose";
import { Server } from "http";
import Member, { IMemberPackageData } from "../models/member";
import DailyAttendance from "../models/dailyAttendance";
import Package, { resolveOpenGymInvitations } from "../models/package";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../core/ApiError";
import { runInTransaction } from "../utils/transaction";
import { normalizePhoneNumber } from "../utils/phone";
import { isPackageNotStarted } from "../utils/timezone";
import { memberPackageGrantsAccessAtLocation } from "../utils/open-gym-location";
import { resolvePackageStatus } from "./package-status-service";
import logger from "../config/logger";

/** `method` label on the guest's open gym row. */
export const OPEN_GYM_INVITATION_METHOD = "Invitation";

export interface UseOpenGymInvitationInput {
  /** Inviting member (User id). */
  uid: string;
  /** Subdocument id of the member's package to take the invitation from. */
  memberPackageId: string;
  guestName: string;
  guestPhone: string;
  locationId: string;
  staffId?: string;
}

export interface UseOpenGymInvitationResult {
  invitationsTotal: number;
  invitationsLeft: number;
  dayId: string;
  rowId: string;
}

/** Fields of an open gym row that tie it to the invitation that paid for it. */
export interface InvitedRow {
  _id?: unknown;
  invitedBy?: unknown;
  invitedByPackageId?: unknown;
}

function assertPackageUsable(
  pkg: IMemberPackageData,
  name: string,
  category?: string,
): void {
  // Real data mixes "Active" and "ACTIVE".
  const status = resolvePackageStatus(
    {
      status: String(pkg.status ?? "").toUpperCase(),
      pkgEndDate: pkg.pkgEndDate,
      remainingClasses: pkg.remainingClasses,
      freezeInfo: pkg.freezeInfo,
    },
    new Date(),
    category,
  );
  if (status === "FROZEN") {
    throw new ForbiddenError(
      "PACKAGE_FROZEN",
      `"${name}" is frozen. Unfreeze it before using an invitation`,
    );
  }
  if (status === "EXPIRED") {
    throw new ForbiddenError(
      "PACKAGE_EXPIRED",
      `"${name}" has expired, so its invitations can no longer be used`,
    );
  }
  if (status !== "ACTIVE") {
    throw new ForbiddenError("PACKAGE_NOT_ACTIVE", `"${name}" is not active`);
  }
  if (isPackageNotStarted(pkg.pkgStartDate)) {
    throw new ForbiddenError(
      "PACKAGE_NOT_STARTED",
      `"${name}" has not started yet`,
    );
  }
}

export class OpenGymInvitationService {
  /**
   * Takes one invitation off the member's package and checks the guest in to
   * open gym. Both happen in one transaction, so neither can exist alone.
   */
  static async useInvitation(
    input: UseOpenGymInvitationInput,
    io?: Server,
  ): Promise<UseOpenGymInvitationResult> {
    const { uid, memberPackageId, locationId, staffId } = input;
    if (!Types.ObjectId.isValid(uid) || !Types.ObjectId.isValid(memberPackageId)) {
      throw new BadRequestError("INVALID_ID", "Member or package id is not valid");
    }
    const guestName = String(input.guestName ?? "").trim();
    const guestPhone = normalizePhoneNumber(String(input.guestPhone ?? ""));
    if (guestName.length < 2) {
      throw new BadRequestError("INVALID_GUEST_NAME", "Enter the guest's name");
    }
    if (!/^[0-9]{11}$/.test(guestPhone)) {
      throw new BadRequestError(
        "INVALID_GUEST_PHONE",
        "The guest's phone number must be 11 digits",
      );
    }

    const result = await runInTransaction(async (session: ClientSession) => {
      const member = await Member.findOne({ uid })
        .populate({ path: "uid", select: "name phoneNumber" })
        .session(session);
      if (!member) {
        throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found");
      }
      const inviterPhone = (member.uid as unknown as { phoneNumber?: string } | null)
        ?.phoneNumber;
      if (inviterPhone && normalizePhoneNumber(inviterPhone) === guestPhone) {
        throw new BadRequestError(
          "CANNOT_INVITE_SELF",
          "That is the member's own phone number. Enter the guest's number",
        );
      }

      const holding = member.packages.find(
        (p) => p._id?.toString() === memberPackageId,
      );
      if (!holding) {
        throw new NotFoundError(
          "PACKAGE_NOT_FOUND",
          "This member does not hold that package",
        );
      }
      const catalog = await Package.findById(holding.pkgId).session(session);
      const name = catalog?.name ?? holding.name ?? "Package";
      const total = resolveOpenGymInvitations(catalog);
      if (total === 0) {
        throw new ForbiddenError(
          "NO_INVITATIONS_ON_PACKAGE",
          `"${name}" does not come with invitations`,
        );
      }
      assertPackageUsable(holding, name, catalog?.category);
      if (
        !memberPackageGrantsAccessAtLocation(
          holding.locationId,
          catalog?.locationId,
          locationId,
        )
      ) {
        throw new ForbiddenError(
          "NO_ACCESS_AT_LOCATION",
          `"${name}" does not cover open gym at this branch`,
        );
      }

      if (
        await DailyAttendance.hasSuccessfulOpenGymGuestToday(
          guestPhone,
          locationId,
          session,
        )
      ) {
        throw new ConflictError(
          "ATTENDANCE_ALREADY_RECORDED",
          "This guest is already checked in to open gym today",
        );
      }

      const { dayId, rowId } = await DailyAttendance.recordOpenGymGuestAttendance(
        guestName,
        guestPhone,
        OPEN_GYM_INVITATION_METHOD,
        session,
        "SUCCESS",
        io as Server,
        locationId,
        undefined,
        { invitedBy: uid, invitedByPackageId: memberPackageId },
      );

      // Matching only while the last slot is still empty keeps two desks from
      // spending the same invitation, whatever each of them read above.
      const spent = await Member.updateOne(
        {
          uid,
          packages: {
            $elemMatch: {
              _id: new Types.ObjectId(memberPackageId),
              [`openGymInvitations.${total - 1}`]: { $exists: false },
            },
          },
        },
        {
          $push: {
            "packages.$.openGymInvitations": {
              guestName,
              guestPhone,
              usedAt: new Date(),
              usedBy: staffId ? new Types.ObjectId(staffId) : null,
              dayId: new Types.ObjectId(dayId),
              rowId: new Types.ObjectId(rowId),
            },
          },
        },
        { session },
      );
      if (spent.modifiedCount !== 1) {
        throw new ConflictError(
          "NO_INVITATIONS_LEFT",
          `No invitations left on "${name}"`,
        );
      }

      return {
        invitationsTotal: total,
        invitationsLeft: total - (holding.openGymInvitations?.length ?? 0) - 1,
        dayId,
        rowId,
      };
    });

    logger.info(
      `[OpenGymInvitation] Member ${uid} used an invitation (row ${result.rowId}), ${result.invitationsLeft} left`,
    );
    io?.emit("SUCCESS-SCAN", {
      code: "OPEN_GYM_INVITATION",
      message: "Success",
      member: guestName,
    });
    return result;
  }

  /** Gives the invitation behind a guest's check-in back to the member. */
  static async returnInvitation(
    row: InvitedRow,
    session: ClientSession,
  ): Promise<void> {
    if (!row.invitedBy || !row.invitedByPackageId || !row._id) return;
    await Member.updateOne(
      {
        uid: String(row.invitedBy),
        "packages._id": new Types.ObjectId(String(row.invitedByPackageId)),
      },
      {
        $pull: {
          "packages.$.openGymInvitations": {
            rowId: new Types.ObjectId(String(row._id)),
          },
        },
      },
      { session },
    );
  }

  /** Keeps the member's invitation record in step with a corrected guest row. */
  static async syncGuestDetails(
    row: InvitedRow & { guestName?: string; guestPhone?: string },
    session: ClientSession,
  ): Promise<void> {
    if (!row.invitedBy || !row.invitedByPackageId || !row._id) return;
    await Member.updateOne(
      { uid: String(row.invitedBy) },
      {
        $set: {
          "packages.$[pkg].openGymInvitations.$[inv].guestName": row.guestName,
          "packages.$[pkg].openGymInvitations.$[inv].guestPhone": row.guestPhone,
        },
      },
      {
        arrayFilters: [
          { "pkg._id": new Types.ObjectId(String(row.invitedByPackageId)) },
          { "inv.rowId": new Types.ObjectId(String(row._id)) },
        ],
        session,
      },
    );
  }
}
