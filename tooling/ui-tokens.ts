import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  GEIST_TOKENS,
  type HexColor,
  type MobileColorScheme,
  SEMANTIC_COLOR_ROLES,
  type SemanticColorRole,
  type ThemeTokens,
} from "../packages/ui/src/tokens";

const ROOT = resolve(import.meta.dir, "..");

export const GENERATED_OUTPUTS = {
  css: "packages/ui/src/styles/tokens.css",
  reactNative: "apps/mobile/src/theme/geist-tokens.generated.ts",
  swift:
    "apps/mobile/ios-extensions/ShareExtension/GeistTokens.generated.swift",
} as const;

export type GeneratedOutput = keyof typeof GENERATED_OUTPUTS;

export const TOKENS_CSS_PATH = join(ROOT, GENERATED_OUTPUTS.css);
export const MOBILE_TOKENS_TS_PATH = join(ROOT, GENERATED_OUTPUTS.reactNative);
export const MOBILE_TOKENS_SWIFT_PATH = join(ROOT, GENERATED_OUTPUTS.swift);

const HEX_COLOR_RE = /#[0-9a-fA-F]{3,8}\b/g;
const HSL_COLOR_RE =
  /^hsl\(\s*([0-9]+(?:\.[0-9]+)?)\s+([0-9]+(?:\.[0-9]+)?)%\s+([0-9]+(?:\.[0-9]+)?)%(?:\s*\/\s*([0-9]+(?:\.[0-9]+)?%?))?\s*\)$/;
const CSS_LENGTH_RE = /^([0-9]+(?:\.[0-9]+)?)(px|rem)$/;

interface RgbaChannels {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
  readonly hasAlpha: boolean;
}

function clampUnit(value: number): number {
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function toHexByte(channel0To255: number): string {
  return Math.round(channel0To255).toString(16).padStart(2, "0");
}

function hslToRgba(hsl: string): RgbaChannels {
  const match = HSL_COLOR_RE.exec(hsl.trim());
  if (match === null) {
    throw new Error(`Unsupported HSL color token: ${hsl}`);
  }
  const hRaw = match[1];
  const sRaw = match[2];
  const lRaw = match[3];
  const aRaw = match[4];
  if (hRaw === undefined || sRaw === undefined || lRaw === undefined) {
    throw new Error(`Incomplete HSL color token: ${hsl}`);
  }

  const h = ((Number(hRaw) % 360) + 360) % 360;
  const s = clampUnit(Number(sRaw) / 100);
  const l = clampUnit(Number(lRaw) / 100);
  const hasAlpha = aRaw !== undefined;
  const a =
    aRaw === undefined
      ? 1
      : aRaw.endsWith("%")
        ? clampUnit(Number(aRaw.slice(0, -1)) / 100)
        : clampUnit(Number(aRaw));

  const c = (1 - Math.abs(2 * l - 1)) * s;
  const sector = h / 60;
  const x = c * (1 - Math.abs((sector % 2) - 1));
  const m = l - c / 2;

  let rPrime = 0;
  let gPrime = 0;
  let bPrime = 0;
  if (sector < 1) {
    rPrime = c;
    gPrime = x;
  } else if (sector < 2) {
    rPrime = x;
    gPrime = c;
  } else if (sector < 3) {
    gPrime = c;
    bPrime = x;
  } else if (sector < 4) {
    gPrime = x;
    bPrime = c;
  } else if (sector < 5) {
    rPrime = x;
    bPrime = c;
  } else {
    rPrime = c;
    bPrime = x;
  }

  return {
    r: Math.round((rPrime + m) * 255),
    g: Math.round((gPrime + m) * 255),
    b: Math.round((bPrime + m) * 255),
    a,
    hasAlpha,
  };
}

export function hslToHex(hsl: string): HexColor {
  const { r, g, b, a, hasAlpha } = hslToRgba(hsl);
  const rgb = `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
  if (!hasAlpha) {
    return `#${rgb.slice(1)}`;
  }
  return `#${rgb.slice(1)}${toHexByte(a * 255)}`;
}

