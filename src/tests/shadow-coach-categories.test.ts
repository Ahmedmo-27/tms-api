import {
  DEFAULT_SHADOW_CATEGORY,
  getShadowCategoryLabel,
  getTrackingModeForCategory,
  isValidShadowCategory,
  normalizeClassCategoryToShadowCategory,
} from "../utils/shadowCoachCategories";
import { buildInitialPhases } from "../models/shadowCoachProgress";

describe("Shadow Coach Categories & Tracking Modes", () => {
  test("validates canonical shadow categories", () => {
    expect(isValidShadowCategory("FUNCTIONAL_TRAINING")).toBe(true);
    expect(isValidShadowCategory("STUDIO")).toBe(true);
    expect(isValidShadowCategory("PERSONAL_TRAINING")).toBe(true);
    expect(isValidShadowCategory("PRE_POST_NATAL")).toBe(true);
    expect(isValidShadowCategory("INVALID_CAT")).toBe(false);
    expect(isValidShadowCategory(undefined)).toBe(false);
  });

  test("maps each category to the expected tracking mode", () => {
    expect(getTrackingModeForCategory("FUNCTIONAL_TRAINING")).toBe("checklist");
    expect(getTrackingModeForCategory("STUDIO")).toBe("attendance");
    expect(getTrackingModeForCategory("PERSONAL_TRAINING")).toBe("pt_hours");
    expect(getTrackingModeForCategory("PRE_POST_NATAL")).toBe("attendance");
    expect(getTrackingModeForCategory(undefined)).toBe(
      getTrackingModeForCategory(DEFAULT_SHADOW_CATEGORY)
    );
  });

  test("normalizes class category strings to shadow categories", () => {
    expect(normalizeClassCategoryToShadowCategory("Functional Training")).toBe(
      "FUNCTIONAL_TRAINING"
    );
    expect(normalizeClassCategoryToShadowCategory("STUDIO")).toBe("STUDIO");
    expect(normalizeClassCategoryToShadowCategory("Personal Training")).toBe(
      "PERSONAL_TRAINING"
    );
    expect(normalizeClassCategoryToShadowCategory("PT")).toBe("PERSONAL_TRAINING");
    expect(normalizeClassCategoryToShadowCategory("Pre/Post Natal")).toBe(
      "PRE_POST_NATAL"
    );
    expect(normalizeClassCategoryToShadowCategory("Workshops")).toBeNull();
  });

  test("returns human-readable labels", () => {
    expect(getShadowCategoryLabel("FUNCTIONAL_TRAINING")).toBe("Functional Training");
    expect(getShadowCategoryLabel("STUDIO")).toBe("Studio");
    expect(getShadowCategoryLabel("PERSONAL_TRAINING")).toBe("Personal Training (PT)");
  });

  test("buildInitialPhases builds 3 phases only for checklist mode", () => {
    const ftPhases = buildInitialPhases("FUNCTIONAL_TRAINING");
    expect(ftPhases).toHaveLength(3);
    expect(ftPhases[0].checklist.length).toBeGreaterThan(0);

    expect(buildInitialPhases("STUDIO")).toEqual([]);
    expect(buildInitialPhases("PERSONAL_TRAINING")).toEqual([]);
  });
});
