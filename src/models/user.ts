import mongoose, { Model, Schema, Document } from "mongoose";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import { InternalError, NotFoundError } from "../core/ApiError";
import logger from "../config/logger";

// define user tokens
export interface Itoken {
  token: string;
  device: string;
  expiresIn?: string;
}

export interface IUser extends Document {
  email?: string;
  password?: string;
  name: string;
  phoneNumber: string;
  role: string;
  nationalId?: string;
  locationId?: mongoose.Types.ObjectId;
  tokens: Itoken[];
  resetCode: string;
  fcmTokens: string[];
  hasRamadanPackage?: boolean;
  tmsEmail?: string;
  sendAsName?: string;
  scansCategories?: string[];
  canViewPtReports?: boolean;
  createdAt: Date;
}

// define user methods interface
export interface IUserMethods {
  comparePassword(password: string): Promise<boolean>;
  generateAuthToken(deviceType: string, fcmToken?: string): Promise<string>;
  removeToken(token: string, fcmToken?: string): Promise<void>;
  removeAllTokens(): Promise<void>;
  removeExpiredTokens(): Promise<void>;
}

// define user model
type UserModel = Model<IUser, {}, IUserMethods> & {
  findByCredentials(
    phoneNumber: string,
    password: string,
  ): Promise<IUser & IUserMethods>;
};

const TokenSchema: Schema<Itoken> = new Schema({
  token: {
    type: String,
    required: true,
  },
  device: {
    type: String,
    required: true,
  },
  expiresIn: {
    type: String,
    required: false,
  },
});

const UserSchema: Schema<IUser, UserModel, IUserMethods> = new Schema({
  email: {
    type: String,
    required: false,
    default: "",
    trim: true,
    lowercase: true,
    validate: {
      validator: function (v: string) {
        if (!v || v === "") return true;
        return /^[\w-]+(\.[\w-]+)*@([\w-]+\.)+[a-zA-Z]{2,}$/.test(v);
      },
      message: "Please enter a valid email address",
    },
  },
  password: {
    type: String,
    required: false,
    trim: true,
  },
  name: {
    type: String,
    required: true,
  },
  phoneNumber: {
    type: String,
    required: true,
    unique: true,
    trim: true,
    match: [
      /^\d{11}$/,
      "Please enter a valid phone number (11 digits without spaces)",
    ],
  },
  role: {
    type: String,
    required: true,
    enum: {
      values: ["member", "user", "admin", "management", "branch_admin", "coach", "managing_coach", "shadow_coach", "mailer", "accountant", "sales", "sales_manager"],
      message: "{VALUE} is not a valid role",
    },
  },
  nationalId: {
    type: String,
    required: false,
    trim: true,
  },
  locationId: {
    type: Schema.Types.ObjectId,
    ref: "Location",
    required: false,
  },
  tokens: [TokenSchema],
  resetCode: {
    type: String,
    default: "",
    trim: true,
  },
  hasRamadanPackage: {
    type: Boolean,
    required: false,
  },
  fcmTokens: {
    type: [String],
    default: [],
  },
  tmsEmail: {
    type: String,
    trim: true,
    lowercase: true,
  },
  scansCategories: {
    type: [String],
    default: undefined,
    required: false,
  },
  sendAsName: {
    type: String,
    trim: true,
  },
  canViewPtReports: {
    type: Boolean,
    default: false,
    required: false,
  },
  createdAt: {
    type: Date,
    required: true,
    default: Date.now,
  },
});

UserSchema.index(
  { email: 1 },
  {
    unique: true,
    partialFilterExpression: {
      email: { $type: "string", $gt: "" },
    },
  }
);

UserSchema.set("toJSON", {
  transform(_doc, ret: Record<string, unknown>) {
    ret.email = ret.email || "";
    delete ret.password;
    delete ret.tokens;
    delete ret.resetCode;
    delete ret.fcmTokens;
    return ret;
  },
});

UserSchema.set("toObject", {
  transform(_doc, ret: Record<string, unknown>) {
    ret.email = ret.email || "";
    delete ret.password;
    delete ret.tokens;
    delete ret.resetCode;
    delete ret.fcmTokens;
    return ret;
  },
});

UserSchema.pre("save", async function (next) {
  const user = this;
  if (user.isModified("password") && user.password) {
    try {
      user.password = await bcrypt.hash(user.password, 12);
      next();
    } catch (error) {
      next(error as Error);
    }
  } else {
    next();
  }
});

