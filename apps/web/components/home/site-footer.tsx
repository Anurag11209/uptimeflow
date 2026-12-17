const REPO = "https://github.com/Anurag11209/uptimeflow";

/**
 * Footer destinations, grouped. Every one resolves for a signed-out visitor:
 * sections of this page, the public sign-in and sign-up routes, and the
 * repository's docs, which the header's Documentation and Resources links
 * already use (e2e/homepage.spec.ts holds the two to the same URLs). Dashboard
 * pages are left out; they only send a signed-out visitor to sign in.
 */
const GROUPS = [
  {
    id: "product",
    label: "Product",
    links: [
      { label: "Monitoring", href: "#regions" },
      { label: "Alerts and status pages", href: "#alerts" },
      { label: "Pricing", href: "#pricing" },
      { label: "FAQ", href: "#faq" },
    ],
  },
  {
    id: "resources",
    label: "Resources",
    links: [
      { label: "Documentation", href: `${REPO}/tree/main/docs` },
      { label: "API reference", href: `${REPO}/blob/main/docs/openapi.yaml` },
      { label: "Security overview", href: `${REPO}/blob/main/docs/security.md` },
    ],
  },
  {
    id: "account",
    label: "Account",
    links: [
      { label: "Sign in", href: "/sign-in" },
      { label: "Create an account", href: "/sign-up" },
    ],
  },
] as const;

/**
 * The homepage footer, in the approved palette: the header's Uptime Flow
 * wordmark, then the destinations above. Styles: app/home.css.
 */
export function SiteFooter() {
  return (
    <footer className="uf-footer">
      <div className="uf-wrap uf-footer-main">
        <div className="uf-footer-brand">
          <a className="uf-brand" href="/" aria-label="Uptime Flow home">
            <span className="uf-mark" aria-hidden="true" />
            <span>Uptime Flow</span>
          </a>
          <p>Uptime monitoring and incident management.</p>
        </div>
        <nav className="uf-footer-nav" aria-label="Footer">
          {GROUPS.map((group) => (
            <div key={group.id}>
              <h2 id={`footer-${group.id}`}>{group.label}</h2>
              <ul aria-labelledby={`footer-${group.id}`}>
                {group.links.map((link) => (
                  <li key={link.href}>
                    <a href={link.href}>{link.label}</a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>
      </div>
      <div className="uf-wrap uf-footer-base">
        <p>© {new Date().getFullYear()} Uptime Flow. All rights reserved.</p>
      </div>
    </footer>
  );
}
