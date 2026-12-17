import { HOME_FAQ } from "@/lib/home-faq";

/**
 * Common questions (lib/home-faq.ts), as native <details>: each question is a
 * button for keyboard, touch and screen readers, and opens without
 * JavaScript. Styles: app/home.css.
 */
export function Faq() {
  return (
    <section id="faq" className="uf-section" aria-labelledby="faq-heading">
      <div className="uf-wrap uf-split">
        <div className="uf-section-intro">
          <div>
            <p className="uf-category">FAQ</p>
            <h2 id="faq-heading">Questions before you start</h2>
          </div>
        </div>
        <div className="uf-faq">
          {HOME_FAQ.map((item) => (
            <details key={item.id} className="uf-faq-item">
              <summary>
                <span>{item.question}</span>
                <span className="uf-faq-icon" aria-hidden="true" />
              </summary>
              <p>{item.answer}</p>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}
