import { isIP } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { createSecureLookup, SsrfError, validateHost } from "@backend-uptime/notifications";
import type { CertInfo, Probe, ProbeSignal } from "../types.js";
import { certName } from "./http.js";

const DEFAULT_TLS_PORT = 443;

/**
 * SSL probe. Opens a TLS connection (SNI set) and reports the peer
 * certificate's expiry. Reachability is the handshake; the actual
 * expired/near-expiry classification happens in `evaluateValidations`, which
 * turns `cert.daysUntilExpiry` into DOWN (expired) or DEGRADED (near expiry).
 */
export const sslProbe: Probe = async (monitor, ctx) => {
  const rawHost = monitor.host ?? (monitor.url ? new URL(monitor.url).hostname : null);
  if (!rawHost) {
    return { reachable: false, responseMs: 0, errorType: "config", errorMessage: "Monitor needs a host or url." };
  }

  // SSRF guard, part 1: classify the host before any socket exists. Node never
  // calls `lookup` for an IP literal, so without this a host (or URL host) of
  // 127.0.0.1 or 169.254.169.254 would connect unchecked.
  let host: string;
  try {
    host = validateHost(rawHost);
  } catch (err) {
    if (!(err instanceof SsrfError)) throw err;
    return { reachable: false, responseMs: 0, errorType: "blocked", errorMessage: err.message };
  }

  const port = monitor.port ?? (monitor.url ? Number(new URL(monitor.url).port) || DEFAULT_TLS_PORT : DEFAULT_TLS_PORT);
  const started = performance.now();

  return new Promise<ProbeSignal>((resolve) => {
    let settled = false;
    const socket = tlsConnect({
      host,
      port,
      // SNI carries a host name, never an IP address (RFC 6066).
      servername: isIP(host) ? undefined : host,
      // Always complete the handshake so we can read the cert; verification is
      // reported separately rather than hard-failing the connection.
      rejectUnauthorized: false,
      timeout: monitor.timeoutSeconds * 1000,
      // SSRF guard, part 2: for names, validate + pin the resolved IP at connect time.
      lookup: createSecureLookup(),
    });

    const done = (signal: ProbeSignal): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      ctx.signal.removeEventListener("abort", onAbort);
      resolve(signal);
    };
    const fail = (errorType: string, message: string): void =>
      done({ reachable: false, responseMs: Math.round(performance.now() - started), errorType, errorMessage: message });

    const onAbort = (): void => fail("timeout", "TLS connection aborted.");
    ctx.signal.addEventListener("abort", onAbort, { once: true });

    socket.once("secureConnect", () => {
      const peer = socket.getPeerCertificate();
      if (!peer || !peer.valid_to) {
        fail("tls", "No peer certificate presented.");
        return;
      }
      const validTo = new Date(peer.valid_to);
      const cert: CertInfo = {
        validTo,
        validFrom: new Date(peer.valid_from),
        daysUntilExpiry: Math.floor((validTo.getTime() - ctx.now.getTime()) / 86_400_000),
        issuer: certName(peer.issuer?.O) ?? certName(peer.issuer?.CN),
        subject: certName(peer.subject?.CN),
      };
      done({ reachable: true, responseMs: Math.round(performance.now() - started), cert });
    });
    socket.once("timeout", () => fail("timeout", "TLS handshake timed out."));
    socket.once("error", (err: NodeJS.ErrnoException) => {
      const type = err.code?.startsWith("ssrf")
        ? "blocked"
        : err.code === "ECONNREFUSED"
          ? "refused"
          : err.code === "ENOTFOUND"
            ? "dns"
            : "tls";
      fail(type, err.message);
    });
  });
};
