import { describe, expect, it } from "vitest";
import {
  PASSWORD_TOO_SHORT,
  SIGN_UP_FIELDS,
  SIGN_UP_MISSING,
  TOO_MANY_ATTEMPTS,
  asSentence,
  signInProblem,
  signUpFieldErrors,
  signUpProblem,
  socialSignInProblem,
} from "../lib/auth-messages";

/**
 * The wording /sign-in and /sign-up show when a request does not go through.
 * Error shapes are Better Auth 1.6's: `{ status, code, message }`, with the
 * codes and messages from @better-auth/core's BASE_ERROR_CODES.
 */

describe("asSentence", () => {
  it("ends a server message with a full stop, once", () => {
    expect(asSentence("Invalid email or password")).toBe("Invalid email or password.");
    expect(asSentence("Invalid email or password.")).toBe("Invalid email or password.");
    expect(asSentence("  User already exists.  ")).toBe("User already exists.");
    expect(asSentence("Really?")).toBe("Really?");
  });

  it("has nothing to say for an empty message", () => {
    for (const empty of [undefined, null, "", "   "]) expect(asSentence(empty)).toBeNull();
  });
});

describe("sign-in", () => {
  it("shows the server's own words for a refused password, about both fields", () => {
    // The sign-in specs assert this text reaches the screen; which field is
    // wrong is deliberately not revealed, so both are marked.
    expect(
      signInProblem({ status: 401, code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" }),
    ).toEqual({ message: "Invalid email or password.", fields: ["email", "password"] });
  });

  it("falls back to its own wording when the server gives none", () => {
    expect(signInProblem({ status: 401 })).toEqual({
      message: "Invalid email or password.",
      fields: ["email", "password"],
    });
  });

  it("points a malformed address at the email field alone", () => {
    expect(signInProblem({ status: 400, code: "INVALID_EMAIL", message: "Invalid email" })).toEqual({
      message: "Enter a valid email address, like you@company.com.",
      fields: ["email"],
    });
  });

  it("names rate limiting and server faults without blaming a field", () => {
    expect(signInProblem({ status: 429, message: "Too many requests" })).toEqual({
      message: TOO_MANY_ATTEMPTS,
      fields: [],
    });
    expect(signInProblem({ status: 503, message: "Service Unavailable" }).fields).toEqual([]);
    expect(signInProblem({ status: 500 }).message).toMatch(/try again/i);
  });
});

describe("sign-up", () => {
  it("keeps the form's own password rule word for word", () => {
    expect(PASSWORD_TOO_SHORT).toBe("Password must be at least 12 characters.");
    expect(signUpProblem({ status: 400, code: "PASSWORD_TOO_SHORT", message: "Password too short" })).toEqual({
      message: PASSWORD_TOO_SHORT,
      field: "password",
    });
  });

  it("puts field problems beside their field", () => {
    expect(signUpProblem({ status: 400, code: "INVALID_EMAIL" }).field).toBe("email");
    expect(signUpProblem({ status: 400, code: "PASSWORD_TOO_LONG" })).toEqual({
      message: "Password must be 128 characters or fewer.",
      field: "password",
    });
  });

  it("shows anything else above the form, in the server's words or its own", () => {
    expect(signUpProblem({ status: 422, code: "USER_ALREADY_EXISTS", message: "User already exists." })).toEqual({
      message: "User already exists.",
      field: null,
    });
    expect(signUpProblem({ status: 400 })).toEqual({ message: "Could not create your account.", field: null });
    expect(signUpProblem({ status: 429 })).toEqual({ message: TOO_MANY_ATTEMPTS, field: null });
  });
});

describe("sign-up, before anything is sent", () => {
  const valid = { name: "Ada Lovelace", email: "ada@example.test", password: "twelve-chars" };

  it("names every empty field at once, in the order they are read", () => {
    expect(SIGN_UP_FIELDS).toEqual(["name", "email", "password"]);
    expect(signUpFieldErrors({ name: "", email: "", password: "" })).toEqual({
      name: "Enter your full name.",
      email: "Enter your email address.",
      password: "Enter a password.",
    });
  });

  it("names only the fields that are empty", () => {
    expect(signUpFieldErrors({ ...valid, email: "" })).toEqual({ email: SIGN_UP_MISSING.email });
    expect(signUpFieldErrors({ ...valid, name: "", password: "" })).toEqual({
      name: SIGN_UP_MISSING.name,
      password: SIGN_UP_MISSING.password,
    });
  });

  it("refuses only an empty name: one with spaces, even spaces alone, is taken as typed", () => {
    expect(signUpFieldErrors({ ...valid, name: "" })).toEqual({ name: "Enter your full name." });
    for (const name of ["  Ada  Lovelace ", " Ada", "Ada ", " ", "   "]) {
      expect(signUpFieldErrors({ ...valid, name }), JSON.stringify(name)).toEqual({});
    }
  });

  it("counts spaces alone as an empty address, but takes a password as typed", () => {
    expect(signUpFieldErrors({ ...valid, email: " " })).toEqual({ email: SIGN_UP_MISSING.email });
    expect(signUpFieldErrors({ ...valid, password: " ".repeat(12) })).toEqual({});
  });

  it("keeps the 12-character rule, alongside any empty field", () => {
    expect(signUpFieldErrors({ ...valid, password: "elevenchars" })).toEqual({
      password: PASSWORD_TOO_SHORT,
    });
    expect(signUpFieldErrors({ ...valid, email: "", password: "x" })).toEqual({
      email: SIGN_UP_MISSING.email,
      password: PASSWORD_TOO_SHORT,
    });
  });

  it("finds nothing in a complete form", () => {
    expect(signUpFieldErrors(valid)).toEqual({});
  });
});

describe("social sign-in", () => {
  it("says a provider the API has no credentials for is unavailable, and offers the way that works", () => {
    // What the API answers today wherever GITHUB_/GOOGLE_CLIENT_ID are unset.
    const message = socialSignInProblem("github", {
      status: 404,
      code: "PROVIDER_NOT_FOUND",
      message: "Provider not found",
    });
    expect(message).toBe(
      "GitHub sign-in isn't available right now. Sign in with your email and password instead.",
    );
    expect(socialSignInProblem("google", { status: 404 })).toMatch(/^Google sign-in isn't available/);
  });

  it("names rate limiting, and anything else plainly", () => {
    expect(socialSignInProblem("google", { status: 429 })).toBe(TOO_MANY_ATTEMPTS);
    expect(socialSignInProblem("github", { status: 500, message: "Internal Server Error" })).toBe(
      "We couldn't start GitHub sign-in. Try again in a moment.",
    );
  });
});
