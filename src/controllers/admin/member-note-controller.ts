import { Request, Response } from "express";
import { Types } from "mongoose";
import Member from "../../models/member";
import MemberNote, {
  IMemberNote,
  MEMBER_NOTE_MAX_LENGTH,
} from "../../models/memberNote";
import { BadRequestError, NotFoundError } from "../../core/ApiError";
import { SuccessResponse } from "../../core/ApiResponse";
import { AuthRequest } from "../../middlewares/auth.middleware";
import asyncHandler from "../../utils/asyncHandler";

function parseId(value: string, label: string): Types.ObjectId {
  if (!Types.ObjectId.isValid(value)) {
    throw new BadRequestError("INVALID_ID", `Invalid ${label} ID`);
  }
  return new Types.ObjectId(value);
}

function parseText(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new BadRequestError("NOTE_REQUIRED", "Please write a note first");
  if (text.length > MEMBER_NOTE_MAX_LENGTH) {
    throw new BadRequestError(
      "NOTE_TOO_LONG",
      `Notes can be at most ${MEMBER_NOTE_MAX_LENGTH} characters`
    );
  }
  return text;
}

/** Every query is scoped to the caller: notes are private to their author. */
function ownNotes(req: Request) {
  return {
    memberId: parseId(req.params.id, "member"),
    authorId: (req as AuthRequest).user._id as Types.ObjectId,
  };
}

const toDto = (note: IMemberNote) => ({
  id: String(note._id),
  text: note.text,
  createdAt: note.createdAt,
  updatedAt: note.updatedAt,
});

export const listMemberNotes = asyncHandler(async (req: Request, res: Response) => {
  const notes = await MemberNote.find(ownNotes(req)).sort({ createdAt: -1, _id: -1 });
  new SuccessResponse("Member notes found", { notes: notes.map(toDto) }).send(res);
});

export const addMemberNote = asyncHandler(async (req: Request, res: Response) => {
  const scope = ownNotes(req);
  const text = parseText(req.body?.text);
  if (!(await Member.exists({ uid: scope.memberId }))) {
    throw new NotFoundError("MEMBER_NOT_FOUND", "Member not found");
  }
  const note = await MemberNote.create({ ...scope, text });
  new SuccessResponse("Note added", { note: toDto(note) }).send(res);
});

export const updateMemberNote = asyncHandler(async (req: Request, res: Response) => {
  const note = await MemberNote.findOneAndUpdate(
    { ...ownNotes(req), _id: parseId(req.params.noteId, "note") },
    { $set: { text: parseText(req.body?.text) } },
    { new: true }
  );
  if (!note) throw new NotFoundError("NOTE_NOT_FOUND", "Note not found");
  new SuccessResponse("Note updated", { note: toDto(note) }).send(res);
});

export const deleteMemberNote = asyncHandler(async (req: Request, res: Response) => {
  const noteId = parseId(req.params.noteId, "note");
  const { deletedCount } = await MemberNote.deleteOne({ ...ownNotes(req), _id: noteId });
  if (!deletedCount) throw new NotFoundError("NOTE_NOT_FOUND", "Note not found");
  new SuccessResponse("Note deleted", { id: String(noteId) }).send(res);
});
