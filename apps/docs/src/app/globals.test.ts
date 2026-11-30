import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { compile } from "tailwindcss";

const GLOBALS_CSS_PATH = path.resolve(import.meta.dir, "globals.css");

async function compileDocsCss(): Promise<string> {
  const compiler = await compile(readFileSync(GLOBALS_CSS_PATH, "utf8"), {
    base: path.dirname(GLOBALS_CSS_PATH),
    async loadStylesheet(id, base) {
      const target = id === "tailwindcss" ? "tailwindcss/index.css" : id;
      const resolved = Bun.resolveSync(target, base);
      return {
        path: resolved,
        base: path.dirname(resolved),
        content: readFileSync(resolved, "utf8"),
      };
    },
    async loadModule(id, base, resourceHint) {
      const resolved = Bun.resolveSync(id, base);
      return {
        path: resolved,
        base: path.dirname(resolved),
        module: resourceHint === "plugin" ? () => {} : {},
      };
    },
  });

  return compiler.build(["font-sans", "font-mono", "font-serif"]);
}

describe("docs globals.css font theme", () => {
  test("maps Tailwind font utilities and defaults to Geist token variables", async () => {
    const css = await compileDocsCss();
    const normalized = css.replace(/\s+/g, " ");

    expect(normalized).toContain(
      "--ds-font-sans: var(--font-geist-sans), ui-sans-serif, system-ui, -apple-system, sans-serif;",
    );
    expect(normalized).toContain(
      "--ds-font-mono: var(--font-geist-mono), ui-monospace, SFMono-Regular, Menlo, monospace;",
    );
    expect(normalized).toContain("--default-font-family: var(--ds-font-sans);");
    expect(normalized).toContain(
      "--default-mono-font-family: var(--ds-font-mono);",
    );
    expect(normalized).toContain(
      ".font-sans { font-family: var(--ds-font-sans); }",
    );
    expect(normalized).toContain(
      ".font-mono { font-family: var(--ds-font-mono); }",
    );
    expect(normalized).not.toContain("--font-sans: ui-sans-serif");
    expect(normalized).not.toContain("--font-mono: ui-monospace");
  });
});
