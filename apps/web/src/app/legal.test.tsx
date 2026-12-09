import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import PrivacyPage from "./privacy/page";
import TermsPage from "./terms/page";

describe("B18 legal draft pages (/privacy and /terms) [criterion:B18-UX-BACKUP-1]", () => {
  test("[control:b11-privacy-disclosure] [criterion:B11-PRIVACY-1] PrivacyPage discloses Pilot Draft notice, Stripe subprocessor, zero analytics, browser extension privacy, export, and deletion", () => {
    const html = renderToStaticMarkup(PrivacyPage());
    expect(html).toContain("Pilot Draft Notice");
    expect(html).toContain("Stripe");
    expect(html).toContain("zero third-party behavioral analytics");
    expect(html).toContain("Browser Extensions (Web Clipper)");
    expect(html).toContain("activeTab");
    expect(html).toContain("zero passive background browsing tracking");
    expect(html).toContain("Chrome Web Store");
    expect(html).toContain("Mozilla AMO");
    expect(html).toContain("support@comonad.co.uk");
    expect(html).toContain("lossless ZIP and Markdown export");
    expect(html).toContain("cancels any active Stripe subscription");
  });

  test("TermsPage discloses Pilot Draft notice, 14-day cardless trial, $10/mo and $96/yr pricing, and lapsed read-only rights", () => {
    const html = renderToStaticMarkup(TermsPage());
    expect(html).toContain("Pilot Draft Notice");
    expect(html).toContain("14-day cardless free trial");
    expect(html).toContain("$10 USD/month");
    expect(html).toContain("$96 USD/year");
    expect(html).toContain("lapsed read-only state");
  });
});
