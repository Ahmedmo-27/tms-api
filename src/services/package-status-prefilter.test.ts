/**
 * syncAllPackageStatuses first checks each candidate with packageNeedsSync and
 * only loads full documents for those it flags. That is only safe if
 * packageNeedsSync says "yes" exactly when the sync itself would change the
 * package, so compare the two over every combination of the fields they read.
 */
import { PackageStatusService, packageNeedsSync } from "./package-status-service";

type TestPkg = Parameters<typeof packageNeedsSync>[0];
type SyncMember = Parameters<typeof PackageStatusService.syncMemberPackageStatuses>[0];

const NOW = new Date("2026-12-06T09:00:00Z"); // 11:00 Cairo
const DAY = 24 * 60 * 60 * 1000;

const statuses = [undefined, "ACTIVE", "Active", "active", "EXPIRED", "COMPLETED", "FROZEN", "DELETED", "PENDING"];
const endDates = [
  undefined,
  new Date(NOW.getTime() - 30 * DAY),
  new Date("2026-12-05T21:59:59Z"), // last instant of yesterday, Cairo
  new Date("2026-12-05T22:00:00Z"), // start of today, Cairo
  new Date(NOW.getTime() + 30 * DAY),
  "not-a-date",
];
const remaining = [undefined, -1, 0, 1, 1000];
const freezes = [
  undefined,
  { isFrozen: false },
  { isFrozen: true },
  { isFrozen: true, freezeEndDate: new Date(NOW.getTime() - DAY) },
  { isFrozen: true, freezeEndDate: new Date(NOW.getTime() + DAY) },
  { isFrozen: false, freezeEndDate: new Date(NOW.getTime() - DAY) },
  { isFrozen: true, freezeEndDate: NOW },
];
const shapes = [
  { name: "Mat Pilates 8" },
  { name: "Spacer Mix" },
  { name: "Open Gym Monthly" },
  { category: "OPEN_GYM" },
  { category: "PERSONAL_TRAINING" },
  { pkgId: { _id: "p1", category: "MIXED", name: "Bundle" } },
  {},
];

function* allPackages() {
  for (const status of statuses)
    for (const pkgEndDate of endDates)
      for (const remainingClasses of remaining)
        for (const freezeInfo of freezes)
          for (const shape of shapes)
            yield { status, pkgEndDate, remainingClasses, freezeInfo, ...shape } as TestPkg;
}

function syncWouldChange(pkg: TestPkg, category?: string): boolean {
  const copy = JSON.parse(JSON.stringify(pkg), (key, value) =>
    (key === "pkgEndDate" || key === "freezeEndDate") && typeof value === "string" && value !== "not-a-date"
      ? new Date(value)
      : value
  );
  // Keyed like the job's own map: real package ids only.
  const categories = new Map<string, string>();
  if (category && copy.pkgId) categories.set(copy.pkgId.toString(), category);
  return PackageStatusService.syncMemberPackageStatuses(
    { uid: "u", packages: [copy] } as unknown as SyncMember,
    NOW,
    categories
  );
}

describe("packageNeedsSync", () => {
  it("agrees with syncMemberPackageStatuses for every combination", () => {
    let checked = 0;
    const disagreements: unknown[] = [];
    for (const pkg of allPackages()) {
      for (const category of [undefined, "OPEN_GYM", "GROUP_CLASSES"]) {
        const expected = syncWouldChange(pkg, category);
        // The job looks the category up by pkgId, so a package without one gets none.
        const actual = packageNeedsSync(pkg, NOW, pkg.pkgId ? category : undefined);
        checked++;
        if (expected !== actual && disagreements.length < 5) {
          disagreements.push({ pkg, category, expected, actual });
        }
      }
    }
    expect(disagreements).toEqual([]);
    expect(checked).toBeGreaterThan(10000);
  });

  it("does not modify the package it checks", () => {
    const pkg = {
      status: "FROZEN",
      pkgEndDate: new Date(NOW.getTime() + DAY),
      freezeInfo: { isFrozen: true, freezeEndDate: new Date(NOW.getTime() - DAY) },
    };
    const before = JSON.stringify(pkg);
    expect(packageNeedsSync(pkg, NOW)).toBe(true);
    expect(JSON.stringify(pkg)).toBe(before);
  });
});