export function parseCssLengthPx(raw: string): number {
  const match = CSS_LENGTH_RE.exec(raw.trim());
  if (match === null) {
    throw new Error(`Unsupported CSS length token: ${raw}`);
  }
  const amount = Number(match[1]);
  const unit = match[2];
  return unit === "rem" ? amount * 16 : amount;
}

export function computeTokensSourceHash(
  tokens: ThemeTokens = GEIST_TOKENS,
): string {
  return createHash("sha256")
    .update(JSON.stringify({ tokens, roles: SEMANTIC_COLOR_ROLES }))
    .digest("hex");
}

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

const SEMANTIC_ROLE_ENTRIES: readonly (readonly [
  SemanticColorRole,
  (typeof SEMANTIC_COLOR_ROLES)[SemanticColorRole],
])[] = [
  ["background", SEMANTIC_COLOR_ROLES.background],
  ["surface", SEMANTIC_COLOR_ROLES.surface],
  ["surfaceRaised", SEMANTIC_COLOR_ROLES.surfaceRaised],
  ["border", SEMANTIC_COLOR_ROLES.border],
  ["separator", SEMANTIC_COLOR_ROLES.separator],
  ["text", SEMANTIC_COLOR_ROLES.text],
  ["textMuted", SEMANTIC_COLOR_ROLES.textMuted],
  ["textFaint", SEMANTIC_COLOR_ROLES.textFaint],
  ["accent", SEMANTIC_COLOR_ROLES.accent],
  ["onAccent", SEMANTIC_COLOR_ROLES.onAccent],
  ["danger", SEMANTIC_COLOR_ROLES.danger],
  ["warning", SEMANTIC_COLOR_ROLES.warning],
  ["success", SEMANTIC_COLOR_ROLES.success],
  ["focus", SEMANTIC_COLOR_ROLES.focus],
  ["scrim", SEMANTIC_COLOR_ROLES.scrim],
];

function renderMobileSchemeLiteral(
  tokens: ThemeTokens,
  mode: MobileColorScheme,
): string {
  const colorLines = SEMANTIC_ROLE_ENTRIES.map(([role, colorKey]) => {
    const hex = hslToHex(tokens.colors[colorKey][mode]);
    return `      ${role}: "${hex}",`;
  });
  const small = parseCssLengthPx(tokens.radii.materialSmall);
  const medium = parseCssLengthPx(tokens.radii.materialMedium);
  const large = parseCssLengthPx(tokens.radii.materialLarge);
  const spacingUnit = parseCssLengthPx(tokens.spacing.unit);
  const sm = parseCssLengthPx(tokens.spacing.controlSm);
  const md = parseCssLengthPx(tokens.spacing.controlMd);
  const lg = parseCssLengthPx(tokens.spacing.controlLg);

  return [
    `  ${mode}: {`,
    "    colors: {",
    ...colorLines,
    "    },",
    "    radii: {",
    `      small: ${String(small)},`,
    `      medium: ${String(medium)},`,
    `      large: ${String(large)},`,
    "    },",
    `    spacingUnit: ${String(spacingUnit)},`,
    "    controlHeight: {",
    `      sm: ${String(sm)},`,
    `      md: ${String(md)},`,
    `      lg: ${String(lg)},`,
    "    },",
    "  },",
  ].join("\n");
}

