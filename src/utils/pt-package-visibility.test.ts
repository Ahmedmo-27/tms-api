import {
  collectPtCoachIdsFromCatalog,
  extractCoachId,
  filterPackagesByPtCoachHistory,
  isPtCatalogPackage,
} from "./pt-package-visibility";

describe("pt-package-visibility", () => {
  describe("extractCoachId", () => {
    it("returns null for empty values", () => {
      expect(extractCoachId(null)).toBeNull();
      expect(extractCoachId(undefined)).toBeNull();
      expect(extractCoachId("")).toBeNull();
    });

    it("stringifies ObjectId-like values", () => {
      expect(extractCoachId("507f1f77bcf86cd799439011")).toBe(
        "507f1f77bcf86cd799439011",
      );
    });

    it("reads populated coach documents", () => {
      expect(
        extractCoachId({ _id: "507f1f77bcf86cd799439011", coachName: "Sara" }),
      ).toBe("507f1f77bcf86cd799439011");
    });
  });

  describe("isPtCatalogPackage", () => {
    it("treats PERSONAL_TRAINING as PT", () => {
      expect(isPtCatalogPackage({ category: "PERSONAL_TRAINING" })).toBe(true);
    });

    it("treats any package with a coach as PT", () => {
      expect(
        isPtCatalogPackage({
          category: "STUDIO",
          coachId: "507f1f77bcf86cd799439011",
        }),
      ).toBe(true);
    });

    it("ignores non-PT packages without a coach", () => {
      expect(isPtCatalogPackage({ category: "STUDIO" })).toBe(false);
      expect(isPtCatalogPackage({ category: "OPEN_GYM" })).toBe(false);
    });
  });

  describe("collectPtCoachIdsFromCatalog", () => {
    const coachA = "aaaaaaaaaaaaaaaaaaaaaaaa";
    const coachB = "bbbbbbbbbbbbbbbbbbbbbbbb";
    const studioId = "111111111111111111111111";
    const ptAId = "222222222222222222222222";
    const ptBId = "333333333333333333333333";

    const catalog = new Map([
      [studioId, { category: "STUDIO" }],
      [ptAId, { category: "PERSONAL_TRAINING", coachId: coachA }],
      [ptBId, { category: "PERSONAL_TRAINING", coachId: coachB }],
    ]);

    it("returns no coaches when the member never bought PT", () => {
      expect(collectPtCoachIdsFromCatalog([studioId], catalog)).toEqual(
        new Set(),
      );
    });

    it("returns the single coach from PT history", () => {
      expect(
        collectPtCoachIdsFromCatalog([studioId, ptAId], catalog),
      ).toEqual(new Set([coachA]));
    });

    it("returns every coach the member has purchased from", () => {
      expect(
        collectPtCoachIdsFromCatalog([ptAId, ptBId, studioId], catalog),
      ).toEqual(new Set([coachA, coachB]));
    });
  });

  describe("filterPackagesByPtCoachHistory", () => {
    const coachA = "aaaaaaaaaaaaaaaaaaaaaaaa";
    const coachB = "bbbbbbbbbbbbbbbbbbbbbbbb";
    const coachC = "cccccccccccccccccccccccc";

    const catalog = [
      { name: "20 Studio", category: "STUDIO" },
      { name: "Open Gym", category: "OPEN_GYM" },
      {
        name: "10 PT A",
        category: "PERSONAL_TRAINING",
        coachId: { _id: coachA, coachName: "A" },
      },
      {
        name: "20 PT A",
        category: "PERSONAL_TRAINING",
        coachId: coachA,
      },
      {
        name: "10 PT B",
        category: "PERSONAL_TRAINING",
        coachId: coachB,
      },
      {
        name: "10 PT C",
        category: "PERSONAL_TRAINING",
        coachId: coachC,
      },
      {
        name: "Orphan PT",
        category: "PERSONAL_TRAINING",
      },
    ];

    it("hides all PT packages when the member has no PT purchase history", () => {
      const visible = filterPackagesByPtCoachHistory(catalog, new Set());
      expect(visible.map((p) => p.name)).toEqual(["20 Studio", "Open Gym"]);
    });

    it("shows only packages for the one coach the member purchased from", () => {
      const visible = filterPackagesByPtCoachHistory(catalog, new Set([coachA]));
      expect(visible.map((p) => p.name)).toEqual([
        "20 Studio",
        "Open Gym",
        "10 PT A",
        "20 PT A",
      ]);
    });

    it("shows packages for every coach in the member's PT history", () => {
      const visible = filterPackagesByPtCoachHistory(
        catalog,
        new Set([coachA, coachB]),
      );
      expect(visible.map((p) => p.name)).toEqual([
        "20 Studio",
        "Open Gym",
        "10 PT A",
        "20 PT A",
        "10 PT B",
      ]);
    });

    it("never surfaces PT packages that have no coach assigned", () => {
      const visible = filterPackagesByPtCoachHistory(
        catalog,
        new Set([coachA, coachB, coachC]),
      );
      expect(visible.some((p) => p.name === "Orphan PT")).toBe(false);
    });
  });
});
