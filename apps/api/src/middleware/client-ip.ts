import type { RequestHandler } from "express";
import { CLIENT_IP_HEADER } from "@backend-uptime/shared";

/**
 * Pins the client address for everything downstream of Express.
 *
 * `req.ip` is worked out by Express from the socket and the configured number
 * of trusted proxy hops (`trust proxy`, see `TRUSTED_PROXY_HOPS`). Better Auth
 * does not see `req.ip`: it is handed a Fetch `Request` and reads the address
 * from a header. This copies the trusted address into the one header the auth
 * layer is configured to read, replacing anything the client sent under that
 * name, so the two layers cannot disagree about who is calling.
 *
 * Must run before the `/api/auth/*` mount.
 */
export function trustedClientIp(): RequestHandler {
  return (req, _res, next) => {
    // A client-supplied value is dropped whether or not there is an address
    // to replace it with.
    delete req.headers[CLIENT_IP_HEADER];
    if (req.ip) req.headers[CLIENT_IP_HEADER] = req.ip;
    next();
  };
}
