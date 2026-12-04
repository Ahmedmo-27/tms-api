import mongoose, { Document, Schema, Types } from "mongoose";

export const MEMBER_NOTE_MAX_LENGTH = 2000;

/**
 * A private note a staff account keeps about a member.
 *
 * Deliberately its own collection rather than a field on Member or User: those
 * documents are serialised to the member's own app, and a note must never be.
 */
export interface IMemberNote extends Document {
  /** User id of the member the note is about. */
  memberId: Types.ObjectId;
  /** Staff account that wrote the note, and the only one that can read it. */
  authorId: Types.ObjectId;
  text: string;
  createdAt: Date;
  updatedAt: Date;
}

const MemberNoteSchema = new Schema<IMemberNote>(
  {
    memberId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    authorId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    text: {
      type: String,
      required: true,
      trim: true,
      maxlength: MEMBER_NOTE_MAX_LENGTH,
    },
  },
  { timestamps: true }
);

MemberNoteSchema.index({ memberId: 1, authorId: 1, createdAt: -1 });

const MemberNote = mongoose.model<IMemberNote>("MemberNote", MemberNoteSchema);

export default MemberNote;
