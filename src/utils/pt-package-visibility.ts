import Package from "../models/package";

export type PtVisibilityCatalogPackage = {
  category?: string;
  coachId?: unknown;
};

export type PtVisibilityMemberPackage = {
  pkgId?: { toString(): string } | string | null;
  status?: string;
};

/** Personal training catalog entries (category or assigned coach). */
export function isPtCatalogPackage(pkg: PtVisibilityCatalogPackage): boolean {
  return pkg.category === "PERSONAL_TRAINING" || Boolean(extractCoachId(pkg.coachId));
}

/** Normalize raw or populated coachId to a string id. */
export function extractCoachId(coachId: unknown): string | null {
  if (coachId == null || coachId === "") return null;
  if (typeof coachId === "object" && "_id" in (coachId as object)) {
    const id = (coachId as { _id: unknown })._id;
    return id != null && id !== "" ? String(id) : null;
  }
  return String(coachId);
}

/**
 * Coach ids from packages the member has actually held (excluding DELETED).
 * Used to decide which PT catalog packages the member may see.
 */
export function collectPtCoachIdsFromCatalog(
  memberPkgIds: string[],
  catalogById: Map<string, PtVisibilityCatalogPackage>,
): Set<string> {
  const coaches = new Set<string>();
  for (const id of memberPkgIds) {
    const pkg = catalogById.get(id);
    if (!pkg || !isPtCatalogPackage(pkg)) continue;
    const coachId = extractCoachId(pkg.coachId);
    if (coachId) coaches.add(coachId);
  }
  return coaches;
}

/**
 * Non-PT packages always pass. PT packages only pass when their coach is in
 * `allowedCoachIds` (empty set => hide all PT packages).
 */
export function filterPackagesByPtCoachHistory<T extends PtVisibilityCatalogPackage>(
  packages: T[],
  allowedCoachIds: Set<string>,
): T[] {
  return packages.filter((pkg) => {
    if (!isPtCatalogPackage(pkg)) return true;
    const coachId = extractCoachId(pkg.coachId);
    if (!coachId) return false;
    return allowedCoachIds.has(coachId);
  });
}

/**
 * Resolves the set of PT coaches a member has purchased from (active,
 * expired, completed, frozen — anything except DELETED).
 */
export async function resolveMemberPurchasedPtCoachIds(
  memberPackages: PtVisibilityMemberPackage[] | undefined | null,
): Promise<Set<string>> {
  if (!memberPackages || memberPackages.length === 0) return new Set();

  const pkgIds = [
    ...new Set(
      memberPackages
        .filter((p) => p.status !== "DELETED" && p.pkgId != null)
        .map((p) => String(p.pkgId)),
    ),
  ];
  if (pkgIds.length === 0) return new Set();

  const catalog = await Package.find({ _id: { $in: pkgIds } })
    .select("_id coachId category")
    .lean();
  const byId = new Map(
    catalog.map((pkg) => [pkg._id.toString(), pkg as PtVisibilityCatalogPackage]),
  );
  return collectPtCoachIdsFromCatalog(pkgIds, byId);
}
