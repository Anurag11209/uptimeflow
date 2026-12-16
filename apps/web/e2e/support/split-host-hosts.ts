/**
 * The hostnames the split-host spec runs on, shared with playwright.config.ts
 * (which bakes them into the web build) and with the CI build step.
 *
 * Deployed, the web app and the API are on different hostnames under one
 * registrable domain — app.staging.uptimeflow.in and api.staging.uptimeflow.in
 * — and the session cookie belongs to the API host alone. These names keep both
 * properties: two hosts, one site. `example.com` is reserved (RFC 2606) and
 * sits under a public suffix the browser knows, so the two hosts really are
 * same-site, as on staging; a made-up suffix such as `.test` would make them
 * cross-site and change which cookies the browser sends. Chromium resolves both
 * names to 127.0.0.1 (see HOST_RESOLVER_RULES), so nothing leaves the machine.
 *
 * Both are served over HTTPS because production builds send
 * `upgrade-insecure-requests`, which would rewrite every plain-http request to
 * a name that is not localhost.
 */
export const APP_HOST = "app.staging.example.com";
export const API_HOST = "api.staging.example.com";
export const APP_PORT = 3443;
export const API_PORT = 4443;
export const APP_ORIGIN = `https://${APP_HOST}:${APP_PORT}`;
export const API_ORIGIN = `https://${API_HOST}:${API_PORT}`;

/** Chromium flag that points both names at this machine. */
export const HOST_RESOLVER_RULES = "MAP *.staging.example.com 127.0.0.1";
