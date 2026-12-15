import mongoose, { Schema, Document, Types } from "mongoose";

export type CheckInOptionType = "CLASS" | "PT" | "OPEN_GYM";

/** Something a card tap can be counted as. */
export interface ICheckInOption {
  /** "CLASS:<scid>", "PT" or "OPEN_GYM"; what the member or staff send back. */
  key: string;
  type: CheckInOptionType;
  scid?: Types.ObjectId | null;
  title: string;
  startTime?: Date | null;
}

export type CardEntryStatus =
  | "RECORDED" // attendance recorded, or a logged pass with nothing charged
  | "PENDING_CLASS" // entrance tap with a class coming up: waits for the class door tap
  | "AWAITING_CHOICE" // the member's phone was asked what they came for
  | "UNANSWERED" // nobody answered in time; staff can still resolve it
  | "CANCELLED" // staff dismissed it
  | "FAILED"; // refused (no package, revoked card…)

/** Which reader was tapped: the branch entrance (open gym / PT) or a class room door. */
export const CARD_DOORS = ["ENTRANCE", "CLASS"] as const;
export type CardDoor = (typeof CARD_DOORS)[number];

/**
 * One card tap at an ACCESS_CARD branch: the entry log. Records the entry
 * even when what the member came for is still to be chosen.
 */
export interface ICardEntry extends Document {
  uid: Types.ObjectId;
  cardId: Types.ObjectId;
  locationId: Types.ObjectId;
  door: CardDoor;
  tappedAt: Date;
  status: CardEntryStatus;
  options: ICheckInOption[];
  chosenKey?: string | null;
  resolvedBy?: "AUTO" | "MEMBER" | "STAFF" | null;
  resolvedByUser?: Types.ObjectId | null;
  resolvedAt?: Date | null;
  expiresAt?: Date | null;
  errorCode?: string | null;
  message?: string | null;
}

const CheckInOptionSchema = new Schema<ICheckInOption>(
  {
    key: { type: String, required: true },
    type: { type: String, enum: ["CLASS", "PT", "OPEN_GYM"], required: true },
    scid: { type: Schema.Types.ObjectId, ref: "ScheduledClass", default: null },
    title: { type: String, required: true },
    startTime: { type: Date, default: null },
  },
  { _id: false },
);

const CardEntrySchema = new Schema<ICardEntry>({
  uid: { type: Schema.Types.ObjectId, ref: "User", required: true },
  cardId: { type: Schema.Types.ObjectId, ref: "AccessCard", required: true },
  locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
  door: { type: String, enum: CARD_DOORS, default: "ENTRANCE" },
  tappedAt: { type: Date, default: Date.now },
  status: {
    type: String,
    enum: [
      "RECORDED",
      "PENDING_CLASS",
      "AWAITING_CHOICE",
      "UNANSWERED",
      "CANCELLED",
      "FAILED",
    ],
    required: true,
  },
  options: { type: [CheckInOptionSchema], default: [] },
  chosenKey: { type: String, default: null },
  resolvedBy: {
    type: String,
    enum: ["AUTO", "MEMBER", "STAFF", null],
    default: null,
  },
  resolvedByUser: { type: Schema.Types.ObjectId, ref: "User", default: null },
  resolvedAt: { type: Date, default: null },
  expiresAt: { type: Date, default: null },
  errorCode: { type: String, default: null },
  message: { type: String, default: null },
});

CardEntrySchema.index({ uid: 1, tappedAt: -1 });
CardEntrySchema.index({ locationId: 1, tappedAt: -1 });
CardEntrySchema.index({ status: 1, expiresAt: 1 });

const CardEntry = mongoose.model<ICardEntry>("CardEntry", CardEntrySchema);

export default CardEntry;
