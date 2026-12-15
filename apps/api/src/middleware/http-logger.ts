import type { IncomingMessage } from "node:http";
import { pinoHttp } from "pino-http";
import type { RequestHandler } from "express";
import { scrubRequest, scrubResponse, scrubUrl, type LoggedRequest } from "../log-redaction.js";
import type { Logger } from "../telemetry.js";

const QUIET_PATHS = new Set(["/healthz", "/readyz", "/metrics"]);

/**
 * One log line per request. The URL and headers are logged, so both go through
 * log-redaction first: an API key, a password-reset token or an OAuth code in
 * the log is a credential handed to everyone who can read it.
 */
export function httpLogger(logger: Logger): RequestHandler {
  return pinoHttp({
    logger,
    serializers: {
      req: (req: LoggedRequest) => scrubRequest(req),
      res: (res: { statusCode?: unknown; headers?: unknown }) => scrubResponse(res),
    },
    genReqId: (req) => (req as IncomingMessage & { requestId?: string }).requestId ?? "unknown",
    autoLogging: {
      ignore: (req) => QUIET_PATHS.has((req.url ?? "").split("?")[0] ?? ""),
    },
    customLogLevel: (_req, res, err) => {
      if (err || res.statusCode >= 500) return "error";
      if (res.statusCode >= 400) return "warn";
      return "info";
    },
    customSuccessMessage: (req, res) => `${req.method} ${scrubUrl(req.url ?? "")} ${res.statusCode}`,
    customErrorMessage: (req, res) => `${req.method} ${scrubUrl(req.url ?? "")} ${res.statusCode}`,
  }) as unknown as RequestHandler;
}
