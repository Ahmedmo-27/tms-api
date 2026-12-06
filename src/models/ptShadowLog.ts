import mongoose, { Document, Schema, Types } from "mongoose";

export interface IPtShadowLog extends Document {
  shadowCoachId: Types.ObjectId;
  leadCoachId: Types.ObjectId;
  leadCoachName: string;
  clientId: Types.ObjectId;
  clientName: string;
  sessionDate: Date;
  hours: number;
  notes?: string;
  loggedByUserId: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const PtShadowLogSchema = new Schema<IPtShadowLog>(
  {
    shadowCoachId: {
      type: Schema.Types.ObjectId,
      ref: "Coach",
      required: true,
      index: true,
    },
    leadCoachId: {
      type: Schema.Types.ObjectId,
      ref: "Coach",
      required: true,
      index: true,
    },
    leadCoachName: {
      type: String,
      required: true,
    },
    clientId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    clientName: {
      type: String,
      required: true,
    },
    sessionDate: {
      type: Date,
      required: true,
      index: true,
    },
    hours: {
      type: Number,
      required: true,
      min: 0.25,
      max: 12,
    },
    notes: {
      type: String,
      required: false,
    },
    loggedByUserId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
  },
  {
    timestamps: true,
  }
);

PtShadowLogSchema.index({ shadowCoachId: 1, sessionDate: -1 });
PtShadowLogSchema.index({ leadCoachId: 1, sessionDate: -1 });

const PtShadowLog = mongoose.model<IPtShadowLog>("PtShadowLog", PtShadowLogSchema);

export default PtShadowLog;
