import imaps from "imap-simple";
import { simpleParser } from "mailparser";
import ReceivedEmail from "../models/receivedEmail";
import User from "../models/user";
import logger from "../config/logger";
import { getIO } from "../config/socket";
import { NotificationsService } from "./notifications-service";

const extractRecipientEmails = (parsed: any): string[] => {
  const recipients = new Set<string>();

  const addAddress = (addr?: string) => {
    if (!addr) return;
    const clean = addr.trim().toLowerCase();
    const match = clean.match(/<([^>]+)>/) || [null, clean];
    const email = (match[1] || clean).trim();
    if (email.includes("@")) {
      recipients.add(email);
    }
  };

  if (parsed.to) {
    if (Array.isArray(parsed.to)) {
      for (const item of parsed.to) {
        if (item?.value && Array.isArray(item.value)) {
          item.value.forEach((v: any) => addAddress(v.address));
        } else if (item?.text) {
          addAddress(item.text);
        }
      }
    } else if (parsed.to.value && Array.isArray(parsed.to.value)) {
      parsed.to.value.forEach((v: any) => addAddress(v.address));
    } else if (typeof parsed.to.text === "string") {
      addAddress(parsed.to.text);
    }
  }

  const fwdTo = parsed.headers?.get("x-forwarded-to");
  if (typeof fwdTo === "string") addAddress(fwdTo);

  const envTo = parsed.headers?.get("x-envelope-to");
  if (typeof envTo === "string") addAddress(envTo);

  const deliveredTo = parsed.headers?.get("delivered-to");
  if (typeof deliveredTo === "string") addAddress(deliveredTo);

  const origTo = parsed.headers?.get("x-original-to");
  if (typeof origTo === "string") addAddress(origTo);

  return Array.from(recipients);
};

