import type { Metadata } from "next";
import { cookies } from "next/headers";
import type { ReactNode } from "react";
import { THEME_COOKIE, themeSetting } from "@/lib/theme";
import { DashboardShell } from "./dashboard-shell";
import "./dashboard.css";

export const metadata: Metadata = {
  title: { absolute: "Dashboard · Uptime Flow", template: "%s · Uptime Flow" },
};

export default async function DashboardLayout({ children }: { children: ReactNode }) {
  const theme = themeSetting((await cookies()).get(THEME_COOKIE)?.value);
  return (
    <div className="uf-workspace" data-theme-root data-theme={theme}>
      <DashboardShell theme={theme}>{children}</DashboardShell>
    </div>
  );
}