export function renderMobileTokensTs(
  tokens: ThemeTokens = GEIST_TOKENS,
): string {
  const hash = computeTokensSourceHash(tokens);
  const roleUnion = SEMANTIC_ROLE_ENTRIES.map(([role]) => `  | "${role}"`).join(
    "\n",
  );

  return [
    "export type SemanticColorRole =",
    `${roleUnion};`,
    "",
    "export type HexColor = `#${string}`;",
    'export type MobileColorScheme = "light" | "dark";',
    "",
    "export interface MobileThemeTokens {",
    "  readonly colors: Readonly<Record<SemanticColorRole, HexColor>>;",
    "  readonly radii: {",
    "    readonly small: number;",
    "    readonly medium: number;",
    "    readonly large: number;",
    "  };",
    "  readonly spacingUnit: number;",
    "  readonly controlHeight: {",
    "    readonly sm: number;",
    "    readonly md: number;",
    "    readonly lg: number;",
    "  };",
    "}",
    "",
    `export const GEIST_TOKENS_HASH = "${hash}" as const;`,
    "",
    "export const GEIST_MOBILE_TOKENS: Readonly<",
    "  Record<MobileColorScheme, MobileThemeTokens>",
    "> = {",
    renderMobileSchemeLiteral(tokens, "light"),
    renderMobileSchemeLiteral(tokens, "dark"),
    "} as const;",
    "",
  ].join("\n");
}

function formatSwiftChannel(value0To255: number): string {
  return (value0To255 / 255).toFixed(4);
}

function formatSwiftAlpha(alpha: number): string {
  return alpha.toFixed(4);
}

function capitalizeRole(role: string): string {
  const first = role[0];
  if (first === undefined) return role;
  return `${first.toUpperCase()}${role.slice(1)}`;
}

export function renderSwiftTokens(tokens: ThemeTokens = GEIST_TOKENS): string {
  const hash = computeTokensSourceHash(tokens);
  const small = parseCssLengthPx(tokens.radii.materialSmall);
  const medium = parseCssLengthPx(tokens.radii.materialMedium);
  const large = parseCssLengthPx(tokens.radii.materialLarge);
  const spacingUnit = parseCssLengthPx(tokens.spacing.unit);
  const sm = parseCssLengthPx(tokens.spacing.controlSm);
  const md = parseCssLengthPx(tokens.spacing.controlMd);
  const lg = parseCssLengthPx(tokens.spacing.controlLg);

  const colorDecls: string[] = [];
  for (const [role, colorKey] of SEMANTIC_ROLE_ENTRIES) {
    const light = hslToRgba(tokens.colors[colorKey].light);
    const dark = hslToRgba(tokens.colors[colorKey].dark);
    const uiName = `ui${capitalizeRole(role)}`;
    colorDecls.push(
      [
        `  static let ${uiName}: UIColor = dynamicColor(`,
        `    lightRed: ${formatSwiftChannel(light.r)},`,
        `    lightGreen: ${formatSwiftChannel(light.g)},`,
        `    lightBlue: ${formatSwiftChannel(light.b)},`,
        `    lightAlpha: ${formatSwiftAlpha(light.a)},`,
        `    darkRed: ${formatSwiftChannel(dark.r)},`,
        `    darkGreen: ${formatSwiftChannel(dark.g)},`,
        `    darkBlue: ${formatSwiftChannel(dark.b)},`,
        `    darkAlpha: ${formatSwiftAlpha(dark.a)}`,
        "  )",
        `  static let ${role}: Color = Color(uiColor: ${uiName})`,
      ].join("\n"),
    );
  }

  return [
    "import SwiftUI",
    "import UIKit",
    "",
    "enum GeistTokens {",
    `  static let sourceHash = "${hash}"`,
    "",
    `  static let radiusSmall: CGFloat = ${String(small)}`,
    `  static let radiusMedium: CGFloat = ${String(medium)}`,
    `  static let radiusLarge: CGFloat = ${String(large)}`,
    `  static let spacingUnit: CGFloat = ${String(spacingUnit)}`,
    `  static let controlHeightSm: CGFloat = ${String(sm)}`,
    `  static let controlHeightMd: CGFloat = ${String(md)}`,
    `  static let controlHeightLg: CGFloat = ${String(lg)}`,
    "",
    "  private static func dynamicColor(",
    "    lightRed: CGFloat,",
    "    lightGreen: CGFloat,",
    "    lightBlue: CGFloat,",
    "    lightAlpha: CGFloat,",
    "    darkRed: CGFloat,",
    "    darkGreen: CGFloat,",
    "    darkBlue: CGFloat,",
    "    darkAlpha: CGFloat",
    "  ) -> UIColor {",
    "    UIColor { traits in",
    "      if traits.userInterfaceStyle == .dark {",
    "        return UIColor(red: darkRed, green: darkGreen, blue: darkBlue, alpha: darkAlpha)",
    "      }",
    "      return UIColor(red: lightRed, green: lightGreen, blue: lightBlue, alpha: lightAlpha)",
    "    }",
    "  }",
    "",
    ...colorDecls,
    "}",
    "",
  ].join("\n");
}

