import {
  isProductionLike,
  shouldUseFileLogging,
} from "../../config/logger-env";

describe("shouldUseFileLogging", () => {
  it("disables file logging on Railway even when NODE_ENV is unset", () => {
    expect(
      shouldUseFileLogging({
        RAILWAY_ENVIRONMENT: "production",
      })
    ).toBe(false);

    expect(
      shouldUseFileLogging({
        RAILWAY_ENVIRONMENT_ID: "2ce1d1cc-8297-4279-b709-069b59e57905",
      })
    ).toBe(false);
  });

  it("disables file logging when NODE_ENV or ENVIRONMENT is production", () => {
    expect(shouldUseFileLogging({ NODE_ENV: "production" })).toBe(false);
    expect(shouldUseFileLogging({ ENVIRONMENT: "production" })).toBe(false);
  });

  it("enables file logging for local/dev environments", () => {
    expect(shouldUseFileLogging({})).toBe(true);
    expect(shouldUseFileLogging({ NODE_ENV: "development" })).toBe(true);
    expect(shouldUseFileLogging({ ENVIRONMENT: "testing" })).toBe(true);
  });
});

describe("isProductionLike", () => {
  it("treats Railway and production env markers as production-like", () => {
    expect(isProductionLike({ RAILWAY_ENVIRONMENT: "production" })).toBe(true);
    expect(isProductionLike({ NODE_ENV: "production" })).toBe(true);
    expect(isProductionLike({ ENVIRONMENT: "production" })).toBe(true);
    expect(isProductionLike({ NODE_ENV: "development" })).toBe(false);
    expect(isProductionLike({})).toBe(false);
  });
});
