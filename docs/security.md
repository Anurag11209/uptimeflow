# Security Notes (Phase 1)

How the Phase 1 surface maps to the OWASP Top 10 (2021), plus operational
practices. This is a living document — later phases extend it as monitors,
billing, and the public API land.

## OWASP Top 10 mapping

**A01 Broken Access Control.** RBAC is enforced server-side in
`requirePermission` middleware against a single shared matrix; the web UI only
*mirrors* it for convenience. Org membership is resolved per request from the
database, and non-members receive 404 (not 403) to avoid existence leaks.
`assignableRoles` prevents privilege escalation through delegation (e.g. an
admin cannot mint an owner).

**A02 Cryptographic Failures.** Passwords are scrypt-hashed by Better Auth —
never stored or logged in plaintext. Sessions are opaque tokens in
`httpOnly`, `Secure`, `SameSite` cookies. TLS terminates at Cloudflare/the
load balancer. Secrets come from the environment (SSM in production), never
the repo.

**A03 Injection.** All database access goes through Prisma's parameterized
queries. Every request body, query, and param is validated with zod before it
reaches a handler; the readonly `req.query` getter in Express 5 is handled by
storing parsed values on `req.validated`.

**A04 Insecure Design.** Queue-first side effects, stateless API, existence
privacy, and a least-privilege role model are designed in, not bolted on.
Email enumeration is mitigated: forgot-password always returns success.

A verification link shows that whoever opens it can read the mailbox, not that
they chose the account's password — so an address can be registered by someone
other than its owner. The API honours a link only in a browser already tied to
the account: the one that signed up, one that has since submitted the account's
password, or one holding a session for it (`packages/auth/src/account-claim.ts`).
Opened anywhere else — by the real owner of an address a stranger registered,
or by a mail scanner — the link changes nothing and signs nobody in. A password
reset replaces the password and with it every earlier claim, which is how a
mailbox owner takes such an account over.

**A05 Security Misconfiguration.** `helmet` sets security headers;
`x-powered-by` is disabled; CORS is an explicit allowlist with credentials;
the body parser is capped at 1 MB. The metrics endpoint is bearer-guarded in
production (enforced at config parse time).

**A06 Vulnerable Components.** Pinned dependency ranges; CI runs on every PR.
Run `pnpm audit` in the pipeline and keep Better Auth current — its client API
evolves across minor versions.

**A07 Identification & Authentication Failures.** 12-character minimum
passwords, mandatory email verification before first sign-in, optional TOTP
2FA with single-use backup codes, and Redis-backed rate limiting on auth
endpoints (100 requests / 60 s) blunt credential stuffing.

Those limits are counted per client address, so the address must not be
something the client can choose. The API reads it from `X-Forwarded-For`
exactly `TRUSTED_PROXY_HOPS` entries from the right — the part the load
balancer writes — and passes that one address to the auth layer; the left-hand
entries, `CF-Connecting-IP` and every other client-supplied header are ignored.
`TRUSTED_PROXY_HOPS` must equal the number of proxies actually in front of the
API (1 for the load balancer alone, 0 when clients connect directly): set it
too high and a caller picks its own address, too low and all callers share the
proxy's.

**A08 Software & Data Integrity Failures.** Container images build from pinned
base images in multi-stage Dockerfiles and run as non-root. CI uses OIDC
federation into AWS rather than long-lived keys.

**A09 Logging & Monitoring Failures.** Structured logs carry a request id;
security-relevant events (sign-up, sign-in, password reset, invitations, org
creation) are written to an immutable audit log. The audit sink is wrapped so
a logging failure never blocks the auth path.

**A10 SSRF.** Monitors, webhooks and chat integrations connect to
tenant-supplied targets. Every outbound path goes through the guard in
`packages/notifications/src/security/ssrf.ts`, in two layers that both have to
hold:

- **Before connecting** — `validateUrl` (HTTP paths) or `validateHost` (raw
  TCP/TLS probes) rejects loopback, private, link-local, CGNAT and
  cloud-metadata targets given as IP literals, including IPv6 forms that embed
  an IPv4 address. This layer is required: Node does not call a custom `lookup`
  for an IP-literal host.
- **At connect time** — `createSecureLookup` validates the address a name
  actually resolves to, which closes DNS rebinding.

HTTP probes re-validate every redirect hop; webhook deliveries follow none. The
API also rejects such targets when a monitor is saved, as early feedback only —
the connect-time checks are the control. `SSRF_ALLOW_PRIVATE_NETWORKS=true`
switches the guard off for self-hosted installs that monitor their own network;
never set it on a multi-tenant deployment.

## Operational practices

- Rotate `BETTER_AUTH_SECRET` and `METRICS_TOKEN` per environment; never reuse
  the development defaults from `docker-compose.yml` in production.
- Run Postgres with TLS and least-privilege credentials; restrict Redis to the
  private network (it holds sessions).
- Set short, sensible CORS origins per environment via `CORS_ORIGINS`.
- Treat the audit log as append-only; ship it to durable storage.