export function writeTokenCss(
  tokens: ThemeTokens = GEIST_TOKENS,
  outputPath: string = TOKENS_CSS_PATH,
): void {
  const css = renderTokenCss(tokens);
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, css, "utf8");
}

export function writeAllTokenOutputs(
  tokens: ThemeTokens = GEIST_TOKENS,
  rootDir: string = ROOT,
): readonly string[] {
  const writes: readonly (readonly [string, string])[] = [
    [join(rootDir, GENERATED_OUTPUTS.css), renderTokenCss(tokens)],
    [
      join(rootDir, GENERATED_OUTPUTS.reactNative),
      renderMobileTokensTs(tokens),
    ],
    [join(rootDir, GENERATED_OUTPUTS.swift), renderSwiftTokens(tokens)],
  ];
  const written: string[] = [];
  for (const [targetPath, content] of writes) {
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, content, "utf8");
    written.push(targetPath);
  }
  return written;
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

export type TokenDriftVerdict =
  | {
      readonly output: GeneratedOutput;
      readonly path: string;
      readonly ok: true;
    }
  | {
      readonly output: GeneratedOutput;
      readonly path: string;
      readonly ok: false;
      readonly reason: string;
    };

export function checkAllTokenDrift(
  tokens: ThemeTokens = GEIST_TOKENS,
  rootDir: string = ROOT,
): readonly TokenDriftVerdict[] {
  const targets: readonly (readonly [GeneratedOutput, string, string])[] = [
    ["css", join(rootDir, GENERATED_OUTPUTS.css), renderTokenCss(tokens)],
    [
      "reactNative",
      join(rootDir, GENERATED_OUTPUTS.reactNative),
      renderMobileTokensTs(tokens),
    ],
    [
      "swift",
      join(rootDir, GENERATED_OUTPUTS.swift),
      renderSwiftTokens(tokens),
    ],
  ];

  const verdicts: TokenDriftVerdict[] = [];
  for (const [output, targetPath, expected] of targets) {
    if (!existsSync(targetPath)) {
      verdicts.push({
        output,
        path: targetPath,
        ok: false,
        reason: `Missing generated ${output} tokens at ${targetPath}`,
      });
      continue;
    }
    const actual = readFileSync(targetPath, "utf8");
    if (actual !== expected) {
      verdicts.push({
        output,
        path: targetPath,
        ok: false,
        reason: `Generated ${output} tokens at ${targetPath} drifted from packages/ui/src/tokens.ts`,
      });
      continue;
    }
    verdicts.push({ output, path: targetPath, ok: true });
  }
  return verdicts;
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
  if (process.argv.includes("--check")) {
    const verdicts = checkAllTokenDrift();
    const failures = verdicts.filter((v) => !v.ok);
    if (failures.length > 0) {
      for (const failure of failures) {
        process.stderr.write(`${failure.reason}\n`);
      }
      process.exit(1);
    }
    process.stdout.write(
      `Token outputs up to date (${verdicts.map((v) => v.output).join(", ")}).\n`,
    );
  } else {
    const written = writeAllTokenOutputs();
    for (const file of written) {
      process.stdout.write(`Wrote ${file}\n`);
    }
  }
}
