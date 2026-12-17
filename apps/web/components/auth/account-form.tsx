"use client";

import {
  forwardRef,
  useState,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type Ref,
} from "react";
import { CircleAlert, CircleCheck, Eye, EyeOff, Info, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import type { SocialProvider } from "@/lib/auth-messages";

/**
 * The building blocks of /sign-in and /sign-up, styled by app/auth.css in the
 * homepage's palette. Only those two pages use them; the other auth pages keep
 * components/auth/auth-shell.tsx and components/ui/*.
 *
 * Every field has a visible label. A field's hint and error are tied to its
 * input with aria-describedby, and an input points at the form's error too
 * when that error is about it (`describedBy`).
 */

/** The single column every state of both pages sits in. */
export function AccountCard({
  title,
  lede,
  icon,
  headingRef,
  children,
}: {
  title: string;
  lede?: ReactNode;
  /** Decorative mark above the heading. */
  icon?: ReactNode;
  /** Set when the page moves focus to the heading, as it does after a step completes. */
  headingRef?: Ref<HTMLHeadingElement>;
  children: ReactNode;
}) {
  return (
    <div className="uf-auth-card">
      {icon ? (
        <span className="uf-auth-badge" aria-hidden="true">
          {icon}
        </span>
      ) : null}
      <h1 ref={headingRef} tabIndex={headingRef ? -1 : undefined} className="uf-auth-title">
        {title}
      </h1>
      {lede ? <p className="uf-auth-lede">{lede}</p> : null}
      {children}
    </div>
  );
}

export type NoticeTone = "error" | "warning" | "info" | "success";

const TONE_ICONS: Record<NoticeTone, typeof Info> = {
  error: CircleAlert,
  warning: TriangleAlert,
  info: Info,
  success: CircleCheck,
};

/**
 * A message above the fields. Errors are announced at once (role="alert"),
 * everything else politely (role="status"). The icon carries no text, so the
 * element's text is exactly what the caller passes in.
 */
export function AccountNotice({
  tone,
  heading,
  className,
  children,
  ...props
}: HTMLAttributes<HTMLDivElement> & { tone: NoticeTone; heading?: ReactNode }) {
  const Icon = TONE_ICONS[tone];
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      data-tone={tone}
      className={cn("uf-auth-notice", className)}
      {...props}
    >
      <Icon className="uf-auth-notice-icon" aria-hidden="true" />
      <div className="uf-auth-notice-body">
        {heading ? <p className="uf-auth-notice-heading">{heading}</p> : null}
        {children}
      </div>
    </div>
  );
}

interface FieldProps {
  id: string;
  label: string;
  /** Guidance shown under the field at all times. */
  hint?: ReactNode;
  /** A problem with this field alone, shown under it. */
  error?: string | null;
  /** Marks the field invalid when the problem is described elsewhere (the form's error). */
  invalid?: boolean;
  /** Id of a message elsewhere on the page that is about this field. */
  describedBy?: string;
}

function describedByIds(id: string, { hint, error, describedBy }: FieldProps): string | undefined {
  const ids = [error ? `${id}-error` : null, describedBy, hint ? `${id}-hint` : null];
  return ids.filter(Boolean).join(" ") || undefined;
}

function FieldMessages({ id, hint, error }: FieldProps) {
  return (
    <>
      {error ? (
        <p id={`${id}-error`} className="uf-auth-field-error">
          <CircleAlert aria-hidden="true" />
          {error}
        </p>
      ) : null}
      {hint ? (
        <p id={`${id}-hint`} className="uf-auth-hint">
          {hint}
        </p>
      ) : null}
    </>
  );
}

type TextFieldProps = FieldProps & Omit<InputHTMLAttributes<HTMLInputElement>, "id">;

export const TextField = forwardRef<HTMLInputElement, TextFieldProps>(function TextField(
  { id, label, hint, error, invalid, describedBy, className, ...input },
  ref,
) {
  const field = { id, label, hint, error, invalid, describedBy };
  return (
    <div className="uf-auth-field">
      <label className="uf-auth-label" htmlFor={id}>
        {label}
      </label>
      <input
        ref={ref}
        id={id}
        className={cn("uf-auth-input", className)}
        aria-invalid={invalid || Boolean(error) || undefined}
        aria-describedby={describedByIds(id, field)}
        {...input}
      />
      <FieldMessages {...field} />
    </div>
  );
});

type PasswordFieldProps = TextFieldProps & {
  /** Shown after the field and its messages, such as a "Forgot password?" link. */
  after?: ReactNode;
};

/**
 * A password field with a show/hide button. The button sits after the input,
 * so Tab goes field, button, then on.
 */
export const PasswordField = forwardRef<HTMLInputElement, PasswordFieldProps>(
  function PasswordField(
    { id, label, hint, error, invalid, describedBy, after, className, ...input },
    ref,
  ) {
    const [visible, setVisible] = useState(false);
    const field = { id, label, hint, error, invalid, describedBy };
    return (
      <div className="uf-auth-field">
        <label className="uf-auth-label" htmlFor={id}>
          {label}
        </label>
        <div className="uf-auth-control">
          <input
            ref={ref}
            id={id}
            type={visible ? "text" : "password"}
            className={cn("uf-auth-input uf-auth-input-password", className)}
            aria-invalid={invalid || Boolean(error) || undefined}
            aria-describedby={describedByIds(id, field)}
            {...input}
          />
          <button
            type="button"
            className="uf-auth-reveal"
            aria-controls={id}
            aria-label={visible ? "Hide password" : "Show password"}
            title={visible ? "Hide password" : "Show password"}
            onClick={() => setVisible((shown) => !shown)}
          >
            {visible ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
          </button>
        </div>
        <FieldMessages {...field} />
        {after}
      </div>
    );
  },
);

/** The spinner. `animate-spin` is also what the browser specs look for to know a request is in flight. */
export function Spinner() {
  return <span className="uf-auth-spinner animate-spin" aria-hidden="true" />;
}

/**
 * The form's one primary action. While its request is in flight it is
 * disabled, shows a spinner and says what is happening.
 */
export function SubmitButton({
  pending,
  pendingLabel,
  disabled,
  children,
}: {
  pending: boolean;
  pendingLabel: string;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="submit"
      className="uf-auth-button uf-auth-primary"
      disabled={pending || disabled}
      data-pending={pending || undefined}
    >
      {pending ? <Spinner /> : null}
      {pending ? pendingLabel : children}
    </button>
  );
}

/** "or", between the form and the other ways to continue. */
export function AccountDivider({ children = "or" }: { children?: ReactNode }) {
  return (
    <p className="uf-auth-divider">
      <span>{children}</span>
    </p>
  );
}

/** The providers' own marks, as their sign-in buttons are expected to carry them. */
export function ProviderMark({ provider }: { provider: SocialProvider }) {
  if (provider === "github") {
    return (
      <svg className="uf-auth-provider" viewBox="0 0 16 16" aria-hidden="true">
        <path
          fill="currentColor"
          d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"
        />
      </svg>
    );
  }
  return (
    <svg className="uf-auth-provider" viewBox="0 0 48 48" aria-hidden="true">
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
  );
}
