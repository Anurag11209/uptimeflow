/**
 * The dedupe key a monitor's open "down" incident holds. The pipeline sets it
 * when it opens the incident, and resolving clears it, whether a recovery or a
 * person resolves it. (monitorId, fingerprint) is unique, so a monitor has at
 * most one open incident, and this key finds it with one index lookup however
 * many incidents the monitor has had.
 */
export function downFingerprint(monitorId: string): string {
  return `${monitorId}:down`;
}
