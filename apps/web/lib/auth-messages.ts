/**
 * What /sign-in and /sign-up say when a request does not go through.
 *
 * Better Auth's client returns refusals as `{ status, code, message }` and
 * throws when a request never completes. These turn either into one plain
 * sentence, plus the field it concerns when there is one, so the page can mark
 * that field and move focus to it. Kept out of the pages so the wording can be
 * tested without a browser.
 *
 * Where the server's own message is clear, it is shown as it is: the sign-in
 * specs assert that "Invalid email or password" reaches the screen verbatim.
 */

/** The parts of a Better Auth client error these functions read. */
export type AuthFailure = { status?: number; code?: string; message?: string } | null | undefined;

/** A request that never completed: API unreachable, or the connection dropped. */
export const UNREACHABLE = "We could not reach the server. Check your connection, then try again.";

export const TOO_MANY_ATTEMPTS = "Too many attempts. Wait a minute, then try again.";

const UNAVAILABLE = "Something went wrong on our side. Try again in a moment.";

/** A server message as a sentence: trimmed, with a full stop if it had none. */
export function asSentence(message: string | null | undefined): string | null {
  const text = message?.trim();
  if (!text) return null;
  return /[.!?…]$/.test(text) ? text : `${text}.`;
}

export type SignInField = "email" | "password";

export interface SignInProblem {
  message: string;
  /** The fields the message is about: marked invalid and described by it. */
  fields: SignInField[];
}

/**
 * Any refusal of an email sign-in except 403, which the page handles itself
 * (an unverified address, offered a fresh link).
 */
export function signInProblem(error: AuthFailure): SignInProblem {
  if (error?.status === 429) return { message: TOO_MANY_ATTEMPTS, fields: [] };
  if (error?.status !== undefined && error.status >= 500) return { message: UNAVAILABLE, fields: [] };
  if (error?.code === "INVALID_EMAIL") {
    return { message: "Enter a valid email address, like you@company.com.", fields: ["email"] };
  }
  // A wrong password and an unknown address get the same answer on purpose,
  // so both fields are marked: the page cannot say which one is wrong.
  return {
    message: asSentence(error?.message) ?? "Invalid email or password.",
    fields: ["email", "password"],
  };
}

export type SignUpField = "name" | "email" | "password";

export interface SignUpProblem {
  message: string;
  /** Shown beside this field when set; above the form otherwise. */
  field: SignUpField | null;
}

/** The form's own check, made before anything is sent. Unchanged wording. */
export const PASSWORD_TOO_SHORT = "Password must be at least 12 characters.";

/** The sign-up fields in the order they are read: the first with a problem gets focus. */
export const SIGN_UP_FIELDS: readonly SignUpField[] = ["name", "email", "password"];

/** What a sign-up field says when it is left empty. */
export const SIGN_UP_MISSING: Record<SignUpField, string> = {
  name: "Enter your full name.",
  email: "Enter your email address.",
  password: "Enter a password.",
};

/** The form's own findings, by field. */
export type SignUpFieldErrors = Partial<Record<SignUpField, string>>;

/**
 * The form's own checks, made before anything is sent: each field left empty,
 * and the 12-character password rule. Every field is checked, so one submit
 * names everything there is to fix.
 */
export function signUpFieldErrors(entered: Record<SignUpField, string>): SignUpFieldErrors {
  const errors: SignUpFieldErrors = {};
  // The name goes to the API exactly as typed, spaces and all, as it always
  // has: only an empty one is refused here. An address of spaces alone is
  // empty (an email field drops them from its value anyway). A password is
  // taken as typed.
  if (entered.name === "") errors.name = SIGN_UP_MISSING.name;
  if (!entered.email.trim()) errors.email = SIGN_UP_MISSING.email;
  if (!entered.password) errors.password = SIGN_UP_MISSING.password;
  else if (entered.password.length < 12) errors.password = PASSWORD_TOO_SHORT;
  return errors;
}

export function signUpProblem(error: AuthFailure): SignUpProblem {
  if (error?.status === 429) return { message: TOO_MANY_ATTEMPTS, field: null };
  if (error?.status !== undefined && error.status >= 500) return { message: UNAVAILABLE, field: null };
  switch (error?.code) {
    case "INVALID_EMAIL":
      return { message: "Enter a valid email address, like you@company.com.", field: "email" };
    case "PASSWORD_TOO_SHORT":
      return { message: PASSWORD_TOO_SHORT, field: "password" };
    case "PASSWORD_TOO_LONG":
      return { message: "Password must be 128 characters or fewer.", field: "password" };
  }
  return { message: asSentence(error?.message) ?? "Could not create your account.", field: null };
}

export type SocialProvider = "github" | "google";

export const PROVIDER_NAMES: Record<SocialProvider, string> = { github: "GitHub", google: "Google" };

/**
 * A social sign-in that could not start. The API answers 404
 * PROVIDER_NOT_FOUND for a provider it has no credentials for, which is the
 * case on any deployment where they were never set (env.ts reads a blank or
 * placeholder secret as absent). The page used to drop that error, so the
 * button did nothing at all.
 */
export function socialSignInProblem(provider: SocialProvider, error: AuthFailure): string {
  const name = PROVIDER_NAMES[provider];
  if (error?.status === 404 || error?.code === "PROVIDER_NOT_FOUND") {
    return `${name} sign-in isn't available right now. Sign in with your email and password instead.`;
  }
  if (error?.status === 429) return TOO_MANY_ATTEMPTS;
  return `We couldn't start ${name} sign-in. Try again in a moment.`;
}