const findRecipientUsers = async (emails: string[]) => {
  if (!emails.length) return [];

  const escapedRegexes = emails.map(
    (e) => new RegExp(`^${e.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i")
  );

  const matchedUsers = await User.find({
    $or: [
      { tmsEmail: { $in: escapedRegexes } },
      { email: { $in: escapedRegexes } },
    ],
    role: { $in: ["management", "managing_coach", "coach", "admin", "mailer", "accountant"] },
  });

  if (matchedUsers.length === 0) {
    const staff = await User.find({
      role: { $in: ["management", "managing_coach", "coach", "admin", "mailer", "accountant"] },
    }).select("name email tmsEmail sendAsName");

    const mailDomain = (process.env.MAIL_DOMAIN || "the-mind-space.com")
      .trim()
      .toLowerCase()
      .replace(/^@/, "");

    for (const member of staff) {
      const derived = `${(member.name || "")
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "")}@${mailDomain}`;
      if (emails.includes(derived)) {
        matchedUsers.push(member as any);
      }
    }
  }

  return matchedUsers;
};

const findRecipientUser = async (emails: string[]) => {
  const users = await findRecipientUsers(emails);
  return users[0] || null;
};

const findSpamBoxName = (boxes: any, prefix = ""): string | null => {
  if (!boxes || typeof boxes !== "object") return null;
  for (const [name, box] of Object.entries<any>(boxes)) {
    const fullName = prefix ? `${prefix}${box.delimiter || "/"}${name}` : name;
    const attribs = (box.attribs || []).map((a: string) => String(a).toLowerCase());
    if (attribs.includes("\\spam") || attribs.includes("\\junk")) {
      return fullName;
    }
    if (/^(spam|junk)$/i.test(name)) {
      return fullName;
    }
    if (box.children) {
      const childMatch = findSpamBoxName(box.children, fullName);
      if (childMatch) return childMatch;
    }
  }
  return null;
};

/** Runs one IMAP sync. Resolves true when it finished without error. */
const runSync = async (): Promise<boolean> => {
  if (!process.env.MAIL_USER || !process.env.MAIL_APP_PASSWORD) {
    logger.warn("Skipping IMAP sync: MAIL_USER or MAIL_APP_PASSWORD not set");
    return false;
  }

  const config = {
    imap: {
      user: process.env.MAIL_USER,
      password: process.env.MAIL_APP_PASSWORD,
      host: "imap.gmail.com",
      port: 993,
      tls: true,
      authTimeout: 10000,
      tlsOptions: { rejectUnauthorized: false },
    },
  };

  try {
    const connection = await imaps.connect(config);

    // Discover mailboxes (INBOX + Spam/Junk fallback)
    let spamBoxName: string | null = null;
    try {
      const boxes = await connection.getBoxes();
      spamBoxName = findSpamBoxName(boxes);
    } catch (boxErr) {
      logger.debug("Failed to list mailboxes from IMAP, using standard fallback", boxErr);
    }

    const mailboxesToScan: string[] = ["INBOX"];
    const fallbackSpam = spamBoxName || "[Gmail]/Spam";
    if (!mailboxesToScan.includes(fallbackSpam)) {
      mailboxesToScan.push(fallbackSpam);
    }

    let totalProcessed = 0;

    for (const boxName of mailboxesToScan) {
      try {
        await connection.openBox(boxName);

        // Fetch emails from the last 30 days
        const delay = 30 * 24 * 3600 * 1000;
        const pastDate = new Date();
        pastDate.setTime(Date.now() - delay);
        const searchCriteria = [["SINCE", pastDate.toISOString()]];
        const fetchOptions = {
          bodies: [""], // Fetch full body
          struct: true,
        };

        const messages = await connection.search(searchCriteria, fetchOptions);
        totalProcessed += messages.length;

        for (const item of messages) {
          const all = item.parts.find((part) => part.which === "");
          if (!all || !all.body) continue;

          const parsed = await simpleParser(all.body);
          const messageId = parsed.messageId || `${boxName}-${item.attributes.uid}`;

          // Check if email already exists
          const existing = await ReceivedEmail.findOne({ messageId });
          if (!existing) {
            const recipientEmails = extractRecipientEmails(parsed);
            const recipientUser = await findRecipientUser(recipientEmails);
            const primaryRecipient = recipientEmails[0] || recipientUser?.tmsEmail || "";
            let toText = primaryRecipient;
            if (parsed.to) {
              if (Array.isArray(parsed.to)) {
                toText = parsed.to.map((t: any) => t?.text || "").filter(Boolean).join(", ") || primaryRecipient;
              } else if (typeof (parsed.to as any).text === "string") {
                toText = (parsed.to as any).text;
              }
            }

            const newEmail = new ReceivedEmail({
              from: parsed.from?.text || "Unknown",
              to: toText,
              recipientEmail: primaryRecipient ? primaryRecipient.toLowerCase() : undefined,
              recipientUser: recipientUser ? recipientUser._id : undefined,
              subject: parsed.subject || "No Subject",
              text: parsed.text || "",
              html: parsed.html || parsed.textAsHtml || "",
              date: parsed.date || new Date(),
              messageId,
              isRead: false,
            });
            await newEmail.save();

            // Send notifications for newly received email
            try {
              const fromSender = parsed.from?.text || "Unknown Sender";
              const emailSubject = parsed.subject || "No Subject";
              const snippet = (parsed.text || "").replace(/\s+/g, " ").trim().slice(0, 150);

              // 1. Determine target users for push notification (strictly recipients only)
              const targetUsers = await findRecipientUsers(recipientEmails);
              const targetUserIds = targetUsers.map((u) => String(u._id));

              if (targetUserIds.length > 0) {
                NotificationsService.notifyUsers(
                  targetUserIds,
                  `New Email: ${emailSubject}`,
                  `From: ${fromSender}`,
                  {
                    type: "NEW_EMAIL",
                    emailId: String(newEmail._id),
                    from: fromSender,
                    subject: emailSubject,
                    targetUserIds: targetUserIds.join(","),
                  }
                ).catch((notifErr) =>
                  logger.warn("Failed to send push notification for new email", notifErr)
                );
              }

              // 2. Real-time Socket.IO notification (strictly to recipient user rooms only)
              const io = getIO();
              if (io && targetUserIds.length > 0) {
                const socketPayload = {
                  id: String(newEmail._id),
                  _id: String(newEmail._id),
                  from: newEmail.from,
                  to: newEmail.to,
                  subject: newEmail.subject,
                  snippet,
                  date: newEmail.date.toISOString(),
                  recipientEmail: newEmail.recipientEmail,
                  recipientUser: recipientUser ? String(recipientUser._id) : null,
                };

                for (const uid of targetUserIds) {
                  io.to(`user:${uid}`).emit("mail:newEmail", socketPayload);
                }
              }
            } catch (notifyError) {
              logger.warn("Error notifying users of new email:", notifyError);
            }
          }
        }
      } catch (boxError: any) {
        logger.warn(`Could not sync mailbox "${boxName}": ${boxError?.message || boxError}`);
      }
    }

    connection.end();
    logger.info(`IMAP Email sync completed. Processed ${totalProcessed} recent messages across scanned mailboxes.`);
    return true;
  } catch (error) {
    logger.error("Failed to sync IMAP emails:", error);
    return false;
  }
};

/**
 * A sync still running after this long is treated as hung: the next call
 * starts a fresh one instead of waiting on it, as every call did before
 * syncs were shared.
 */
export const SYNC_STALE_AFTER_MS = 5 * 60 * 1000;

/** The dashboard's periodic sync is skipped if a sync succeeded this recently. */
export const AUTO_SYNC_FRESH_MS = 30 * 1000;

let inFlight: { promise: Promise<void>; startedAt: number } | null = null;
let lastSuccessAt = 0;

/**
 * Syncs the mailbox. A call made while a sync is already running waits for
 * that sync instead of starting a second, overlapping download.
 */
export const syncEmails = (): Promise<void> => {
  if (inFlight && Date.now() - inFlight.startedAt < SYNC_STALE_AFTER_MS) {
    return inFlight.promise;
  }
  const entry: { promise: Promise<void>; startedAt: number } = {
    startedAt: Date.now(),
    promise: Promise.resolve(),
  };
  entry.promise = runSync().then((ok) => {
    if (ok) lastSuccessAt = Date.now();
    if (inFlight === entry) inFlight = null;
  });
  inFlight = entry;
  return entry.promise;
};

/**
 * Same as syncEmails, but does nothing when a sync succeeded in the last
 * AUTO_SYNC_FRESH_MS. For background polling, where every open inbox asks.
 */
export const syncEmailsIfStale = (): Promise<void> => {
  if (!inFlight && Date.now() - lastSuccessAt < AUTO_SYNC_FRESH_MS) {
    return Promise.resolve();
  }
  return syncEmails();
};

/** Test hook: forget any running or recent sync. */
export const resetSyncStateForTests = (): void => {
  inFlight = null;
  lastSuccessAt = 0;
};
