import mongoose, { Schema, Document, Types } from "mongoose";

export interface IReceivedEmail extends Document {
  from: string;
  to?: string;
  recipientEmail?: string;
  recipientUser?: Types.ObjectId;
  subject: string;
  text: string;
  html: string;
  date: Date;
  messageId: string;
  isRead: boolean;
}

const ReceivedEmailSchema: Schema<IReceivedEmail> = new Schema({
  from: {
    type: String,
    required: true,
  },
  to: {
    type: String,
    required: false,
    default: "",
  },
  recipientEmail: {
    type: String,
    required: false,
    lowercase: true,
    trim: true,
  },
  recipientUser: {
    type: Schema.Types.ObjectId,
    ref: "User",
    required: false,
  },
  subject: {
    type: String,
    required: false,
    default: "",
  },
  text: {
    type: String,
    required: false,
    default: "",
  },
  html: {
    type: String,
    required: false,
    default: "",
  },
  date: {
    type: Date,
    required: true,
  },
  messageId: {
    type: String,
    required: true,
    unique: true, // Prevent duplicate syncing
  },
  isRead: {
    type: Boolean,
    default: false,
  },
});

ReceivedEmailSchema.index({ date: -1 });
ReceivedEmailSchema.index({ recipientUser: 1, isRead: 1, date: -1 });
ReceivedEmailSchema.index({ recipientEmail: 1, isRead: 1, date: -1 });

const ReceivedEmail = mongoose.model<IReceivedEmail>("ReceivedEmail", ReceivedEmailSchema);

export default ReceivedEmail;
