import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { GEIST_TOKENS, type ThemeTokens } from "../packages/ui/src/tokens";

const ROOT = resolve(import.meta.dir, "..");
export const TOKENS_CSS_PATH = join(ROOT, "packages/ui/src/styles/tokens.css");

const HEX_COLOR_RE = /#[0-9a-fA-F]{3,8}\b/g;

function formatCssDecl(indent: string, prop: string, value: string): string {
  const singleLine = `${indent}${prop}: ${value};`;
  if (singleLine.length <= 80) {
    return singleLine;
  }
  const contIndent = `${indent}  `;
  const parts = value.split(", ");
  const wrapped: string[] = [];
  let current = "";
  for (const part of parts) {
    const candidate = current.length === 0 ? part : `${current}, ${part}`;
    if (current.length > 0 && `${contIndent}${candidate}`.length > 80) {
      wrapped.push(`${contIndent}${current},`);
      current = part;
    } else {
      current = candidate;
    }
  }
  if (current.length > 0) {
    wrapped.push(`${contIndent}${current};`);
  }
  return `${indent}${prop}:\n${wrapped.join("\n")}`;
}

function formatColorBlock(
  tokens: ThemeTokens,
  mode: "light" | "dark",
  indent = "  ",
): string[] {
  const lines: string[] = [];
  for (const [name, pair] of Object.entries(tokens.colors)) {
    lines.push(formatCssDecl(indent, `--ds-${name}`, pair[mode]));
  }
  lines.push(
    formatCssDecl(indent, "--ds-shadow-border", tokens.shadows.border[mode]),
  );
  lines.push(
    formatCssDecl(indent, "--ds-shadow-small", tokens.shadows.small[mode]),
  );
  lines.push(
    formatCssDecl(indent, "--ds-shadow-menu", tokens.shadows.menu[mode]),
  );
  return lines;
}

export type TokenCss = string;

export function renderTokenCss(tokens: ThemeTokens = GEIST_TOKENS): TokenCss {
  const lightLines = formatColorBlock(tokens, "light", "  ");
  const darkLines = formatColorBlock(tokens, "dark", "  ");
  const mediaDarkLines = formatColorBlock(tokens, "dark", "    ");

  const sections = [
    [
      ":root,",
      '[data-color-scheme="system"] {',
      "  color-scheme: light dark;",
      "}",
    ].join("\n"),
    [
      ":root,",
      '[data-color-scheme="light"],',
      ".light {",
      "  --lightningcss-light: initial;",
      "  --lightningcss-dark: ;",
      ...lightLines,
      `  --ds-radius-material-base: ${tokens.radii.materialBase};`,
      `  --ds-radius-material-small: ${tokens.radii.materialSmall};`,
      `  --ds-radius-material-medium: ${tokens.radii.materialMedium};`,
      `  --ds-radius-material-large: ${tokens.radii.materialLarge};`,
      `  --ds-radius-material-tooltip: ${tokens.radii.materialTooltip};`,
      `  --ds-radius-material-menu: ${tokens.radii.materialMenu};`,
      `  --ds-radius-material-modal: ${tokens.radii.materialModal};`,
      `  --ds-radius-material-fullscreen: ${tokens.radii.materialFullscreen};`,
      `  --ds-space-unit: ${tokens.spacing.unit};`,
      `  --ds-control-sm: ${tokens.spacing.controlSm};`,
      `  --ds-control-md: ${tokens.spacing.controlMd};`,
      `  --ds-control-lg: ${tokens.spacing.controlLg};`,
      formatCssDecl("  ", "--ds-font-sans", tokens.fonts.sans),
      formatCssDecl("  ", "--ds-font-mono", tokens.fonts.mono),
      formatCssDecl("  ", "--ds-font-serif", tokens.fonts.serif),
      `  --ds-font-size: ${tokens.typography.fontSize};`,
      `  --ds-line-height: ${tokens.typography.lineHeight};`,
      "}",
    ].join("\n"),
    [
      "@media (prefers-color-scheme: dark) {",
      '  :root:not([data-color-scheme="light"]):not(.light),',
      '  [data-color-scheme="system"] {',
      "    --lightningcss-light: ;",
      "    --lightningcss-dark: initial;",
      ...mediaDarkLines,
      "  }",
      "}",
    ].join("\n"),
    [
      ':root[data-color-scheme="light"],',
      '[data-color-scheme="light"],',
      ".light {",
      "  color-scheme: light;",
      "  --lightningcss-light: initial;",
      "  --lightningcss-dark: ;",
      ...lightLines,
      "}",
    ].join("\n"),
    [
      ':root[data-color-scheme="dark"],',
      '[data-color-scheme="dark"],',
      ".dark {",
      "  color-scheme: dark;",
      "  --lightningcss-light: ;",
      "  --lightningcss-dark: initial;",
      ...darkLines,
      "}",
    ].join("\n"),
  ];

  return `${sections.join("\n\n")}\n`;
}

