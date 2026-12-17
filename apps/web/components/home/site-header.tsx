import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { LogoMark, Wordmark } from "@/components/brand/logo";
import { ButtonLink } from "@/components/ui/button-link";

/** In-page sections of the homepage; each target carries a matching id and scroll margin. */
const SECTIONS = [
  { href: "#demo", label: "Demo" },
  { href: "#features", label: "Features" },
  { href: "#regions", label: "Regions" },
];

/**
 * The marketing header. A server component with no client state: the section
 * links are plain anchors, so it works before hydration and without JS. On
 * narrow screens the section links drop out (the hero's demo button covers the
 * one that matters) and the actions tighten so everything fits at 320 px.
 */
export function SiteHeader() {
  return (
    <header className="sticky top-0 z-30 border-b border-line-soft bg-ink/80 backdrop-blur">
      <div className="mx-auto flex h-16 w-full max-w-6xl items-center gap-3 px-4 sm:px-6">
        <Link href="/" aria-label="Uptime Flow home" className="flex shrink-0 items-center gap-2.5">
          <LogoMark />
          <Wordmark className="text-base" />
        </Link>

        <nav aria-label="Homepage sections" className="ml-6 hidden items-center gap-1 md:flex">
          {SECTIONS.map((s) => (
            <a
              key={s.href}
              href={s.href}
              className="rounded-md px-3 py-1.5 text-sm text-muted transition-colors hover:bg-panel hover:text-text"
            >
              {s.label}
            </a>
          ))}
        </nav>

        <div className="ml-auto flex items-center gap-1.5 sm:gap-2.5">
          <ButtonLink href="/sign-in" variant="ghost" size="sm">
            Sign in
          </ButtonLink>
          <ButtonLink href="/sign-up" size="sm">
            Get started <ArrowRight className="hidden size-3.5 sm:block" />
          </ButtonLink>
        </div>
      </div>
    </header>
  );
}
