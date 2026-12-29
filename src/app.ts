import express, {
  ErrorRequestHandler,
  Request,
  Response,
  NextFunction,
} from "express";
import cookieParser from "cookie-parser";
import router from "./routes";
import { ApiError } from "./core/ApiError";
import { normalizeToApiError } from "./utils/error-messages";
import { defaultLimiter } from "./config/rateLimiter";
import logger from "./config/logger";
import { getRequestContext } from "./utils/requestContext";
import { extractAppVersion } from "./middlewares/appVersion.middleware";
import { specs, swaggerUi } from "./config/swagger";
import cors from "cors";
import { CORS_ORIGINS } from "./config/corsOrigins";
import { securityHeaders } from "./middlewares/securityHeaders";

const app = express();

app.set("trust proxy", 1); // Enable trusting proxy to fix express-rate-limit X-Forwarded-For error

app.use(securityHeaders);
app.disable("x-powered-by");
app.use(
  cors({
    origin: CORS_ORIGINS,
    credentials: true, // Allow cookies / Authorization headers
    maxAge: 7200, // Let browsers reuse a preflight answer (2 h is Chrome's cap)
  })
);
app.use(
  express.json({
    verify: (req: Request, _res: Response, buf: Buffer) => {
      (req as any).rawBody = buf.toString("utf8");
    },
  })
);
app.use(cookieParser());
// Sanitize request logging — never log passwords, tokens, or auth headers
app.use((req: Request, res: Response, next: NextFunction) => {
  logger.info("Route accessed:", {
    ...getRequestContext(req, { includeHeaders: false }),
    appVersion: extractAppVersion(req),
  });
  next();
});

app.use(defaultLimiter);
app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(specs));
app.use(router);
// Mirror all routes under /api for dashboard clients that prefix requests with /api
app.use("/api", router);

app.get("/", (req, res) => {
  res.send("API running!");
});

app.use(((err: Error, req: Request, res: Response, next: NextFunction) => {
  // get request context
  const requestContext = getRequestContext(req);

  const apiError = normalizeToApiError(err, requestContext);

  if (Object.keys(apiError.context).length === 0) {
    apiError.context = requestContext;
  } else {
    apiError.context = {
      ...requestContext,
      ...apiError.context,
    };
  }

  if (res.headersSent) {
    logger.error(`${apiError.type}: ${apiError.code} - ${apiError.message}`, {
      context: apiError.context,
      stack: apiError.stack,
      note: "Response already sent; skipped sending error to client",
    });
    return;
  }

  ApiError.handle(apiError, res);
}) as ErrorRequestHandler);

app.use((req, res) => {
  // Log the route that was not found
  logger.error("Route not found:", req.method, req.path);
  res.status(404).json({ message: "Route not found" });
});

module.exports = app;
