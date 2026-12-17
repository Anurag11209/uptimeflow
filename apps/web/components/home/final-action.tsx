/**
 * The page's last word: one action, to the same sign-up route as the hero's
 * "Start monitoring", with sign-in for returning visitors. Styles:
 * app/home.css (the button is the hero's own .uf-primary).
 */
export function FinalAction() {
  return (
    <section className="uf-section uf-final" aria-labelledby="final-heading">
      <div className="uf-wrap">
        <div className="uf-final-panel">
          <div>
            <h2 id="final-heading">Create your first monitor</h2>
            <p>
              Add a website or API, choose who gets alerted, and publish a status page when
              you&apos;re ready.
            </p>
          </div>
          <div className="uf-final-actions">
            <a className="uf-primary" href="/sign-up">
              Start monitoring
            </a>
            <p>
              Already have an account? <a href="/sign-in">Sign in</a>
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