UserSchema.static(
  "findByCredentials",
  async function (
    phoneNumber: string,
    password: string,
  ): Promise<IUser & IUserMethods> {
    const user = await this.findOne({ phoneNumber });
    const invalid = new NotFoundError(
      "INVALID_CREDENTIALS",
      "Invalid credentials",
      { phoneNumber },
    );
    if (!user || !user.password) throw invalid;
    const isValid = await user.comparePassword(password);
    if (!isValid) throw invalid;
    return user;
  },
);

UserSchema.method(
  "comparePassword",
  async function (password: string): Promise<boolean> {
    try {
      const user = this;
      if (!user.password) return false;
      return await bcrypt.compare(password, user.password);
    } catch (error) {
      throw new InternalError("BCRYPT_ERROR", "Password comparison failed");
    }
  },
);

UserSchema.method(
  "generateAuthToken",
  async function (deviceType: string, fcmToken?: string) {
    const user = this;
    const secret = process.env.JWT_SECRET;
    if (!secret)
      throw new InternalError(
        "JWT_ERROR",
        "JWT_SECRET is not defined in environment variables",
      );
    const isMobile =
      deviceType === "mobile" ||
      user.role === "member" ||
      user.role === "user";
    const effectiveDevice = isMobile ? "mobile" : deviceType;

    const tokenData = {
      uid: user._id,
      role: user.role,
      deviceType: effectiveDevice,
      jti: crypto.randomUUID(),
      iat: Math.floor(Date.now() / 1000),
    };

    // Mobile app and member tokens do not expire so members only log in once.
    // Web / dashboard tokens expire in 30 days.
    const token = isMobile
      ? jwt.sign(tokenData, secret)
      : jwt.sign(tokenData, secret, { expiresIn: "30d" });
    const expiresAt = isMobile
      ? undefined
      : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

    // Clean up expired tokens to prevent array growth, but NEVER expire mobile or member tokens
    user.tokens = user.tokens.filter((t) => {
      if (t.device === "mobile" || user.role === "member" || user.role === "user") {
        return true;
      }
      return !t.expiresIn || new Date(t.expiresIn) > new Date();
    });

    // Limit active mobile tokens per user to prevent unbounded growth from re-installations
    const MAX_MOBILE_TOKENS = 10;
    if (isMobile) {
      const mobileTokens = user.tokens.filter((t) => t.device === "mobile");
      if (mobileTokens.length >= MAX_MOBILE_TOKENS) {
        const tokensToKeep = new Set(
          mobileTokens.slice(-(MAX_MOBILE_TOKENS - 1)).map((t) => t.token)
        );
        user.tokens = user.tokens.filter(
          (t) => t.device !== "mobile" || tokensToKeep.has(t.token)
        );
      }
    }

    user.tokens.push({
      token,
      device: effectiveDevice,
      ...(expiresAt ? { expiresIn: expiresAt } : {}),
    });
    logger.info("Generated auth token for user", {
      data: { userId: user._id, deviceType: effectiveDevice, fcmToken },
    });
    if (fcmToken) user.fcmTokens.push(fcmToken);

    await user.save();
    return token;
  },
);

UserSchema.method("removeToken", async function (token, fcmToken) {
  const user = this;
  user.tokens = user.tokens.filter((t) => t.token !== token);
  if (fcmToken) {
    user.fcmTokens = user.fcmTokens.filter((fcm) => fcm !== fcmToken);
  }
  await user.save();
});

UserSchema.method("removeAllTokens", async function () {
  const user = this;
  user.tokens = [];
  await user.save();
});

UserSchema.method("removeExpiredTokens", async function () {
  const user = this;
  user.tokens = user.tokens.filter((t) => {
    if (t.device === "mobile" || user.role === "member" || user.role === "user") {
      return true;
    }
    return !t.expiresIn || new Date(t.expiresIn) > new Date();
  });
  await user.save();
});

UserSchema.index({ nationalId: 1 }, { sparse: true });
UserSchema.index({ tmsEmail: 1 }, { sparse: true });
UserSchema.index({ "tokens.token": 1 }, { sparse: true });
UserSchema.index({ role: 1, createdAt: -1 });
UserSchema.index({ locationId: 1, role: 1 });
UserSchema.index({ createdAt: -1 });
UserSchema.index({ fcmTokens: 1 }, { sparse: true });

const User = mongoose.model<IUser, UserModel>("User", UserSchema);

export default User;
