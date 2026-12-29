import { Request, Response, NextFunction, RequestHandler } from "express";
import {
  CacheScope,
  CacheTags,
  actorOf,
  buildCacheKey,
  cacheGet,
  cacheSet,
  invalidationCount,
  invalidateTags,
} from "../cache/response-cache";

type TagSource = string[] | ((req: Request) => string[]);

export type CacheResponseOptions = {
  ttlMs: number;
  scope: CacheScope;
  tags: TagSource;
  /** Extra request headers that change the body, such as x-app-version. */
  varyHeaders?: string[];
};

function resolveTags(req: Request, tags: TagSource): string[] {
  return typeof tags === "function" ? tags(req) : tags;
}

/**
 * Caches a 200 JSON GET body in memory.
 * Place this after authentication so `user` and `role` scopes can see the caller.
 * Browsers and proxies are told not to store the body; only this process does.
 */
export function cacheResponse(options: CacheResponseOptions): RequestHandler {
  return function cacheResponseMiddleware(
    req: Request,
    res: Response,
    next: NextFunction,
  ): void {
    if (req.method !== "GET") {
      next();
      return;
    }

    if (options.scope !== "public" && !actorOf(req)) {
      next();
      return;
    }

    const baseKey = buildCacheKey(req, options.scope);
    if (!baseKey) {
      next();
      return;
    }
    const vary = (options.varyHeaders ?? [])
      .map((header) => `${header}=${String(req.header(header) ?? "")}`)
      .join("|");
    const key = vary ? `${baseKey}|${vary}` : baseKey;

    res.set("Cache-Control", "private, max-age=0");

    const hit = cacheGet(key);
    if (hit !== undefined) {
      res.set("X-Cache", "HIT");
      res.status(200).json(hit);
      return;
    }

    res.set("X-Cache", "MISS");
    const readFrom = invalidationCount();
    const originalJson = res.json.bind(res);
    res.json = ((body?: unknown) => {
      // A write that finished while this was being read may be missing from it.
      if (res.statusCode === 200 && invalidationCount() === readFrom) {
        cacheSet(key, body, options.ttlMs, resolveTags(req, options.tags));
      }
      return originalJson(body);
    }) as Response["json"];
    next();
  };
}

/** Router-wide: any successful write drops every cached staff list. */
export function invalidateStaffReads(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (req.method === "GET") return next();
  invalidateCache([CacheTags.staff])(req, res, next);
}

/**
 * Drops tagged GET entries after a write responds with 2xx.
 * Place it before the controller on POST, PATCH, PUT, and DELETE routes.
 */
export function invalidateCache(tags: TagSource): RequestHandler {
  return function invalidateCacheMiddleware(
    req: Request,
    res: Response,
    next: NextFunction,
  ): void {
    res.on("finish", () => {
      if (res.statusCode < 200 || res.statusCode >= 300) return;
      invalidateTags(resolveTags(req, tags));
    });
    next();
  };
}
