import type { Metadata } from "next";
import type { ReactNode } from "react";
import { AccountShell } from "@/components/auth/account-shell";

// The page is a client component, so the title is set here.
export const metadata: Metadata = {
  title: { absolute: "Sign in · Uptime Flow" },
};

export default function SignInLayout({ children }: { children: ReactNode }) {
  return <AccountShell>{children}</AccountShell>;
}