export function writeTokenCss(
  tokens: ThemeTokens = GEIST_TOKENS,
  outputPath: string = TOKENS_CSS_PATH,
): void {
  const css = renderTokenCss(tokens);
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, css, "utf8");
}

export function checkTokenDrift(
  tokens: ThemeTokens = GEIST_TOKENS,
  cssPath: string = TOKENS_CSS_PATH,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const expected = renderTokenCss(tokens);
  if (!existsSync(cssPath)) {
    return { ok: false, reason: `Missing generated token CSS at ${cssPath}` };
  }
  const actual = readFileSync(cssPath, "utf8");
  if (actual !== expected) {
    return {
      ok: false,
      reason: `Token CSS at ${cssPath} drifted from packages/ui/src/tokens.ts`,
    };
  }
  return { ok: true };
}

export interface HexColorViolation {
  readonly file: string;
  readonly line: number;
  readonly hex: string;
}

export type HexColorViolations = readonly HexColorViolation[];

export function scanTextForHexColors(
  content: TokenCss,
  file = "tokens.css",
): HexColorViolations {
  const violations: HexColorViolation[] = [];
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i];
    if (lineText === undefined) continue;
    HEX_COLOR_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = HEX_COLOR_RE.exec(lineText)) !== null) {
      const hex = match[0];
      if (hex.length === 4 || hex.length === 7 || hex.length === 9) {
        violations.push({ file, line: i + 1, hex });
      }
    }
  }
  return violations;
}

const IGNORED_DIRS = new Set([
  "node_modules",
  ".next",
  "dist",
  ".turbo",
  ".source",
]);

function walkStyleAndComponentFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    if (IGNORED_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walkStyleAndComponentFiles(full, out);
    } else if (/\.(css|ts|tsx|mts|cts)$/.test(entry)) {
      out.push(full);
    }
  }
}

export function findHexColorViolations(
  scanRoots: readonly string[],
  rootDir: string = ROOT,
  excludedRelPaths: ReadonlySet<string> = new Set([
    "packages/ui/src/tokens.ts",
  ]),
): readonly HexColorViolation[] {
  const files: string[] = [];
  for (const scanRoot of scanRoots) {
    const abs = resolve(rootDir, scanRoot);
    if (!existsSync(abs)) continue;
    const stat = statSync(abs);
    if (stat.isFile()) {
      files.push(abs);
    } else {
      walkStyleAndComponentFiles(abs, files);
    }
  }

  const violations: HexColorViolation[] = [];
  for (const file of files) {
    const rel = relative(rootDir, file).replaceAll("\\", "/");
    if (excludedRelPaths.has(rel)) continue;
    violations.push(...scanTextForHexColors(readFileSync(file, "utf8"), rel));
  }
  return violations;
}

if (import.meta.main) {
  writeTokenCss();
  process.stdout.write(`Wrote ${TOKENS_CSS_PATH}\n`);
}
