import type { Metadata } from "next";
import type { ReactNode } from "react";
import { AccountShell } from "@/components/auth/account-shell";

// The page is a client component, so the title is set here.
export const metadata: Metadata = {
  title: { absolute: "Create your account · Uptime Flow" },
};

export default function SignUpLayout({ children }: { children: ReactNode }) {
  return <AccountShell>{children}</AccountShell>;
}
