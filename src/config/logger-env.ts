/**
 * Local file transports are unsafe on ephemeral hosts (Railway): when the
 * file stream ends, Winston's ExceptionStream can emit an unhandled
 * "write after end" and crash the process. Keep files for local/dev only.
 */
export function shouldUseFileLogging(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (env.RAILWAY_ENVIRONMENT || env.RAILWAY_ENVIRONMENT_ID) {
    return false;
  }
  if (env.NODE_ENV === 'production' || env.ENVIRONMENT === 'production') {
    return false;
  }
  return true;
}

export function isProductionLike(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return (
    env.NODE_ENV === 'production' ||
    env.ENVIRONMENT === 'production' ||
    Boolean(env.RAILWAY_ENVIRONMENT)
  );
}
