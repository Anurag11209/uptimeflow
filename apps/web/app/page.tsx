import type { Metadata } from "next";
import { cookies } from "next/headers";
import { Faq } from "@/components/home/faq";
import { FinalAction } from "@/components/home/final-action";
import { IncidentFlow } from "@/components/home/incident-flow";
import { Pricing } from "@/components/home/pricing";
import { ProductTour } from "@/components/home/product-tour";
import { Regions } from "@/components/home/regions";
import { SiteFooter } from "@/components/home/site-footer";
import { SiteHeader } from "@/components/home/site-header";
import { DEMO_VIEW_PARAM, parseDemoView } from "@/lib/demo-tour";
import { THEME_COOKIE, themeSetting } from "@/lib/theme";

// The homepage carries the product name; the rest of the app still uses the
// root layout's title template.
export const metadata: Metadata = {
  title: { absolute: "Uptime Flow · Monitoring & incident management" },
  description:
    "Explore how Uptime Flow monitors services, alerts your team to an outage, and keeps customers informed through recovery.",
};

/**
 * The public homepage: the approved header, hero and product tour, then one
 * section per question a visitor has — what is checked, who is alerted and
 * what customers see, what plans cost, common questions — and a last call to
 * sign up. Every section is server-rendered; the only client code is the
 * header's menus, the theme switch and the tour's tabs. Styles: app/home.css.
 */
export default async function LandingPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // Rendered in the visitor's chosen theme, or "system" to follow their OS
  // until they choose (lib/theme.ts); globals.css keys the light tokens off
  // data-theme, so there is no flash and no script before paint.
  const theme = themeSetting((await cookies()).get(THEME_COOKIE)?.value);
  // `/?view=<id>#demo` opens the tour on that view, as the header's product
  // links do; anything else shows the default, Monitoring.
  const view = parseDemoView((await searchParams)[DEMO_VIEW_PARAM]);

  return (
    <div data-theme-root data-theme={theme} className="flex min-h-screen flex-col">
      <SiteHeader theme={theme} />

      <main className="flex-1">
        <ProductTour view={view} />
        <div className="uf-lower">
          <Regions />
          <IncidentFlow />
          <Pricing />
          <Faq />
          <FinalAction />
        </div>
      </main>

      <SiteFooter />
    </div>
  );
}
