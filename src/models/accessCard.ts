import mongoose, { Schema, Document, Types } from "mongoose";

export type AccessCardStatus = "ACTIVE" | "REVOKED";

/**
 * A member's physical access card, used at branches whose check-in mode is
 * ACCESS_CARD. One card covers open gym and classes. `code` is the card number
 * the reader reports (linked by scanning the card when it is issued), or a
 * generated code.
 */
export interface IAccessCard extends Document {
  code: string;
  uid: Types.ObjectId;
  status: AccessCardStatus;
  issuedAt: Date;
  issuedBy?: Types.ObjectId | null;
  revokedAt?: Date | null;
  revokedBy?: Types.ObjectId | null;
  revokeReason?: string | null;
}

const AccessCardSchema = new Schema<IAccessCard>({
  code: { type: String, required: true, unique: true, trim: true },
  uid: { type: Schema.Types.ObjectId, ref: "User", required: true },
  status: {
    type: String,
    enum: ["ACTIVE", "REVOKED"],
    default: "ACTIVE",
  },
  issuedAt: { type: Date, default: Date.now },
  issuedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  revokedAt: { type: Date, default: null },
  revokedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  revokeReason: { type: String, default: null },
});

// At most one active card per member.
AccessCardSchema.index(
  { uid: 1 },
  {
    unique: true,
    partialFilterExpression: { status: "ACTIVE" },
    name: "one_active_card_per_member",
  },
);

const AccessCard = mongoose.model<IAccessCard>("AccessCard", AccessCardSchema);

export default AccessCard;
