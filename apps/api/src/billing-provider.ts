import {
  createStripeBillingProvider,
  createStripeClient,
  type BillingProvider,
} from "@backend-uptime/billing";
import type { Env } from "./env.js";

/**
 * Stripe billing is optional: the provider exists only when both the API key
 * and the webhook signing secret hold real values. `parseEnv` reads an empty
 * value or the `CHANGE_ME` placeholder as "not set", so a freshly provisioned
 * environment has no provider. Without one the webhook route answers 503 and
 * billing actions return a clear "not configured" error.
 */
export function billingProviderFromEnv(
  env: Pick<Env, "billingEnabled" | "STRIPE_SECRET_KEY" | "STRIPE_WEBHOOK_SECRET">,
): BillingProvider | undefined {
  if (!env.billingEnabled || !env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET) {
    return undefined;
  }
  return createStripeBillingProvider({
    stripe: createStripeClient(env.STRIPE_SECRET_KEY),
    webhookSecret: env.STRIPE_WEBHOOK_SECRET,
  });
}
