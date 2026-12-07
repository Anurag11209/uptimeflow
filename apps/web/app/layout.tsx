import type { Metadata } from "next";
import { Inter, JetBrains_Mono, Space_Grotesk } from "next/font/google";
import { Providers } from "@/components/providers";
import "./globals.css";

/**
 * Every route renders per request, because the CSP carries a per-request nonce.
 *
 * middleware.ts mints a fresh nonce and puts it in `script-src`. Next only
 * learns that nonce by reading the Content-Security-Policy REQUEST header while
 * rendering, so a page rendered at BUILD time cannot have it: the HTML ships
 * with no `nonce` attribute on any script tag, and a nonce in `script-src`
 * means the browser refuses every inline script that lacks it.
 *
 * The result was not a degraded page, it was a blank one. Next's external
 * chunks are allowed by 'self' so React boots, but its inline scripts carry the
 * RSC flight payload — blocked, so React hydrates against nothing and discards
 * the server-rendered markup. /sign-up served a complete <form> that vanished
 * before anyone could type in it.
 *
 * Static rendering and a per-request nonce cannot both hold. Dropping the nonce
 * would mean 'unsafe-inline', which is the protection this CSP exists to keep,
 * so rendering per request is the side that gives. The cost is real: no page is
 * served from the static shell any more. It buys a CSP that is actually
 * enforced rather than one that silently breaks the app.
 */
export const dynamic = "force-dynamic";

const spaceGrotesk = Space_Grotesk({
  subsets: ["latin"],
  variable: "--font-space-grotesk",
});

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-jetbrains-mono",
});

export const metadata: Metadata = {
  title: {
    default: "Backend Uptime",
    template: "%s · Backend Uptime",
  },
  description:
    "Global uptime monitoring, incident management, and status pages for teams that cannot afford to be down.",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className="h-full">
      <body
        className={`${spaceGrotesk.variable} ${inter.variable} ${jetbrainsMono.variable} h-full`}
      >
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
