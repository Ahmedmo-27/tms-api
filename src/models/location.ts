
import mongoose, { Schema, Document } from "mongoose";

/**
 * How members check in at a branch.
 * QR_SCAN: the member's app scans the QR codes posted at the branch.
 * ACCESS_CARD: staff scan the member's access card at the desk.
 */
export const CHECK_IN_MODES = ["QR_SCAN", "ACCESS_CARD"] as const;
export type CheckInMode = (typeof CHECK_IN_MODES)[number];

export interface ILocation extends Document {
  branchName: string;
  location: string;
  locationUrl: string;
  paymentsPin?: string;
  checkInMode: CheckInMode;
}

const LocationSchema = new Schema({
  branchName: {
    type: String,
    required: true,
  },
  location: {
    type: String,
    required: true,
  },
  locationUrl: {
    type: String,
    required: true,
  },
  paymentsPin: {
    type: String,
    default: "1967",
  },
  checkInMode: {
    type: String,
    enum: CHECK_IN_MODES,
    default: "QR_SCAN",
  },
});

const Location = mongoose.model<ILocation>("Location", LocationSchema);

export default Location;
