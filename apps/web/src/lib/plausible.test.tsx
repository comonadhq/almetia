import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { PlausibleAnalytics } from "@/components/plausible-analytics";
import { plausibleSnippetFromEnv } from "@/lib/plausible";

const HOSTED_SCRIPT = "https://plausible.io/js/script.js";

describe("plausibleSnippetFromEnv [criterion:WEB-PLAUSIBLE-1] [control:web-plausible-snippet]", () => {
  test("stays off when the domain env var is unset or blank", () => {
    expect(plausibleSnippetFromEnv({})).toBeNull();
    expect(
      plausibleSnippetFromEnv({ NEXT_PUBLIC_PLAUSIBLE_DOMAIN: "   " }),
    ).toBeNull();
  });

  test("uses almetia.com with the hosted script.js when that domain is set", () => {
    expect(
      plausibleSnippetFromEnv({
        NEXT_PUBLIC_PLAUSIBLE_DOMAIN: " almetia.com ",
      }),
    ).toEqual({
      domain: "almetia.com",
      scriptSrc: HOSTED_SCRIPT,
    });
  });

  test("accepts an https script URL override and rejects anything else", () => {
    expect(
      plausibleSnippetFromEnv({
        NEXT_PUBLIC_PLAUSIBLE_DOMAIN: "almetia.com",
        NEXT_PUBLIC_PLAUSIBLE_SCRIPT_SRC:
          "https://stats.example.com/js/script.js",
      }),
    ).toEqual({
      domain: "almetia.com",
      scriptSrc: "https://stats.example.com/js/script.js",
    });
    expect(
      plausibleSnippetFromEnv({
        NEXT_PUBLIC_PLAUSIBLE_DOMAIN: "almetia.com",
        NEXT_PUBLIC_PLAUSIBLE_SCRIPT_SRC: "http://plausible.io/js/script.js",
      }),
    ).toBeNull();
    expect(
      plausibleSnippetFromEnv({
        NEXT_PUBLIC_PLAUSIBLE_DOMAIN: "not a domain",
      }),
    ).toBeNull();
  });
});

describe("PlausibleAnalytics", () => {
  test("renders the deferred hosted script so pushState navigations count", () => {
    const html = renderToStaticMarkup(
      <PlausibleAnalytics
        snippet={{
          domain: "almetia.com",
          scriptSrc: HOSTED_SCRIPT,
        }}
      />,
    );
    expect(html).toContain('defer=""');
    expect(html).toContain('data-domain="almetia.com"');
    expect(html).toContain(`src="${HOSTED_SCRIPT}"`);
  });

  test("renders nothing when analytics are off", () => {
    expect(renderToStaticMarkup(<PlausibleAnalytics snippet={null} />)).toBe(
      "",
    );
  });
});
