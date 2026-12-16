import { z } from "zod";
import { emailSchema, passwordSchema } from "./common.js";

export const signUpSchema = z.object({
  name: z.string().trim().min(2, "Tell us your name.").max(80),
  email: emailSchema,
  password: passwordSchema,
});
export type SignUpInput = z.infer<typeof signUpSchema>;

export const signInSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, "Enter your password."),
  rememberMe: z.boolean().optional().default(true),
});
export type SignInInput = z.infer<typeof signInSchema>;

export const forgotPasswordSchema = z.object({ email: emailSchema });

export const resetPasswordSchema = z.object({
  token: z.string().min(1),
  password: passwordSchema,
});

export const totpCodeSchema = z.object({
  code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code."),
  trustDevice: z.boolean().optional().default(false),
});

/**
 * `?error=` code the API sends the web app back with when a verification link
 * is opened in a browser that is not tied to the account it would activate
 * (see `account-claim.ts` in the auth package). Nothing was changed by that
 * request. Upper case, like the codes Better Auth itself redirects with
 * (`TOKEN_EXPIRED`, `INVALID_TOKEN`).
 */
export const VERIFICATION_UNRECOGNIZED_BROWSER = "UNRECOGNIZED_BROWSER";
