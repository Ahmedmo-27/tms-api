/**
 * Private member notes, against a real mongod: what the author can do, and that
 * nobody else — least of all the member — can see or change them.
 */
import { Types } from "mongoose";
import { api, bearer, clearDb, startHarness, stopHarness } from "./harness";
import User from "../../models/user";
import Member from "../../models/member";
import Package from "../../models/package";
import MemberNote from "../../models/memberNote";

jest.setTimeout(180000);

const PASSWORD = "NotesSuite123!";
const SECRET = "PRIVATE-NOTE-owes a towel";

type Account = { id: string; token: string };
let seq = 0;

async function account(role: string): Promise<Account> {
  const phoneNumber = `0115${String(1000000 + ++seq)}`;
  const user = await User.create({
    name: `${role} tester`,
    email: `${role.replace("_", "-")}-${seq}@notes.local`,
    phoneNumber,
    password: PASSWORD,
    role,
  });
  const login = await api().post("/auth/login").send({ phoneNumber, password: PASSWORD });
  if (login.status !== 200) throw new Error(`login ${role}: ${login.text}`);
  return { id: String(user._id), token: login.body.data.token };
}

let owner: Account;
let colleague: Account;
let member: Account;
let notesUrl: string;

const as = (who: Account) => bearer(who.token);

beforeAll(async () => {
  await startHarness();
  await clearDb();
  owner = await account("management");
  colleague = await account("management");
  member = await account("member");
  await Member.create({ uid: new Types.ObjectId(member.id) });
  // The app answers 404 for an empty catalogue, so give it one package.
  await Package.create({
    name: "Studio 10",
    numberOfSessions: 10,
    price: 5000,
    expiryPeriod: 45,
    category: "STUDIO",
  });
  notesUrl = `/admin/member/${member.id}/notes`;
});

beforeEach(async () => {
  await MemberNote.deleteMany({});
});

afterAll(stopHarness);

async function addNote(text = SECRET, who = owner): Promise<string> {
  const res = await api().post(notesUrl).set(as(who)).send({ text });
  expect(res.status).toBe(200);
  return res.body.data.note.id;
}

describe("the author", () => {
  it("starts with no notes", async () => {
    const res = await api().get(notesUrl).set(as(owner));
    expect(res.status).toBe(200);
    expect(res.body.data.notes).toEqual([]);
  });

  it("adds, lists newest first, edits and deletes", async () => {
    const first = await addNote("first");
    const second = await addNote("  second  ");

    let list = await api().get(notesUrl).set(as(owner));
    expect(list.body.data.notes.map((n: { text: string }) => n.text)).toEqual([
      "second",
      "first",
    ]);

    const edited = await api()
      .patch(`${notesUrl}/${first}`)
      .set(as(owner))
      .send({ text: "first, done" });
    expect(edited.body.data.note.text).toBe("first, done");

    const removed = await api().delete(`${notesUrl}/${second}`).set(as(owner));
    expect(removed.status).toBe(200);

    list = await api().get(notesUrl).set(as(owner));
    expect(list.body.data.notes.map((n: { text: string }) => n.text)).toEqual([
      "first, done",
    ]);
  });

  it.each([[""], ["   "], [undefined], [{ $ne: null }], ["x".repeat(2001)]])(
    "rejects invalid text %#",
    async (text) => {
      const res = await api().post(notesUrl).set(as(owner)).send({ text });
      expect(res.status).toBe(400);
      expect(await MemberNote.countDocuments()).toBe(0);
    }
  );

  it("gets a clear error for a bad id or an unknown member", async () => {
    const bad = await api().get("/admin/member/nope/notes").set(as(owner));
    expect(bad.status).toBe(400);
    const missing = await api()
      .post(`/admin/member/${new Types.ObjectId()}/notes`)
      .set(as(owner))
      .send({ text: "x" });
    expect(missing.status).toBe(404);
  });
});

describe("everyone else", () => {
  it("another manager cannot see, edit or delete the note", async () => {
    const id = await addNote();
    const list = await api().get(notesUrl).set(as(colleague));
    expect(list.body.data.notes).toEqual([]);
    const edit = await api()
      .patch(`${notesUrl}/${id}`)
      .set(as(colleague))
      .send({ text: "changed" });
    expect(edit.status).toBe(404);
    expect((await api().delete(`${notesUrl}/${id}`).set(as(colleague))).status).toBe(404);
    expect((await MemberNote.findById(id))?.text).toBe(SECRET);
  });

  it.each(["member", "user", "coach", "accountant", "mailer", "sales_manager"])(
    "%s is refused on every notes route",
    async (role) => {
      const id = await addNote();
      const who = role === "member" ? member : await account(role);
      const responses = [
        await api().get(notesUrl).set(as(who)),
        await api().post(notesUrl).set(as(who)).send({ text: "x" }),
        await api().patch(`${notesUrl}/${id}`).set(as(who)).send({ text: "x" }),
        await api().delete(`${notesUrl}/${id}`).set(as(who)),
      ];
      expect(responses.map((r) => r.status)).toEqual([403, 403, 403, 403]);
      expect(responses.map((r) => r.text).join()).not.toContain(SECRET);
    }
  );

  it("needs a login", async () => {
    expect((await api().get(notesUrl)).status).toBe(401);
  });

  it("no endpoint the member's app reads contains the note", async () => {
    await addNote();
    for (const path of [
      "/member/profile",
      "/member/profile?includeAll=true",
      "/member/classes",
      "/member/member-packages",
      "/member/packages",
    ]) {
      const res = await api().get(path).set(as(member));
      expect([path, res.status]).toEqual([path, 200]);
      expect(res.text).not.toContain(SECRET);
    }
  });

  it("the shared staff member list does not contain the note", async () => {
    await addNote();
    const res = await api().get(`/admin/member?uid=${member.id}`).set(as(colleague));
    expect(res.status).toBe(200);
    expect(res.text).toContain(member.id);
    expect(res.text).not.toContain(SECRET);
  });
});

it("deleting an account removes the notes about it", async () => {
  const leaver = await account("member");
  await Member.create({ uid: new Types.ObjectId(leaver.id) });
  await api().post(`/admin/member/${leaver.id}/notes`).set(as(owner)).send({ text: "bye" });
  await addNote("stays");
  const res = await api().delete(`/admin/users/${leaver.id}`).set(as(owner));
  expect(res.status).toBe(200);
  expect((await MemberNote.find()).map((n) => n.text)).toEqual(["stays"]);
});
