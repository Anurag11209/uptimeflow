/**
 * The one request header the auth layer reads the client address from.
 *
 * Better Auth takes the first value of whichever configured header is present.
 * Anything a browser or a script can send — `X-Forwarded-For`,
 * `CF-Connecting-IP` — says whatever the caller wants it to say, and Better
 * Auth's rate limiter (sign-in, password reset, two-factor codes) is keyed on
 * that address: a caller who changes the header on every request never runs
 * out of attempts.
 *
 * The API is the only component that knows how many proxies really sit in
 * front of it. It works the address out once (`TRUSTED_PROXY_HOPS`), writes it
 * to this header, and discards whatever the client sent under the same name.
 * Nothing else is believed.
 */
export const CLIENT_IP_HEADER = "x-uptimeflow-client-ip";
