export type ShadowCategory =
  | "FUNCTIONAL_TRAINING"
  | "STUDIO"
  | "PERSONAL_TRAINING"
  | "PRE_POST_NATAL";

export type ShadowTrackingMode = "checklist" | "attendance" | "pt_hours";

export const SHADOW_CATEGORIES: readonly ShadowCategory[] = [
  "FUNCTIONAL_TRAINING",
  "STUDIO",
  "PERSONAL_TRAINING",
  "PRE_POST_NATAL",
] as const;

export const DEFAULT_SHADOW_CATEGORY: ShadowCategory = "FUNCTIONAL_TRAINING";

export const SHADOW_CATEGORY_LABELS: Record<ShadowCategory, string> = {
  FUNCTIONAL_TRAINING: "Functional Training",
  STUDIO: "Studio",
  PERSONAL_TRAINING: "Personal Training (PT)",
  PRE_POST_NATAL: "Pre/Post Natal",
};

const TRACKING_MODE_MAP: Record<ShadowCategory, ShadowTrackingMode> = {
  FUNCTIONAL_TRAINING: "checklist",
  STUDIO: "attendance",
  PERSONAL_TRAINING: "pt_hours",
  PRE_POST_NATAL: "attendance",
};

export function isValidShadowCategory(val: unknown): val is ShadowCategory {
  return typeof val === "string" && (SHADOW_CATEGORIES as readonly string[]).includes(val);
}

export function getShadowCategoryLabel(category?: string | null): string {
  if (category && isValidShadowCategory(category)) {
    return SHADOW_CATEGORY_LABELS[category];
  }
  return SHADOW_CATEGORY_LABELS[DEFAULT_SHADOW_CATEGORY];
}

export function getTrackingModeForCategory(category?: string | null): ShadowTrackingMode {
  if (category && isValidShadowCategory(category)) {
    return TRACKING_MODE_MAP[category];
  }
  return TRACKING_MODE_MAP[DEFAULT_SHADOW_CATEGORY];
}

/**
 * Normalizes a Class.category or query string (e.g. "Functional Training", "studio", "PRE_POST_NATAL")
 * into a canonical ShadowCategory if applicable, or null if unrecognized.
 */
export function normalizeClassCategoryToShadowCategory(
  rawCategory?: string | null
): ShadowCategory | null {
  if (!rawCategory || typeof rawCategory !== "string") return null;
  const cleaned = rawCategory
    .trim()
    .toUpperCase()
    .replace(/[\s/-]+/g, "_");

  if (cleaned === "FUNCTIONAL_TRAINING" || cleaned === "FUNCTIONAL") {
    return "FUNCTIONAL_TRAINING";
  }
  if (cleaned === "STUDIO") {
    return "STUDIO";
  }
  if (
    cleaned === "PERSONAL_TRAINING" ||
    cleaned === "PT" ||
    cleaned === "ONLINE_PERSONAL_TRAINING"
  ) {
    return "PERSONAL_TRAINING";
  }
  if (cleaned === "PRE_POST_NATAL" || cleaned === "PRENATAL" || cleaned === "POSTNATAL") {
    return "PRE_POST_NATAL";
  }
  return null;
}
