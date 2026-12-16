/**
 * How the sign-in page learns why it is being shown again.
 *
 * The session cookie belongs to the API host (api.*), and nothing served from
 * the web host (app.*) ever receives it. The only place a session can be
 * checked is therefore the browser, by asking the API. When that check fails,
 * the dashboard sends the browser to /sign-in with a `reason`, and the sign-in
 * page explains what happened instead of showing a bare form.
 *
 * The sign-in page also leaves a short-lived marker in sessionStorage just
 * before it opens the dashboard. Finding that marker on arrival means the
 * browser signed in and was sent straight back — the case that used to leave
 * the submit button spinning forever on staging — so the page can say so, even
 * when whatever sent it back gave no reason.
 */

export const SIGN_IN_REASONS = ["signed-out", "session-unavailable"] as const;
export type SignInReason = (typeof SIGN_IN_REASONS)[number];

export function signInPath(reason: SignInReason): string {
  return `/sign-in?reason=${reason}`;
}

export function parseSignInReason(value: string | null | undefined): SignInReason | null {
  return SIGN_IN_REASONS.find((reason) => reason === value) ?? null;
}

/**
 * Why a session could not be used, from the error Better Auth's client gave
 * (if any). No error, or a 401, is an ordinary signed-out visitor. Anything
 * else — a 5xx, or a request that never completed — means the session could
 * not be checked, which is not the same as not having one.
 */
export function reasonForMissingSession(error: unknown): SignInReason {
  if (error === null || error === undefined) return "signed-out";
  const status =
    typeof error === "object" && "status" in error ? (error as { status?: unknown }).status : undefined;
  return status === 401 ? "signed-out" : "session-unavailable";
}

export type SignInNotice = "session-not-kept" | "session-unavailable" | "signed-out";

export const SIGN_IN_NOTICES: Record<
  SignInNotice,
  { tone: "warning" | "error" | "info"; text: string }
> = {
  "session-not-kept": {
    tone: "warning",
    text:
      "You signed in, but your dashboard could not find the session. Make sure this " +
      "browser accepts cookies for this site, then sign in again.",
  },
  "session-unavailable": {
    tone: "error",
    text:
      "We could not confirm your session with the server just now. Check your " +
      "connection, then sign in again.",
  },
  "signed-out": {
    tone: "info",
    text: "Sign in to open your dashboard.",
  },
};

/** The notice to show when /sign-in loads, or null for none. */
export function noticeOnArrival(
  reason: SignInReason | null,
  cameBackFromDashboard: boolean,
): SignInNotice | null {
  if (reason === "session-unavailable") return "session-unavailable";
  if (cameBackFromDashboard) return "session-not-kept";
  if (reason === "signed-out") return "signed-out";
  return null;
}

const HANDOFF_KEY = "uptimeflow:dashboard-handoff";
/** Long enough for a slow dashboard load; short enough that a stale marker cannot mislabel a later visit. */
export const HANDOFF_TTL_MS = 60_000;

type HandoffStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function browserSessionStorage(): HandoffStorage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    // Storage disabled by the browser: the notices degrade to the `reason`
    // parameter alone, which still covers every redirect the app makes itself.
    return null;
  }
}

/** Called by the sign-in page just before it opens the dashboard. */
export function markDashboardHandoff(
  storage: HandoffStorage | null = browserSessionStorage(),
  now: number = Date.now(),
): void {
  try {
    storage?.setItem(HANDOFF_KEY, String(now));
  } catch {
    // Quota or privacy mode: lose the marker, never the sign-in.
  }
}

/** Reads and clears the marker; true only if it was set within HANDOFF_TTL_MS. */
export function takeDashboardHandoff(
  storage: HandoffStorage | null = browserSessionStorage(),
  now: number = Date.now(),
): boolean {
  try {
    const raw = storage?.getItem(HANDOFF_KEY) ?? null;
    storage?.removeItem(HANDOFF_KEY);
    if (raw === null) return false;
    const markedAt = Number(raw);
    return Number.isFinite(markedAt) && now - markedAt >= 0 && now - markedAt <= HANDOFF_TTL_MS;
  } catch {
    return false;
  }
}

/** Called by the dashboard once the session has loaded: the handoff succeeded. */
export function clearDashboardHandoff(storage: HandoffStorage | null = browserSessionStorage()): void {
  try {
    storage?.removeItem(HANDOFF_KEY);
  } catch {
    // Nothing to do.
  }
}
