const MAX_CSS_INPUT_CHARS = 512 * 1024;
const MAX_CSS_RULES = 4_000;
const MAX_SVG_LOCAL_CSS_INPUT_CHARS = 256 * 1024;
const MAX_SVG_LOCAL_CSS_RULES = 2_000;
const MAX_TOTAL_SVG_LOCAL_RULES = 16_000;
const MAX_SELECTOR_LEN = 512;
const MAX_CSS_NESTING_DEPTH = 12;
const MAX_VAR_DEPTH = 16;

export const SAFE_FRAGMENT_REF_RE = /^#[A-Za-z_][A-Za-z0-9_.:-]*$/;
export const CSS_HAZARD_RE =
  /(?:url|-webkit-image-set|image-set)\s*\(|@import/i;

const SVG_CASCADE_PROPERTIES = new Set([
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "stroke-opacity",
  "opacity",
  "color",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "letter-spacing",
  "word-spacing",
  "text-anchor",
  "text-decoration",
  "dominant-baseline",
  "alignment-baseline",
  "paint-order",
  "visibility",
  "display",
  "stop-color",
  "stop-opacity",
  "vector-effect",
  "shape-rendering",
  "clip-rule",
  "clip-path",
  "mask",
  "filter",
  "transform",
  "transform-origin",
  "isolation",
  "overflow",
  "baseline-shift",
  "direction",
  "unicode-bidi",
  "writing-mode",
  "font-variant",
  "font-stretch",
  "text-rendering",
  "image-rendering",
  "color-interpolation",
  "color-interpolation-filters",
  "flood-color",
  "flood-opacity",
  "lighting-color",
  "marker",
  "marker-start",
  "marker-mid",
  "marker-end",
  "mix-blend-mode",
]);

const COLOR_PROPERTIES = new Set([
  "fill",
  "stroke",
  "color",
  "stop-color",
  "flood-color",
  "lighting-color",
]);

const SKIPPED_INLINE_SVG_PROPERTIES =
  /^(?:animation(?:-|$)|transition(?:-|$)|cursor$|pointer-events$|will-change$)/i;
const REM_LENGTH_PROPERTIES = new Set([
  "font-size",
  "stroke-width",
  "letter-spacing",
  "word-spacing",
]);

const PRESENTATION_ATTR_NAMES = new Set([
  "fill",
  "stroke",
  "color",
  "stop-color",
  "font-size",
  "stroke-width",
  "letter-spacing",
  "word-spacing",
]);

const SKIPPED_AT_RULES = new Set([
  "keyframes",
  "-webkit-keyframes",
  "-moz-keyframes",
  "font-face",
  "page",
  "container",
  "property",
  "counter-style",
  "starting-style",
  "font-palette-values",
  "font-feature-values",
  "position-try",
  "view-transition",
]);

const UNSUPPORTED_PSEUDO_CLASSES = new Set([
  "before",
  "after",
  "first-line",
  "first-letter",
  "hover",
  "active",
  "focus",
  "focus-visible",
  "focus-within",
  "visited",
  "target",
  "checked",
  "disabled",
  "enabled",
  "placeholder-shown",
  "autofill",
  "fullscreen",
  "modal",
  "popover-open",
  "open",
  "selection",
  "marker",
  "backdrop",
]);

const DARK_VAR_HINT_RE =
  /(?:ink|text|fg|foreground|dark|black|strong|accent|head|arrow|border|line|stroke)/i;
const CANVAS_VAR_HINT_RE = /(?:canvas|white|paper|page)/i;
const SURFACE_VAR_HINT_RE = /(?:surface|bg|background|box|card|panel|fill)/i;

const NAMED_BASIC_COLORS = new Map<
  string,
  readonly [number, number, number, number]
>([
  ["transparent", [0, 0, 0, 0]],
  ["aliceblue", [240, 248, 255, 1]],
  ["antiquewhite", [250, 235, 215, 1]],
  ["aqua", [0, 255, 255, 1]],
  ["aquamarine", [127, 255, 212, 1]],
  ["azure", [240, 255, 255, 1]],
  ["beige", [245, 245, 220, 1]],
  ["bisque", [255, 228, 196, 1]],
  ["black", [0, 0, 0, 1]],
  ["blanchedalmond", [255, 235, 205, 1]],
  ["blue", [0, 0, 255, 1]],
  ["blueviolet", [138, 43, 226, 1]],
  ["brown", [165, 42, 42, 1]],
  ["burlywood", [222, 184, 135, 1]],
  ["cadetblue", [95, 158, 160, 1]],
  ["chartreuse", [127, 255, 0, 1]],
  ["chocolate", [210, 105, 30, 1]],
  ["coral", [255, 127, 80, 1]],
  ["cornflowerblue", [100, 149, 237, 1]],
  ["cornsilk", [255, 248, 220, 1]],
  ["crimson", [220, 20, 60, 1]],
  ["cyan", [0, 255, 255, 1]],
  ["darkblue", [0, 0, 139, 1]],
  ["darkcyan", [0, 139, 139, 1]],
  ["darkgoldenrod", [184, 134, 11, 1]],
  ["darkgray", [169, 169, 169, 1]],
  ["darkgreen", [0, 100, 0, 1]],
  ["darkgrey", [169, 169, 169, 1]],
  ["darkkhaki", [189, 183, 107, 1]],
  ["darkmagenta", [139, 0, 139, 1]],
  ["darkolivegreen", [85, 107, 47, 1]],
  ["darkorange", [255, 140, 0, 1]],
  ["darkorchid", [153, 50, 204, 1]],
  ["darkred", [139, 0, 0, 1]],
  ["darksalmon", [233, 150, 122, 1]],
  ["darkseagreen", [143, 188, 143, 1]],
  ["darkslateblue", [72, 61, 139, 1]],
  ["darkslategray", [47, 79, 79, 1]],
  ["darkslategrey", [47, 79, 79, 1]],
  ["darkturquoise", [0, 206, 209, 1]],
  ["darkviolet", [148, 0, 211, 1]],
  ["deeppink", [255, 20, 147, 1]],
  ["deepskyblue", [0, 191, 255, 1]],
  ["dimgray", [105, 105, 105, 1]],
  ["dimgrey", [105, 105, 105, 1]],
  ["dodgerblue", [30, 144, 255, 1]],
  ["firebrick", [178, 34, 34, 1]],
  ["floralwhite", [255, 250, 240, 1]],
  ["forestgreen", [34, 139, 34, 1]],
  ["fuchsia", [255, 0, 255, 1]],
  ["gainsboro", [220, 220, 220, 1]],
  ["ghostwhite", [248, 248, 255, 1]],
  ["gold", [255, 215, 0, 1]],
  ["goldenrod", [218, 165, 32, 1]],
  ["gray", [128, 128, 128, 1]],
  ["green", [0, 128, 0, 1]],
  ["greenyellow", [173, 255, 47, 1]],
  ["grey", [128, 128, 128, 1]],
  ["honeydew", [240, 255, 240, 1]],
  ["hotpink", [255, 105, 180, 1]],
  ["indianred", [205, 92, 92, 1]],
  ["indigo", [75, 0, 130, 1]],
  ["ivory", [255, 255, 240, 1]],
  ["khaki", [240, 230, 140, 1]],
  ["lavender", [230, 230, 250, 1]],
  ["lavenderblush", [255, 240, 245, 1]],
  ["lawngreen", [124, 252, 0, 1]],
  ["lemonchiffon", [255, 250, 205, 1]],
  ["lightblue", [173, 216, 230, 1]],
  ["lightcoral", [240, 128, 128, 1]],
  ["lightcyan", [224, 255, 255, 1]],
  ["lightgoldenrodyellow", [250, 250, 210, 1]],
  ["lightgray", [211, 211, 211, 1]],
  ["lightgreen", [144, 238, 144, 1]],
  ["lightgrey", [211, 211, 211, 1]],
  ["lightpink", [255, 182, 193, 1]],
  ["lightsalmon", [255, 160, 122, 1]],
  ["lightseagreen", [32, 178, 170, 1]],
  ["lightskyblue", [135, 206, 250, 1]],
  ["lightslategray", [119, 136, 153, 1]],
  ["lightslategrey", [119, 136, 153, 1]],
  ["lightsteelblue", [176, 196, 222, 1]],
  ["lightyellow", [255, 255, 224, 1]],
  ["lime", [0, 255, 0, 1]],
  ["limegreen", [50, 205, 50, 1]],
  ["linen", [250, 240, 230, 1]],
  ["magenta", [255, 0, 255, 1]],
  ["maroon", [128, 0, 0, 1]],
  ["mediumaquamarine", [102, 205, 170, 1]],
  ["mediumblue", [0, 0, 205, 1]],
  ["mediumorchid", [186, 85, 211, 1]],
  ["mediumpurple", [147, 112, 219, 1]],
  ["mediumseagreen", [60, 179, 113, 1]],
  ["mediumslateblue", [123, 104, 238, 1]],
  ["mediumspringgreen", [0, 250, 154, 1]],
  ["mediumturquoise", [72, 209, 204, 1]],
  ["mediumvioletred", [199, 21, 133, 1]],
  ["midnightblue", [25, 25, 112, 1]],
  ["mintcream", [245, 255, 250, 1]],
  ["mistyrose", [255, 228, 225, 1]],
  ["moccasin", [255, 228, 181, 1]],
  ["navajowhite", [255, 222, 173, 1]],
  ["navy", [0, 0, 128, 1]],
  ["oldlace", [253, 245, 230, 1]],
  ["olive", [128, 128, 0, 1]],
  ["olivedrab", [107, 142, 35, 1]],
  ["orange", [255, 165, 0, 1]],
  ["orangered", [255, 69, 0, 1]],
  ["orchid", [218, 112, 214, 1]],
  ["palegoldenrod", [238, 232, 170, 1]],
  ["palegreen", [152, 251, 152, 1]],
  ["paleturquoise", [175, 238, 238, 1]],
  ["palevioletred", [219, 112, 147, 1]],
  ["papayawhip", [255, 239, 213, 1]],
  ["peachpuff", [255, 218, 185, 1]],
  ["peru", [205, 133, 63, 1]],
  ["pink", [255, 192, 203, 1]],
  ["plum", [221, 160, 221, 1]],
  ["powderblue", [176, 224, 230, 1]],
  ["purple", [128, 0, 128, 1]],
  ["rebeccapurple", [102, 51, 153, 1]],
  ["red", [255, 0, 0, 1]],
  ["rosybrown", [188, 143, 143, 1]],
  ["royalblue", [65, 105, 225, 1]],
  ["saddlebrown", [139, 69, 19, 1]],
  ["salmon", [250, 128, 114, 1]],
  ["sandybrown", [244, 164, 96, 1]],
  ["seagreen", [46, 139, 87, 1]],
  ["seashell", [255, 245, 238, 1]],
  ["sienna", [160, 82, 45, 1]],
  ["silver", [192, 192, 192, 1]],
  ["skyblue", [135, 206, 235, 1]],
  ["slateblue", [106, 90, 205, 1]],
  ["slategray", [112, 128, 144, 1]],
  ["slategrey", [112, 128, 144, 1]],
  ["snow", [255, 250, 250, 1]],
  ["springgreen", [0, 255, 127, 1]],
  ["steelblue", [70, 130, 180, 1]],
  ["tan", [210, 180, 140, 1]],
  ["teal", [0, 128, 128, 1]],
  ["thistle", [216, 191, 216, 1]],
  ["tomato", [255, 99, 71, 1]],
  ["turquoise", [64, 224, 208, 1]],
  ["violet", [238, 130, 238, 1]],
  ["wheat", [245, 222, 179, 1]],
  ["white", [255, 255, 255, 1]],
  ["whitesmoke", [245, 245, 245, 1]],
  ["yellow", [255, 255, 0, 1]],
  ["yellowgreen", [154, 205, 50, 1]],
]);

function findClosedCssStringEnd(input: string, quoteIdx: number): number {
  const quote = input[quoteIdx];
  if (quote !== '"' && quote !== "'") return -1;
  let i = quoteIdx + 1;
  while (i < input.length) {
    const ch = input[i];
    if (ch === "\\" && i + 1 < input.length) {
      i += 2;
      continue;
    }
    if (ch === "\n" || ch === "\r" || ch === "\f") {
      return -1;
    }
    if (ch === quote) {
      return i;
    }
    i += 1;
  }
  return -1;
}

function decodeCssPassOutsideStrings(raw: string): string {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '"' || ch === "'") {
      const closeIdx = findClosedCssStringEnd(raw, i);
      if (closeIdx !== -1) {
        out += raw.slice(i, closeIdx + 1);
        i = closeIdx + 1;
        continue;
      }
    }
    if (ch === "/" && raw[i + 1] === "*") {
      const closeIdx = raw.indexOf("*/", i + 2);
      i = closeIdx !== -1 ? closeIdx + 2 : i + 2;
      continue;
    }
    if (ch === "*" && raw[i + 1] === "/") {
      i += 2;
      continue;
    }
    if (ch === "\\") {
      const match =
        /^\\(?:([0-9a-fA-F]{1,6})[ \t\r\n\f]?|([^\r\n\f0-9a-fA-F]))/.exec(
          raw.slice(i),
        );
      if (match !== null) {
        const hex = match[1];
        const literal = match[2];
        if (literal !== undefined) {
          out += literal;
        } else {
          const code = Number.parseInt(hex ?? "0", 16);
          out +=
            !Number.isFinite(code) || code <= 0 || code > 0x10ffff
              ? "\uFFFD"
              : String.fromCodePoint(code);
        }
        i += match[0].length;
        continue;
      }
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function decodeCssEscapesAndComments(raw: string): string {
  let current = raw;
  for (let pass = 0; pass < 8; pass += 1) {
    const next = decodeCssPassOutsideStrings(current);
    if (next === current) {
      break;
    }
    current = next;
  }
  return decodeCssPassOutsideStrings(current);
}

export function skipBalancedCssArgs(
  input: string,
  openParenIdx: number,
): number {
  let depth = 1;
  let i = openParenIdx + 1;
  let quote: string | null = null;
  while (i < input.length && depth > 0) {
    const ch = input[i];
    if (quote !== null) {
      if (ch === "\\" && i + 1 < input.length) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
    }
    i += 1;
  }
  return i;
}

export function stripCssAtImports(css: string): string {
  let out = "";
  let i = 0;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '"' || ch === "'") {
      const closeIdx = findClosedCssStringEnd(css, i);
      if (closeIdx !== -1) {
        out += css.slice(i, closeIdx + 1);
        i = closeIdx + 1;
        continue;
      }
    }
    if (
      ch === "@" &&
      css.slice(i, i + 7).toLowerCase() === "@import" &&
      (i === 0 || !/[A-Za-z0-9_-]/.test(css[i - 1] ?? "")) &&
      !/[A-Za-z0-9_-]/.test(css[i + 7] ?? "")
    ) {
      let j = i + 7;
      let quote: string | null = null;
      let parenDepth = 0;
      while (j < css.length) {
        const ch = css[j];
        if (quote !== null) {
          if (ch === "\\" && j + 1 < css.length) {
            j += 2;
            continue;
          }
          if (ch === quote) quote = null;
          j += 1;
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === "(") {
          parenDepth += 1;
        } else if (ch === ")" && parenDepth > 0) {
          parenDepth -= 1;
        } else if (parenDepth === 0 && (ch === ";" || ch === "\n")) {
          if (ch === ";") j += 1;
          break;
        }
        j += 1;
      }
      i = j;
      continue;
    }
    out += css[i];
    i += 1;
  }
  return out;
}

export function sanitizeSvgCssText(css: string): string {
  const normalized = stripCssAtImports(decodeCssEscapesAndComments(css));
  let out = "";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '"' || ch === "'") {
      const closeIdx = findClosedCssStringEnd(normalized, i);
      if (closeIdx !== -1) {
        out += normalized.slice(i, closeIdx + 1);
        i = closeIdx + 1;
        continue;
      }
    }
    const rest = normalized.slice(i);
    const prevCh = i > 0 ? (normalized[i - 1] ?? "") : "";
    const boundaryOk = prevCh.length === 0 || !/[A-Za-z0-9_-]/.test(prevCh);
    const imgSetMatch = boundaryOk
      ? /^(?:-webkit-)?image-set\s*\(/i.exec(rest)
      : null;
    if (imgSetMatch !== null) {
      const openIdx = i + imgSetMatch[0].length - 1;
      out += "none";
      i = skipBalancedCssArgs(normalized, openIdx);
      continue;
    }
    const urlMatch = boundaryOk ? /^url\s*\(/i.exec(rest) : null;
    if (urlMatch !== null) {
      const openIdx = i + urlMatch[0].length - 1;
      const closeAfter = skipBalancedCssArgs(normalized, openIdx);
      const hasClosingParen = normalized[closeAfter - 1] === ")";
      let inner = normalized
        .slice(openIdx + 1, hasClosingParen ? closeAfter - 1 : closeAfter)
        .trim();
      if (
        inner.length >= 2 &&
        ((inner.startsWith('"') && inner.endsWith('"')) ||
          (inner.startsWith("'") && inner.endsWith("'")))
      ) {
        inner = inner.slice(1, -1).trim();
      }
      out +=
        hasClosingParen && SAFE_FRAGMENT_REF_RE.test(inner)
          ? `url(${inner})`
          : "none";
      i = closeAfter;
      continue;
    }
    out += normalized[i];
    i += 1;
  }
  return out;
}

interface CssDeclaration {
  readonly name: string;
  readonly value: string;
  readonly important: boolean;
  readonly isCustom: boolean;
}

interface LayerTreeNode {
  readonly rank: number;
  nextChildRank: number;
  readonly children: Map<string, LayerTreeNode>;
}

interface ParsedCssRule {
  readonly selector: string;
  readonly specificity: readonly [number, number, number];
  readonly order: number;
  readonly layerPath: readonly number[] | null;
  readonly declarations: readonly CssDeclaration[];
  readonly hasAncestorRelevantProp: boolean;
}

export interface ParsedSvgStylesheet {
  readonly rules: readonly ParsedCssRule[];
  readonly ancestorRules: readonly ParsedCssRule[];
  readonly nextOrder: number;
  readonly layerTree: LayerTreeNode;
  readonly parsedStyleElements: ReadonlySet<CssDomElement>;
}

interface CssParseState {
  readonly rules: ParsedCssRule[];
  nextOrder: number;
  readonly layerTree: LayerTreeNode;
  nextAnonLayerId: number;
  maxRules: number;
  readonly allowedProperties?: ReadonlySet<string>;
}

interface CascadePriority {
  readonly important: boolean;
  readonly inline: boolean;
  readonly layerPath: readonly number[] | null;
  readonly specificity: readonly [number, number, number];
  readonly order: number;
  readonly declOrder: number;
}

interface CascadedValue {
  readonly value: string;
  readonly priority: CascadePriority;
}

function createLayerTreeRoot(): LayerTreeNode {
  return { rank: 0, nextChildRank: 0, children: new Map() };
}

function cloneLayerTree(node: LayerTreeNode): LayerTreeNode {
  const children = new Map<string, LayerTreeNode>();
  for (const [key, child] of node.children.entries()) {
    children.set(key, cloneLayerTree(child));
  }
  return {
    rank: node.rank,
    nextChildRank: node.nextChildRank,
    children,
  };
}

function registerLayerPath(
  state: CssParseState,
  prefixNames: readonly string[],
  rawName: string,
): {
  readonly pathNames: readonly string[];
  readonly pathRanks: readonly number[];
} {
  const trimmed = rawName.trim();
  const segments =
    trimmed.length > 0
      ? trimmed
          .split(".")
          .map((part) => part.trim())
          .filter((part) => part.length > 0)
      : [`\0anon-${String(state.nextAnonLayerId++)}`];
  const fullNames = [...prefixNames, ...segments];
  const pathRanks: number[] = [];
  let cursor = state.layerTree;
  for (const segment of fullNames) {
    let child = cursor.children.get(segment);
    if (child === undefined) {
      child = {
        rank: cursor.nextChildRank,
        nextChildRank: 0,
        children: new Map(),
      };
      cursor.nextChildRank += 1;
      cursor.children.set(segment, child);
    }
    pathRanks.push(child.rank);
    cursor = child;
  }
  return { pathNames: fullNames, pathRanks };
}

function compareLayerPaths(
  a: readonly number[] | null,
  b: readonly number[] | null,
): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  return b.length - a.length;
}

function compareCascadePriority(
  candidate: CascadePriority,
  current: CascadePriority,
): number {
  if (candidate.important !== current.important) {
    return candidate.important ? 1 : -1;
  }
  if (candidate.inline !== current.inline) {
    return candidate.inline ? 1 : -1;
  }
  const layerCmp = compareLayerPaths(candidate.layerPath, current.layerPath);
  if (layerCmp !== 0) {
    return candidate.important ? -layerCmp : layerCmp;
  }
  for (let idx = 0; idx < 3; idx += 1) {
    const c = candidate.specificity[idx] ?? 0;
    const cur = current.specificity[idx] ?? 0;
    if (c !== cur) return c - cur;
  }
  if (candidate.order !== current.order) {
    return candidate.order - current.order;
  }
  return candidate.declOrder - current.declOrder;
}

function stripCssCommentsPreservingStrings(css: string): string {
  let out = "";
  let i = 0;
  let quote: string | null = null;
  while (i < css.length) {
    const ch = css[i];
    if (quote !== null) {
      if (ch === "\\" && i + 1 < css.length) {
        out += css.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && css[i + 1] === "*") {
      const closeIdx = css.indexOf("*/", i + 2);
      if (closeIdx === -1) break;
      out += " ";
      i = closeIdx + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function splitTopLevelCssList(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote: string | null = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote !== null) {
      if (ch === "\\" && i + 1 < input.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (parenDepth === 0 && bracketDepth === 0 && ch === delimiter) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function parseMediaLengthPx(raw: string): number | null {
  const match =
    /^(\+?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?)(px|rem|em|pt|pc|cm|mm|in|q)?$/i.exec(
      raw.trim(),
    );
  if (match === null) return null;
  const num = Number.parseFloat(match[1] ?? "");
  if (!Number.isFinite(num)) return null;
  const rawUnit = match[2];
  if (rawUnit === undefined) {
    return num === 0 ? 0 : null;
  }
  const unit = rawUnit.toLowerCase();
  if (unit === "rem" || unit === "em") return num * 16;
  if (unit === "pt") return num * (4 / 3);
  if (unit === "pc") return num * 16;
  if (unit === "in") return num * 96;
  if (unit === "cm") return num * (96 / 2.54);
  if (unit === "mm") return num * (96 / 25.4);
  if (unit === "q") return num * (96 / 101.6);
  return num;
}

const MEDIA_VIEWPORT_WIDTH_PX = 1024;
const MEDIA_VIEWPORT_HEIGHT_PX = 768;

const VIRTUAL_MEDIA_RANGE_VALUES = new Map<string, number>([
  ["width", MEDIA_VIEWPORT_WIDTH_PX],
  ["inline-size", MEDIA_VIEWPORT_WIDTH_PX],
  ["device-width", MEDIA_VIEWPORT_WIDTH_PX],
  ["height", MEDIA_VIEWPORT_HEIGHT_PX],
  ["block-size", MEDIA_VIEWPORT_HEIGHT_PX],
  ["device-height", MEDIA_VIEWPORT_HEIGHT_PX],
  ["aspect-ratio", MEDIA_VIEWPORT_WIDTH_PX / MEDIA_VIEWPORT_HEIGHT_PX],
  ["device-aspect-ratio", MEDIA_VIEWPORT_WIDTH_PX / MEDIA_VIEWPORT_HEIGHT_PX],
  ["resolution", 96],
  ["color", 8],
  ["color-index", 0],
  ["monochrome", 0],
  ["horizontal-viewport-segments", 1],
  ["vertical-viewport-segments", 1],
]);

const LENGTH_MEDIA_FEATURES = new Set([
  "width",
  "inline-size",
  "device-width",
  "height",
  "block-size",
  "device-height",
]);

function compareMediaNumbers(lhs: number, op: string, rhs: number): boolean {
  if (op === "<") return lhs < rhs;
  if (op === "<=") return lhs <= rhs;
  if (op === ">") return lhs > rhs;
  if (op === ">=") return lhs >= rhs;
  if (op === "=") return lhs === rhs;
  return false;
}

const DISCRETE_MEDIA_FEATURE_VALUES = new Map<
  string,
  Readonly<Record<string, boolean>>
>([
  ["prefers-color-scheme", { light: true, dark: false }],
  ["prefers-reduced-motion", { reduce: true, "no-preference": false }],
  [
    "prefers-contrast",
    { "no-preference": true, more: false, less: false, custom: false },
  ],
  ["inverted-colors", { none: true, inverted: false }],
  ["forced-colors", { none: true, active: false }],
  ["hover", { hover: true, none: false }],
  ["any-hover", { hover: true, none: false }],
  ["pointer", { fine: true, coarse: false, none: false }],
  ["any-pointer", { fine: true, coarse: false, none: false }],
  ["orientation", { landscape: true, portrait: false }],
  [
    "display-mode",
    {
      browser: true,
      fullscreen: false,
      standalone: false,
      "minimal-ui": false,
      "picture-in-picture": false,
      "window-controls-overlay": false,
    },
  ],
  ["color-gamut", { srgb: true, p3: false, rec2020: false }],
  ["update", { none: true, slow: false, fast: false }],
  ["scripting", { none: true, enabled: false, "initial-only": false }],
  ["grid", { "0": true, "1": false }],
  ["scan", { progressive: true, interlace: false }],
  ["overflow-block", { none: true, scroll: false, paged: false }],
  ["overflow-inline", { none: true, scroll: false }],
  ["dynamic-range", { standard: true, high: false }],
  ["video-dynamic-range", { standard: true, high: false }],
]);

const RATIO_MEDIA_FEATURES = new Set(["aspect-ratio", "device-aspect-ratio"]);
const INT_MEDIA_FEATURES = new Set([
  "color",
  "color-index",
  "monochrome",
  "horizontal-viewport-segments",
  "vertical-viewport-segments",
]);

const KNOWN_TRUE_BOOLEAN_MEDIA_FEATURES = new Set([
  "width",
  "inline-size",
  "device-width",
  "height",
  "block-size",
  "device-height",
  "color",
  "hover",
  "any-hover",
  "pointer",
  "any-pointer",
  "orientation",
  "aspect-ratio",
  "device-aspect-ratio",
  "resolution",
  "color-gamut",
  "prefers-reduced-motion",
  "prefers-color-scheme",
  "display-mode",
  "dynamic-range",
  "video-dynamic-range",
  "scan",
  "horizontal-viewport-segments",
  "vertical-viewport-segments",
]);

const KNOWN_FALSE_BOOLEAN_MEDIA_FEATURES = new Set([
  "monochrome",
  "color-index",
  "inverted-colors",
  "forced-colors",
  "prefers-contrast",
  "grid",
  "update",
  "scripting",
  "overflow-block",
  "overflow-inline",
]);

type CssConditionValue = "true" | "false" | "unknown" | "invalid";

function negateCssConditionValue(val: CssConditionValue): CssConditionValue {
  switch (val) {
    case "true":
      return "false";
    case "false":
      return "true";
    case "unknown":
      return "unknown";
    case "invalid":
      return "invalid";
    default: {
      const _exhaustive: never = val;
      return _exhaustive;
    }
  }
}

function combineCssConditionAnd(
  a: CssConditionValue,
  b: CssConditionValue,
): CssConditionValue {
  if (a === "invalid" || b === "invalid") return "invalid";
  if (a === "false" || b === "false") return "false";
  if (a === "unknown" || b === "unknown") return "unknown";
  return "true";
}

function combineCssConditionOr(
  a: CssConditionValue,
  b: CssConditionValue,
): CssConditionValue {
  if (a === "invalid" || b === "invalid") return "invalid";
  if (a === "true" || b === "true") return "true";
  if (a === "unknown" || b === "unknown") return "unknown";
  return "false";
}

const MEDIA_RATIO_RE =
  /^((?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?)(?:\s*\/\s*((?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?))?$/i;
const MEDIA_RESOLUTION_RE =
  /^((?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?)(dpi|dpcm|dppx|x)$/i;

function parseMediaFeatureNumericValue(
  baseFeat: string,
  val: string,
): number | null {
  if (LENGTH_MEDIA_FEATURES.has(baseFeat)) {
    return parseMediaLengthPx(val);
  }
  if (RATIO_MEDIA_FEATURES.has(baseFeat)) {
    const match = MEDIA_RATIO_RE.exec(val);
    if (match === null) return null;
    const num = Number.parseFloat(match[1] ?? "");
    const den = match[2] !== undefined ? Number.parseFloat(match[2]) : 1;
    if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0 || num < 0) {
      return null;
    }
    return num / den;
  }
  if (baseFeat === "resolution") {
    const match = MEDIA_RESOLUTION_RE.exec(val);
    if (match === null) return null;
    const num = Number.parseFloat(match[1] ?? "");
    if (!Number.isFinite(num) || num < 0) return null;
    const unit = match[2] ?? "dpi";
    if (unit === "dpcm") return num * 2.54;
    if (unit === "dppx" || unit === "x") return num * 96;
    return num;
  }
  if (INT_MEDIA_FEATURES.has(baseFeat)) {
    if (!/^[0-9]+$/.test(val)) return null;
    return Number.parseInt(val, 10);
  }
  return null;
}

function evaluateMediaFeature(featureExpr: string): CssConditionValue {
  const trimmed = featureExpr.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed.includes(";")) return "unknown";

  if (trimmed.includes(":")) {
    const colonIdx = trimmed.indexOf(":");
    const featName = trimmed.slice(0, colonIdx).trim();
    const featVal = trimmed.slice(colonIdx + 1).trim();
    if (!/^[a-z][a-z0-9-]*$/.test(featName) || featVal.length === 0) {
      return "unknown";
    }
    const discreteMap = DISCRETE_MEDIA_FEATURE_VALUES.get(featName);
    if (discreteMap !== undefined) {
      if (!Object.prototype.hasOwnProperty.call(discreteMap, featVal)) {
        return "unknown";
      }
      return discreteMap[featVal] === true ? "true" : "false";
    }
    const isMin = featName.startsWith("min-");
    const isMax = featName.startsWith("max-");
    const baseFeat = isMin || isMax ? featName.slice(4) : featName;
    const viewportVal = VIRTUAL_MEDIA_RANGE_VALUES.get(baseFeat);
    if (viewportVal === undefined) return "unknown";
    const parsedVal = parseMediaFeatureNumericValue(baseFeat, featVal);
    if (parsedVal === null) return "unknown";
    if (isMin) return viewportVal >= parsedVal ? "true" : "false";
    if (isMax) return viewportVal <= parsedVal ? "true" : "false";
    return Math.abs(viewportVal - parsedVal) < 1e-6 ? "true" : "false";
  }

  if (/[<>=]/.test(trimmed)) {
    const chainedRangeMatch =
      /^([^<>=]+?)\s*(<=|>=|<|>)\s*([a-z][a-z0-9-]*)\s*(<=|>=|<|>)\s*([^<>=]+)$/.exec(
        trimmed,
      );
    if (chainedRangeMatch !== null) {
      const leftVal = (chainedRangeMatch[1] ?? "").trim();
      const op1 = chainedRangeMatch[2] ?? "";
      const midFeat = (chainedRangeMatch[3] ?? "").trim();
      const op2 = chainedRangeMatch[4] ?? "";
      const rightVal = (chainedRangeMatch[5] ?? "").trim();
      const bothLess =
        (op1 === "<" || op1 === "<=") && (op2 === "<" || op2 === "<=");
      const bothGreater =
        (op1 === ">" || op1 === ">=") && (op2 === ">" || op2 === ">=");
      if (!bothLess && !bothGreater) return "unknown";
      const viewportVal = VIRTUAL_MEDIA_RANGE_VALUES.get(midFeat);
      if (viewportVal === undefined) return "unknown";
      const leftNum = parseMediaFeatureNumericValue(midFeat, leftVal);
      const rightNum = parseMediaFeatureNumericValue(midFeat, rightVal);
      if (leftNum === null || rightNum === null) return "unknown";
      return compareMediaNumbers(leftNum, op1, viewportVal) &&
        compareMediaNumbers(viewportVal, op2, rightNum)
        ? "true"
        : "false";
    }

    const singleRangeMatch = /^([^<>=]+?)\s*(<=|>=|<|>|=)\s*([^<>=]+)$/.exec(
      trimmed,
    );
    if (singleRangeMatch !== null) {
      const lhs = (singleRangeMatch[1] ?? "").trim();
      const op = singleRangeMatch[2] ?? "";
      const rhs = (singleRangeMatch[3] ?? "").trim();
      const lhsViewport = VIRTUAL_MEDIA_RANGE_VALUES.get(lhs);
      if (lhsViewport !== undefined) {
        const rhsNum = parseMediaFeatureNumericValue(lhs, rhs);
        if (rhsNum === null) return "unknown";
        return compareMediaNumbers(lhsViewport, op, rhsNum) ? "true" : "false";
      }
      const rhsViewport = VIRTUAL_MEDIA_RANGE_VALUES.get(rhs);
      if (rhsViewport !== undefined) {
        const lhsNum = parseMediaFeatureNumericValue(rhs, lhs);
        if (lhsNum === null) return "unknown";
        return compareMediaNumbers(lhsNum, op, rhsViewport) ? "true" : "false";
      }
      return "unknown";
    }
    return "unknown";
  }

  if (KNOWN_TRUE_BOOLEAN_MEDIA_FEATURES.has(trimmed)) return "true";
  if (KNOWN_FALSE_BOOLEAN_MEDIA_FEATURES.has(trimmed)) return "false";
  return "unknown";
}

const KNOWN_SUPPORTS_PROPERTIES = new Set([
  "accent-color",
  "align-items",
  "animation",
  "appearance",
  "aspect-ratio",
  "backdrop-filter",
  "background",
  "background-color",
  "background-image",
  "border",
  "border-color",
  "border-radius",
  "bottom",
  "box-shadow",
  "box-sizing",
  "color-scheme",
  "column-gap",
  "container-type",
  "content-visibility",
  "flex",
  "flex-direction",
  "font",
  "gap",
  "grid",
  "grid-template-columns",
  "grid-template-rows",
  "height",
  "inset",
  "justify-content",
  "left",
  "line-height",
  "margin",
  "mask-image",
  "max-height",
  "max-width",
  "min-height",
  "min-width",
  "outline",
  "overflow-wrap",
  "overscroll-behavior",
  "padding",
  "pointer-events",
  "position",
  "right",
  "row-gap",
  "scroll-behavior",
  "text-align",
  "text-wrap",
  "top",
  "touch-action",
  "transition",
  "user-select",
  "vertical-align",
  "white-space",
  "width",
  "will-change",
  "word-break",
  "z-index",
]);

const KNOWN_DISPLAY_VALUES = new Set([
  "block",
  "contents",
  "flex",
  "flow-root",
  "grid",
  "inline",
  "inline-block",
  "inline-flex",
  "inline-grid",
  "list-item",
  "none",
  "subgrid",
  "table",
  "table-cell",
  "table-row",
]);

type CssConditionToken =
  | { readonly kind: "word"; readonly value: string }
  | { readonly kind: "paren"; readonly inner: string }
  | { readonly kind: "func"; readonly name: string; readonly inner: string };

function findTopLevelColonIndex(input: string): number {
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote: string | null = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote !== null) {
      if (ch === "\\" && i + 1 < input.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (parenDepth === 0 && bracketDepth === 0 && ch === ":") {
      return i;
    }
  }
  return -1;
}

function tokenizeCssCondition(
  expr: string,
): readonly CssConditionToken[] | null {
  const tokens: CssConditionToken[] = [];
  let i = 0;
  while (i < expr.length) {
    while (i < expr.length && /\s/.test(expr[i] ?? "")) {
      i += 1;
    }
    if (i >= expr.length) break;
    const ch = expr[i] ?? "";
    if (ch === "(") {
      const closeAfter = skipBalancedCssArgs(expr, i);
      if (expr[closeAfter - 1] !== ")") return null;
      tokens.push({
        kind: "paren",
        inner: expr.slice(i + 1, closeAfter - 1).trim(),
      });
      i = closeAfter;
      continue;
    }
    if (/[A-Za-z_-]/.test(ch)) {
      const start = i;
      while (i < expr.length && /[A-Za-z0-9_-]/.test(expr[i] ?? "")) {
        i += 1;
      }
      const word = expr.slice(start, i).toLowerCase();
      if (expr[i] === "(") {
        const closeAfter = skipBalancedCssArgs(expr, i);
        if (expr[closeAfter - 1] !== ")") return null;
        tokens.push({
          kind: "func",
          name: word,
          inner: expr.slice(i + 1, closeAfter - 1).trim(),
        });
        i = closeAfter;
      } else {
        tokens.push({ kind: "word", value: word });
      }
      continue;
    }
    return null;
  }
  return tokens;
}

function evaluateCssCondition(
  expr: string,
  evalLeaf: (leaf: string) => CssConditionValue,
  evalFunc: (name: string, inner: string) => CssConditionValue,
  unknownFallback: "unknown" | "false",
  allowOr = true,
  depth = 0,
): CssConditionValue {
  if (depth > 16) return "invalid";
  const tokens = tokenizeCssCondition(expr);
  if (tokens === null || tokens.length === 0) return "invalid";

  const evalToken = (tok: CssConditionToken): CssConditionValue => {
    switch (tok.kind) {
      case "func":
        return evalFunc(tok.name, tok.inner);
      case "paren": {
        if (tok.inner.length === 0) return "invalid";
        if (findTopLevelColonIndex(tok.inner) === -1) {
          const subTokens = tokenizeCssCondition(tok.inner);
          const firstSub = subTokens?.[0];
          const isGrouped =
            subTokens !== null &&
            subTokens.length > 0 &&
            (firstSub?.kind === "paren" ||
              firstSub?.kind === "func" ||
              (firstSub?.kind === "word" && firstSub.value === "not") ||
              subTokens.some(
                (t) =>
                  t.kind === "word" && (t.value === "and" || t.value === "or"),
              ));
          if (isGrouped) {
            const subResult = evaluateCssCondition(
              tok.inner,
              evalLeaf,
              evalFunc,
              unknownFallback,
              true,
              depth + 1,
            );
            return subResult === "invalid" ? unknownFallback : subResult;
          }
        }
        return evalLeaf(tok.inner);
      }
      case "word":
        return "invalid";
      default: {
        const _exhaustive: never = tok;
        return _exhaustive;
      }
    }
  };

  const first = tokens[0];
  if (first !== undefined && first.kind === "word" && first.value === "not") {
    if (tokens.length !== 2) return "invalid";
    const term = tokens[1];
    if (term === undefined || term.kind === "word") return "invalid";
    return negateCssConditionValue(evalToken(term));
  }

  let idx = 0;
  let combinator: "and" | "or" | null = null;
  const values: CssConditionValue[] = [];
  while (idx < tokens.length) {
    const term = tokens[idx];
    if (term === undefined || term.kind === "word") {
      return "invalid";
    }
    const val = evalToken(term);
    if (val === "invalid") return "invalid";
    values.push(val);
    idx += 1;

    if (idx < tokens.length) {
      const op = tokens[idx];
      if (
        op === undefined ||
        op.kind !== "word" ||
        (op.value !== "and" && op.value !== "or")
      ) {
        return "invalid";
      }
      if (!allowOr && op.value === "or") {
        return "invalid";
      }
      if (combinator !== null && combinator !== op.value) {
        return "invalid";
      }
      combinator = op.value;
      idx += 1;
      if (idx >= tokens.length) {
        return "invalid";
      }
    }
  }

  let acc = values[0];
  if (acc === undefined) return "invalid";
  for (let i = 1; i < values.length; i += 1) {
    const next = values[i];
    if (next === undefined) return "invalid";
    acc =
      combinator === "or"
        ? combineCssConditionOr(acc, next)
        : combineCssConditionAnd(acc, next);
  }
  return acc;
}

function evaluateSingleMediaQuery(query: string): boolean {
  const trimmed = query.trim();
  if (trimmed.length === 0) return false;

  const mediaTypeMatch =
    /^(?:(not|only)\s+)?([a-z][a-z0-9_-]*)(?:\s+and\s+([\s\S]+)|\s*$)/i.exec(
      trimmed,
    );
  if (mediaTypeMatch !== null) {
    const qualifier = (mediaTypeMatch[1] ?? "").toLowerCase();
    const mediaType = (mediaTypeMatch[2] ?? "").toLowerCase();
    const restCondition = mediaTypeMatch[3];
    if (
      mediaType !== "not" &&
      mediaType !== "and" &&
      mediaType !== "or" &&
      mediaType !== "only" &&
      mediaType !== "layer"
    ) {
      const typeVal: CssConditionValue =
        mediaType === "all" || mediaType === "screen" ? "true" : "false";
      const bodyVal =
        restCondition !== undefined
          ? combineCssConditionAnd(
              typeVal,
              evaluateCssCondition(
                restCondition,
                evaluateMediaFeature,
                () => "unknown",
                "unknown",
                false,
              ),
            )
          : typeVal;
      if (bodyVal === "invalid") return false;
      const finalVal =
        qualifier === "not" ? negateCssConditionValue(bodyVal) : bodyVal;
      return finalVal === "true";
    }
  }

  return (
    evaluateCssCondition(
      trimmed,
      evaluateMediaFeature,
      () => "unknown",
      "unknown",
      true,
    ) === "true"
  );
}

const CSS_WIDE_KEYWORDS = new Set([
  "inherit",
  "initial",
  "revert",
  "revert-layer",
  "unset",
]);

const SUPPORTS_COLOR_ONLY_PROPERTIES = new Set([
  "accent-color",
  "background-color",
  "border-color",
  "color",
  "flood-color",
  "lighting-color",
  "stop-color",
]);

const SUPPORTS_OPACITY_PROPERTIES = new Set([
  "fill-opacity",
  "flood-opacity",
  "opacity",
  "stop-opacity",
  "stroke-opacity",
]);

const SVG_FONT_VARIANT_KEYWORDS = new Set([
  "normal",
  "none",
  "small-caps",
  "all-small-caps",
  "petite-caps",
  "all-petite-caps",
  "unicase",
  "titling-caps",
  "lining-nums",
  "oldstyle-nums",
  "proportional-nums",
  "tabular-nums",
  "diagonal-fractions",
  "stacked-fractions",
  "ordinal",
  "slashed-zero",
  "common-ligatures",
  "no-common-ligatures",
  "discretionary-ligatures",
  "no-discretionary-ligatures",
  "historical-ligatures",
  "no-historical-ligatures",
  "contextual",
  "no-contextual",
  "sub",
  "super",
]);

const SVG_CLIP_PATH_SHAPES = new Set([
  "inset",
  "circle",
  "ellipse",
  "polygon",
  "path",
  "rect",
  "xywh",
]);

const SVG_GEOMETRY_BOX_KEYWORDS = new Set([
  "margin-box",
  "border-box",
  "padding-box",
  "content-box",
  "fill-box",
  "stroke-box",
  "view-box",
]);

const SVG_TEXT_DECORATION_KEYWORDS = new Set([
  "underline",
  "overline",
  "line-through",
  "blink",
  "solid",
  "double",
  "dotted",
  "dashed",
  "wavy",
]);

const SVG_TRANSFORM_ORIGIN_KEYWORDS = new Set([
  "left",
  "center",
  "right",
  "top",
  "bottom",
]);

const MARKER_SHORTHAND_LONGHANDS = [
  "marker-start",
  "marker-mid",
  "marker-end",
] as const;

const SVG_MARKER_PROPERTIES = new Set<string>([
  "marker",
  ...MARKER_SHORTHAND_LONGHANDS,
]);

const SIGNED_CSS_LENGTH_OR_PCT_RE =
  /^[+-]?(?:0|(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?(?:px|rem|em|pt|pc|cm|mm|in|q|ex|ch|vw|vh|vmin|vmax|%))$/i;

const SIGNED_CSS_NUMBER_RE =
  /^[+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?$/i;

const UNSIGNED_CSS_NUMBER_RE =
  /^\+?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?$/i;

const SUPPORTS_ENUM_VALUES = new Map<string, ReadonlySet<string>>([
  [
    "alignment-baseline",
    new Set([
      "auto",
      "baseline",
      "before-edge",
      "text-before-edge",
      "middle",
      "central",
      "after-edge",
      "text-after-edge",
      "ideographic",
      "alphabetic",
      "hanging",
      "mathematical",
      "top",
      "center",
      "bottom",
    ]),
  ],
  ["clip-rule", new Set(["evenodd", "nonzero"])],
  ["color-interpolation", new Set(["auto", "linearrgb", "srgb"])],
  ["color-interpolation-filters", new Set(["auto", "linearrgb", "srgb"])],
  ["direction", new Set(["ltr", "rtl"])],
  ["display", KNOWN_DISPLAY_VALUES],
  [
    "dominant-baseline",
    new Set([
      "auto",
      "text-bottom",
      "alphabetic",
      "ideographic",
      "middle",
      "central",
      "mathematical",
      "hanging",
      "text-top",
      "use-script",
      "no-change",
      "reset-size",
      "text-after-edge",
      "text-before-edge",
    ]),
  ],
  ["fill-rule", new Set(["evenodd", "nonzero"])],
  [
    "image-rendering",
    new Set([
      "auto",
      "crisp-edges",
      "optimizequality",
      "optimizespeed",
      "pixelated",
      "smooth",
    ]),
  ],
  ["isolation", new Set(["auto", "isolate"])],
  [
    "mix-blend-mode",
    new Set([
      "normal",
      "multiply",
      "screen",
      "overlay",
      "darken",
      "lighten",
      "color-dodge",
      "color-burn",
      "hard-light",
      "soft-light",
      "difference",
      "exclusion",
      "hue",
      "saturation",
      "color",
      "luminosity",
      "plus-darker",
      "plus-lighter",
    ]),
  ],
  ["overflow", new Set(["auto", "clip", "hidden", "scroll", "visible"])],
  ["position", new Set(["absolute", "fixed", "relative", "static", "sticky"])],
  [
    "shape-rendering",
    new Set(["auto", "crispedges", "geometricprecision", "optimizespeed"]),
  ],
  ["stroke-linecap", new Set(["butt", "round", "square"])],
  [
    "stroke-linejoin",
    new Set(["arcs", "bevel", "miter", "miter-clip", "round"]),
  ],
  ["text-anchor", new Set(["end", "middle", "start"])],
  [
    "text-rendering",
    new Set([
      "auto",
      "geometricprecision",
      "optimizelegibility",
      "optimizespeed",
    ]),
  ],
  [
    "unicode-bidi",
    new Set([
      "bidi-override",
      "embed",
      "isolate",
      "isolate-override",
      "normal",
      "plaintext",
    ]),
  ],
  [
    "vector-effect",
    new Set([
      "fixed-position",
      "none",
      "non-rotation",
      "non-scaling-size",
      "non-scaling-stroke",
    ]),
  ],
  ["visibility", new Set(["collapse", "hidden", "visible"])],
  [
    "writing-mode",
    new Set([
      "horizontal-tb",
      "lr",
      "lr-tb",
      "rl",
      "rl-tb",
      "tb",
      "tb-rl",
      "vertical-lr",
      "vertical-rl",
    ]),
  ],
]);

function splitTopLevelCssWhitespaceTokens(rawVal: string): string[] | null {
  const tokens: string[] = [];
  let i = 0;
  while (i < rawVal.length) {
    while (i < rawVal.length && /\s/.test(rawVal[i] ?? "")) {
      i += 1;
    }
    if (i >= rawVal.length) break;
    const start = i;
    let parenDepth = 0;
    while (i < rawVal.length) {
      const ch = rawVal[i];
      if (ch === '"' || ch === "'") {
        const closeIdx = findClosedCssStringEnd(rawVal, i);
        if (closeIdx === -1) return null;
        i = closeIdx + 1;
        continue;
      }
      if (ch === "\\" && i + 1 < rawVal.length) {
        i += 2;
        continue;
      }
      if (ch === "(") {
        parenDepth += 1;
      } else if (ch === ")") {
        if (parenDepth === 0) return null;
        parenDepth -= 1;
        if (parenDepth === 0) {
          i += 1;
          break;
        }
      } else if (parenDepth === 0 && /\s/.test(ch ?? "")) {
        break;
      }
      i += 1;
    }
    if (parenDepth !== 0) return null;
    if (i > start) {
      tokens.push(rawVal.slice(start, i));
    }
  }
  return tokens;
}

function isSafeFragmentUrlCall(rawVal: string): boolean {
  const urlMatch = /^url\(/i.exec(rawVal);
  if (urlMatch === null) return false;
  const closeAfter = skipBalancedCssArgs(rawVal, urlMatch[0].length - 1);
  if (closeAfter !== rawVal.length || rawVal[closeAfter - 1] !== ")") {
    return false;
  }
  let inner = rawVal.slice(urlMatch[0].length, closeAfter - 1).trim();
  if (
    inner.length >= 2 &&
    ((inner.startsWith('"') && inner.endsWith('"')) ||
      (inner.startsWith("'") && inner.endsWith("'")))
  ) {
    inner = inner.slice(1, -1).trim();
  }
  return SAFE_FRAGMENT_REF_RE.test(inner);
}

function parseCssFunctionToken(
  token: string,
): { readonly name: string; readonly inner: string } | null {
  const fnMatch = /^([a-z][a-z0-9-]*)\(/i.exec(token);
  if (fnMatch === null) return null;
  const openIdx = fnMatch[0].length - 1;
  const closeAfter = skipBalancedCssArgs(token, openIdx);
  if (closeAfter !== token.length || token[token.length - 1] !== ")") {
    return null;
  }
  return {
    name: (fnMatch[1] ?? "").toLowerCase(),
    inner: token.slice(openIdx + 1, closeAfter - 1).trim(),
  };
}

function isValidCssFunctionToken(
  token: string,
  allowedNames: ReadonlySet<string>,
): boolean {
  const parsed = parseCssFunctionToken(token);
  return (
    parsed !== null && allowedNames.has(parsed.name) && parsed.inner.length > 0
  );
}

function isValidCssTransformNumber(token: string): boolean {
  return (
    (SIGNED_CSS_NUMBER_RE.test(token) &&
      parseStrictCssNumber(token) !== null) ||
    parseCssMathFunctionType(token) === "number"
  );
}

function isValidCssTransformNumberOrPct(token: string): boolean {
  if (isValidCssTransformNumber(token)) return true;
  if (token.endsWith("%")) {
    const numPart = token.slice(0, -1);
    if (
      SIGNED_CSS_NUMBER_RE.test(numPart) &&
      parseStrictCssNumber(numPart) !== null
    ) {
      return true;
    }
  }
  return parseCssMathFunctionType(token) === "percentage";
}

function isValidCssTransformLengthOrPct(token: string): boolean {
  return (
    SIGNED_CSS_LENGTH_OR_PCT_RE.test(token) ||
    isValidCssTransformNumber(token) ||
    isValidCssLengthMathFunction(token)
  );
}

function isValidCssTransformLength(token: string): boolean {
  return (
    (SIGNED_CSS_LENGTH_OR_PCT_RE.test(token) && !token.endsWith("%")) ||
    isValidCssTransformNumber(token) ||
    parseCssMathFunctionType(token) === "length"
  );
}

function isValidCssTransformAngle(token: string): boolean {
  return FONT_OBLIQUE_ANGLE_RE.test(token) || isValidCssTransformNumber(token);
}

function isNonNegativeCssToken(token: string): boolean {
  return !token.trim().startsWith("-");
}

function splitTransformFunctionArgs(inner: string): string[] | null {
  if (inner.length === 0) return null;
  const commaParts = splitTopLevelCssList(inner, ",");
  if (commaParts.length > 1) {
    const trimmedParts = commaParts.map((part) => part.trim());
    if (trimmedParts.some((part) => part.length === 0)) {
      return null;
    }
    return trimmedParts;
  }
  const spaceParts = splitTopLevelCssWhitespaceTokens(inner);
  if (spaceParts === null || spaceParts.length === 0) return null;
  return spaceParts;
}

function isValidSvgTransformFunction(token: string): boolean {
  const parsed = parseCssFunctionToken(token);
  if (parsed === null) return false;
  const args = splitTransformFunctionArgs(parsed.inner);
  if (args === null) return false;
  switch (parsed.name) {
    case "translate":
      return (
        (args.length === 1 || args.length === 2) &&
        args.every((arg) => isValidCssTransformLengthOrPct(arg))
      );
    case "translatex":
    case "translatey":
      return args.length === 1 && isValidCssTransformLengthOrPct(args[0] ?? "");
    case "translatez":
      return args.length === 1 && isValidCssTransformLength(args[0] ?? "");
    case "translate3d":
      return (
        args.length === 3 &&
        isValidCssTransformLengthOrPct(args[0] ?? "") &&
        isValidCssTransformLengthOrPct(args[1] ?? "") &&
        isValidCssTransformLength(args[2] ?? "")
      );
    case "scale":
      return (
        (args.length === 1 || args.length === 2) &&
        args.every((arg) => isValidCssTransformNumberOrPct(arg))
      );
    case "scalex":
    case "scaley":
    case "scalez":
      return args.length === 1 && isValidCssTransformNumberOrPct(args[0] ?? "");
    case "scale3d":
      return (
        args.length === 3 &&
        args.every((arg) => isValidCssTransformNumberOrPct(arg))
      );
    case "rotate":
      if (args.length === 1) {
        return isValidCssTransformAngle(args[0] ?? "");
      }
      return (
        args.length === 3 &&
        isValidCssTransformAngle(args[0] ?? "") &&
        isValidCssTransformLengthOrPct(args[1] ?? "") &&
        isValidCssTransformLengthOrPct(args[2] ?? "")
      );
    case "rotatex":
    case "rotatey":
    case "rotatez":
      return args.length === 1 && isValidCssTransformAngle(args[0] ?? "");
    case "rotate3d":
      return (
        args.length === 4 &&
        isValidCssTransformNumber(args[0] ?? "") &&
        isValidCssTransformNumber(args[1] ?? "") &&
        isValidCssTransformNumber(args[2] ?? "") &&
        isValidCssTransformAngle(args[3] ?? "")
      );
    case "skew":
      return (
        (args.length === 1 || args.length === 2) &&
        args.every((arg) => isValidCssTransformAngle(arg))
      );
    case "skewx":
    case "skewy":
      return args.length === 1 && isValidCssTransformAngle(args[0] ?? "");
    case "matrix":
      return (
        args.length === 6 && args.every((arg) => isValidCssTransformNumber(arg))
      );
    case "matrix3d":
      return (
        args.length === 16 &&
        args.every((arg) => isValidCssTransformNumber(arg))
      );
    case "perspective": {
      const arg = args[0] ?? "";
      return (
        args.length === 1 &&
        (arg.toLowerCase() === "none" ||
          (isNonNegativeCssToken(arg) && isValidCssTransformLength(arg)))
      );
    }
    default:
      return false;
  }
}

function isValidSvgFilterFunction(token: string): boolean {
  const parsed = parseCssFunctionToken(token);
  if (parsed === null) return false;
  switch (parsed.name) {
    case "blur":
      return (
        parsed.inner.length === 0 ||
        (isNonNegativeCssToken(parsed.inner) &&
          isValidCssTransformLength(parsed.inner))
      );
    case "brightness":
    case "contrast":
    case "grayscale":
    case "invert":
    case "opacity":
    case "saturate":
    case "sepia":
      return (
        parsed.inner.length === 0 ||
        (isNonNegativeCssToken(parsed.inner) &&
          isValidCssTransformNumberOrPct(parsed.inner))
      );
    case "hue-rotate":
      return (
        parsed.inner.length === 0 || isValidCssTransformAngle(parsed.inner)
      );
    case "drop-shadow": {
      const parts = splitTopLevelCssWhitespaceTokens(parsed.inner);
      if (parts === null || parts.length < 2 || parts.length > 4) return false;
      const firstIsColor = !isValidCssTransformLength(parts[0] ?? "");
      const lastIsColor = !isValidCssTransformLength(
        parts[parts.length - 1] ?? "",
      );
      if (firstIsColor && lastIsColor) return false;
      const lengthParts = firstIsColor
        ? parts.slice(1)
        : lastIsColor
          ? parts.slice(0, -1)
          : parts;
      if (lengthParts.length < 2 || lengthParts.length > 3) return false;
      if (!lengthParts.every((part) => isValidCssTransformLength(part))) {
        return false;
      }
      if (
        lengthParts.length === 3 &&
        !isNonNegativeCssToken(lengthParts[2] ?? "")
      ) {
        return false;
      }
      if (firstIsColor) {
        return isSupportedCssColorValue(parts[0] ?? "");
      }
      if (lastIsColor) {
        return isSupportedCssColorValue(parts[parts.length - 1] ?? "");
      }
      return true;
    }
    default:
      return false;
  }
}

function isValidSvgStrokeDasharray(rawVal: string): boolean {
  if (rawVal.toLowerCase() === "none") return true;
  const normalized = rawVal.replace(/,/g, " ").trim();
  if (normalized.length === 0 || /^,|,$|,\s*,/.test(rawVal.trim())) {
    return false;
  }
  const tokens = splitTopLevelCssWhitespaceTokens(normalized);
  if (tokens === null || tokens.length === 0) return false;
  return tokens.every(
    (tok) =>
      FONT_LENGTH_OR_PCT_RE.test(tok) ||
      (UNSIGNED_CSS_NUMBER_RE.test(tok) &&
        parseStrictCssNumber(tok) !== null) ||
      parseCssMathFunctionType(tok) !== null,
  );
}

function isValidSvgPaintOrder(rawVal: string): boolean {
  const lower = rawVal.toLowerCase();
  if (lower === "normal") return true;
  const parts = lower.split(/\s+/);
  if (parts.length === 0 || parts.length > 3) return false;
  const seen = new Set<string>();
  for (const part of parts) {
    if (
      (part !== "fill" && part !== "stroke" && part !== "markers") ||
      seen.has(part)
    ) {
      return false;
    }
    seen.add(part);
  }
  return true;
}

function isValidSvgFilterValue(rawVal: string): boolean {
  if (rawVal.toLowerCase() === "none") return true;
  const tokens = splitTopLevelCssWhitespaceTokens(rawVal);
  if (tokens === null || tokens.length === 0) return false;
  return tokens.every(
    (tok) => isSafeFragmentUrlCall(tok) || isValidSvgFilterFunction(tok),
  );
}

function isValidSvgTransformValue(rawVal: string): boolean {
  if (rawVal.toLowerCase() === "none") return true;
  const tokens = splitTopLevelCssWhitespaceTokens(rawVal);
  if (tokens === null || tokens.length === 0) return false;
  return tokens.every((tok) => isValidSvgTransformFunction(tok));
}

function isValidSvgClipPathValue(rawVal: string): boolean {
  if (rawVal.toLowerCase() === "none" || isSafeFragmentUrlCall(rawVal)) {
    return true;
  }
  const tokens = splitTopLevelCssWhitespaceTokens(rawVal);
  if (tokens === null || tokens.length === 0 || tokens.length > 2) {
    return false;
  }
  return tokens.every(
    (tok) =>
      SVG_GEOMETRY_BOX_KEYWORDS.has(tok.toLowerCase()) ||
      isValidCssFunctionToken(tok, SVG_CLIP_PATH_SHAPES),
  );
}

function isValidSvgTransformOrigin(rawVal: string): boolean {
  const tokens = splitTopLevelCssWhitespaceTokens(rawVal);
  if (tokens === null || tokens.length === 0 || tokens.length > 3) {
    return false;
  }
  return tokens.every(
    (tok) =>
      SVG_TRANSFORM_ORIGIN_KEYWORDS.has(tok.toLowerCase()) ||
      SIGNED_CSS_LENGTH_OR_PCT_RE.test(tok) ||
      isValidCssLengthMathFunction(tok),
  );
}

function isValidSvgTextDecoration(rawVal: string): boolean {
  if (rawVal.toLowerCase() === "none") return true;
  const tokens = splitTopLevelCssWhitespaceTokens(rawVal);
  if (tokens === null || tokens.length === 0) return false;
  return tokens.every(
    (tok) =>
      SVG_TEXT_DECORATION_KEYWORDS.has(tok.toLowerCase()) ||
      isSupportedCssColorValue(tok),
  );
}

const DEFAULT_CURRENT_COLOR_RGBA: readonly [number, number, number, number] = [
  0, 0, 0, 1,
];

function isSupportedCssColorValue(rawVal: string): boolean {
  const lower = rawVal.toLowerCase();
  if (CSS_WIDE_KEYWORDS.has(lower) || lower === "currentcolor") {
    return true;
  }
  return parseColorToRgba(rawVal, DEFAULT_CURRENT_COLOR_RGBA) !== null;
}

function isSupportedSvgPaintValue(rawVal: string): boolean {
  const lower = rawVal.toLowerCase();
  if (
    lower === "none" ||
    lower === "context-fill" ||
    lower === "context-stroke" ||
    isSupportedCssColorValue(rawVal)
  ) {
    return true;
  }
  const urlMatch = /^url\(/i.exec(rawVal);
  if (urlMatch !== null) {
    const closeAfter = skipBalancedCssArgs(rawVal, urlMatch[0].length - 1);
    if (rawVal[closeAfter - 1] !== ")") return false;
    let inner = rawVal.slice(urlMatch[0].length, closeAfter - 1).trim();
    if (
      inner.length >= 2 &&
      ((inner.startsWith('"') && inner.endsWith('"')) ||
        (inner.startsWith("'") && inner.endsWith("'")))
    ) {
      inner = inner.slice(1, -1).trim();
    }
    if (!SAFE_FRAGMENT_REF_RE.test(inner)) return false;
    const trailing = rawVal.slice(closeAfter).trim();
    if (trailing.length === 0) return true;
    return (
      trailing.toLowerCase() === "none" || isSupportedCssColorValue(trailing)
    );
  }
  return false;
}

const CUSTOM_PROPERTY_NAME_RE = /^--[^\s(),;:{}"']+$/;

function hasValidCssVarSyntax(rawVal: string, depth = 0): boolean {
  if (depth > MAX_VAR_DEPTH) return false;
  let foundVar = false;
  let i = 0;
  while (i < rawVal.length) {
    const ch = rawVal[i];
    if (ch === '"' || ch === "'") {
      const closeIdx = findClosedCssStringEnd(rawVal, i);
      if (closeIdx === -1) return false;
      i = closeIdx + 1;
      continue;
    }
    const rest = rawVal.slice(i);
    const prevCh = i > 0 ? (rawVal[i - 1] ?? "") : "";
    const boundaryOk = prevCh.length === 0 || !/[A-Za-z0-9_-]/.test(prevCh);
    const varMatch = boundaryOk ? /^var\(/i.exec(rest) : null;
    if (varMatch === null) {
      i += 1;
      continue;
    }
    foundVar = true;
    const openIdx = i + varMatch[0].length - 1;
    const closeAfter = skipBalancedCssArgs(rawVal, openIdx);
    if (rawVal[closeAfter - 1] !== ")") return false;
    const inner = rawVal.slice(openIdx + 1, closeAfter - 1);
    const commaSplit = splitFirstTopLevelComma(inner);
    const varName = commaSplit.head.trim();
    if (!CUSTOM_PROPERTY_NAME_RE.test(varName)) {
      return false;
    }
    if (
      commaSplit.tail !== null &&
      /var\(/i.test(commaSplit.tail) &&
      !hasValidCssVarSyntax(commaSplit.tail, depth + 1)
    ) {
      return false;
    }
    i = closeAfter;
  }
  return foundVar;
}

const FONT_SHORTHAND_LONGHANDS = [
  "font-style",
  "font-variant",
  "font-weight",
  "font-stretch",
  "font-size",
  "font-family",
] as const;

const FONT_SHORTHAND_LONGHAND_SET = new Set<string>(FONT_SHORTHAND_LONGHANDS);

const FONT_INITIAL_VALUES: Readonly<Record<string, string>> = {
  "font-style": "normal",
  "font-variant": "normal",
  "font-weight": "normal",
  "font-stretch": "normal",
  "font-size": "16px",
  "font-family": "serif",
};

const FONT_SYSTEM_KEYWORDS = new Set([
  "caption",
  "icon",
  "menu",
  "message-box",
  "small-caption",
  "status-bar",
]);

const FONT_STRETCH_SHORTHAND_KEYWORDS = new Set([
  "ultra-condensed",
  "extra-condensed",
  "condensed",
  "semi-condensed",
  "semi-expanded",
  "expanded",
  "extra-expanded",
  "ultra-expanded",
]);

const FONT_SIZE_KEYWORDS = new Set([
  "xx-small",
  "x-small",
  "small",
  "medium",
  "large",
  "x-large",
  "xx-large",
  "xxx-large",
  "smaller",
  "larger",
]);

const FONT_LENGTH_OR_PCT_RE =
  /^(?:\+?0|\+?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?(?:px|rem|em|pt|pc|cm|mm|in|q|ex|ch|vw|vh|vmin|vmax|%))$/i;

const FONT_OBLIQUE_ANGLE_RE =
  /^[+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?(?:deg|rad|grad|turn)$/i;

interface FontShorthandToken {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

function tokenizeFontShorthand(rawValue: string): FontShorthandToken[] | null {
  const tokens: FontShorthandToken[] = [];
  let i = 0;
  while (i < rawValue.length) {
    while (i < rawValue.length && /\s/.test(rawValue[i] ?? "")) {
      i += 1;
    }
    if (i >= rawValue.length) break;
    if (rawValue[i] === "/") {
      tokens.push({ text: "/", start: i, end: i + 1 });
      i += 1;
      continue;
    }
    const start = i;
    let parenDepth = 0;
    while (i < rawValue.length) {
      const ch = rawValue[i];
      if (ch === '"' || ch === "'") {
        const closeIdx = findClosedCssStringEnd(rawValue, i);
        if (closeIdx === -1) return null;
        i = closeIdx + 1;
        continue;
      }
      if (ch === "\\" && i + 1 < rawValue.length) {
        i += 2;
        continue;
      }
      if (ch === "(") {
        parenDepth += 1;
        i += 1;
        continue;
      }
      if (ch === ")") {
        if (parenDepth === 0) return null;
        parenDepth -= 1;
        i += 1;
        continue;
      }
      if (parenDepth === 0 && (ch === "/" || /\s/.test(ch ?? ""))) {
        break;
      }
      i += 1;
    }
    if (parenDepth !== 0) return null;
    if (i > start) {
      tokens.push({ text: rawValue.slice(start, i), start, end: i });
    }
  }
  return tokens;
}

type CssMathType = "number" | "percentage" | "length" | "length-percentage";

const CSS_MATH_CONSTANTS = new Set(["pi", "e", "infinity", "-infinity", "nan"]);

const CSS_MATH_NUMBER_RE =
  /^[+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?$/i;
const CSS_MATH_PERCENTAGE_RE =
  /^[+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?%$/i;
const CSS_MATH_LENGTH_RE =
  /^[+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?(?:px|rem|em|pt|pc|cm|mm|in|q|ex|ch|vw|vh|vmin|vmax|svw|svh|lvw|lvh|dvw|dvh|vi|vb|cqw|cqh|cqi|cqb|cqmin|cqmax)$/i;

function combineCssMathAdditiveTypes(
  a: CssMathType,
  b: CssMathType,
): CssMathType | null {
  if (a === "number" || b === "number") {
    return a === "number" && b === "number" ? "number" : null;
  }
  if (a === b) return a;
  return "length-percentage";
}

function parseCssMathValueType(raw: string, depth: number): CssMathType | null {
  if (depth > 16) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  if (trimmed.startsWith("(")) {
    const closeAfter = skipBalancedCssArgs(trimmed, 0);
    if (closeAfter !== trimmed.length || trimmed[trimmed.length - 1] !== ")") {
      return null;
    }
    return parseCssMathSumType(trimmed.slice(1, -1), depth + 1);
  }

  if (/^(?:calc|min|max|clamp)\(/i.test(trimmed)) {
    return parseCssMathFunctionType(trimmed, depth + 1);
  }

  const lower = trimmed.toLowerCase();
  if (CSS_MATH_CONSTANTS.has(lower)) return "number";
  if (CSS_MATH_PERCENTAGE_RE.test(trimmed)) return "percentage";
  if (CSS_MATH_LENGTH_RE.test(trimmed)) return "length";
  if (CSS_MATH_NUMBER_RE.test(trimmed)) return "number";
  return null;
}

function parseCssMathProductType(
  raw: string,
  depth: number,
): CssMathType | null {
  if (depth > 16) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  const terms: string[] = [];
  const ops: ("*" | "/")[] = [];
  let parenDepth = 0;
  let start = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      if (parenDepth === 0) return null;
      parenDepth -= 1;
    } else if (parenDepth === 0 && (ch === "*" || ch === "/")) {
      terms.push(trimmed.slice(start, i));
      ops.push(ch);
      start = i + 1;
    }
  }
  if (parenDepth !== 0) return null;
  terms.push(trimmed.slice(start));

  const firstTerm = terms[0];
  if (firstTerm === undefined) return null;
  let acc = parseCssMathValueType(firstTerm, depth + 1);
  if (acc === null) return null;

  for (let i = 0; i < ops.length; i += 1) {
    const op = ops[i];
    const rhsTerm = terms[i + 1];
    if (op === undefined || rhsTerm === undefined) return null;
    const rhs = parseCssMathValueType(rhsTerm, depth + 1);
    if (rhs === null) return null;
    if (op === "*") {
      if (acc === "number") {
        acc = rhs;
      } else if (rhs !== "number") {
        return null;
      }
    } else if (rhs === "number") {
      continue;
    } else if (acc === rhs && (acc === "length" || acc === "percentage")) {
      acc = "number";
    } else {
      return null;
    }
  }
  return acc;
}

function parseCssMathSumType(raw: string, depth: number): CssMathType | null {
  if (depth > 16) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  const terms: string[] = [];
  let parenDepth = 0;
  let start = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      if (parenDepth === 0) return null;
      parenDepth -= 1;
    } else if (
      parenDepth === 0 &&
      (ch === "+" || ch === "-") &&
      i > 0 &&
      /\s/.test(trimmed[i - 1] ?? "") &&
      i + 1 < trimmed.length &&
      /\s/.test(trimmed[i + 1] ?? "")
    ) {
      terms.push(trimmed.slice(start, i));
      start = i + 1;
    }
  }
  if (parenDepth !== 0) return null;
  terms.push(trimmed.slice(start));

  const firstTerm = terms[0];
  if (firstTerm === undefined) return null;
  let acc = parseCssMathProductType(firstTerm, depth + 1);
  if (acc === null) return null;

  for (let i = 1; i < terms.length; i += 1) {
    const nextTerm = terms[i];
    if (nextTerm === undefined) return null;
    const rhs = parseCssMathProductType(nextTerm, depth + 1);
    if (rhs === null) return null;
    acc = combineCssMathAdditiveTypes(acc, rhs);
    if (acc === null) return null;
  }
  return acc;
}

function parseCssMathFunctionType(raw: string, depth = 0): CssMathType | null {
  if (depth > 16) return null;
  const trimmed = raw.trim();
  const fnMatch = /^(calc|min|max|clamp)\(/i.exec(trimmed);
  if (fnMatch === null) return null;
  const fnName = (fnMatch[1] ?? "").toLowerCase();
  const openIdx = fnMatch[0].length - 1;
  const closeAfter = skipBalancedCssArgs(trimmed, openIdx);
  if (closeAfter !== trimmed.length || trimmed[trimmed.length - 1] !== ")") {
    return null;
  }
  const inner = trimmed.slice(openIdx + 1, -1);
  const args = splitTopLevelCssList(inner, ",");
  if (fnName === "calc" && args.length !== 1) return null;
  if (fnName === "clamp" && args.length !== 3) return null;
  if ((fnName === "min" || fnName === "max") && args.length < 1) return null;

  let acc: CssMathType | null = null;
  for (const arg of args) {
    const argType = parseCssMathSumType(arg, depth + 1);
    if (argType === null) return null;
    if (acc === null) {
      acc = argType;
    } else {
      acc = combineCssMathAdditiveTypes(acc, argType);
      if (acc === null) return null;
    }
  }
  return acc;
}

function isValidCssLengthMathFunction(token: string): boolean {
  const mathType = parseCssMathFunctionType(token);
  return (
    mathType === "length" ||
    mathType === "percentage" ||
    mathType === "length-percentage"
  );
}

function isValidFontShorthandSizeToken(token: string): boolean {
  const lower = token.toLowerCase();
  if (FONT_SIZE_KEYWORDS.has(lower) || FONT_LENGTH_OR_PCT_RE.test(token)) {
    return true;
  }
  return isValidCssLengthMathFunction(token);
}

function isValidFontShorthandLineHeightToken(token: string): boolean {
  const lower = token.toLowerCase();
  if (lower === "normal" || FONT_LENGTH_OR_PCT_RE.test(token)) {
    return true;
  }
  const num = parseStrictCssNumber(token);
  if (num !== null && num >= 0) {
    return true;
  }
  return parseCssMathFunctionType(token) !== null;
}

const FONT_FAMILY_IDENT_RE =
  /^(?:--|-?[A-Za-z_\u00A0-\uFFFF])(?:[A-Za-z0-9_\u00A0-\uFFFF-]|\\.)*$/;

function isValidFontFamilyList(rawFamily: string): boolean {
  const parts = splitTopLevelCssList(rawFamily, ",");
  if (parts.length === 0) return false;
  for (const part of parts) {
    const item = part.trim();
    if (item.length === 0) return false;
    if (item.startsWith('"') || item.startsWith("'")) {
      const closeIdx = findClosedCssStringEnd(item, 0);
      if (closeIdx !== item.length - 1) return false;
      continue;
    }
    const identTokens = item.split(/\s+/);
    if (
      identTokens.length === 0 ||
      identTokens.some((tok) => {
        const tokLower = tok.toLowerCase();
        return (
          !FONT_FAMILY_IDENT_RE.test(tok) ||
          CSS_WIDE_KEYWORDS.has(tokLower) ||
          tokLower === "default"
        );
      })
    ) {
      return false;
    }
  }
  return true;
}

function expandFontShorthand(
  rawValue: string,
): readonly (readonly [string, string])[] | null {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) return null;
  const tokens = tokenizeFontShorthand(trimmed);
  if (tokens === null || tokens.length < 2) return null;

  let fontStyle: string | null = null;
  let fontVariant: string | null = null;
  let fontWeight: string | null = null;
  let fontStretch: string | null = null;
  let normalCount = 0;
  let idx = 0;

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === undefined) break;
    const lower = tok.text.toLowerCase();
    if (lower === "normal") {
      normalCount += 1;
      idx += 1;
      continue;
    }
    if (lower === "italic") {
      if (fontStyle !== null) return null;
      fontStyle = "italic";
      idx += 1;
      continue;
    }
    if (lower === "oblique") {
      if (fontStyle !== null) return null;
      const nextTok = tokens[idx + 1];
      if (nextTok !== undefined && FONT_OBLIQUE_ANGLE_RE.test(nextTok.text)) {
        fontStyle = `oblique ${nextTok.text}`;
        idx += 2;
      } else {
        fontStyle = "oblique";
        idx += 1;
      }
      continue;
    }
    if (lower === "small-caps") {
      if (fontVariant !== null) return null;
      fontVariant = "small-caps";
      idx += 1;
      continue;
    }
    if (lower === "bold" || lower === "bolder" || lower === "lighter") {
      if (fontWeight !== null) return null;
      fontWeight = lower;
      idx += 1;
      continue;
    }
    if (
      /^\+?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?$/i.test(tok.text)
    ) {
      const weightNum = parseStrictCssNumber(tok.text);
      if (weightNum !== null && weightNum >= 1 && weightNum <= 1000) {
        if (fontWeight !== null) return null;
        fontWeight = tok.text;
        idx += 1;
        continue;
      }
    }
    if (FONT_STRETCH_SHORTHAND_KEYWORDS.has(lower)) {
      if (fontStretch !== null) return null;
      fontStretch = lower;
      idx += 1;
      continue;
    }
    break;
  }

  const explicitPrefixCount =
    (fontStyle !== null ? 1 : 0) +
    (fontVariant !== null ? 1 : 0) +
    (fontWeight !== null ? 1 : 0) +
    (fontStretch !== null ? 1 : 0);
  if (explicitPrefixCount + normalCount > 4) {
    return null;
  }

  const sizeToken = tokens[idx];
  if (
    sizeToken === undefined ||
    !isValidFontShorthandSizeToken(sizeToken.text)
  ) {
    return null;
  }
  idx += 1;

  if (tokens[idx]?.text === "/") {
    idx += 1;
    const lhToken = tokens[idx];
    if (
      lhToken === undefined ||
      !isValidFontShorthandLineHeightToken(lhToken.text)
    ) {
      return null;
    }
    idx += 1;
  }

  const firstFamilyToken = tokens[idx];
  if (firstFamilyToken === undefined) {
    return null;
  }
  for (let restIdx = idx; restIdx < tokens.length; restIdx += 1) {
    if (tokens[restIdx]?.text === "/") {
      return null;
    }
  }
  const fontFamily = trimmed.slice(firstFamilyToken.start).trim();
  if (!isValidFontFamilyList(fontFamily)) {
    return null;
  }

  return [
    ["font-style", fontStyle ?? "normal"],
    ["font-variant", fontVariant ?? "normal"],
    ["font-weight", fontWeight ?? "normal"],
    ["font-stretch", fontStretch ?? "normal"],
    ["font-size", sizeToken.text],
    ["font-family", fontFamily],
  ];
}

function hasValidCssDeclarationValue(rawVal: string): boolean {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let i = 0;
  while (i < rawVal.length) {
    const ch = rawVal[i];
    if (ch === '"' || ch === "'") {
      const closeIdx = findClosedCssStringEnd(rawVal, i);
      if (closeIdx === -1) return false;
      i = closeIdx + 1;
      continue;
    }
    if (ch === "\\" && i + 1 < rawVal.length) {
      i += 2;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      if (parenDepth === 0) return false;
      parenDepth -= 1;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      if (bracketDepth === 0) return false;
      bracketDepth -= 1;
    } else if (ch === "{") {
      if (parenDepth === 0 && bracketDepth === 0) return false;
      braceDepth += 1;
    } else if (ch === "}") {
      if (braceDepth === 0) return false;
      braceDepth -= 1;
    } else if (
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      ch === ";"
    ) {
      return false;
    }
    i += 1;
  }
  return parenDepth === 0 && bracketDepth === 0 && braceDepth === 0;
}

function isValidCssPropertyValue(
  prop: string,
  rawVal: string,
  allowSvgUnitlessLengths = false,
): boolean {
  if (rawVal.length === 0 || !hasValidCssDeclarationValue(rawVal)) {
    return false;
  }
  if (
    /\blight-dark\(/i.test(rawVal) ||
    /\b(?:var|rgb|rgba|hsl|hsla|oklch|oklab|lab|lch|color|color-mix|light-dark|url|calc|min|max|clamp)\s+\(/i.test(
      rawVal,
    )
  ) {
    return false;
  }
  if (/var\(/i.test(rawVal)) {
    return hasValidCssVarSyntax(rawVal);
  }
  const lowerVal = rawVal.toLowerCase();
  if (CSS_WIDE_KEYWORDS.has(lowerVal)) {
    return true;
  }
  if (prop === "fill" || prop === "stroke") {
    return isSupportedSvgPaintValue(rawVal);
  }
  if (SUPPORTS_COLOR_ONLY_PROPERTIES.has(prop)) {
    return isSupportedCssColorValue(rawVal);
  }
  if (SUPPORTS_OPACITY_PROPERTIES.has(prop)) {
    if (
      /^[+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?%?$/i.test(rawVal)
    ) {
      return true;
    }
    const mathType = parseCssMathFunctionType(rawVal);
    return mathType === "number" || mathType === "percentage";
  }
  if (prop === "stroke-width") {
    return (
      FONT_LENGTH_OR_PCT_RE.test(rawVal) ||
      (UNSIGNED_CSS_NUMBER_RE.test(rawVal) &&
        parseStrictCssNumber(rawVal) !== null) ||
      parseCssMathFunctionType(rawVal) !== null
    );
  }
  if (prop === "stroke-dashoffset") {
    return (
      SIGNED_CSS_LENGTH_OR_PCT_RE.test(rawVal) ||
      (SIGNED_CSS_NUMBER_RE.test(rawVal) &&
        parseStrictCssNumber(rawVal) !== null) ||
      parseCssMathFunctionType(rawVal) !== null
    );
  }
  if (prop === "stroke-miterlimit") {
    const num = parseStrictCssNumber(rawVal);
    if (num !== null && num >= 1) {
      return true;
    }
    return parseCssMathFunctionType(rawVal) === "number";
  }
  if (prop === "stroke-dasharray") {
    return isValidSvgStrokeDasharray(rawVal);
  }
  if (prop === "font-size") {
    return (
      isValidFontShorthandSizeToken(rawVal) ||
      (allowSvgUnitlessLengths &&
        UNSIGNED_CSS_NUMBER_RE.test(rawVal) &&
        parseStrictCssNumber(rawVal) !== null)
    );
  }
  if (prop === "line-height") {
    return isValidFontShorthandLineHeightToken(rawVal);
  }
  if (prop === "font-family") {
    return isValidFontFamilyList(rawVal);
  }
  if (prop === "font-weight") {
    if (
      lowerVal === "normal" ||
      lowerVal === "bold" ||
      lowerVal === "bolder" ||
      lowerVal === "lighter"
    ) {
      return true;
    }
    const weightNum = parseStrictCssNumber(rawVal);
    if (weightNum !== null && weightNum >= 1 && weightNum <= 1000) {
      return true;
    }
    return parseCssMathFunctionType(rawVal) === "number";
  }
  if (prop === "font-style") {
    if (
      lowerVal === "normal" ||
      lowerVal === "italic" ||
      lowerVal === "oblique"
    ) {
      return true;
    }
    const obliqueMatch = /^oblique\s+(\S+)$/i.exec(rawVal);
    return (
      obliqueMatch !== null && FONT_OBLIQUE_ANGLE_RE.test(obliqueMatch[1] ?? "")
    );
  }
  if (prop === "font-stretch") {
    if (
      lowerVal === "normal" ||
      FONT_STRETCH_SHORTHAND_KEYWORDS.has(lowerVal)
    ) {
      return true;
    }
    if (rawVal.endsWith("%")) {
      const pct = parseStrictCssNumber(rawVal.slice(0, -1));
      return pct !== null && pct > 0;
    }
    return false;
  }
  if (prop === "font-variant") {
    const parts = lowerVal.split(/\s+/);
    return (
      parts.length > 0 &&
      parts.every((part) => SVG_FONT_VARIANT_KEYWORDS.has(part))
    );
  }
  if (prop === "letter-spacing" || prop === "word-spacing") {
    return (
      lowerVal === "normal" ||
      SIGNED_CSS_LENGTH_OR_PCT_RE.test(rawVal) ||
      isValidCssLengthMathFunction(rawVal) ||
      (allowSvgUnitlessLengths &&
        SIGNED_CSS_NUMBER_RE.test(rawVal) &&
        parseStrictCssNumber(rawVal) !== null)
    );
  }
  if (prop === "baseline-shift") {
    return (
      lowerVal === "baseline" ||
      lowerVal === "sub" ||
      lowerVal === "super" ||
      SIGNED_CSS_LENGTH_OR_PCT_RE.test(rawVal) ||
      (SIGNED_CSS_NUMBER_RE.test(rawVal) &&
        parseStrictCssNumber(rawVal) !== null) ||
      parseCssMathFunctionType(rawVal) !== null
    );
  }
  if (prop === "font") {
    return (
      FONT_SYSTEM_KEYWORDS.has(lowerVal) || expandFontShorthand(rawVal) !== null
    );
  }
  if (SVG_MARKER_PROPERTIES.has(prop)) {
    return lowerVal === "none" || isSafeFragmentUrlCall(rawVal);
  }
  if (prop === "mask") {
    return lowerVal === "none" || isSafeFragmentUrlCall(rawVal);
  }
  if (prop === "clip-path") {
    return isValidSvgClipPathValue(rawVal);
  }
  if (prop === "filter") {
    return isValidSvgFilterValue(rawVal);
  }
  if (prop === "transform") {
    return isValidSvgTransformValue(rawVal);
  }
  if (prop === "transform-origin") {
    return isValidSvgTransformOrigin(rawVal);
  }
  if (prop === "paint-order") {
    return isValidSvgPaintOrder(rawVal);
  }
  if (prop === "text-decoration") {
    return isValidSvgTextDecoration(rawVal);
  }
  const enumSet = SUPPORTS_ENUM_VALUES.get(prop);
  if (enumSet !== undefined) {
    return enumSet.has(lowerVal);
  }
  if (/^(?:calc|min|max|clamp)\(/i.test(rawVal)) {
    return parseCssMathFunctionType(rawVal) !== null;
  }
  if (/^(?:color-mix|oklch)\(/i.test(rawVal)) {
    return parseColorToRgba(rawVal, DEFAULT_CURRENT_COLOR_RGBA) !== null;
  }
  return true;
}

function decodeCssEscapeAt(
  input: string,
  backslashIdx: number,
): { readonly char: string; readonly nextIdx: number } | null {
  if (backslashIdx + 1 >= input.length) {
    return { char: "\uFFFD", nextIdx: input.length };
  }
  const next = input[backslashIdx + 1] ?? "";
  if (next === "\n" || next === "\r" || next === "\f") {
    return null;
  }
  const hexMatch = /^[0-9a-fA-F]{1,6}/.exec(input.slice(backslashIdx + 1));
  if (hexMatch !== null) {
    const hex = hexMatch[0];
    let nextIdx = backslashIdx + 1 + hex.length;
    if (input[nextIdx] === "\r" && input[nextIdx + 1] === "\n") {
      nextIdx += 2;
    } else if (
      input[nextIdx] === " " ||
      input[nextIdx] === "\t" ||
      input[nextIdx] === "\n" ||
      input[nextIdx] === "\r" ||
      input[nextIdx] === "\f"
    ) {
      nextIdx += 1;
    }
    const code = Number.parseInt(hex, 16);
    const char =
      !Number.isFinite(code) ||
      code <= 0 ||
      code > 0x10ffff ||
      (code >= 0xd800 && code <= 0xdfff)
        ? "\uFFFD"
        : String.fromCodePoint(code);
    return { char, nextIdx };
  }
  return { char: next, nextIdx: backslashIdx + 2 };
}

function unescapeCssIdentifier(raw: string): string | null {
  if (!raw.includes("\\")) return raw;
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "\\") {
      const decoded = decodeCssEscapeAt(raw, i);
      if (decoded === null) return null;
      out += decoded.char;
      i = decoded.nextIdx;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function unescapeCssIdentCharsOutsideStrings(raw: string): string {
  if (!raw.includes("\\")) return raw;
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '"' || ch === "'") {
      const closeIdx = findClosedCssStringEnd(raw, i);
      if (closeIdx !== -1) {
        out += raw.slice(i, closeIdx + 1);
        i = closeIdx + 1;
        continue;
      }
    }
    if (ch === "\\") {
      const decoded = decodeCssEscapeAt(raw, i);
      if (decoded !== null && /^[A-Za-z0-9_-]$/.test(decoded.char)) {
        out += decoded.char;
        i = decoded.nextIdx;
        continue;
      }
      if (decoded !== null) {
        out += raw.slice(i, decoded.nextIdx);
        i = decoded.nextIdx;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

const CSS_BANG_IDENT_SUFFIX_RE =
  /\s*!\s*((?:[A-Za-z_-]|\\(?:[0-9a-fA-F]{1,6}[ \t\r\n\f]?|[^\r\n\f]))+)\s*$/;

function stripCssImportantFlag(
  rawVal: string,
): { readonly value: string; readonly important: boolean } | null {
  const match = CSS_BANG_IDENT_SUFFIX_RE.exec(rawVal);
  if (match === null) {
    return { value: rawVal, important: false };
  }
  const flagIdent = unescapeCssIdentifier(match[1] ?? "");
  if (flagIdent === null || flagIdent.toLowerCase() !== "important") {
    return { value: rawVal, important: false };
  }
  const stripped = rawVal.slice(0, match.index).trim();
  const second = CSS_BANG_IDENT_SUFFIX_RE.exec(stripped);
  if (second !== null) {
    const secondIdent = unescapeCssIdentifier(second[1] ?? "");
    if (secondIdent !== null && secondIdent.toLowerCase() === "important") {
      return null;
    }
  }
  return { value: stripped, important: true };
}

function evaluateSupportsLeaf(expr: string): boolean {
  const colonIdx = findTopLevelColonIndex(expr);
  if (colonIdx <= 0) return false;
  const unescapedProp = unescapeCssIdentifier(expr.slice(0, colonIdx).trim());
  if (unescapedProp === null || unescapedProp.length === 0) return false;
  const afterColon = expr.slice(colonIdx + 1).trim();
  const parsedImportant = stripCssImportantFlag(afterColon);
  if (parsedImportant === null) return false;
  const rawVal = parsedImportant.value;
  if (!hasValidCssDeclarationValue(rawVal)) {
    return false;
  }
  if (unescapedProp.startsWith("--")) {
    return CUSTOM_PROPERTY_NAME_RE.test(unescapedProp);
  }
  if (rawVal.length === 0) return false;
  const prop = unescapedProp.toLowerCase();
  if (
    !SVG_CASCADE_PROPERTIES.has(prop) &&
    !KNOWN_SUPPORTS_PROPERTIES.has(prop)
  ) {
    return false;
  }
  const normalizedVal =
    prop === "font-family"
      ? rawVal
      : unescapeCssIdentCharsOutsideStrings(rawVal);
  return isValidCssPropertyValue(prop, normalizedVal);
}

function evaluateSupportsFunc(name: string, inner: string): boolean {
  if (name === "selector") {
    const trimmed = inner.trim();
    return trimmed.length > 0 && isSupportedStaticSelector(trimmed);
  }
  return false;
}

function shouldIncludeSupportsCondition(prelude: string): boolean {
  const trimmed = prelude.trim();
  if (trimmed.length === 0) return false;
  return (
    evaluateCssCondition(
      trimmed,
      (leaf) => (evaluateSupportsLeaf(leaf) ? "true" : "false"),
      (name, inner) => (evaluateSupportsFunc(name, inner) ? "true" : "false"),
      "false",
      true,
    ) === "true"
  );
}

function shouldIncludeMediaQuery(prelude: string): boolean {
  if (prelude.trim().length === 0) return true;
  const queries = splitTopLevelCssList(prelude, ",");
  for (const query of queries) {
    if (evaluateSingleMediaQuery(query)) {
      return true;
    }
  }
  return false;
}

function isSupportedStaticSelector(selector: string): boolean {
  if (selector.length === 0 || selector.length > MAX_SELECTOR_LEN) {
    return false;
  }
  let i = 0;
  while (i < selector.length) {
    const ch = selector[i] ?? "";
    if (ch === '"' || ch === "'") {
      const closeIdx = findClosedCssStringEnd(selector, i);
      if (closeIdx === -1) return false;
      i = closeIdx + 1;
      continue;
    }
    if (ch === "[") {
      const closeIdx = findClosingAttributeBracket(selector, i);
      if (closeIdx === -1) return false;
      i = closeIdx + 1;
      continue;
    }
    if (ch === "\\") {
      const decoded = decodeCssEscapeAt(selector, i);
      i = decoded !== null ? decoded.nextIdx : i + 1;
      continue;
    }
    if (ch === ":") {
      if (selector[i + 1] === ":") {
        return false;
      }
      i += 1;
      let pseudoName = "";
      while (i < selector.length) {
        const c = selector[i] ?? "";
        if (c === "\\") {
          const decoded = decodeCssEscapeAt(selector, i);
          if (decoded === null) break;
          pseudoName += decoded.char;
          i = decoded.nextIdx;
          continue;
        }
        if (!/[A-Za-z0-9_-]/.test(c)) break;
        pseudoName += c;
        i += 1;
      }
      if (UNSUPPORTED_PSEUDO_CLASSES.has(pseudoName.toLowerCase())) {
        return false;
      }
      continue;
    }
    i += 1;
  }
  return true;
}

function maxSpecificity(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): readonly [number, number, number] {
  for (let i = 0; i < 3; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av > bv ? a : b;
  }
  return a;
}

function computeSelectorSpecificity(
  selector: string,
): readonly [number, number, number] {
  let ids = 0;
  let classes = 0;
  let tags = 0;
  let i = 0;
  while (i < selector.length) {
    const ch = selector[i] ?? "";
    if (
      ch === " " ||
      ch === "\t" ||
      ch === "\n" ||
      ch === "\r" ||
      ch === ">" ||
      ch === "+" ||
      ch === "~" ||
      ch === "*"
    ) {
      i += 1;
      continue;
    }
    if (ch === "[") {
      classes += 1;
      let quote: string | null = null;
      i += 1;
      while (i < selector.length) {
        const c = selector[i];
        if (quote !== null) {
          if (c === "\\" && i + 1 < selector.length) {
            i += 2;
            continue;
          }
          if (c === quote) quote = null;
        } else if (c === '"' || c === "'") {
          quote = c;
        } else if (c === "]") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "#") {
      ids += 1;
      i += 1;
      while (i < selector.length) {
        const c = selector[i] ?? "";
        if (c === "\\") {
          const decoded = decodeCssEscapeAt(selector, i);
          i = decoded !== null ? decoded.nextIdx : i + 1;
          continue;
        }
        if (!/[A-Za-z0-9_\u00A0-\uFFFF-]/.test(c)) break;
        i += 1;
      }
      continue;
    }
    if (ch === ".") {
      classes += 1;
      i += 1;
      while (i < selector.length) {
        const c = selector[i] ?? "";
        if (c === "\\") {
          const decoded = decodeCssEscapeAt(selector, i);
          i = decoded !== null ? decoded.nextIdx : i + 1;
          continue;
        }
        if (!/[A-Za-z0-9_\u00A0-\uFFFF-]/.test(c)) break;
        i += 1;
      }
      continue;
    }
    if (ch === ":") {
      const isDouble = selector[i + 1] === ":";
      i += isDouble ? 2 : 1;
      const nameStart = i;
      while (i < selector.length && /[A-Za-z0-9_-]/.test(selector[i] ?? "")) {
        i += 1;
      }
      const pseudoName = selector.slice(nameStart, i).toLowerCase();
      if (selector[i] === "(") {
        const closeAfter = skipBalancedCssArgs(selector, i);
        const inner = selector.slice(i + 1, closeAfter - 1).trim();
        i = closeAfter;
        if (pseudoName === "where") {
          continue;
        }
        if (
          pseudoName === "is" ||
          pseudoName === "not" ||
          pseudoName === "has"
        ) {
          let best: readonly [number, number, number] = [0, 0, 0];
          for (const item of splitTopLevelCssList(inner, ",")) {
            best = maxSpecificity(
              best,
              computeSelectorSpecificity(item.trim()),
            );
          }
          ids += best[0];
          classes += best[1];
          tags += best[2];
          continue;
        }
        classes += 1;
        continue;
      }
      if (isDouble) {
        tags += 1;
      } else {
        classes += 1;
      }
      continue;
    }
    if (ch === "\\" || /[A-Za-z_-]/.test(ch)) {
      tags += 1;
      while (i < selector.length) {
        const c = selector[i] ?? "";
        if (c === "\\") {
          const decoded = decodeCssEscapeAt(selector, i);
          i = decoded !== null ? decoded.nextIdx : i + 1;
          continue;
        }
        if (!/[A-Za-z0-9_|\u00A0-\uFFFF-]/.test(c)) break;
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return [ids, classes, tags];
}

function stripTrailingInjectedDeclarations(value: string): string {
  const parts = splitTopLevelCssList(value, ";");
  return (parts[0] ?? "").trim();
}

function splitCssDeclarationSegments(rawBlock: string): string[] {
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let quote: string | null = null;
  const segments: string[] = [];

  for (let i = 0; i < rawBlock.length; i += 1) {
    const ch = rawBlock[i];
    if (quote !== null) {
      if (ch === "\\" && i + 1 < rawBlock.length) {
        i += 1;
        continue;
      }
      if (ch === quote || ch === "\n" || ch === "\r" || ch === "\f") {
        quote = null;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < rawBlock.length) {
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (ch === "{") {
      if (braceDepth === 0) {
        start = i + 1;
      }
      braceDepth += 1;
    } else if (ch === "}") {
      if (braceDepth > 0) {
        braceDepth -= 1;
        if (braceDepth === 0) {
          start = i + 1;
        }
      }
    } else if (
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      ch === ";"
    ) {
      segments.push(rawBlock.slice(start, i));
      start = i + 1;
    }
  }
  if (braceDepth === 0 && start < rawBlock.length) {
    segments.push(rawBlock.slice(start));
  }
  return segments;
}

export interface InlineCssStyleDeclaration {
  readonly name: string;
  readonly value: string;
  readonly important: boolean;
}

export function splitInlineCssDeclarations(
  rawStyle: string,
): readonly InlineCssStyleDeclaration[] {
  const cleaned = stripCssCommentsPreservingStrings(rawStyle);
  const segments = splitCssDeclarationSegments(cleaned);
  const out: InlineCssStyleDeclaration[] = [];
  for (const entry of segments) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    const colonIdx = findTopLevelColonIndex(trimmed);
    if (colonIdx <= 0) continue;
    const unescapedName = unescapeCssIdentifier(
      trimmed.slice(0, colonIdx).trim(),
    );
    if (unescapedName === null || unescapedName.length === 0) continue;
    const name = unescapedName.toLowerCase();
    const parsedImportant = stripCssImportantFlag(
      trimmed.slice(colonIdx + 1).trim(),
    );
    if (parsedImportant === null) continue;
    const value = unescapeCssIdentCharsOutsideStrings(parsedImportant.value);
    if (value.length === 0) continue;
    out.push({ name, value, important: parsedImportant.important });
  }
  return out;
}

function parseCssDeclarations(
  rawBlock: string,
  preserveOtherInlineProps = false,
  allowedProperties?: ReadonlySet<string>,
): readonly CssDeclaration[] {
  const decls: CssDeclaration[] = [];
  const segments = splitCssDeclarationSegments(rawBlock);

  for (const entry of segments) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    const colonIdx = findTopLevelColonIndex(trimmed);
    if (colonIdx <= 0) continue;
    const rawName = unescapeCssIdentifier(trimmed.slice(0, colonIdx).trim());
    if (rawName === null || rawName.length === 0) continue;
    const parsedImportant = stripCssImportantFlag(
      trimmed.slice(colonIdx + 1).trim(),
    );
    if (parsedImportant === null) continue;
    const important = parsedImportant.important;
    if (rawName.startsWith("--")) {
      if (CUSTOM_PROPERTY_NAME_RE.test(rawName)) {
        decls.push({
          name: rawName,
          value: parsedImportant.value,
          important,
          isCustom: true,
        });
      }
      continue;
    }
    if (allowedProperties !== undefined) {
      const lowerAllowedName = rawName.toLowerCase();
      if (!allowedProperties.has(lowerAllowedName)) continue;
      const normalizedAllowedVal = unescapeCssIdentCharsOutsideStrings(
        parsedImportant.value,
      );
      if (normalizedAllowedVal.length === 0) continue;
      if (allowedProperties === OVERLAY_LAYOUT_CASCADE_PROPERTIES) {
        if (lowerAllowedName === "all") {
          if (/var\(/i.test(normalizedAllowedVal)) {
            if (hasValidCssVarSyntax(normalizedAllowedVal)) {
              decls.push({
                name: "all",
                value: normalizedAllowedVal,
                important,
                isCustom: false,
              });
            }
            continue;
          }
          const lowerAllVal = normalizedAllowedVal.toLowerCase();
          if (CSS_WIDE_KEYWORDS.has(lowerAllVal)) {
            for (const resetProp of OVERLAY_ALL_RESET_PROPS) {
              decls.push({
                name: resetProp,
                value: lowerAllVal,
                important,
                isCustom: false,
              });
            }
          }
          continue;
        }
        if (lowerAllowedName === "direction") {
          if (isValidOverlayDirectionDeclValue(normalizedAllowedVal)) {
            decls.push({
              name: "direction",
              value: normalizedAllowedVal,
              important,
              isCustom: false,
            });
          }
          continue;
        }
        if (lowerAllowedName === "writing-mode") {
          if (isValidOverlayWritingModeDeclValue(normalizedAllowedVal)) {
            decls.push({
              name: "writing-mode",
              value: normalizedAllowedVal,
              important,
              isCustom: false,
            });
          }
          continue;
        }
        if (lowerAllowedName === "display") {
          if (isValidOverlayDisplayDeclValue(normalizedAllowedVal)) {
            decls.push({
              name: "display",
              value: normalizedAllowedVal,
              important,
              isCustom: false,
            });
          }
          continue;
        }
        if (
          lowerAllowedName === "inset" ||
          lowerAllowedName === "inset-block" ||
          lowerAllowedName === "inset-inline"
        ) {
          if (/var\(/i.test(normalizedAllowedVal)) {
            if (hasValidCssVarSyntax(normalizedAllowedVal)) {
              decls.push({
                name: lowerAllowedName,
                value: normalizedAllowedVal,
                important,
                isCustom: false,
              });
            }
            continue;
          }
          const expandedInset = expandOverlayInsetShorthand(
            lowerAllowedName,
            normalizedAllowedVal,
          );
          if (expandedInset !== null) {
            for (const [propName, propValue] of expandedInset) {
              decls.push({
                name: propName,
                value: propValue,
                important,
                isCustom: false,
              });
            }
          }
          continue;
        }
        if (
          OVERLAY_PHYSICAL_OFFSETS.has(lowerAllowedName) ||
          OVERLAY_LOGICAL_OFFSET_PROPS.has(lowerAllowedName)
        ) {
          if (isValidOverlayOffsetDeclValue(normalizedAllowedVal)) {
            decls.push({
              name: lowerAllowedName,
              value: normalizedAllowedVal,
              important,
              isCustom: false,
            });
          }
          continue;
        }
        if (lowerAllowedName === "transform") {
          if (isValidOverlayTransformDeclValue(normalizedAllowedVal)) {
            decls.push({
              name: "transform",
              value: normalizedAllowedVal,
              important,
              isCustom: false,
            });
          }
          continue;
        }
      }
      if (!isValidCssPropertyValue(lowerAllowedName, normalizedAllowedVal)) {
        continue;
      }
      decls.push({
        name: lowerAllowedName,
        value: normalizedAllowedVal,
        important,
        isCustom: false,
      });
      continue;
    }
    const lowerName = rawName.toLowerCase();
    const rawValue =
      lowerName === "font-family"
        ? parsedImportant.value
        : unescapeCssIdentCharsOutsideStrings(parsedImportant.value);
    if (rawValue.length === 0 || !hasValidCssDeclarationValue(rawValue)) {
      continue;
    }
    if (lowerName === "font") {
      if (/var\(/i.test(rawValue)) {
        if (hasValidCssVarSyntax(rawValue)) {
          decls.push({
            name: "font",
            value: rawValue,
            important,
            isCustom: false,
          });
        }
        continue;
      }
      const lowerVal = rawValue.toLowerCase();
      if (CSS_WIDE_KEYWORDS.has(lowerVal)) {
        for (const propName of FONT_SHORTHAND_LONGHANDS) {
          decls.push({
            name: propName,
            value: lowerVal,
            important,
            isCustom: false,
          });
        }
        continue;
      }
      const expandedFont = expandFontShorthand(rawValue);
      if (expandedFont !== null) {
        for (const [propName, propValue] of expandedFont) {
          decls.push({
            name: propName,
            value: propValue,
            important,
            isCustom: false,
          });
        }
      }
      continue;
    }
    if (lowerName === "marker") {
      if (!isValidCssPropertyValue("marker", rawValue)) {
        continue;
      }
      for (const propName of MARKER_SHORTHAND_LONGHANDS) {
        decls.push({
          name: propName,
          value: rawValue,
          important,
          isCustom: false,
        });
      }
      continue;
    }
    if (SVG_CASCADE_PROPERTIES.has(lowerName)) {
      if (!isValidCssPropertyValue(lowerName, rawValue, true)) {
        continue;
      }
      decls.push({
        name: lowerName,
        value: rawValue,
        important,
        isCustom: false,
      });
      continue;
    }
    if (
      preserveOtherInlineProps &&
      /^[a-z][a-z0-9-]*$/i.test(lowerName) &&
      !SKIPPED_INLINE_SVG_PROPERTIES.test(lowerName) &&
      (!/var\(/i.test(rawValue) || hasValidCssVarSyntax(rawValue))
    ) {
      decls.push({
        name: lowerName,
        value: rawValue,
        important,
        isCustom: false,
      });
    }
  }
  return decls;
}

function replaceAmpersandOutsideStrings(
  selector: string,
  replacement: string,
): { readonly replaced: string; readonly found: boolean } {
  let out = "";
  let found = false;
  let i = 0;
  while (i < selector.length) {
    const ch = selector[i];
    if (ch === '"' || ch === "'") {
      const closeIdx = findClosedCssStringEnd(selector, i);
      if (closeIdx !== -1) {
        out += selector.slice(i, closeIdx + 1);
        i = closeIdx + 1;
        continue;
      }
    }
    if (ch === "\\" && i + 1 < selector.length) {
      out += selector.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "&") {
      out += replacement;
      found = true;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return { replaced: out, found };
}

function expandNestedSelector(
  parentSelectors: readonly string[],
  rawChildSelector: string,
): string[] {
  const child = rawChildSelector.trim();
  if (child.length === 0) return [];
  if (parentSelectors.length === 0) return [child];
  const parentRef = `:is(${parentSelectors.join(", ")})`;
  const substituted = replaceAmpersandOutsideStrings(child, parentRef);
  const combined = substituted.found
    ? substituted.replaced
    : `${parentRef} ${child}`;
  if (combined.length <= MAX_SELECTOR_LEN) {
    return [combined];
  }
  const expanded: string[] = [];
  for (const parent of parentSelectors) {
    const singleRef = `:is(${parent})`;
    const singleSub = replaceAmpersandOutsideStrings(child, singleRef);
    const singleCombined = singleSub.found
      ? singleSub.replaced
      : `${singleRef} ${child}`;
    if (singleCombined.length <= MAX_SELECTOR_LEN) {
      expanded.push(singleCombined);
    }
  }
  return expanded;
}

function findMatchingBrace(
  input: string,
  openBraceIdx: number,
): { readonly end: number; readonly closed: boolean } {
  let depth = 1;
  let i = openBraceIdx + 1;
  let quote: string | null = null;
  while (i < input.length && depth > 0) {
    const ch = input[i];
    if (quote !== null) {
      if (ch === "\\" && i + 1 < input.length) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
    }
    i += 1;
  }
  return { end: i, closed: depth === 0 };
}

function findNextRuleDelimiter(input: string, start: number): number {
  let quote: string | null = null;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = start; i < input.length; i += 1) {
    const ch = input[i];
    if (quote !== null) {
      if (ch === "\\" && i + 1 < input.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (parenDepth === 0 && bracketDepth === 0) {
      if (ch === "{" || ch === ";") {
        return i;
      }
    }
  }
  return -1;
}

function emitDeclarationRun(
  rawDeclList: readonly string[],
  selectors: readonly string[],
  state: CssParseState,
  layerPath: readonly number[] | null,
): void {
  if (rawDeclList.length === 0 || selectors.length === 0) return;
  const declarations = parseCssDeclarations(
    rawDeclList.join("; "),
    false,
    state.allowedProperties,
  );
  if (declarations.length === 0) return;
  const hasAncestorRelevantProp = declarations.some(
    (decl) =>
      decl.isCustom ||
      decl.name === "color" ||
      decl.name === "font-size" ||
      decl.name === "font",
  );
  for (const selector of selectors) {
    if (state.rules.length >= state.maxRules) break;
    state.rules.push({
      selector,
      specificity: computeSelectorSpecificity(selector),
      order: state.nextOrder,
      layerPath,
      declarations,
      hasAncestorRelevantProp,
    });
    state.nextOrder += 1;
  }
}

function parseCssBlock(
  css: string,
  state: CssParseState,
  layerPath: readonly number[] | null,
  layerPrefixNames: readonly string[],
  depth: number,
  parentSelectors: readonly string[] = [],
): void {
  if (depth > MAX_CSS_NESTING_DEPTH || state.rules.length >= state.maxRules) {
    return;
  }
  const pendingDecls: string[] = [];
  const flushPendingDecls = () => {
    if (pendingDecls.length === 0) return;
    emitDeclarationRun(pendingDecls, parentSelectors, state, layerPath);
    pendingDecls.length = 0;
  };
  let pos = 0;
  while (pos < css.length && state.rules.length < state.maxRules) {
    while (
      pos < css.length &&
      (/\s/.test(css[pos] ?? "") || css[pos] === "}" || css[pos] === ";")
    ) {
      pos += 1;
    }
    if (pos >= css.length) break;

    const delimIdx = findNextRuleDelimiter(css, pos);
    if (delimIdx === -1) {
      if (parentSelectors.length > 0) {
        const trailing = css.slice(pos).trim();
        if (trailing.length > 0) {
          pendingDecls.push(trailing);
        }
      }
      break;
    }
    const header = css.slice(pos, delimIdx).trim();
    const delimChar = css[delimIdx];

    if (delimChar === ";") {
      if (header.startsWith("@")) {
        const layerStmt = /^@layer\s+([\s\S]+)$/i.exec(header);
        if (layerStmt !== null) {
          const names = splitTopLevelCssList(layerStmt[1] ?? "", ",");
          for (const name of names) {
            if (name.trim().length > 0) {
              registerLayerPath(state, layerPrefixNames, name);
            }
          }
        }
      } else if (parentSelectors.length > 0 && header.length > 0) {
        pendingDecls.push(header);
      }
      pos = delimIdx + 1;
      continue;
    }

    flushPendingDecls();

    const braceMatch = findMatchingBrace(css, delimIdx);
    const body = css.slice(
      delimIdx + 1,
      braceMatch.closed
        ? Math.max(delimIdx + 1, braceMatch.end - 1)
        : braceMatch.end,
    );
    pos = braceMatch.end;

    if (header.length === 0) continue;

    if (header.startsWith("@")) {
      const atMatch = /^@([a-zA-Z_-][a-zA-Z0-9_-]*)\b([\s\S]*)$/.exec(header);
      if (atMatch === null) continue;
      const atName = (atMatch[1] ?? "").toLowerCase();
      const prelude = (atMatch[2] ?? "").trim();
      if (SKIPPED_AT_RULES.has(atName)) {
        continue;
      }
      if (atName === "media") {
        if (shouldIncludeMediaQuery(prelude)) {
          parseCssBlock(
            body,
            state,
            layerPath,
            layerPrefixNames,
            depth + 1,
            parentSelectors,
          );
        }
        continue;
      }
      if (atName === "layer") {
        const registered = registerLayerPath(state, layerPrefixNames, prelude);
        parseCssBlock(
          body,
          state,
          registered.pathRanks,
          registered.pathNames,
          depth + 1,
          parentSelectors,
        );
        continue;
      }
      if (atName === "supports") {
        if (shouldIncludeSupportsCondition(prelude)) {
          parseCssBlock(
            body,
            state,
            layerPath,
            layerPrefixNames,
            depth + 1,
            parentSelectors,
          );
        }
        continue;
      }
      continue;
    }

    const selectors: string[] = [];
    for (const rawSelector of splitTopLevelCssList(header, ",")) {
      if (selectors.length >= 64) break;
      for (const expanded of expandNestedSelector(
        parentSelectors,
        rawSelector,
      )) {
        if (selectors.length >= 64) break;
        if (isSupportedStaticSelector(expanded)) {
          selectors.push(expanded);
        }
      }
    }
    if (selectors.length === 0) continue;

    parseCssBlock(
      body,
      state,
      layerPath,
      layerPrefixNames,
      depth + 1,
      selectors,
    );
  }
  flushPendingDecls();
}

function parseStylesheetChunks(
  chunks: readonly string[],
  startOrder: number,
  parsedStyleElements: ReadonlySet<CssDomElement>,
  initialLayerTree?: LayerTreeNode,
  maxRules = MAX_CSS_RULES,
): ParsedSvgStylesheet {
  const layerTree =
    initialLayerTree !== undefined
      ? cloneLayerTree(initialLayerTree)
      : createLayerTreeRoot();
  const state: CssParseState = {
    rules: [],
    nextOrder: startOrder,
    layerTree,
    nextAnonLayerId: 0,
    maxRules,
  };
  for (const chunk of chunks) {
    if (state.rules.length >= state.maxRules) break;
    const stripped = stripCssCommentsPreservingStrings(
      chunk.slice(0, MAX_CSS_INPUT_CHARS),
    );
    parseCssBlock(stripped, state, null, [], 0);
  }
  return {
    rules: state.rules,
    ancestorRules: state.rules.filter((rule) => rule.hasAncestorRelevantProp),
    nextOrder: state.nextOrder,
    layerTree: state.layerTree,
    parsedStyleElements,
  };
}

export interface CssDomNode {
  readonly nodeType: number;
  readonly nodeValue?: string | null;
  readonly tagName?: string;
  readonly childNodes?: Iterable<CssDomNode>;
  getAttribute?(name: string): string | null;
  getAttributeNames?(): readonly string[];
}

export interface CssDomElement {
  readonly tagName: string;
  readonly parentElement: CssDomElement | null;
  readonly children: Iterable<CssDomElement>;
  readonly childNodes: Iterable<CssDomNode>;
  readonly outerHTML: string;
  textContent: string | null;
  getAttribute(name: string): string | null;
  getAttributeNames(): readonly string[];
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  hasAttribute(name: string): boolean;
  matches(selector: string): boolean;
  querySelector(selector: string): CssDomElement | null;
  querySelectorAll(selector: string): Iterable<CssDomElement>;
  cloneNode(deep?: boolean): unknown;
  remove(): void;
}

export interface CssDomDocument {
  querySelectorAll(selector: string): Iterable<CssDomElement>;
  getElementById(id: string): { readonly textContent: string | null } | null;
}

function isStyleElementApplicable(styleEl: CssDomElement): boolean {
  let anc = styleEl.parentElement;
  while (anc !== null) {
    const ancTag = anc.tagName.toLowerCase();
    if (
      ancTag === "template" ||
      ancTag === "noscript" ||
      ancTag === "foreignobject"
    ) {
      return false;
    }
    anc = anc.parentElement;
  }
  const typeAttr = (styleEl.getAttribute("type") ?? "").trim().toLowerCase();
  if (typeAttr.length > 0 && typeAttr !== "text/css") {
    return false;
  }
  const mediaAttr = (styleEl.getAttribute("media") ?? "").trim();
  if (mediaAttr.length > 0 && !shouldIncludeMediaQuery(mediaAttr)) {
    return false;
  }
  return true;
}

function findEnclosingSvgElement(el: CssDomElement): CssDomElement | null {
  let cursor = el.parentElement;
  while (cursor !== null) {
    if (cursor.tagName.toLowerCase() === "svg") {
      return cursor;
    }
    cursor = cursor.parentElement;
  }
  return null;
}

type OverlayOffsetProp = "top" | "right" | "bottom" | "left";
type LogicalOverlayOffsetProp =
  | "inset-block-start"
  | "inset-block-end"
  | "inset-inline-start"
  | "inset-inline-end";
type AnyOverlayOffsetProp = OverlayOffsetProp | LogicalOverlayOffsetProp;

export type OverlayWritingMode =
  | "horizontal-tb"
  | "vertical-rl"
  | "vertical-lr"
  | "sideways-rl"
  | "sideways-lr";

export interface LogicalInsetPhysicalSides {
  readonly blockStart: OverlayOffsetProp;
  readonly blockEnd: OverlayOffsetProp;
  readonly inlineStart: OverlayOffsetProp;
  readonly inlineEnd: OverlayOffsetProp;
}

export function mapLogicalInsetSides(
  writingMode: OverlayWritingMode,
  direction: "ltr" | "rtl",
): LogicalInsetPhysicalSides {
  switch (writingMode) {
    case "horizontal-tb":
      return direction === "rtl"
        ? {
            blockStart: "top",
            blockEnd: "bottom",
            inlineStart: "right",
            inlineEnd: "left",
          }
        : {
            blockStart: "top",
            blockEnd: "bottom",
            inlineStart: "left",
            inlineEnd: "right",
          };
    case "vertical-rl":
    case "sideways-rl":
      return direction === "rtl"
        ? {
            blockStart: "right",
            blockEnd: "left",
            inlineStart: "bottom",
            inlineEnd: "top",
          }
        : {
            blockStart: "right",
            blockEnd: "left",
            inlineStart: "top",
            inlineEnd: "bottom",
          };
    case "vertical-lr":
      return direction === "rtl"
        ? {
            blockStart: "left",
            blockEnd: "right",
            inlineStart: "bottom",
            inlineEnd: "top",
          }
        : {
            blockStart: "left",
            blockEnd: "right",
            inlineStart: "top",
            inlineEnd: "bottom",
          };
    case "sideways-lr":
      return direction === "rtl"
        ? {
            blockStart: "left",
            blockEnd: "right",
            inlineStart: "top",
            inlineEnd: "bottom",
          }
        : {
            blockStart: "left",
            blockEnd: "right",
            inlineStart: "bottom",
            inlineEnd: "top",
          };
    default: {
      const exhaustive: never = writingMode;
      return exhaustive;
    }
  }
}

const OVERLAY_OFFSET_PROPS: readonly OverlayOffsetProp[] = [
  "top",
  "right",
  "bottom",
  "left",
];

const OVERLAY_PHYSICAL_OFFSETS = new Set<string>(OVERLAY_OFFSET_PROPS);

const OVERLAY_LOGICAL_OFFSET_PROPS = new Set<string>([
  "inset-block-start",
  "inset-block-end",
  "inset-inline-start",
  "inset-inline-end",
]);

const OVERLAY_ALL_RESET_PROPS = [
  "position",
  "transform",
  "display",
  "writing-mode",
  "top",
  "right",
  "bottom",
  "left",
  "inset-block-start",
  "inset-block-end",
  "inset-inline-start",
  "inset-inline-end",
] as const;

const OVERLAY_LAYOUT_CASCADE_PROPERTIES = new Set([
  "all",
  "direction",
  "writing-mode",
  "display",
  "position",
  "transform",
  "top",
  "right",
  "bottom",
  "left",
  "inset",
  "inset-block",
  "inset-inline",
  "inset-block-start",
  "inset-block-end",
  "inset-inline-start",
  "inset-inline-end",
]);

function normalizeOverlayWritingMode(
  rawVal: string,
): OverlayWritingMode | null {
  switch (rawVal.trim().toLowerCase()) {
    case "horizontal-tb":
    case "lr":
    case "lr-tb":
    case "rl":
    case "rl-tb":
      return "horizontal-tb";
    case "vertical-rl":
    case "tb":
    case "tb-rl":
      return "vertical-rl";
    case "vertical-lr":
      return "vertical-lr";
    case "sideways-rl":
      return "sideways-rl";
    case "sideways-lr":
      return "sideways-lr";
    default:
      return null;
  }
}

function isValidOverlayWritingModeDeclValue(rawVal: string): boolean {
  if (!hasValidCssDeclarationValue(rawVal)) return false;
  if (/var\(/i.test(rawVal)) return hasValidCssVarSyntax(rawVal);
  const lower = rawVal.toLowerCase();
  return (
    normalizeOverlayWritingMode(lower) !== null || CSS_WIDE_KEYWORDS.has(lower)
  );
}

function isValidOverlayDirectionDeclValue(rawVal: string): boolean {
  if (!hasValidCssDeclarationValue(rawVal)) return false;
  if (/var\(/i.test(rawVal)) return hasValidCssVarSyntax(rawVal);
  const lower = rawVal.toLowerCase();
  return lower === "ltr" || lower === "rtl" || CSS_WIDE_KEYWORDS.has(lower);
}

const SINGLE_DISPLAY_KEYWORDS = new Set([
  "block",
  "inline",
  "inline-block",
  "flex",
  "inline-flex",
  "grid",
  "inline-grid",
  "flow-root",
  "table",
  "inline-table",
  "table-row",
  "table-row-group",
  "table-header-group",
  "table-footer-group",
  "table-column",
  "table-column-group",
  "table-cell",
  "table-caption",
  "list-item",
  "run-in",
  "contents",
  "none",
  "ruby",
  "ruby-base",
  "ruby-text",
  "ruby-base-container",
  "ruby-text-container",
  "math",
  "inline-math",
  "-webkit-box",
  "-webkit-inline-box",
  "-webkit-flex",
  "-webkit-inline-flex",
]);

const DISPLAY_OUTSIDE_KEYWORDS = new Set(["block", "inline", "run-in"]);
const DISPLAY_INSIDE_KEYWORDS = new Set([
  "flow",
  "flow-root",
  "table",
  "flex",
  "grid",
  "ruby",
  "math",
]);

function isValidCssDisplayValue(rawVal: string): boolean {
  const parts = rawVal.trim().toLowerCase().split(/\s+/);
  if (parts.length === 1) {
    return SINGLE_DISPLAY_KEYWORDS.has(parts[0] ?? "");
  }
  if (parts.length === 2 || parts.length === 3) {
    let outsideCount = 0;
    let insideCount = 0;
    let listItemCount = 0;
    for (const part of parts) {
      if (DISPLAY_OUTSIDE_KEYWORDS.has(part)) {
        outsideCount += 1;
      } else if (DISPLAY_INSIDE_KEYWORDS.has(part)) {
        insideCount += 1;
      } else if (part === "list-item") {
        listItemCount += 1;
      } else {
        return false;
      }
    }
    return outsideCount <= 1 && insideCount <= 1 && listItemCount <= 1;
  }
  return false;
}

function isValidOverlayDisplayDeclValue(rawVal: string): boolean {
  if (!hasValidCssDeclarationValue(rawVal)) return false;
  if (/var\(/i.test(rawVal)) return hasValidCssVarSyntax(rawVal);
  if (CSS_WIDE_KEYWORDS.has(rawVal.toLowerCase())) return true;
  return isValidCssDisplayValue(rawVal);
}

const HTML_INLINE_DEFAULT_TAGS = new Set([
  "span",
  "label",
  "a",
  "em",
  "strong",
  "b",
  "i",
  "u",
  "s",
  "small",
  "mark",
  "abbr",
  "cite",
  "q",
  "sub",
  "sup",
  "time",
  "bdi",
  "bdo",
  "data",
  "dfn",
  "kbd",
  "samp",
  "var",
  "code",
  "del",
  "ins",
]);

function defaultDisplayForElement(el: CssDomElement): string {
  return HTML_INLINE_DEFAULT_TAGS.has(el.tagName.toLowerCase())
    ? "inline"
    : "block";
}

const NON_BLOCK_CONTAINER_SINGLE_DISPLAYS = new Set([
  "inline",
  "contents",
  "none",
  "ruby",
  "ruby-base",
  "ruby-text",
  "ruby-base-container",
  "ruby-text-container",
  "table-row",
  "table-row-group",
  "table-header-group",
  "table-footer-group",
  "table-column",
  "table-column-group",
]);

function isNonBlockContainerDisplayValue(display: string): boolean {
  const parts = display.trim().toLowerCase().split(/\s+/);
  if (parts.length === 1) {
    return NON_BLOCK_CONTAINER_SINGLE_DISPLAYS.has(parts[0] ?? "");
  }
  return (
    parts.length === 2 && parts.includes("inline") && parts.includes("flow")
  );
}

function isFlexOrGridContainerDisplay(display: string): boolean {
  const parts = display.trim().toLowerCase().split(/\s+/);
  for (const part of parts) {
    if (
      part === "flex" ||
      part === "inline-flex" ||
      part === "grid" ||
      part === "inline-grid" ||
      part === "-webkit-flex" ||
      part === "-webkit-inline-flex" ||
      part === "-webkit-box" ||
      part === "-webkit-inline-box"
    ) {
      return true;
    }
  }
  return false;
}

function isNonTransformableDisplayValue(display: string): boolean {
  const parts = display.trim().toLowerCase().split(/\s+/);
  if (parts.length === 1) {
    const single = parts[0] ?? "";
    return (
      single === "inline" ||
      single === "contents" ||
      single === "table-column" ||
      single === "table-column-group"
    );
  }
  return (
    parts.length === 2 && parts.includes("inline") && parts.includes("flow")
  );
}

const CSS_ZERO_UNITLESS_RE = /^[+-]?(?:0+(?:\.0+)?|\.0+)(?:e[+-]?[0-9]+)?$/i;

const OVERLAY_OFFSET_LENGTH_OR_PCT_RE =
  /^[+-]?(?:(?:0+(?:\.0+)?|\.0+)(?:e[+-]?[0-9]+)?|(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?(?:px|rem|em|pt|pc|cm|mm|in|q|ex|ch|vw|vh|vmin|vmax|svw|svh|lvw|lvh|dvw|dvh|vi|vb|svmin|svmax|lvmin|lvmax|dvmin|dvmax|cqw|cqh|cqi|cqb|cqmin|cqmax|lh|rlh|cap|ic|%))$/i;

function isValidOverlayOffsetToken(token: string): boolean {
  return (
    token.toLowerCase() === "auto" ||
    OVERLAY_OFFSET_LENGTH_OR_PCT_RE.test(token) ||
    isValidCssLengthMathFunction(token)
  );
}

function isValidOverlayOffsetDeclValue(rawVal: string): boolean {
  if (!hasValidCssDeclarationValue(rawVal)) return false;
  if (/var\(/i.test(rawVal)) return hasValidCssVarSyntax(rawVal);
  if (CSS_WIDE_KEYWORDS.has(rawVal.toLowerCase())) return true;
  return isValidOverlayOffsetToken(rawVal);
}

function expandOverlayInsetShorthand(
  name: "inset" | "inset-block" | "inset-inline",
  rawVal: string,
): readonly (readonly [AnyOverlayOffsetProp, string])[] | null {
  const lowerVal = rawVal.toLowerCase();
  if (CSS_WIDE_KEYWORDS.has(lowerVal)) {
    if (name === "inset") {
      return [
        ["top", lowerVal],
        ["right", lowerVal],
        ["bottom", lowerVal],
        ["left", lowerVal],
      ];
    }
    if (name === "inset-block") {
      return [
        ["inset-block-start", lowerVal],
        ["inset-block-end", lowerVal],
      ];
    }
    return [
      ["inset-inline-start", lowerVal],
      ["inset-inline-end", lowerVal],
    ];
  }
  const tokens = splitTopLevelCssWhitespaceTokens(rawVal);
  if (tokens === null || tokens.length === 0) return null;
  if (!tokens.every((tok) => isValidOverlayOffsetToken(tok))) return null;
  if (name === "inset-block" || name === "inset-inline") {
    const firstProp: LogicalOverlayOffsetProp =
      name === "inset-block" ? "inset-block-start" : "inset-inline-start";
    const secondProp: LogicalOverlayOffsetProp =
      name === "inset-block" ? "inset-block-end" : "inset-inline-end";
    if (tokens.length === 1) {
      const v = tokens[0] ?? "";
      return [
        [firstProp, v],
        [secondProp, v],
      ];
    }
    if (tokens.length === 2) {
      return [
        [firstProp, tokens[0] ?? ""],
        [secondProp, tokens[1] ?? ""],
      ];
    }
    return null;
  }
  if (tokens.length === 1) {
    const v = tokens[0] ?? "";
    return [
      ["top", v],
      ["right", v],
      ["bottom", v],
      ["left", v],
    ];
  }
  if (tokens.length === 2) {
    const v0 = tokens[0] ?? "";
    const v1 = tokens[1] ?? "";
    return [
      ["top", v0],
      ["right", v1],
      ["bottom", v0],
      ["left", v1],
    ];
  }
  if (tokens.length === 3) {
    const v0 = tokens[0] ?? "";
    const v1 = tokens[1] ?? "";
    const v2 = tokens[2] ?? "";
    return [
      ["top", v0],
      ["right", v1],
      ["bottom", v2],
      ["left", v1],
    ];
  }
  if (tokens.length === 4) {
    return [
      ["top", tokens[0] ?? ""],
      ["right", tokens[1] ?? ""],
      ["bottom", tokens[2] ?? ""],
      ["left", tokens[3] ?? ""],
    ];
  }
  return null;
}

function isValidHtmlTransformLengthOrPct(token: string): boolean {
  return (
    OVERLAY_OFFSET_LENGTH_OR_PCT_RE.test(token) ||
    isValidCssLengthMathFunction(token)
  );
}

function isValidHtmlTransformLength(token: string): boolean {
  return (
    (OVERLAY_OFFSET_LENGTH_OR_PCT_RE.test(token) && !token.endsWith("%")) ||
    parseCssMathFunctionType(token) === "length"
  );
}

function isValidHtmlTransformAngle(token: string): boolean {
  return FONT_OBLIQUE_ANGLE_RE.test(token) || CSS_ZERO_UNITLESS_RE.test(token);
}

function splitHtmlTransformArgs(inner: string): string[] | null {
  if (inner.length === 0) return null;
  const parts = splitTopLevelCssList(inner, ",").map((part) => part.trim());
  if (parts.some((part) => part.length === 0)) return null;
  return parts;
}

function isValidHtmlTransformFunction(token: string): boolean {
  const parsed = parseCssFunctionToken(token);
  if (parsed === null) return false;
  const args = splitHtmlTransformArgs(parsed.inner);
  if (args === null) return false;
  switch (parsed.name) {
    case "translate":
      return (
        (args.length === 1 || args.length === 2) &&
        args.every((arg) => isValidHtmlTransformLengthOrPct(arg))
      );
    case "translatex":
    case "translatey":
      return (
        args.length === 1 && isValidHtmlTransformLengthOrPct(args[0] ?? "")
      );
    case "translatez":
      return args.length === 1 && isValidHtmlTransformLength(args[0] ?? "");
    case "translate3d":
      return (
        args.length === 3 &&
        isValidHtmlTransformLengthOrPct(args[0] ?? "") &&
        isValidHtmlTransformLengthOrPct(args[1] ?? "") &&
        isValidHtmlTransformLength(args[2] ?? "")
      );
    case "scale":
      return (
        (args.length === 1 || args.length === 2) &&
        args.every((arg) => isValidCssTransformNumberOrPct(arg))
      );
    case "scalex":
    case "scaley":
    case "scalez":
      return args.length === 1 && isValidCssTransformNumberOrPct(args[0] ?? "");
    case "scale3d":
      return (
        args.length === 3 &&
        args.every((arg) => isValidCssTransformNumberOrPct(arg))
      );
    case "rotate":
    case "rotatex":
    case "rotatey":
    case "rotatez":
      return args.length === 1 && isValidHtmlTransformAngle(args[0] ?? "");
    case "rotate3d":
      return (
        args.length === 4 &&
        isValidCssTransformNumber(args[0] ?? "") &&
        isValidCssTransformNumber(args[1] ?? "") &&
        isValidCssTransformNumber(args[2] ?? "") &&
        isValidHtmlTransformAngle(args[3] ?? "")
      );
    case "skew":
      return (
        (args.length === 1 || args.length === 2) &&
        args.every((arg) => isValidHtmlTransformAngle(arg))
      );
    case "skewx":
    case "skewy":
      return args.length === 1 && isValidHtmlTransformAngle(args[0] ?? "");
    case "matrix":
      return (
        args.length === 6 && args.every((arg) => isValidCssTransformNumber(arg))
      );
    case "matrix3d":
      return (
        args.length === 16 &&
        args.every((arg) => isValidCssTransformNumber(arg))
      );
    case "perspective": {
      const arg = args[0] ?? "";
      return (
        args.length === 1 &&
        (arg.toLowerCase() === "none" ||
          (isNonNegativeCssToken(arg) && isValidHtmlTransformLength(arg)))
      );
    }
    default:
      return false;
  }
}

function isValidHtmlTransformValue(rawVal: string): boolean {
  if (rawVal.toLowerCase() === "none") return true;
  const tokens = splitTopLevelCssWhitespaceTokens(rawVal);
  if (tokens === null || tokens.length === 0) return false;
  return tokens.every((tok) => isValidHtmlTransformFunction(tok));
}

function isValidOverlayTransformDeclValue(rawVal: string): boolean {
  if (!hasValidCssDeclarationValue(rawVal)) return false;
  if (/var\(/i.test(rawVal)) return hasValidCssVarSyntax(rawVal);
  if (CSS_WIDE_KEYWORDS.has(rawVal.toLowerCase())) return true;
  return isValidHtmlTransformValue(rawVal);
}

export interface ResolvedElementOverlayLayout {
  readonly position: string;
  readonly transform: string;
  readonly display: string;
  readonly transformable: boolean;
  readonly containingBlockDirection: "ltr" | "rtl";
  readonly containingBlockWritingMode: OverlayWritingMode;
  readonly top: string;
  readonly right: string;
  readonly bottom: string;
  readonly left: string;
}

function defaultOverlayLayoutForElement(
  el: CssDomElement,
): ResolvedElementOverlayLayout {
  const display = defaultDisplayForElement(el);
  return {
    position: "static",
    transform: "none",
    display,
    transformable: !isNonTransformableDisplayValue(display),
    containingBlockDirection: "ltr",
    containingBlockWritingMode: "horizontal-tb",
    top: "auto",
    right: "auto",
    bottom: "auto",
    left: "auto",
  };
}

function resolveOverlayElementVars(
  el: CssDomElement,
  sheet: ParsedSvgStylesheet,
  ownCustomProps: ReadonlyMap<string, string>,
): Map<string, string> {
  const ancestors: CssDomElement[] = [];
  let cursor = el.parentElement;
  while (cursor !== null) {
    ancestors.push(cursor);
    cursor = cursor.parentElement;
  }
  ancestors.reverse();
  let vars = new Map<string, string>();
  for (const anc of ancestors) {
    const ancCascaded = cascadeElementDeclarations(
      anc,
      sheet.ancestorRules,
      true,
      OVERLAY_LAYOUT_CASCADE_PROPERTIES,
    );
    vars = computeElementCustomProperties(vars, ancCascaded.customProps);
  }
  return computeElementCustomProperties(vars, ownCustomProps);
}

const STRONG_RTL_CHAR_RE = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/u;
const UNICODE_LETTER_RE = /\p{L}/u;

function resolveAutoDirFromText(text: string): "ltr" | "rtl" {
  for (const ch of text) {
    if (STRONG_RTL_CHAR_RE.test(ch)) return "rtl";
    if (UNICODE_LETTER_RE.test(ch)) return "ltr";
  }
  return "ltr";
}

function resolveElementCssDirection(
  el: CssDomElement | null,
  sheet: ParsedSvgStylesheet,
  depth = 0,
): "ltr" | "rtl" {
  if (el === null || depth > 64) return "ltr";
  const hasStyle = (el.getAttribute("style") ?? "").trim().length > 0;
  if (sheet.rules.length > 0 || hasStyle) {
    const cascaded = cascadeElementDeclarations(
      el,
      sheet.rules,
      false,
      OVERLAY_LAYOUT_CASCADE_PROPERTIES,
    );
    const rawDir = cascaded.svgProps.get("direction");
    if (rawDir !== undefined) {
      let resolvedDir: string | null = rawDir;
      const hadVar = /var\(/i.test(rawDir);
      if (hadVar) {
        const vars = resolveOverlayElementVars(el, sheet, cascaded.customProps);
        const expanded = resolveVarFunctions(rawDir, vars, 0, new Set());
        resolvedDir =
          expanded.unresolvedVarName === null
            ? unescapeCssIdentCharsOutsideStrings(expanded.value).trim()
            : null;
      }
      if (resolvedDir !== null) {
        const lower = resolvedDir.toLowerCase();
        if (lower === "rtl" || lower === "ltr") return lower;
        if (lower === "initial") return "ltr";
        if (lower === "inherit" || lower === "unset") {
          return resolveElementCssDirection(el.parentElement, sheet, depth + 1);
        }
        if (lower === "revert" || lower === "revert-layer") {
          const revertAttrDir = (el.getAttribute("dir") ?? "")
            .trim()
            .toLowerCase();
          if (revertAttrDir === "rtl" || revertAttrDir === "ltr") {
            return revertAttrDir;
          }
          if (revertAttrDir === "auto") {
            return resolveAutoDirFromText(el.textContent ?? "");
          }
          return resolveElementCssDirection(el.parentElement, sheet, depth + 1);
        }
      }
      if (hadVar) {
        return resolveElementCssDirection(el.parentElement, sheet, depth + 1);
      }
    }
  }
  const attrDir = (el.getAttribute("dir") ?? "").trim().toLowerCase();
  if (attrDir === "rtl" || attrDir === "ltr") return attrDir;
  if (attrDir === "auto") {
    return resolveAutoDirFromText(el.textContent ?? "");
  }
  return resolveElementCssDirection(el.parentElement, sheet, depth + 1);
}

function resolveElementWritingMode(
  el: CssDomElement | null,
  sheet: ParsedSvgStylesheet,
  depth = 0,
): OverlayWritingMode {
  if (el === null || depth > 64) return "horizontal-tb";
  const hasStyle = (el.getAttribute("style") ?? "").trim().length > 0;
  if (sheet.rules.length > 0 || hasStyle) {
    const cascaded = cascadeElementDeclarations(
      el,
      sheet.rules,
      false,
      OVERLAY_LAYOUT_CASCADE_PROPERTIES,
    );
    const wmEntry = cascaded.svgEntries.get("writing-mode");
    const allEntry = cascaded.svgEntries.get("all");
    const winningEntry =
      allEntry !== undefined &&
      (wmEntry === undefined ||
        compareCascadePriority(allEntry.priority, wmEntry.priority) > 0)
        ? { isAll: true, value: allEntry.value }
        : wmEntry !== undefined
          ? { isAll: false, value: wmEntry.value }
          : null;
    if (winningEntry !== null) {
      let resolved: string | null = winningEntry.value;
      const hadVar = /var\(/i.test(winningEntry.value);
      if (hadVar) {
        const vars = resolveOverlayElementVars(el, sheet, cascaded.customProps);
        const expanded = resolveVarFunctions(
          winningEntry.value,
          vars,
          0,
          new Set(),
        );
        resolved =
          expanded.unresolvedVarName === null
            ? unescapeCssIdentCharsOutsideStrings(expanded.value).trim()
            : null;
      }
      if (resolved !== null) {
        const lower = resolved.toLowerCase();
        if (lower === "initial") return "horizontal-tb";
        if (
          lower === "inherit" ||
          lower === "unset" ||
          lower === "revert" ||
          lower === "revert-layer"
        ) {
          return resolveElementWritingMode(el.parentElement, sheet, depth + 1);
        }
        if (!winningEntry.isAll) {
          const normalized = normalizeOverlayWritingMode(lower);
          if (normalized !== null) return normalized;
        }
      }
      if (hadVar || winningEntry.isAll) {
        return resolveElementWritingMode(el.parentElement, sheet, depth + 1);
      }
    }
  }
  return resolveElementWritingMode(el.parentElement, sheet, depth + 1);
}

function findContainingBoxElement(
  el: CssDomElement | null,
  sheet: ParsedSvgStylesheet,
  depth: number,
): CssDomElement | null {
  let cursor = el;
  let steps = 0;
  while (cursor !== null && steps < 32) {
    const layout = resolveElementOverlayLayout(cursor, sheet, depth + steps);
    if (layout.display !== "contents") {
      return cursor;
    }
    cursor = cursor.parentElement;
    steps += 1;
  }
  return cursor;
}

function findRelativeContainingBlockElement(
  el: CssDomElement | null,
  sheet: ParsedSvgStylesheet,
  depth: number,
): CssDomElement | null {
  let cursor = el;
  let steps = 0;
  while (cursor !== null && steps < 32) {
    const layout = resolveElementOverlayLayout(cursor, sheet, depth + steps);
    if (layout.display !== "contents" && layout.display !== "none") {
      if (
        layout.position === "absolute" ||
        layout.position === "fixed" ||
        !isNonBlockContainerDisplayValue(layout.display)
      ) {
        return cursor;
      }
      const parentBox = findContainingBoxElement(
        cursor.parentElement,
        sheet,
        depth + steps + 1,
      );
      if (
        parentBox !== null &&
        isFlexOrGridContainerDisplay(
          resolveElementOverlayLayout(parentBox, sheet, depth + steps + 1)
            .display,
        )
      ) {
        return cursor;
      }
    }
    cursor = cursor.parentElement;
    steps += 1;
  }
  return cursor;
}

export function parsePagePositionStylesheet(
  document: CssDomDocument,
): ParsedSvgStylesheet {
  const parsedStyleElements = new Set<CssDomElement>();
  const state: CssParseState = {
    rules: [],
    nextOrder: 0,
    layerTree: createLayerTreeRoot(),
    nextAnonLayerId: 0,
    maxRules: MAX_CSS_RULES,
    allowedProperties: OVERLAY_LAYOUT_CASCADE_PROPERTIES,
  };
  let pageRemainingChars = MAX_CSS_INPUT_CHARS;
  let pageRemainingRules = MAX_CSS_RULES;

  for (const styleEl of document.querySelectorAll("style")) {
    parsedStyleElements.add(styleEl);
    if (!isStyleElementApplicable(styleEl)) continue;
    if (findEnclosingSvgElement(styleEl) !== null) continue;
    const text = styleEl.textContent ?? "";
    if (text.length === 0) continue;
    if (pageRemainingChars <= 0 || pageRemainingRules <= 0) continue;
    const slice = text.slice(0, pageRemainingChars);
    pageRemainingChars -= slice.length;
    const rulesBefore = state.rules.length;
    state.maxRules = rulesBefore + pageRemainingRules;
    parseCssBlock(stripCssCommentsPreservingStrings(slice), state, null, [], 0);
    pageRemainingRules = Math.max(
      0,
      pageRemainingRules - (state.rules.length - rulesBefore),
    );
  }

  return {
    rules: state.rules,
    ancestorRules: state.rules.filter((rule) => rule.hasAncestorRelevantProp),
    nextOrder: state.nextOrder,
    layerTree: state.layerTree,
    parsedStyleElements,
  };
}

export function resolveElementOverlayLayout(
  el: CssDomElement,
  sheet: ParsedSvgStylesheet,
  depth = 0,
): ResolvedElementOverlayLayout {
  const defaultLayout = defaultOverlayLayoutForElement(el);
  if (depth > 32) return defaultLayout;
  if (
    sheet.rules.length === 0 &&
    (el.getAttribute("style") ?? "").trim().length === 0
  ) {
    return defaultLayout;
  }
  const cascaded = cascadeElementDeclarations(
    el,
    sheet.rules,
    false,
    OVERLAY_LAYOUT_CASCADE_PROPERTIES,
  );
  if (cascaded.svgEntries.size === 0) {
    return defaultLayout;
  }

  let cachedVars: Map<string, string> | null = null;
  const getVars = (): Map<string, string> => {
    if (cachedVars !== null) return cachedVars;
    cachedVars = resolveOverlayElementVars(el, sheet, cascaded.customProps);
    return cachedVars;
  };

  let cachedParent: ResolvedElementOverlayLayout | null = null;
  const getParent = (): ResolvedElementOverlayLayout => {
    if (cachedParent !== null) return cachedParent;
    cachedParent =
      el.parentElement !== null
        ? resolveElementOverlayLayout(el.parentElement, sheet, depth + 1)
        : defaultLayout;
    return cachedParent;
  };

  const expandRawVar = (rawVal: string): string | null => {
    if (!/var\(/i.test(rawVal)) return rawVal;
    const expanded = resolveVarFunctions(rawVal, getVars(), 0, new Set());
    if (expanded.unresolvedVarName !== null) return null;
    return unescapeCssIdentCharsOutsideStrings(expanded.value).trim();
  };

  const allEntry = cascaded.svgEntries.get("all");
  let cachedDynamicAllKeyword: string | null | undefined;
  const getDynamicAllKeyword = (): string => {
    if (cachedDynamicAllKeyword !== undefined) {
      return cachedDynamicAllKeyword ?? "unset";
    }
    if (allEntry === undefined) {
      cachedDynamicAllKeyword = null;
      return "unset";
    }
    const resolved = expandRawVar(allEntry.value);
    const lower = resolved !== null ? resolved.toLowerCase() : "";
    cachedDynamicAllKeyword = CSS_WIDE_KEYWORDS.has(lower) ? lower : "unset";
    return cachedDynamicAllKeyword;
  };

  const resolveSingleEntryValue = (propName: string): string | null => {
    const direct = cascaded.svgEntries.get(propName);
    if (
      allEntry !== undefined &&
      (direct === undefined ||
        compareCascadePriority(allEntry.priority, direct.priority) > 0)
    ) {
      return getDynamicAllKeyword();
    }
    if (direct === undefined) return null;
    return expandRawVar(direct.value);
  };

  let position = "static";
  const resolvedPos = resolveSingleEntryValue("position");
  if (resolvedPos !== null) {
    const lower = resolvedPos.toLowerCase();
    if (lower === "inherit") {
      position = getParent().position;
    } else if (
      lower === "static" ||
      lower === "relative" ||
      lower === "absolute" ||
      lower === "fixed" ||
      lower === "sticky"
    ) {
      position = lower;
    }
  }

  let transform = "none";
  const resolvedTransform = resolveSingleEntryValue("transform");
  if (resolvedTransform !== null) {
    const lower = resolvedTransform.toLowerCase();
    if (lower === "inherit") {
      transform = getParent().transform;
    } else if (
      lower === "initial" ||
      lower === "unset" ||
      lower === "revert" ||
      lower === "revert-layer" ||
      lower === "none"
    ) {
      transform = "none";
    } else if (isValidHtmlTransformValue(resolvedTransform)) {
      transform = resolvedTransform;
    }
  }

  let display = defaultLayout.display;
  const resolvedDisplay = resolveSingleEntryValue("display");
  if (resolvedDisplay !== null) {
    const lower = resolvedDisplay.toLowerCase();
    if (lower === "inherit") {
      display = getParent().display;
    } else if (lower === "initial" || lower === "unset") {
      display = "inline";
    } else if (lower === "revert" || lower === "revert-layer") {
      display = defaultLayout.display;
    } else if (isValidCssDisplayValue(lower)) {
      display = lower;
    }
  }

  const expandedDynamicShorthands = new Map<
    string,
    ReadonlyMap<AnyOverlayOffsetProp, string> | null
  >();
  const getDynamicShorthandMap = (
    name: "inset" | "inset-block" | "inset-inline",
    entry: CascadedValue,
  ): ReadonlyMap<AnyOverlayOffsetProp, string> | null => {
    if (expandedDynamicShorthands.has(name)) {
      return expandedDynamicShorthands.get(name) ?? null;
    }
    const resolved = expandRawVar(entry.value);
    const expanded =
      resolved !== null ? expandOverlayInsetShorthand(name, resolved) : null;
    const map = expanded !== null ? new Map(expanded) : null;
    expandedDynamicShorthands.set(name, map);
    return map;
  };

  const hasLogicalInsetDecl =
    cascaded.svgEntries.has("inset-block-start") ||
    cascaded.svgEntries.has("inset-block-end") ||
    cascaded.svgEntries.has("inset-inline-start") ||
    cascaded.svgEntries.has("inset-inline-end") ||
    cascaded.svgEntries.has("inset-block") ||
    cascaded.svgEntries.has("inset-inline");

  let physicalToLogicalMap: ReadonlyMap<
    OverlayOffsetProp,
    {
      readonly logicalProp: LogicalOverlayOffsetProp;
      readonly axisShorthand: "inset-block" | "inset-inline";
    }
  > | null = null;
  if (hasLogicalInsetDecl) {
    const elDirection = resolveElementCssDirection(el, sheet, depth);
    const elWritingMode = resolveElementWritingMode(el, sheet, depth);
    const mapped = mapLogicalInsetSides(elWritingMode, elDirection);
    physicalToLogicalMap = new Map<
      OverlayOffsetProp,
      {
        readonly logicalProp: LogicalOverlayOffsetProp;
        readonly axisShorthand: "inset-block" | "inset-inline";
      }
    >([
      [
        mapped.blockStart,
        { logicalProp: "inset-block-start", axisShorthand: "inset-block" },
      ],
      [
        mapped.blockEnd,
        { logicalProp: "inset-block-end", axisShorthand: "inset-block" },
      ],
      [
        mapped.inlineStart,
        { logicalProp: "inset-inline-start", axisShorthand: "inset-inline" },
      ],
      [
        mapped.inlineEnd,
        { logicalProp: "inset-inline-end", axisShorthand: "inset-inline" },
      ],
    ]);
  }

  const resolveSide = (side: OverlayOffsetProp): string => {
    const logicalInfo = physicalToLogicalMap?.get(side);
    const candidates: (readonly [
      "physical" | "logical" | "inset-block" | "inset-inline" | "inset" | "all",
      CascadedValue | undefined,
    ])[] = [
      ["physical", cascaded.svgEntries.get(side)],
      ["inset", cascaded.svgEntries.get("inset")],
      ["all", allEntry],
    ];
    if (logicalInfo !== undefined) {
      candidates.push(
        ["logical", cascaded.svgEntries.get(logicalInfo.logicalProp)],
        [
          logicalInfo.axisShorthand,
          cascaded.svgEntries.get(logicalInfo.axisShorthand),
        ],
      );
    }
    let best: {
      readonly kind:
        | "physical"
        | "logical"
        | "inset-block"
        | "inset-inline"
        | "inset"
        | "all";
      readonly entry: CascadedValue;
    } | null = null;
    for (const [kind, entry] of candidates) {
      if (entry === undefined) continue;
      if (
        best === null ||
        compareCascadePriority(entry.priority, best.entry.priority) > 0
      ) {
        best = { kind, entry };
      }
    }
    if (best === null) return "auto";
    let resolvedVal: string | null = null;
    if (best.kind === "all") {
      resolvedVal = getDynamicAllKeyword();
    } else if (best.kind === "physical" || best.kind === "logical") {
      resolvedVal = expandRawVar(best.entry.value);
    } else if (best.kind === "inset") {
      resolvedVal =
        getDynamicShorthandMap("inset", best.entry)?.get(side) ?? null;
    } else if (logicalInfo !== undefined) {
      resolvedVal =
        getDynamicShorthandMap(best.kind, best.entry)?.get(
          logicalInfo.logicalProp,
        ) ?? null;
    }
    if (resolvedVal === null) return "auto";
    const lower = resolvedVal.toLowerCase();
    if (lower === "inherit") return getParent()[side];
    if (
      lower === "auto" ||
      lower === "initial" ||
      lower === "unset" ||
      lower === "revert" ||
      lower === "revert-layer"
    ) {
      return "auto";
    }
    return isValidOverlayOffsetToken(resolvedVal) ? lower : "auto";
  };

  let cachedContainingBox: CssDomElement | null | undefined;
  const getContainingBox = (): CssDomElement | null => {
    if (cachedContainingBox !== undefined) return cachedContainingBox;
    cachedContainingBox = findContainingBoxElement(
      el.parentElement,
      sheet,
      depth + 1,
    );
    return cachedContainingBox;
  };

  let transformable =
    display !== "contents" &&
    (position === "absolute" ||
      position === "fixed" ||
      !isNonTransformableDisplayValue(display));
  if (
    !transformable &&
    transform !== "none" &&
    display !== "contents" &&
    el.parentElement !== null
  ) {
    const containingBox = getContainingBox();
    const containerDisplay =
      containingBox === null
        ? defaultLayout.display
        : containingBox === el.parentElement
          ? getParent().display
          : resolveElementOverlayLayout(containingBox, sheet, depth + 1)
              .display;
    if (isFlexOrGridContainerDisplay(containerDisplay)) {
      transformable = true;
    }
  }

  let containingBlockDirection: "ltr" | "rtl" = "ltr";
  let containingBlockWritingMode: OverlayWritingMode = "horizontal-tb";
  if (position === "relative") {
    const containingBlock = findRelativeContainingBlockElement(
      el.parentElement,
      sheet,
      depth + 1,
    );
    containingBlockDirection = resolveElementCssDirection(
      containingBlock,
      sheet,
      depth + 1,
    );
    containingBlockWritingMode = resolveElementWritingMode(
      containingBlock,
      sheet,
      depth + 1,
    );
  }

  return {
    position,
    transform,
    display,
    transformable,
    containingBlockDirection,
    containingBlockWritingMode,
    top: resolveSide("top"),
    right: resolveSide("right"),
    bottom: resolveSide("bottom"),
    left: resolveSide("left"),
  };
}

export function parsePageSvgStylesheets(
  document: CssDomDocument,
): ParsedSvgStylesheet {
  const parsedStyleElements = new Set<CssDomElement>();
  const state: CssParseState = {
    rules: [],
    nextOrder: 0,
    layerTree: createLayerTreeRoot(),
    nextAnonLayerId: 0,
    maxRules: MAX_CSS_RULES,
  };
  let pageRemainingChars = MAX_CSS_INPUT_CHARS;
  let pageRemainingRules = MAX_CSS_RULES;
  let totalSvgRemainingRules = MAX_TOTAL_SVG_LOCAL_RULES;
  const svgBudgets = new Map<
    CssDomElement,
    { remainingChars: number; remainingRules: number }
  >();

  for (const styleEl of document.querySelectorAll("style")) {
    parsedStyleElements.add(styleEl);
    if (!isStyleElementApplicable(styleEl)) {
      continue;
    }
    const text = styleEl.textContent ?? "";
    if (text.length === 0) {
      continue;
    }
    const enclosingSvg = findEnclosingSvgElement(styleEl);
    if (enclosingSvg === null) {
      if (pageRemainingChars <= 0 || pageRemainingRules <= 0) {
        continue;
      }
      const slice = text.slice(0, pageRemainingChars);
      pageRemainingChars -= slice.length;
      const rulesBefore = state.rules.length;
      state.maxRules = rulesBefore + pageRemainingRules;
      parseCssBlock(
        stripCssCommentsPreservingStrings(slice),
        state,
        null,
        [],
        0,
      );
      pageRemainingRules = Math.max(
        0,
        pageRemainingRules - (state.rules.length - rulesBefore),
      );
      continue;
    }

    let budget = svgBudgets.get(enclosingSvg);
    if (budget === undefined) {
      budget = {
        remainingChars: MAX_SVG_LOCAL_CSS_INPUT_CHARS,
        remainingRules: MAX_SVG_LOCAL_CSS_RULES,
      };
      svgBudgets.set(enclosingSvg, budget);
    }
    const allowedRules = Math.min(
      budget.remainingRules,
      totalSvgRemainingRules,
    );
    if (budget.remainingChars <= 0 || allowedRules <= 0) {
      continue;
    }
    const slice = text.slice(0, budget.remainingChars);
    budget.remainingChars -= slice.length;
    const rulesBefore = state.rules.length;
    state.maxRules = rulesBefore + allowedRules;
    parseCssBlock(stripCssCommentsPreservingStrings(slice), state, null, [], 0);
    const addedRules = state.rules.length - rulesBefore;
    budget.remainingRules = Math.max(0, budget.remainingRules - addedRules);
    totalSvgRemainingRules = Math.max(0, totalSvgRemainingRules - addedRules);
  }

  return {
    rules: state.rules,
    ancestorRules: state.rules.filter((rule) => rule.hasAncestorRelevantProp),
    nextOrder: state.nextOrder,
    layerTree: state.layerTree,
    parsedStyleElements,
  };
}

function resolveVarFunctions(
  rawValue: string,
  vars: ReadonlyMap<string, string>,
  depth: number,
  visited: ReadonlySet<string>,
): {
  readonly value: string;
  readonly unresolvedVarName: string | null;
  readonly activeCycleVars: ReadonlySet<string>;
} {
  if (!/var\(/i.test(rawValue)) {
    return {
      value: rawValue,
      unresolvedVarName: null,
      activeCycleVars: new Set(),
    };
  }
  if (depth >= MAX_VAR_DEPTH) {
    return {
      value: rawValue,
      unresolvedVarName: "--depth-limit",
      activeCycleVars: new Set(),
    };
  }
  let out = "";
  let unresolvedVarName: string | null = null;
  const activeCycleVars = new Set<string>();
  let i = 0;
  while (i < rawValue.length) {
    const rest = rawValue.slice(i);
    const prevCh = i > 0 ? (rawValue[i - 1] ?? "") : "";
    const boundaryOk = prevCh.length === 0 || !/[A-Za-z0-9_-]/.test(prevCh);
    const varMatch = boundaryOk ? /^var\(/i.exec(rest) : null;
    if (varMatch === null) {
      out += rawValue[i];
      i += 1;
      continue;
    }
    const openIdx = i + varMatch[0].length - 1;
    const closeAfter = skipBalancedCssArgs(rawValue, openIdx);
    const hasClosingParen = rawValue[closeAfter - 1] === ")";
    const inner = rawValue.slice(
      openIdx + 1,
      hasClosingParen ? closeAfter - 1 : closeAfter,
    );
    i = closeAfter;

    const commaSplit = splitFirstTopLevelComma(inner);
    const varName = commaSplit.head.trim();
    const fallback = commaSplit.tail;

    if (varName.startsWith("--") && visited.has(varName)) {
      activeCycleVars.add(varName);
      if (unresolvedVarName === null) {
        unresolvedVarName = varName;
      }
      continue;
    }

    const lookedUp = varName.startsWith("--") ? vars.get(varName) : undefined;
    const trimmedLookup = lookedUp?.trim();
    let useFallback = true;
    let lookupUnresolvedName: string | null = null;

    if (
      trimmedLookup !== undefined &&
      trimmedLookup.toLowerCase() !== "initial"
    ) {
      const nextVisited = new Set(visited);
      nextVisited.add(varName);
      const resolved = resolveVarFunctions(
        trimmedLookup,
        vars,
        depth + 1,
        nextVisited,
      );
      if (resolved.unresolvedVarName === null) {
        out += resolved.value;
        useFallback = false;
      } else {
        let cyclesAncestor = false;
        for (const cycleVar of resolved.activeCycleVars) {
          if (visited.has(cycleVar)) {
            activeCycleVars.add(cycleVar);
            cyclesAncestor = true;
          }
        }
        if (cyclesAncestor) {
          useFallback = false;
          if (unresolvedVarName === null) {
            unresolvedVarName = resolved.unresolvedVarName;
          }
        } else {
          lookupUnresolvedName = resolved.unresolvedVarName;
        }
      }
    }

    if (!useFallback) {
      continue;
    }

    if (fallback !== null) {
      const resolvedFallback = resolveVarFunctions(
        fallback.trim(),
        vars,
        depth + 1,
        visited,
      );
      out += resolvedFallback.value;
      for (const cycleVar of resolvedFallback.activeCycleVars) {
        if (visited.has(cycleVar)) {
          activeCycleVars.add(cycleVar);
        }
      }
      if (
        resolvedFallback.unresolvedVarName !== null &&
        unresolvedVarName === null
      ) {
        unresolvedVarName = resolvedFallback.unresolvedVarName;
      }
      continue;
    }
    if (unresolvedVarName === null) {
      unresolvedVarName =
        lookupUnresolvedName ?? (varName.length > 0 ? varName : "--unknown");
    }
  }
  return { value: out.trim(), unresolvedVarName, activeCycleVars };
}

function splitFirstTopLevelComma(input: string): {
  readonly head: string;
  readonly tail: string | null;
} {
  let parenDepth = 0;
  let quote: string | null = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote !== null) {
      if (ch === "\\" && i + 1 < input.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
    } else if (parenDepth === 0 && ch === ",") {
      return { head: input.slice(0, i), tail: input.slice(i + 1) };
    }
  }
  return { head: input, tail: null };
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function clampByte(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(255, Math.round(value)));
}

function formatAlpha(alpha: number): string {
  const clamped = clampUnit(alpha);
  const rounded = Math.round(clamped * 10_000) / 10_000;
  return String(rounded);
}

function formatRgbaCss(
  rgba: readonly [number, number, number, number],
): string {
  const r = clampByte(rgba[0]);
  const g = clampByte(rgba[1]);
  const b = clampByte(rgba[2]);
  const a = clampUnit(rgba[3]);
  if (a >= 0.9999) {
    return `rgb(${String(r)}, ${String(g)}, ${String(b)})`;
  }
  return `rgba(${String(r)}, ${String(g)}, ${String(b)}, ${formatAlpha(a)})`;
}

const STRICT_CSS_NUMBER_RE =
  /^[+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?$/i;

function parseStrictCssNumber(raw: string): number | null {
  if (!STRICT_CSS_NUMBER_RE.test(raw)) return null;
  const num = Number.parseFloat(raw);
  return Number.isFinite(num) ? num : null;
}

function parseAlphaToken(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "none") return 0;
  if (trimmed.endsWith("%")) {
    const pct = parseStrictCssNumber(trimmed.slice(0, -1));
    return pct !== null ? clampUnit(pct / 100) : null;
  }
  const num = parseStrictCssNumber(trimmed);
  return num !== null ? clampUnit(num) : null;
}

function parseRgbChannel(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "none") return 0;
  if (trimmed.endsWith("%")) {
    const pct = parseStrictCssNumber(trimmed.slice(0, -1));
    return pct !== null ? clampByte((pct / 100) * 255) : null;
  }
  const num = parseStrictCssNumber(trimmed);
  return num !== null ? clampByte(num) : null;
}

function parseHueDegrees(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "none") return 0;
  const match =
    /^([+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?)(deg|rad|grad|turn)?$/i.exec(
      trimmed,
    );
  if (match === null) return null;
  const num = Number.parseFloat(match[1] ?? "");
  if (!Number.isFinite(num)) return null;
  const unit = match[2] ?? "deg";
  if (unit === "rad") return (num * 180) / Math.PI;
  if (unit === "grad") return num * 0.9;
  if (unit === "turn") return num * 360;
  return num;
}

function hslToRgb(
  hueDeg: number,
  satPct: number,
  lightPct: number,
): readonly [number, number, number] {
  const h = ((hueDeg % 360) + 360) % 360;
  const s = clampUnit(satPct / 100);
  const l = clampUnit(lightPct / 100);
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (h < 60) {
    [r1, g1, b1] = [c, x, 0];
  } else if (h < 120) {
    [r1, g1, b1] = [x, c, 0];
  } else if (h < 180) {
    [r1, g1, b1] = [0, c, x];
  } else if (h < 240) {
    [r1, g1, b1] = [0, x, c];
  } else if (h < 300) {
    [r1, g1, b1] = [x, 0, c];
  } else {
    [r1, g1, b1] = [c, 0, x];
  }
  return [
    clampByte((r1 + m) * 255),
    clampByte((g1 + m) * 255),
    clampByte((b1 + m) * 255),
  ];
}

function srgbByteToLinear(byteVal: number): number {
  const c = clampUnit(byteVal / 255);
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function linearToSrgbByte(linear: number): number {
  const clamped = clampUnit(linear);
  const srgb =
    clamped <= 0.0031308
      ? 12.92 * clamped
      : 1.055 * clamped ** (1 / 2.4) - 0.055;
  return clampByte(srgb * 255);
}

function rgbToOklab(
  rByte: number,
  gByte: number,
  bByte: number,
): readonly [number, number, number] {
  const r = srgbByteToLinear(rByte);
  const g = srgbByteToLinear(gByte);
  const b = srgbByteToLinear(bByte);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function oklabToRgb(
  lVal: number,
  aVal: number,
  bVal: number,
): readonly [number, number, number] {
  const lPrime = lVal + 0.3963377774 * aVal + 0.2158037573 * bVal;
  const mPrime = lVal - 0.1055613458 * aVal - 0.0638541728 * bVal;
  const sPrime = lVal - 0.0894841775 * aVal - 1.291485548 * bVal;
  const l = lPrime * lPrime * lPrime;
  const m = mPrime * mPrime * mPrime;
  const s = sPrime * sPrime * sPrime;
  const rLin = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  return [
    linearToSrgbByte(rLin),
    linearToSrgbByte(gLin),
    linearToSrgbByte(bLin),
  ];
}

function oklchToRgb(
  lVal: number,
  cVal: number,
  hDeg: number,
): readonly [number, number, number] {
  const rad = (hDeg * Math.PI) / 180;
  return oklabToRgb(lVal, cVal * Math.cos(rad), cVal * Math.sin(rad));
}

function rgbToHsl(
  rByte: number,
  gByte: number,
  bByte: number,
): readonly [number | null, number, number] {
  const r = clampUnit(rByte / 255);
  const g = clampUnit(gByte / 255);
  const b = clampUnit(bByte / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const l = (max + min) / 2;
  if (d < 1e-7) {
    return [null, 0, l * 100];
  }
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === r) {
    h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
  } else if (max === g) {
    h = ((b - r) / d + 2) * 60;
  } else {
    h = ((r - g) / d + 4) * 60;
  }
  return [h, s * 100, l * 100];
}

type HueInterpolationMethod =
  "shorter" | "longer" | "increasing" | "decreasing";

function interpolateHue(
  h1: number | null,
  h2: number | null,
  t: number,
  method: HueInterpolationMethod,
): number {
  if (h1 === null && h2 === null) return 0;
  if (h1 === null && h2 !== null) return ((h2 % 360) + 360) % 360;
  if (h2 === null && h1 !== null) return ((h1 % 360) + 360) % 360;
  let a = (((h1 ?? 0) % 360) + 360) % 360;
  let b = (((h2 ?? 0) % 360) + 360) % 360;
  if (method === "shorter") {
    if (b - a > 180) a += 360;
    else if (b - a < -180) b += 360;
  } else if (method === "longer") {
    if (b - a > 0 && b - a < 180) a += 360;
    else if (b - a > -180 && b - a <= 0) b += 360;
  } else if (method === "increasing") {
    if (b < a) b += 360;
  } else if (method === "decreasing") {
    if (a < b) a += 360;
  }
  return (((a + (b - a) * t) % 360) + 360) % 360;
}

function parseHexColor(
  raw: string,
): readonly [number, number, number, number] | null {
  const hex = raw.slice(1);
  if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
  if (hex.length === 3 || hex.length === 4) {
    const r = Number.parseInt(`${hex[0] ?? ""}${hex[0] ?? ""}`, 16);
    const g = Number.parseInt(`${hex[1] ?? ""}${hex[1] ?? ""}`, 16);
    const b = Number.parseInt(`${hex[2] ?? ""}${hex[2] ?? ""}`, 16);
    const a =
      hex.length === 4
        ? Number.parseInt(`${hex[3] ?? ""}${hex[3] ?? ""}`, 16) / 255
        : 1;
    if (
      Number.isNaN(r) ||
      Number.isNaN(g) ||
      Number.isNaN(b) ||
      Number.isNaN(a)
    ) {
      return null;
    }
    return [r, g, b, a];
  }
  if (hex.length === 6 || hex.length === 8) {
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1;
    if (
      Number.isNaN(r) ||
      Number.isNaN(g) ||
      Number.isNaN(b) ||
      Number.isNaN(a)
    ) {
      return null;
    }
    return [r, g, b, a];
  }
  return null;
}

function parseRgbFunctionArgs(
  inner: string,
): readonly [number, number, number, number] | null {
  if (inner.includes(",")) {
    const parts = inner.split(",").map((part) => part.trim());
    if (parts.length !== 3 && parts.length !== 4) return null;
    const r = parseRgbChannel(parts[0] ?? "");
    const g = parseRgbChannel(parts[1] ?? "");
    const b = parseRgbChannel(parts[2] ?? "");
    const a = parts[3] !== undefined ? parseAlphaToken(parts[3]) : 1;
    if (r === null || g === null || b === null || a === null) return null;
    return [r, g, b, a];
  }
  const slashParts = inner.split("/");
  if (slashParts.length > 2) return null;
  const channels = (slashParts[0] ?? "").trim().split(/\s+/);
  if (channels.length !== 3) return null;
  const r = parseRgbChannel(channels[0] ?? "");
  const g = parseRgbChannel(channels[1] ?? "");
  const b = parseRgbChannel(channels[2] ?? "");
  const a = slashParts[1] !== undefined ? parseAlphaToken(slashParts[1]) : 1;
  if (r === null || g === null || b === null || a === null) return null;
  return [r, g, b, a];
}

function parseHslFunctionArgs(
  inner: string,
): readonly [number, number, number, number] | null {
  const parsePct = (raw: string): number | null => {
    const t = raw.trim().toLowerCase();
    if (t === "none") return 0;
    const stripped = t.endsWith("%") ? t.slice(0, -1) : t;
    return parseStrictCssNumber(stripped);
  };
  if (inner.includes(",")) {
    const parts = inner.split(",").map((part) => part.trim());
    if (parts.length !== 3 && parts.length !== 4) return null;
    const h = parseHueDegrees(parts[0] ?? "");
    const s = parsePct(parts[1] ?? "");
    const l = parsePct(parts[2] ?? "");
    const a = parts[3] !== undefined ? parseAlphaToken(parts[3]) : 1;
    if (h === null || s === null || l === null || a === null) return null;
    const [r, g, b] = hslToRgb(h, s, l);
    return [r, g, b, a];
  }
  const slashParts = inner.split("/");
  if (slashParts.length > 2) return null;
  const channels = (slashParts[0] ?? "").trim().split(/\s+/);
  if (channels.length !== 3) return null;
  const h = parseHueDegrees(channels[0] ?? "");
  const s = parsePct(channels[1] ?? "");
  const l = parsePct(channels[2] ?? "");
  const a = slashParts[1] !== undefined ? parseAlphaToken(slashParts[1]) : 1;
  if (h === null || s === null || l === null || a === null) return null;
  const [r, g, b] = hslToRgb(h, s, l);
  return [r, g, b, a];
}

function parseOklchFunctionArgs(
  inner: string,
): readonly [number, number, number, number] | null {
  const slashParts = inner.split("/");
  if (slashParts.length > 2) return null;
  const channels = (slashParts[0] ?? "").trim().split(/\s+/);
  if (channels.length !== 3) return null;
  const rawL = (channels[0] ?? "").trim().toLowerCase();
  const rawC = (channels[1] ?? "").trim().toLowerCase();
  const h = parseHueDegrees(channels[2] ?? "");
  const parsedL =
    rawL === "none"
      ? 0
      : rawL.endsWith("%")
        ? parseStrictCssNumber(rawL.slice(0, -1))
        : parseStrictCssNumber(rawL);
  const parsedC =
    rawC === "none"
      ? 0
      : rawC.endsWith("%")
        ? parseStrictCssNumber(rawC.slice(0, -1))
        : parseStrictCssNumber(rawC);
  const l =
    parsedL === null ? null : rawL.endsWith("%") ? parsedL / 100 : parsedL;
  const c =
    parsedC === null
      ? null
      : rawC.endsWith("%")
        ? (parsedC / 100) * 0.4
        : parsedC;
  const a = slashParts[1] !== undefined ? parseAlphaToken(slashParts[1]) : 1;
  if (l === null || c === null || h === null || a === null) {
    return null;
  }
  const [r, g, b] = oklchToRgb(l, c, h);
  return [r, g, b, a];
}

function parseColorMixComponent(
  raw: string,
  currentColorRgba?: readonly [number, number, number, number],
): {
  readonly color: readonly [number, number, number, number];
  readonly pct: number | null;
} | null {
  const trimmed = raw.trim();
  const trailingPct =
    /^(.*?)\s+((?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?)%$/i.exec(
      trimmed,
    );
  if (trailingPct !== null) {
    const color = parseColorToRgba(trailingPct[1] ?? "", currentColorRgba);
    const pct = Number.parseFloat(trailingPct[2] ?? "");
    if (color !== null && Number.isFinite(pct)) {
      return { color, pct: clampUnit(pct / 100) };
    }
  }
  const leadingPct =
    /^((?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?)%\s+(.*)$/i.exec(
      trimmed,
    );
  if (leadingPct !== null) {
    const color = parseColorToRgba(leadingPct[2] ?? "", currentColorRgba);
    const pct = Number.parseFloat(leadingPct[1] ?? "");
    if (color !== null && Number.isFinite(pct)) {
      return { color, pct: clampUnit(pct / 100) };
    }
  }
  const color = parseColorToRgba(trimmed, currentColorRgba);
  return color !== null ? { color, pct: null } : null;
}

type ColorMixSpace =
  | { readonly kind: "srgb" }
  | { readonly kind: "srgb-linear" }
  | { readonly kind: "oklab" }
  | { readonly kind: "oklch"; readonly hueMethod: HueInterpolationMethod }
  | { readonly kind: "hsl"; readonly hueMethod: HueInterpolationMethod };

function parseColorMixSpace(raw: string): ColorMixSpace | null {
  const rectMatch = /^in\s+(srgb|srgb-linear|oklab)$/i.exec(raw.trim());
  if (rectMatch !== null) {
    const space = (rectMatch[1] ?? "").toLowerCase();
    if (space === "srgb") return { kind: "srgb" };
    if (space === "srgb-linear") return { kind: "srgb-linear" };
    if (space === "oklab") return { kind: "oklab" };
  }
  const polarMatch =
    /^in\s+(oklch|hsl)(?:\s+(shorter|longer|increasing|decreasing)\s+hue)?$/i.exec(
      raw.trim(),
    );
  if (polarMatch !== null) {
    const space = (polarMatch[1] ?? "").toLowerCase();
    const rawMethod = (polarMatch[2] ?? "shorter").toLowerCase();
    const hueMethod: HueInterpolationMethod =
      rawMethod === "longer" ||
      rawMethod === "increasing" ||
      rawMethod === "decreasing"
        ? rawMethod
        : "shorter";
    if (space === "oklch") return { kind: "oklch", hueMethod };
    if (space === "hsl") return { kind: "hsl", hueMethod };
  }
  return null;
}

function parseColorMixFunctionArgs(
  inner: string,
  currentColorRgba?: readonly [number, number, number, number],
): readonly [number, number, number, number] | null {
  const parts = splitTopLevelCssList(inner, ",").map((part) => part.trim());
  if (parts.length !== 3) return null;
  const space = parseColorMixSpace(parts[0] ?? "");
  if (space === null) return null;
  const first = parseColorMixComponent(parts[1] ?? "", currentColorRgba);
  const second = parseColorMixComponent(parts[2] ?? "", currentColorRgba);
  if (first === null || second === null) return null;

  let p1 = first.pct;
  let p2 = second.pct;
  if (p1 === null && p2 === null) {
    p1 = 0.5;
    p2 = 0.5;
  } else if (p1 === null && p2 !== null) {
    p1 = 1 - p2;
  } else if (p1 !== null && p2 === null) {
    p2 = 1 - p1;
  }
  if (p1 === null || p2 === null) return null;
  const sum = p1 + p2;
  if (sum <= 0) return [0, 0, 0, 0];
  const alphaMultiplier = sum < 1 ? sum : 1;
  const w1 = p1 / sum;
  const w2 = p2 / sum;
  const a1 = first.color[3];
  const a2 = second.color[3];
  const mixedAlpha = w1 * a1 + w2 * a2;
  const finalAlpha = clampUnit(mixedAlpha * alphaMultiplier);
  if (mixedAlpha <= 0) {
    return [0, 0, 0, 0];
  }

  switch (space.kind) {
    case "srgb": {
      const r =
        (w1 * a1 * first.color[0] + w2 * a2 * second.color[0]) / mixedAlpha;
      const g =
        (w1 * a1 * first.color[1] + w2 * a2 * second.color[1]) / mixedAlpha;
      const b =
        (w1 * a1 * first.color[2] + w2 * a2 * second.color[2]) / mixedAlpha;
      return [clampByte(r), clampByte(g), clampByte(b), finalAlpha];
    }
    case "srgb-linear": {
      const rLin =
        (w1 * a1 * srgbByteToLinear(first.color[0]) +
          w2 * a2 * srgbByteToLinear(second.color[0])) /
        mixedAlpha;
      const gLin =
        (w1 * a1 * srgbByteToLinear(first.color[1]) +
          w2 * a2 * srgbByteToLinear(second.color[1])) /
        mixedAlpha;
      const bLin =
        (w1 * a1 * srgbByteToLinear(first.color[2]) +
          w2 * a2 * srgbByteToLinear(second.color[2])) /
        mixedAlpha;
      return [
        linearToSrgbByte(rLin),
        linearToSrgbByte(gLin),
        linearToSrgbByte(bLin),
        finalAlpha,
      ];
    }
    case "oklab": {
      const [l1, oa1, ob1] = rgbToOklab(
        first.color[0],
        first.color[1],
        first.color[2],
      );
      const [l2, oa2, ob2] = rgbToOklab(
        second.color[0],
        second.color[1],
        second.color[2],
      );
      const l = (w1 * a1 * l1 + w2 * a2 * l2) / mixedAlpha;
      const oa = (w1 * a1 * oa1 + w2 * a2 * oa2) / mixedAlpha;
      const ob = (w1 * a1 * ob1 + w2 * a2 * ob2) / mixedAlpha;
      const [r, g, b] = oklabToRgb(l, oa, ob);
      return [r, g, b, finalAlpha];
    }
    case "oklch": {
      const [l1, oa1, ob1] = rgbToOklab(
        first.color[0],
        first.color[1],
        first.color[2],
      );
      const [l2, oa2, ob2] = rgbToOklab(
        second.color[0],
        second.color[1],
        second.color[2],
      );
      const c1 = Math.hypot(oa1, ob1);
      const c2 = Math.hypot(oa2, ob2);
      const h1 =
        a1 === 0 || c1 < 1e-6
          ? null
          : ((Math.atan2(ob1, oa1) * 180) / Math.PI + 360) % 360;
      const h2 =
        a2 === 0 || c2 < 1e-6
          ? null
          : ((Math.atan2(ob2, oa2) * 180) / Math.PI + 360) % 360;
      const l = (w1 * a1 * l1 + w2 * a2 * l2) / mixedAlpha;
      const c = (w1 * a1 * c1 + w2 * a2 * c2) / mixedAlpha;
      const h = interpolateHue(h1, h2, w2, space.hueMethod);
      const [r, g, b] = oklchToRgb(l, c, h);
      return [r, g, b, finalAlpha];
    }
    case "hsl": {
      const [rawH1, s1, l1] = rgbToHsl(
        first.color[0],
        first.color[1],
        first.color[2],
      );
      const [rawH2, s2, l2] = rgbToHsl(
        second.color[0],
        second.color[1],
        second.color[2],
      );
      const h1 = a1 === 0 ? null : rawH1;
      const h2 = a2 === 0 ? null : rawH2;
      const s = (w1 * a1 * s1 + w2 * a2 * s2) / mixedAlpha;
      const l = (w1 * a1 * l1 + w2 * a2 * l2) / mixedAlpha;
      const h = interpolateHue(h1, h2, w2, space.hueMethod);
      const [r, g, b] = hslToRgb(h, s, l);
      return [r, g, b, finalAlpha];
    }
    default: {
      const _exhaustive: never = space;
      return _exhaustive;
    }
  }
}

function parseColorToRgba(
  raw: string,
  currentColorRgba?: readonly [number, number, number, number],
): readonly [number, number, number, number] | null {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "currentcolor") {
    return currentColorRgba ?? null;
  }
  const named = NAMED_BASIC_COLORS.get(lower);
  if (named !== undefined) return named;
  if (trimmed.startsWith("#")) {
    return parseHexColor(trimmed);
  }
  const fnMatch = /^(rgba?|hsla?|oklch|color-mix)\(/i.exec(trimmed);
  if (fnMatch === null || !trimmed.endsWith(")")) return null;
  const fnName = (fnMatch[1] ?? "").toLowerCase();
  const openIdx = fnMatch[0].length - 1;
  const closeAfter = skipBalancedCssArgs(trimmed, openIdx);
  if (closeAfter !== trimmed.length) return null;
  const inner = trimmed.slice(openIdx + 1, closeAfter - 1).trim();
  if (fnName === "rgb" || fnName === "rgba") {
    return parseRgbFunctionArgs(inner);
  }
  if (fnName === "hsl" || fnName === "hsla") {
    return parseHslFunctionArgs(inner);
  }
  if (fnName === "oklch") {
    return parseOklchFunctionArgs(inner);
  }
  if (fnName === "color-mix") {
    return parseColorMixFunctionArgs(inner, currentColorRgba);
  }
  return null;
}

function normalizeCssColorsForResvg(
  rawValue: string,
  normalizeRebeccaPurple = false,
  currentColorRgba?: readonly [number, number, number, number],
): string {
  const trimmed = rawValue.trim();
  if (normalizeRebeccaPurple && /^rebeccapurple$/i.test(trimmed)) {
    return "rgb(102, 51, 153)";
  }
  if (!/(?:rgba?|hsla?|oklch|color-mix)\(/i.test(rawValue)) {
    return rawValue;
  }
  let out = "";
  let i = 0;
  while (i < rawValue.length) {
    const rest = rawValue.slice(i);
    const prevCh = i > 0 ? (rawValue[i - 1] ?? "") : "";
    const boundaryOk = prevCh.length === 0 || !/[A-Za-z0-9_-]/.test(prevCh);
    const fnMatch = boundaryOk
      ? /^(rgba?|hsla?|oklch|color-mix)\(/i.exec(rest)
      : null;
    if (fnMatch === null) {
      out += rawValue[i];
      i += 1;
      continue;
    }
    const openIdx = i + fnMatch[0].length - 1;
    const closeAfter = skipBalancedCssArgs(rawValue, openIdx);
    const fullCall = rawValue.slice(i, closeAfter);
    const parsed = parseColorToRgba(fullCall, currentColorRgba);
    out += parsed !== null ? formatRgbaCss(parsed) : fullCall;
    i = closeAfter;
  }
  return out;
}

function parseRootFontSizePx(raw: string): number | null {
  const match =
    /^(\+?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?)(px|pt|pc|in|cm|mm|%|em|rem)$/i.exec(
      raw.trim(),
    );
  if (match === null) return null;
  const num = Number.parseFloat(match[1] ?? "");
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = (match[2] ?? "px").toLowerCase();
  let px = num;
  if (unit === "pt") px = num * (4 / 3);
  else if (unit === "pc") px = num * 16;
  else if (unit === "in") px = num * 96;
  else if (unit === "cm") px = num * (96 / 2.54);
  else if (unit === "mm") px = num * (96 / 25.4);
  else if (unit === "%") px = (num / 100) * 16;
  else if (unit === "em" || unit === "rem") px = num * 16;
  if (!Number.isFinite(px) || px <= 0 || px > 512) return null;
  return px;
}

function normalizeRemLength(value: string, rootFontSizePx: number): string {
  return value.replace(
    /(?<![A-Za-z0-9_.-])([+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?)rem(?![A-Za-z0-9_-])/gi,
    (_match, rawNum: string) => {
      const num = Number.parseFloat(rawNum);
      if (!Number.isFinite(num)) return _match;
      const px = Math.round(num * rootFontSizePx * 10_000) / 10_000;
      return `${String(px === 0 ? 0 : px)}px`;
    },
  );
}

function safeLightSurfaceFallbackColor(
  propName: string,
  tagName: string,
  varName: string,
): string {
  if (propName === "stroke") return "#4b5563";
  if (propName === "color") return "#111827";
  if (propName === "stop-color") return "#9ca3af";
  if (tagName === "text" || tagName === "tspan" || tagName === "textpath") {
    return "#111827";
  }
  if (CANVAS_VAR_HINT_RE.test(varName)) return "#ffffff";
  if (DARK_VAR_HINT_RE.test(varName)) return "#111827";
  if (tagName === "rect" || tagName === "circle" || tagName === "ellipse") {
    return "#f3f4f6";
  }
  return SURFACE_VAR_HINT_RE.test(varName) ? "#f3f4f6" : "#4b5563";
}

function normalizeTransformForResvg(value: string): string {
  return value
    .replace(
      /\btranslateX\(\s*(-?[0-9]+(?:\.[0-9]+)?)(?:px)?\s*\)/gi,
      "translate($1, 0)",
    )
    .replace(
      /\btranslateY\(\s*(-?[0-9]+(?:\.[0-9]+)?)(?:px)?\s*\)/gi,
      "translate(0, $1)",
    )
    .replace(
      /\btranslate\(\s*(-?[0-9]+(?:\.[0-9]+)?)(?:px)?(?:\s*[,\s]\s*(-?[0-9]+(?:\.[0-9]+)?)(?:px)?)?\s*\)/gi,
      (_match, x: string, y: string | undefined) =>
        y !== undefined ? `translate(${x}, ${y})` : `translate(${x})`,
    )
    .replace(
      /\b(rotate|skewX|skewY)\(\s*(-?[0-9]+(?:\.[0-9]+)?)deg(?=\s*[,)])/gi,
      "$1($2",
    );
}

function resolvePropertyValue(
  rawValue: string,
  propName: string,
  tagName: string,
  vars: ReadonlyMap<string, string>,
  rootFontSizePx: number,
  currentColorRgba?: readonly [number, number, number, number],
): string | null {
  const expanded = resolveVarFunctions(rawValue, vars, 0, new Set());
  if (expanded.unresolvedVarName !== null) {
    if (COLOR_PROPERTIES.has(propName)) {
      return safeLightSurfaceFallbackColor(
        propName,
        tagName,
        expanded.unresolvedVarName,
      );
    }
    return null;
  }
  const sanitized = stripTrailingInjectedDeclarations(
    sanitizeSvgCssText(expanded.value),
  );
  if (sanitized.length === 0) return null;
  if (SVG_MARKER_PROPERTIES.has(propName)) {
    const lowerSanitized = sanitized.toLowerCase();
    if (lowerSanitized === "initial") return "none";
    if (
      lowerSanitized === "unset" ||
      lowerSanitized === "revert" ||
      lowerSanitized === "revert-layer"
    ) {
      return "inherit";
    }
    if (
      lowerSanitized === "none" ||
      lowerSanitized === "inherit" ||
      isSafeFragmentUrlCall(sanitized)
    ) {
      return sanitized;
    }
    return null;
  }
  const colorNormalized = normalizeCssColorsForResvg(
    sanitized,
    COLOR_PROPERTIES.has(propName),
    currentColorRgba,
  );
  if (propName === "transform") {
    return normalizeTransformForResvg(colorNormalized);
  }
  return REM_LENGTH_PROPERTIES.has(propName)
    ? normalizeRemLength(colorNormalized, rootFontSizePx)
    : colorNormalized;
}

function encodeCaseSensitiveAttrAlias(attrName: string): string {
  let out = "data-almetia-csa-";
  for (let i = 0; i < attrName.length; i += 1) {
    const ch = attrName[i] ?? "";
    const code = ch.charCodeAt(0);
    if (
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 45
    ) {
      out += ch;
    } else if (code >= 65 && code <= 90) {
      out += `_${ch.toLowerCase()}`;
    } else {
      out += `_0${code.toString(16)}_`;
    }
  }
  return out;
}

function encodeHtmlLowerAttrAlias(lowerAttrName: string): string {
  let out = "data-almetia-html-";
  for (let i = 0; i < lowerAttrName.length; i += 1) {
    const ch = lowerAttrName[i] ?? "";
    const code = ch.charCodeAt(0);
    if (
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 45
    ) {
      out += ch;
    } else {
      out += `_0${code.toString(16)}_`;
    }
  }
  return out;
}

function findClosingAttributeBracket(
  selector: string,
  openIdx: number,
): number {
  let quote: string | null = null;
  let i = openIdx + 1;
  while (i < selector.length) {
    const ch = selector[i];
    if (quote !== null) {
      if (ch === "\\" && i + 1 < selector.length) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < selector.length) {
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "]") {
      return i;
    }
    i += 1;
  }
  return -1;
}

function rewriteSelectorAttributeAliases(
  selector: string,
  queriedExactAttrs: Set<string>,
  queriedHtmlLowerAttrs: Set<string>,
  queriedLowerWithUppercase: Set<string>,
): string {
  if (!selector.includes("[")) return selector;
  let out = "";
  let i = 0;
  while (i < selector.length) {
    const ch = selector[i];
    if (ch === '"' || ch === "'") {
      const closeIdx = findClosedCssStringEnd(selector, i);
      if (closeIdx !== -1) {
        out += selector.slice(i, closeIdx + 1);
        i = closeIdx + 1;
        continue;
      }
    }
    if (ch === "\\" && i + 1 < selector.length) {
      out += selector.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch !== "[") {
      out += ch;
      i += 1;
      continue;
    }
    const closeIdx = findClosingAttributeBracket(selector, i);
    if (closeIdx === -1) {
      out += ch;
      i += 1;
      continue;
    }
    const inner = selector.slice(i + 1, closeIdx);
    let pos = 0;
    while (pos < inner.length && /\s/.test(inner[pos] ?? "")) {
      pos += 1;
    }
    if (inner.startsWith("*|", pos)) {
      pos += 2;
    } else if (inner[pos] === "|") {
      pos += 1;
    }
    const identStart = pos;
    let validIdent = true;
    while (pos < inner.length) {
      const c = inner[pos] ?? "";
      if (c === "\\") {
        const decoded = decodeCssEscapeAt(inner, pos);
        if (decoded === null) {
          validIdent = false;
          break;
        }
        pos = decoded.nextIdx;
        continue;
      }
      if (/[A-Za-z0-9_\u00A0-\uFFFF-]/.test(c)) {
        pos += 1;
        continue;
      }
      break;
    }
    const rawIdent = inner.slice(identStart, pos);
    const rest = inner.slice(pos);
    const restOk =
      rest.length === 0 || /^(?:\s*(?:[~|^$*]?=[\s\S]*)?)$/.test(rest);
    const attrName =
      validIdent && restOk && rawIdent.length > 0
        ? unescapeCssIdentifier(rawIdent)
        : null;
    if (attrName !== null && attrName.length > 0) {
      const lowerName = attrName.toLowerCase();
      queriedHtmlLowerAttrs.add(lowerName);
      if (/[A-Z]/.test(attrName)) {
        queriedExactAttrs.add(attrName);
        queriedLowerWithUppercase.add(lowerName);
        const csa = encodeCaseSensitiveAttrAlias(attrName);
        const htmlAlias = encodeHtmlLowerAttrAlias(lowerName);
        out += `:is([${csa}${rest}], [${htmlAlias}${rest}])`;
        i = closeIdx + 1;
        continue;
      }
      if (rawIdent.includes("\\")) {
        out += `[${lowerName}${rest}]`;
        i = closeIdx + 1;
        continue;
      }
    }
    out += selector.slice(i, closeIdx + 1);
    i = closeIdx + 1;
  }
  return out;
}

function prepareAttrSelectorAliases(
  svg: CssDomElement,
  ancestors: readonly CssDomElement[],
  combinedRules: readonly ParsedCssRule[],
  ancestorRules: readonly ParsedCssRule[],
): {
  readonly combinedRules: readonly ParsedCssRule[];
  readonly ancestorRules: readonly ParsedCssRule[];
  readonly cleanup: () => void;
} {
  let hasBracket = false;
  for (const rule of combinedRules) {
    if (rule.selector.includes("[")) {
      hasBracket = true;
      break;
    }
  }
  if (!hasBracket) {
    for (const rule of ancestorRules) {
      if (rule.selector.includes("[")) {
        hasBracket = true;
        break;
      }
    }
  }
  if (!hasBracket) {
    return {
      combinedRules,
      ancestorRules,
      cleanup: () => undefined,
    };
  }

  const queriedExactAttrs = new Set<string>();
  const queriedHtmlLowerAttrs = new Set<string>();
  const queriedLowerWithUppercase = new Set<string>();
  const selectorCache = new Map<string, string>();
  const rewriteRuleList = (
    list: readonly ParsedCssRule[],
  ): readonly ParsedCssRule[] => {
    let anyChanged = false;
    const mapped = list.map((rule) => {
      if (!rule.selector.includes("[")) return rule;
      let rewritten = selectorCache.get(rule.selector);
      if (rewritten === undefined) {
        rewritten = rewriteSelectorAttributeAliases(
          rule.selector,
          queriedExactAttrs,
          queriedHtmlLowerAttrs,
          queriedLowerWithUppercase,
        );
        selectorCache.set(rule.selector, rewritten);
      }
      if (rewritten === rule.selector) return rule;
      anyChanged = true;
      return { ...rule, selector: rewritten };
    });
    return anyChanged ? mapped : list;
  };

  const nextCombinedRules = rewriteRuleList(combinedRules);
  const nextAncestorRules = rewriteRuleList(ancestorRules);

  const addedTempAttrs: (readonly [CssDomElement, string])[] = [];
  const addTempAttr = (el: CssDomElement, name: string, value: string) => {
    if (!el.hasAttribute(name)) {
      el.setAttribute(name, value);
      addedTempAttrs.push([el, name]);
    }
  };

  const applySvgElAliases = (el: CssDomElement) => {
    if (queriedExactAttrs.size === 0) return;
    for (const rawName of el.getAttributeNames()) {
      const canonical =
        CANONICAL_SVG_ATTRS.get(rawName.toLowerCase()) ?? rawName;
      const val = el.getAttribute(rawName) ?? "";
      if (queriedExactAttrs.has(rawName)) {
        addTempAttr(el, encodeCaseSensitiveAttrAlias(rawName), val);
      }
      if (canonical !== rawName && queriedExactAttrs.has(canonical)) {
        addTempAttr(el, encodeCaseSensitiveAttrAlias(canonical), val);
      }
    }
  };

  const applyHtmlElAliases = (el: CssDomElement) => {
    if (queriedHtmlLowerAttrs.size === 0) return;
    for (const rawName of el.getAttributeNames()) {
      const lower = rawName.toLowerCase();
      if (!queriedHtmlLowerAttrs.has(lower)) continue;
      const val = el.getAttribute(rawName) ?? "";
      if (queriedLowerWithUppercase.has(lower)) {
        addTempAttr(el, encodeHtmlLowerAttrAlias(lower), val);
      }
      if (rawName !== lower) {
        addTempAttr(el, lower, val);
      }
    }
  };

  if (queriedExactAttrs.size > 0) {
    applySvgElAliases(svg);
    for (const desc of svg.querySelectorAll("*")) {
      applySvgElAliases(desc);
    }
  }

  const visitedHtml = new Set<CssDomElement>();
  const visitNonSvgContextEl = (el: CssDomElement) => {
    if (el === svg || visitedHtml.has(el)) return;
    visitedHtml.add(el);
    if (el.tagName.toLowerCase() === "svg") {
      applySvgElAliases(el);
      return;
    }
    applyHtmlElAliases(el);
  };

  for (const anc of ancestors) {
    visitNonSvgContextEl(anc);
    for (const sibling of anc.children) {
      visitNonSvgContextEl(sibling);
    }
  }

  return {
    combinedRules: nextCombinedRules,
    ancestorRules: nextAncestorRules,
    cleanup: () => {
      for (let idx = addedTempAttrs.length - 1; idx >= 0; idx -= 1) {
        const entry = addedTempAttrs[idx];
        if (entry !== undefined) {
          entry[0].removeAttribute(entry[1]);
        }
      }
    },
  };
}

const SIMPLE_CLASS_SELECTOR_RE = /^\.([A-Za-z_-][A-Za-z0-9_-]*)$/;
const SIMPLE_ID_SELECTOR_RE = /^#([A-Za-z_-][A-Za-z0-9_-]*)$/;
const SIMPLE_TAG_SELECTOR_RE = /^([A-Za-z][A-Za-z0-9_-]*)$/;

function elementMatchesSelector(el: CssDomElement, selector: string): boolean {
  const simpleClass = SIMPLE_CLASS_SELECTOR_RE.exec(selector);
  if (simpleClass !== null) {
    const rawClass = el.getAttribute("class");
    if (rawClass === null || rawClass.length === 0) return false;
    const target = simpleClass[1] ?? "";
    if (rawClass === target) return true;
    return rawClass.trim().split(/\s+/).includes(target);
  }
  const simpleTag = SIMPLE_TAG_SELECTOR_RE.exec(selector);
  if (simpleTag !== null) {
    return el.tagName.toLowerCase() === (simpleTag[1] ?? "").toLowerCase();
  }
  const simpleId = SIMPLE_ID_SELECTOR_RE.exec(selector);
  if (simpleId !== null) {
    return el.getAttribute("id") === (simpleId[1] ?? "");
  }
  try {
    return el.matches(selector);
  } catch {
    return false;
  }
}

function cascadeLayerKey(priority: CascadePriority): string {
  if (priority.inline) return "inline";
  if (priority.layerPath === null) return "unlayered";
  return `layer:${priority.layerPath.join(".")}`;
}

function resolveCascadedWinner(
  candidates: readonly CascadedValue[],
): CascadedValue | undefined {
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) {
    const only = candidates[0];
    if (only === undefined) return undefined;
    return only.value.trim().toLowerCase() === "revert-layer"
      ? undefined
      : only;
  }
  const sorted = [...candidates].sort((a, b) =>
    compareCascadePriority(b.priority, a.priority),
  );
  const revertedLayers = new Set<string>();
  for (const cur of sorted) {
    const layerKey = cascadeLayerKey(cur.priority);
    if (revertedLayers.has(layerKey)) {
      continue;
    }
    if (cur.value.trim().toLowerCase() === "revert-layer") {
      revertedLayers.add(layerKey);
      continue;
    }
    return cur;
  }
  return undefined;
}

interface RuleBucketIndex {
  readonly byId: ReadonlyMap<string, readonly ParsedCssRule[]>;
  readonly byClass: ReadonlyMap<string, readonly ParsedCssRule[]>;
  readonly byTag: ReadonlyMap<string, readonly ParsedCssRule[]>;
  readonly universal: readonly ParsedCssRule[];
}

type RuleBucketKey =
  | { readonly kind: "id"; readonly key: string }
  | { readonly kind: "class"; readonly key: string }
  | { readonly kind: "tag"; readonly key: string }
  | { readonly kind: "universal" };

function extractRightmostRuleBucketKey(selector: string): RuleBucketKey {
  if (selector.includes("\\")) {
    return { kind: "universal" };
  }
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote: string | null = null;
  let compoundStart = 0;
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i];
    if (quote !== null) {
      if (ch === "\\" && i + 1 < selector.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < selector.length) {
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (parenDepth === 0 && bracketDepth === 0) {
      if (ch === ",") {
        return { kind: "universal" };
      }
      if (
        ch === " " ||
        ch === "\t" ||
        ch === "\n" ||
        ch === "\r" ||
        ch === "\f" ||
        ch === ">" ||
        ch === "+" ||
        ch === "~"
      ) {
        compoundStart = i + 1;
      }
    }
  }
  const compound = selector.slice(compoundStart).trim();
  if (compound.length === 0 || compound.includes("\\")) {
    return { kind: "universal" };
  }

  let id: string | null = null;
  let firstClass: string | null = null;
  let tag: string | null = null;
  let i = 0;
  if (compound.startsWith("*|")) {
    i = 2;
  } else if (compound[0] === "|") {
    i = 1;
  }
  if (i < compound.length && /[A-Za-z]/.test(compound[i] ?? "")) {
    const start = i;
    while (i < compound.length && /[A-Za-z0-9_-]/.test(compound[i] ?? "")) {
      i += 1;
    }
    if (compound[i] === "|") {
      i += 1;
      if (i < compound.length && /[A-Za-z]/.test(compound[i] ?? "")) {
        const localStart = i;
        while (i < compound.length && /[A-Za-z0-9_-]/.test(compound[i] ?? "")) {
          i += 1;
        }
        tag = compound.slice(localStart, i).toLowerCase();
      } else if (compound[i] === "*") {
        i += 1;
      }
    } else {
      tag = compound.slice(start, i).toLowerCase();
    }
  }

  while (i < compound.length) {
    const ch = compound[i];
    if (ch === '"' || ch === "'") {
      const closeIdx = findClosedCssStringEnd(compound, i);
      i = closeIdx !== -1 ? closeIdx + 1 : compound.length;
      continue;
    }
    if (ch === "[") {
      const closeIdx = findClosingAttributeBracket(compound, i);
      i = closeIdx !== -1 ? closeIdx + 1 : compound.length;
      continue;
    }
    if (ch === "(") {
      i = skipBalancedCssArgs(compound, i);
      continue;
    }
    if (ch === ":") {
      i += compound[i + 1] === ":" ? 2 : 1;
      while (i < compound.length && /[A-Za-z0-9_-]/.test(compound[i] ?? "")) {
        i += 1;
      }
      if (compound[i] === "(") {
        i = skipBalancedCssArgs(compound, i);
      }
      continue;
    }
    if (ch === "#" || ch === ".") {
      const prefix = ch;
      i += 1;
      const identStart = i;
      while (
        i < compound.length &&
        /[A-Za-z0-9_\u00A0-\uFFFF-]/.test(compound[i] ?? "")
      ) {
        i += 1;
      }
      const ident = compound.slice(identStart, i);
      if (ident.length > 0) {
        if (prefix === "#" && id === null) {
          id = ident;
        } else if (prefix === "." && firstClass === null) {
          firstClass = ident;
        }
      }
      continue;
    }
    i += 1;
  }

  if (id !== null) return { kind: "id", key: id };
  if (firstClass !== null) return { kind: "class", key: firstClass };
  if (tag !== null) return { kind: "tag", key: tag };
  return { kind: "universal" };
}

function buildRuleBucketIndex(
  rules: readonly ParsedCssRule[],
): RuleBucketIndex {
  const byId = new Map<string, ParsedCssRule[]>();
  const byClass = new Map<string, ParsedCssRule[]>();
  const byTag = new Map<string, ParsedCssRule[]>();
  const universal: ParsedCssRule[] = [];

  const pushBucket = (
    map: Map<string, ParsedCssRule[]>,
    key: string,
    rule: ParsedCssRule,
  ) => {
    const list = map.get(key);
    if (list === undefined) {
      map.set(key, [rule]);
    } else {
      list.push(rule);
    }
  };

  for (const rule of rules) {
    const bucket = extractRightmostRuleBucketKey(rule.selector);
    switch (bucket.kind) {
      case "id":
        pushBucket(byId, bucket.key, rule);
        break;
      case "class":
        pushBucket(byClass, bucket.key, rule);
        break;
      case "tag":
        pushBucket(byTag, bucket.key, rule);
        break;
      case "universal":
        universal.push(rule);
        break;
      default: {
        const _exhaustive: never = bucket;
        return _exhaustive;
      }
    }
  }
  return { byId, byClass, byTag, universal };
}

function collectCandidateRulesForElement(
  el: CssDomElement,
  index: RuleBucketIndex,
): readonly ParsedCssRule[] {
  const out: ParsedCssRule[] = [];
  if (index.universal.length > 0) {
    for (const rule of index.universal) {
      out.push(rule);
    }
  }
  if (index.byTag.size > 0) {
    const tagRules = index.byTag.get(el.tagName.toLowerCase());
    if (tagRules !== undefined) {
      for (const rule of tagRules) {
        out.push(rule);
      }
    }
  }
  if (index.byClass.size > 0) {
    const rawClass = el.getAttribute("class");
    if (rawClass !== null && rawClass.trim().length > 0) {
      const tokens = rawClass.trim().split(/\s+/);
      const seen = tokens.length > 1 ? new Set<string>() : null;
      for (const cls of tokens) {
        if (seen !== null) {
          if (seen.has(cls)) continue;
          seen.add(cls);
        }
        const classRules = index.byClass.get(cls);
        if (classRules !== undefined) {
          for (const rule of classRules) {
            out.push(rule);
          }
        }
      }
    }
  }
  if (index.byId.size > 0) {
    const rawId = el.getAttribute("id");
    if (rawId !== null && rawId.length > 0) {
      const idRules = index.byId.get(rawId);
      if (idRules !== undefined) {
        for (const rule of idRules) {
          out.push(rule);
        }
      }
    }
  }
  return out;
}

function cascadeElementDeclarations(
  el: CssDomElement,
  rules: readonly ParsedCssRule[] | RuleBucketIndex,
  onlyAncestorRelevant: boolean,
  allowedInlineProperties?: ReadonlySet<string>,
): {
  readonly customProps: ReadonlyMap<string, string>;
  readonly svgProps: ReadonlyMap<string, string>;
  readonly svgEntries: ReadonlyMap<string, CascadedValue>;
} {
  const customCandidates = new Map<string, CascadedValue[]>();
  const svgCandidates = new Map<string, CascadedValue[]>();

  const recordDecl = (decl: CssDeclaration, priority: CascadePriority) => {
    if (
      onlyAncestorRelevant &&
      !decl.isCustom &&
      decl.name !== "color" &&
      decl.name !== "font-size" &&
      decl.name !== "font"
    ) {
      return;
    }
    const target = decl.isCustom ? customCandidates : svgCandidates;
    const list = target.get(decl.name);
    if (list === undefined) {
      target.set(decl.name, [{ value: decl.value, priority }]);
    } else {
      list.push({ value: decl.value, priority });
    }
  };

  const candidateRules =
    "universal" in rules ? collectCandidateRulesForElement(el, rules) : rules;
  for (const rule of candidateRules) {
    if (!elementMatchesSelector(el, rule.selector)) continue;
    for (let declIdx = 0; declIdx < rule.declarations.length; declIdx += 1) {
      const decl = rule.declarations[declIdx];
      if (decl === undefined) continue;
      recordDecl(decl, {
        important: decl.important,
        inline: false,
        layerPath: rule.layerPath,
        specificity: rule.specificity,
        order: rule.order,
        declOrder: declIdx,
      });
    }
  }

  const inlineStyle = el.getAttribute("style");
  if (inlineStyle !== null && inlineStyle.trim().length > 0) {
    const inlineDecls = parseCssDeclarations(
      stripCssCommentsPreservingStrings(inlineStyle),
      !onlyAncestorRelevant && allowedInlineProperties === undefined,
      allowedInlineProperties,
    );
    let inlineOrder = 0;
    for (const decl of inlineDecls) {
      recordDecl(decl, {
        important: decl.important,
        inline: true,
        layerPath: null,
        specificity: [0, 0, 0],
        order: 0,
        declOrder: inlineOrder,
      });
      inlineOrder += 1;
    }
  }

  const customProps = new Map<string, string>();
  for (const [name, list] of customCandidates.entries()) {
    const winner = resolveCascadedWinner(list);
    if (winner !== undefined) {
      customProps.set(name, winner.value);
    }
  }
  const svgWins = new Map<string, CascadedValue>();
  const svgProps = new Map<string, string>();
  for (const [name, list] of svgCandidates.entries()) {
    const winner = resolveCascadedWinner(list);
    if (winner !== undefined) {
      svgWins.set(name, winner);
      svgProps.set(name, winner.value);
    }
  }
  return { customProps, svgProps, svgEntries: svgWins };
}

function expandDynamicFontShorthand(
  svgEntries: ReadonlyMap<string, CascadedValue>,
  vars: ReadonlyMap<string, string>,
  onlyFontSize: boolean,
): {
  readonly overrides: ReadonlyMap<string, string>;
  readonly cleared: ReadonlySet<string>;
} {
  const overrides = new Map<string, string>();
  const cleared = new Set<string>();
  const fontEntry = svgEntries.get("font");
  if (fontEntry === undefined) return { overrides, cleared };
  const resolvedFont = resolveVarFunctions(fontEntry.value, vars, 0, new Set());
  let longhands: readonly (readonly [string, string])[] | null = null;
  if (resolvedFont.unresolvedVarName === null) {
    const trimmedResolved = resolvedFont.value.trim();
    const lowerResolved = trimmedResolved.toLowerCase();
    if (CSS_WIDE_KEYWORDS.has(lowerResolved)) {
      longhands = FONT_SHORTHAND_LONGHANDS.map(
        (propName) => [propName, lowerResolved] as const,
      );
    } else {
      longhands = expandFontShorthand(trimmedResolved);
    }
  }
  if (longhands === null) {
    for (const propName of FONT_SHORTHAND_LONGHANDS) {
      if (onlyFontSize && propName !== "font-size") continue;
      const existing = svgEntries.get(propName);
      if (
        existing === undefined ||
        compareCascadePriority(fontEntry.priority, existing.priority) > 0
      ) {
        cleared.add(propName);
      }
    }
    return { overrides, cleared };
  }
  for (const [propName, propValue] of longhands) {
    if (onlyFontSize && propName !== "font-size") continue;
    const existing = svgEntries.get(propName);
    if (
      existing === undefined ||
      compareCascadePriority(fontEntry.priority, existing.priority) > 0
    ) {
      overrides.set(propName, propValue);
    }
  }
  return { overrides, cleared };
}

function isReadableOnWhite(color: string): boolean {
  const parsed = parseColorToRgba(color);
  if (parsed === null) return true;
  const [r, g, b, a] = parsed;
  if (a < 0.15) return false;
  const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  return luminance < 0.85;
}

const SVG_PATH_NUM_SOURCE =
  "[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?";

const SVG_SINGLE_LINE_PATH_RE = new RegExp(
  `^[Mm][\\s,]*(?:${SVG_PATH_NUM_SOURCE})(?:[\\s,]+|(?=[+-]))(?:${SVG_PATH_NUM_SOURCE})(?:(?:[\\s,]*[Ll][\\s,]*(?:${SVG_PATH_NUM_SOURCE})(?:[\\s,]+|(?=[+-]))(?:${SVG_PATH_NUM_SOURCE}))|(?:[\\s,]*[HhVv][\\s,]*(?:${SVG_PATH_NUM_SOURCE}))|(?:(?:[\\s,]+|(?=[+-]))(?:${SVG_PATH_NUM_SOURCE})(?:[\\s,]+|(?=[+-]))(?:${SVG_PATH_NUM_SOURCE})))$`,
);

function isZeroAreaLinePathElement(el: CssDomElement): boolean {
  const d = el.getAttribute("d")?.trim();
  if (d === undefined || d.length === 0) return false;
  return SVG_SINGLE_LINE_PATH_RE.test(d);
}

const SVG_NUMBER_TOKEN_RE =
  /[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?/g;

function isZeroAreaPolylineElement(el: CssDomElement): boolean {
  const points = el.getAttribute("points")?.trim();
  if (points === undefined || points.length === 0) return false;
  const matches = points.match(SVG_NUMBER_TOKEN_RE);
  return matches !== null && matches.length === 4;
}

function hasUsableColorAttr(value: string | null): boolean {
  return value !== null && value.trim().length > 0;
}

function collectStaticVarRefs(
  rawValue: string,
  out = new Set<string>(),
): Set<string> {
  if (!/var\(/i.test(rawValue)) {
    return out;
  }
  let i = 0;
  while (i < rawValue.length) {
    const ch = rawValue[i];
    if (ch === '"' || ch === "'") {
      const closeIdx = findClosedCssStringEnd(rawValue, i);
      if (closeIdx !== -1) {
        i = closeIdx + 1;
        continue;
      }
    }
    const rest = rawValue.slice(i);
    const prevCh = i > 0 ? (rawValue[i - 1] ?? "") : "";
    const boundaryOk = prevCh.length === 0 || !/[A-Za-z0-9_-]/.test(prevCh);
    const varMatch = boundaryOk ? /^var\(/i.exec(rest) : null;
    if (varMatch === null) {
      i += 1;
      continue;
    }
    const openIdx = i + varMatch[0].length - 1;
    const closeAfter = skipBalancedCssArgs(rawValue, openIdx);
    const hasClosingParen = rawValue[closeAfter - 1] === ")";
    const inner = rawValue.slice(
      openIdx + 1,
      hasClosingParen ? closeAfter - 1 : closeAfter,
    );
    i = closeAfter;
    const commaSplit = splitFirstTopLevelComma(inner);
    const varName = commaSplit.head.trim();
    if (varName.startsWith("--")) {
      out.add(varName);
    }
    if (commaSplit.tail !== null) {
      collectStaticVarRefs(commaSplit.tail, out);
    }
  }
  return out;
}

function isInStaticVarCycle(
  startName: string,
  depGraph: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  const initialDeps = depGraph.get(startName);
  if (initialDeps === undefined || initialDeps.size === 0) {
    return false;
  }
  const seen = new Set<string>();
  const stack = [...initialDeps];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    if (current === startName) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    const nextDeps = depGraph.get(current);
    if (nextDeps !== undefined) {
      for (const dep of nextDeps) {
        if (!seen.has(dep)) {
          stack.push(dep);
        }
      }
    }
  }
  return false;
}

function computeElementCustomProperties(
  parentVars: ReadonlyMap<string, string>,
  ownRawProps: ReadonlyMap<string, string>,
): Map<string, string> {
  if (ownRawProps.size === 0) {
    return new Map(parentVars);
  }
  const combinedLookup = new Map(parentVars);
  const ownActiveProps = new Map<string, string>();
  const computed = new Map(parentVars);
  for (const [name, rawVal] of ownRawProps.entries()) {
    const trimmed = rawVal.trim().toLowerCase();
    if (
      trimmed === "inherit" ||
      trimmed === "unset" ||
      trimmed === "revert" ||
      trimmed === "revert-layer"
    ) {
      continue;
    }
    if (trimmed === "initial") {
      combinedLookup.delete(name);
      computed.delete(name);
      continue;
    }
    combinedLookup.set(name, rawVal);
    ownActiveProps.set(name, rawVal);
  }
  const depGraph = new Map<string, ReadonlySet<string>>();
  for (const [name, rawVal] of ownActiveProps.entries()) {
    depGraph.set(name, collectStaticVarRefs(rawVal));
  }
  const cyclicVars = new Set<string>();
  for (const name of ownActiveProps.keys()) {
    if (isInStaticVarCycle(name, depGraph)) {
      cyclicVars.add(name);
    }
  }
  for (const cyclicName of cyclicVars) {
    combinedLookup.delete(cyclicName);
    computed.delete(cyclicName);
  }
  for (const [name, rawVal] of ownActiveProps.entries()) {
    if (cyclicVars.has(name)) {
      continue;
    }
    const resolved = resolveVarFunctions(
      rawVal,
      combinedLookup,
      0,
      new Set([name]),
    );
    if (resolved.unresolvedVarName !== null) {
      computed.delete(name);
      continue;
    }
    computed.set(name, resolved.value);
  }
  return computed;
}

function isLightTextFill(
  color: string,
  currentColorRgba: readonly [number, number, number, number],
): boolean {
  const parsed = parseColorToRgba(color, currentColorRgba);
  if (parsed === null) return false;
  const [r, g, b, a] = parsed;
  if (a <= 0.2) return false;
  const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  return luminance >= 0.65;
}

interface SvgClassFallbackCollector {
  hasLightText: boolean;
  readonly pendingShapes: {
    readonly cloneEl: CssDomElement;
    readonly props: Map<string, string>;
    readonly hadStroke: boolean;
  }[];
}

function normalizeElementColorValue(
  rawColor: string,
  inheritedColor: string | null,
): string | null {
  const lower = rawColor.trim().toLowerCase();
  if (
    lower === "currentcolor" ||
    lower === "inherit" ||
    lower === "unset" ||
    lower === "revert" ||
    lower === "revert-layer"
  ) {
    return inheritedColor;
  }
  if (lower === "initial") {
    return "#000000";
  }
  return rawColor;
}

const SVG_NON_RENDERED_DEF_TAGS = new Set([
  "defs",
  "symbol",
  "clippath",
  "mask",
  "marker",
  "pattern",
]);

function collectSvgUseTargetIds(svg: CssDomElement): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const useEl of svg.querySelectorAll("use")) {
    for (const attrName of useEl.getAttributeNames()) {
      const lowerAttr = attrName.toLowerCase();
      if (lowerAttr !== "href" && lowerAttr !== "xlink:href") continue;
      const rawRef = (useEl.getAttribute(attrName) ?? "").trim();
      if (rawRef.startsWith("#") && rawRef.length > 1) {
        ids.add(rawRef.slice(1));
      }
    }
  }
  return ids;
}

function resolveSvgTreeRecursive(
  origEl: CssDomElement,
  cloneEl: CssDomElement,
  rules: RuleBucketIndex,
  parentVars: ReadonlyMap<string, string>,
  inheritedFill: string | null,
  inheritedStroke: string | null,
  inheritedColor: string | null,
  rootFontSizePx: number,
  svgHasText: boolean,
  isRootSvg: boolean,
  fallbackCollector: SvgClassFallbackCollector,
  useTargetIds: ReadonlySet<string>,
  inDefinitionOrUseTarget: boolean,
): void {
  const tag = origEl.tagName.toLowerCase();
  if (
    tag === "style" ||
    tag === "template" ||
    tag === "noscript" ||
    tag === "foreignobject"
  ) {
    return;
  }
  const elId = (origEl.getAttribute("id") ?? "").trim();
  const isNonRenderedDefContainer = SVG_NON_RENDERED_DEF_TAGS.has(tag);
  const isUseTargetRoot = elId.length > 0 && useTargetIds.has(elId);
  const nextInDefOrUse =
    inDefinitionOrUseTarget || isNonRenderedDefContainer || isUseTargetRoot;
  const effectiveInheritedColor = isUseTargetRoot ? null : inheritedColor;
  const effectiveInheritedFill = isUseTargetRoot ? null : inheritedFill;
  const effectiveInheritedStroke = isUseTargetRoot ? null : inheritedStroke;

  const cascaded = cascadeElementDeclarations(origEl, rules, false);
  const elVars = computeElementCustomProperties(
    parentVars,
    cascaded.customProps,
  );

  const effectiveSvgProps = new Map<string, string>();
  for (const [propName, rawVal] of cascaded.svgProps.entries()) {
    if (propName === "font") continue;
    effectiveSvgProps.set(propName, rawVal);
  }
  const dynamicFont = expandDynamicFontShorthand(
    cascaded.svgEntries,
    elVars,
    false,
  );
  const clearedFontProps = new Set<string>(dynamicFont.cleared);
  for (const clearedProp of dynamicFont.cleared) {
    effectiveSvgProps.delete(clearedProp);
  }
  for (const [propName, rawVal] of dynamicFont.overrides.entries()) {
    effectiveSvgProps.set(propName, rawVal);
  }

  const inheritedColorRgba =
    (effectiveInheritedColor !== null
      ? parseColorToRgba(effectiveInheritedColor, DEFAULT_CURRENT_COLOR_RGBA)
      : null) ?? DEFAULT_CURRENT_COLOR_RGBA;

  const resolvedSvgProps = new Map<string, string>();
  const rawOwnColor = effectiveSvgProps.get("color");
  let ownColorCleared = false;
  if (rawOwnColor !== undefined) {
    const resolvedOwnColor = resolvePropertyValue(
      rawOwnColor,
      "color",
      tag,
      elVars,
      rootFontSizePx,
      inheritedColorRgba,
    );
    if (resolvedOwnColor !== null) {
      const normalizedOwnColor = normalizeElementColorValue(
        resolvedOwnColor,
        effectiveInheritedColor,
      );
      if (normalizedOwnColor !== null) {
        resolvedSvgProps.set("color", normalizedOwnColor);
      } else {
        ownColorCleared = true;
      }
    }
  }

  for (const attrName of cloneEl.getAttributeNames()) {
    if (attrName.toLowerCase() !== "color") continue;
    if (ownColorCleared) {
      cloneEl.removeAttribute(attrName);
      continue;
    }
    const rawAttr = cloneEl.getAttribute(attrName);
    if (rawAttr === null || rawAttr.trim().length === 0) continue;
    const normalizedAttrKeyword = normalizeElementColorValue(
      rawAttr,
      effectiveInheritedColor,
    );
    if (normalizedAttrKeyword !== rawAttr) {
      if (normalizedAttrKeyword !== null) {
        cloneEl.setAttribute(attrName, normalizedAttrKeyword);
      } else {
        cloneEl.removeAttribute(attrName);
      }
      continue;
    }
    if (
      /var\(/i.test(rawAttr) ||
      /(?:rgba?|hsla?|oklch|color-mix)\(/i.test(rawAttr) ||
      /^rebeccapurple$/i.test(rawAttr.trim())
    ) {
      const resolvedAttr = resolvePropertyValue(
        rawAttr,
        "color",
        tag,
        elVars,
        rootFontSizePx,
        inheritedColorRgba,
      );
      if (resolvedAttr !== null) {
        const normalizedResolved = normalizeElementColorValue(
          resolvedAttr,
          effectiveInheritedColor,
        );
        if (normalizedResolved !== null) {
          cloneEl.setAttribute(attrName, normalizedResolved);
        } else {
          cloneEl.removeAttribute(attrName);
        }
      } else {
        cloneEl.removeAttribute(attrName);
      }
    }
  }

  const initialAttrColor = cloneEl.getAttribute("color");
  const effectiveOwnColorStr =
    resolvedSvgProps.get("color") ??
    (hasUsableColorAttr(initialAttrColor) ? initialAttrColor : null) ??
    effectiveInheritedColor;
  const elementCurrentColorRgba =
    (effectiveOwnColorStr !== null
      ? parseColorToRgba(effectiveOwnColorStr, inheritedColorRgba)
      : null) ?? inheritedColorRgba;

  for (const [propName, rawVal] of effectiveSvgProps.entries()) {
    if (propName === "color") continue;
    if (FONT_SHORTHAND_LONGHAND_SET.has(propName)) {
      const lowerRaw = rawVal.trim().toLowerCase();
      if (
        lowerRaw === "inherit" ||
        lowerRaw === "unset" ||
        lowerRaw === "revert" ||
        lowerRaw === "revert-layer"
      ) {
        clearedFontProps.add(propName);
        continue;
      }
      if (lowerRaw === "initial") {
        const initialVal = FONT_INITIAL_VALUES[propName];
        if (initialVal !== undefined) {
          resolvedSvgProps.set(propName, initialVal);
        }
        continue;
      }
    }
    const resolved = resolvePropertyValue(
      rawVal,
      propName,
      tag,
      elVars,
      rootFontSizePx,
      elementCurrentColorRgba,
    );
    if (resolved !== null) {
      if (FONT_SHORTHAND_LONGHAND_SET.has(propName)) {
        const lowerResolved = resolved.trim().toLowerCase();
        if (
          lowerResolved === "inherit" ||
          lowerResolved === "unset" ||
          lowerResolved === "revert" ||
          lowerResolved === "revert-layer"
        ) {
          clearedFontProps.add(propName);
          continue;
        }
        if (lowerResolved === "initial") {
          const initialVal = FONT_INITIAL_VALUES[propName];
          if (initialVal !== undefined) {
            resolvedSvgProps.set(propName, initialVal);
          }
          continue;
        }
      }
      resolvedSvgProps.set(propName, resolved);
    } else if (FONT_SHORTHAND_LONGHAND_SET.has(propName)) {
      clearedFontProps.add(propName);
    }
  }
  for (const clearedProp of clearedFontProps) {
    if (cloneEl.hasAttribute(clearedProp)) {
      cloneEl.removeAttribute(clearedProp);
    }
  }

  for (const attrName of cloneEl.getAttributeNames()) {
    const lowerAttr = attrName.toLowerCase();
    if (lowerAttr === "color" || !PRESENTATION_ATTR_NAMES.has(lowerAttr)) {
      continue;
    }
    const rawAttr = cloneEl.getAttribute(attrName);
    if (rawAttr === null || rawAttr.trim().length === 0) continue;
    if (
      /var\(/i.test(rawAttr) ||
      /(?:rgba?|hsla?|oklch|color-mix)\(/i.test(rawAttr) ||
      (COLOR_PROPERTIES.has(lowerAttr) &&
        /^rebeccapurple$/i.test(rawAttr.trim())) ||
      (REM_LENGTH_PROPERTIES.has(lowerAttr) && /rem\b/i.test(rawAttr))
    ) {
      const resolvedAttr = resolvePropertyValue(
        rawAttr,
        lowerAttr,
        tag,
        elVars,
        rootFontSizePx,
        elementCurrentColorRgba,
      );
      if (resolvedAttr !== null) {
        cloneEl.setAttribute(attrName, resolvedAttr);
      } else {
        cloneEl.removeAttribute(attrName);
      }
    }
  }

  const attrFill = cloneEl.getAttribute("fill");
  const attrStroke = cloneEl.getAttribute("stroke");
  const attrColor = cloneEl.getAttribute("color");

  const effectiveFill =
    resolvedSvgProps.get("fill") ??
    (hasUsableColorAttr(attrFill) ? attrFill : null) ??
    effectiveInheritedFill;
  const effectiveStroke =
    resolvedSvgProps.get("stroke") ??
    (hasUsableColorAttr(attrStroke) ? attrStroke : null) ??
    effectiveInheritedStroke;

  if (
    (tag === "text" || tag === "tspan") &&
    effectiveFill !== null &&
    isLightTextFill(effectiveFill, elementCurrentColorRgba)
  ) {
    fallbackCollector.hasLightText = true;
  }

  const hasClass = (origEl.getAttribute("class") ?? "").trim().length > 0;
  if (hasClass && !nextInDefOrUse) {
    if (
      (tag === "rect" || tag === "circle" || tag === "ellipse") &&
      svgHasText &&
      effectiveFill === null
    ) {
      fallbackCollector.pendingShapes.push({
        cloneEl,
        props: resolvedSvgProps,
        hadStroke: effectiveStroke !== null,
      });
    } else if (
      (tag === "line" ||
        (tag === "polyline" && isZeroAreaPolylineElement(origEl)) ||
        (tag === "path" && isZeroAreaLinePathElement(origEl))) &&
      effectiveFill === null &&
      effectiveStroke === null
    ) {
      resolvedSvgProps.set("fill", "none");
      resolvedSvgProps.set("stroke", "#4b5563");
    } else if ((tag === "text" || tag === "tspan") && effectiveFill === null) {
      resolvedSvgProps.set("fill", "#111827");
    }
  }

  const nextColor =
    resolvedSvgProps.get("color") ??
    (hasUsableColorAttr(attrColor) ? attrColor : null) ??
    effectiveInheritedColor;

  if (
    isRootSvg &&
    !hasUsableColorAttr(attrColor) &&
    !resolvedSvgProps.has("color") &&
    effectiveInheritedColor !== null &&
    isReadableOnWhite(effectiveInheritedColor)
  ) {
    cloneEl.setAttribute("color", effectiveInheritedColor);
  }

  if (resolvedSvgProps.size > 0) {
    const serialized = Array.from(resolvedSvgProps.entries())
      .map(([name, val]) => `${name}: ${val}`)
      .join("; ");
    cloneEl.setAttribute("style", serialized);
  } else if (cloneEl.hasAttribute("style")) {
    cloneEl.removeAttribute("style");
  }

  const nextFill =
    resolvedSvgProps.get("fill") ??
    (hasUsableColorAttr(attrFill) ? attrFill : null) ??
    effectiveInheritedFill;
  const nextStroke =
    resolvedSvgProps.get("stroke") ??
    (hasUsableColorAttr(attrStroke) ? attrStroke : null) ??
    effectiveInheritedStroke;

  const childInheritedFill = isNonRenderedDefContainer ? null : nextFill;
  const childInheritedStroke = isNonRenderedDefContainer ? null : nextStroke;
  const childInheritedColor = isNonRenderedDefContainer ? null : nextColor;

  const origChildren: CssDomElement[] = [];
  for (const child of origEl.children) {
    origChildren.push(child);
  }
  const cloneChildren: CssDomElement[] = [];
  for (const child of cloneEl.children) {
    cloneChildren.push(child);
  }
  const count = Math.min(origChildren.length, cloneChildren.length);
  for (let i = 0; i < count; i += 1) {
    const origChild = origChildren[i];
    const cloneChild = cloneChildren[i];
    if (origChild === undefined || cloneChild === undefined) continue;
    resolveSvgTreeRecursive(
      origChild,
      cloneChild,
      rules,
      elVars,
      childInheritedFill,
      childInheritedStroke,
      childInheritedColor,
      rootFontSizePx,
      svgHasText,
      false,
      fallbackCollector,
      useTargetIds,
      nextInDefOrUse,
    );
  }
}

const XML_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;

const CANONICAL_SVG_TAGS = new Map<string, string>([
  ["clippath", "clipPath"],
  ["feblend", "feBlend"],
  ["fecolormatrix", "feColorMatrix"],
  ["fecomponenttransfer", "feComponentTransfer"],
  ["fecomposite", "feComposite"],
  ["feconvolvematrix", "feConvolveMatrix"],
  ["fediffuselighting", "feDiffuseLighting"],
  ["fedisplacementmap", "feDisplacementMap"],
  ["fedistantlight", "feDistantLight"],
  ["fedropshadow", "feDropShadow"],
  ["feflood", "feFlood"],
  ["fefunca", "feFuncA"],
  ["fefuncb", "feFuncB"],
  ["fefuncg", "feFuncG"],
  ["fefuncr", "feFuncR"],
  ["fegaussianblur", "feGaussianBlur"],
  ["femerge", "feMerge"],
  ["femergenode", "feMergeNode"],
  ["femorphology", "feMorphology"],
  ["feoffset", "feOffset"],
  ["fepointlight", "fePointLight"],
  ["fespecularlighting", "feSpecularLighting"],
  ["fespotlight", "feSpotLight"],
  ["fetile", "feTile"],
  ["feturbulence", "feTurbulence"],
  ["lineargradient", "linearGradient"],
  ["radialgradient", "radialGradient"],
  ["textpath", "textPath"],
]);

const CANONICAL_SVG_ATTRS = new Map<string, string>([
  ["basefrequency", "baseFrequency"],
  ["clippathunits", "clipPathUnits"],
  ["diffuseconstant", "diffuseConstant"],
  ["edgemode", "edgeMode"],
  ["filterunits", "filterUnits"],
  ["gradienttransform", "gradientTransform"],
  ["gradientunits", "gradientUnits"],
  ["kernelmatrix", "kernelMatrix"],
  ["lengthadjust", "lengthAdjust"],
  ["markerheight", "markerHeight"],
  ["markerunits", "markerUnits"],
  ["markerwidth", "markerWidth"],
  ["maskcontentunits", "maskContentUnits"],
  ["maskunits", "maskUnits"],
  ["numoctaves", "numOctaves"],
  ["pathlength", "pathLength"],
  ["patterncontentunits", "patternContentUnits"],
  ["patterntransform", "patternTransform"],
  ["patternunits", "patternUnits"],
  ["preservealpha", "preserveAlpha"],
  ["preserveaspectratio", "preserveAspectRatio"],
  ["primitiveunits", "primitiveUnits"],
  ["refx", "refX"],
  ["refy", "refY"],
  ["specularconstant", "specularConstant"],
  ["specularexponent", "specularExponent"],
  ["spreadmethod", "spreadMethod"],
  ["startoffset", "startOffset"],
  ["stddeviation", "stdDeviation"],
  ["surfacescale", "surfaceScale"],
  ["tablevalues", "tableValues"],
  ["textlength", "textLength"],
  ["viewbox", "viewBox"],
  ["xchannelselector", "xChannelSelector"],
  ["ychannelselector", "yChannelSelector"],
]);

function stripIllegalXmlChars(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (
      code <= 0x08 ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0xfffe ||
      code === 0xffff
    ) {
      continue;
    }
    out += raw[i] ?? "";
  }
  return out;
}

function escapeXmlText(raw: string): string {
  return stripIllegalXmlChars(raw)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeXmlAttr(raw: string): string {
  return escapeXmlText(raw).replace(/"/g, "&quot;");
}

function canonicalizeSvgTagName(rawTag: string): string {
  const lower = rawTag.toLowerCase();
  const mapped = CANONICAL_SVG_TAGS.get(lower);
  if (mapped !== undefined) return mapped;
  if (rawTag !== rawTag.toUpperCase() && rawTag !== lower) {
    return rawTag;
  }
  return lower;
}

function canonicalizeSvgAttrName(rawAttr: string): string {
  const lower = rawAttr.toLowerCase();
  const mapped = CANONICAL_SVG_ATTRS.get(lower);
  if (mapped !== undefined) return mapped;
  if (rawAttr !== rawAttr.toUpperCase() && rawAttr !== lower) {
    return rawAttr;
  }
  return lower;
}

function subtreeUsesXlinkPrefix(root: CssDomElement): boolean {
  const checkEl = (el: CssDomElement): boolean => {
    for (const name of el.getAttributeNames()) {
      if (name.toLowerCase().startsWith("xlink:")) {
        return true;
      }
    }
    return false;
  };
  if (checkEl(root)) return true;
  for (const desc of root.querySelectorAll("*")) {
    if (checkEl(desc)) return true;
  }
  return false;
}

function serializeSvgNodeRecursive(
  node: CssDomNode,
  declaredPrefixes: ReadonlySet<string>,
  autoDeclareXlink: boolean,
): string {
  if (node.nodeType === 3) {
    return escapeXmlText(node.nodeValue ?? "");
  }
  if (node.nodeType !== 1 || node.tagName === undefined) {
    return "";
  }
  const tagName = canonicalizeSvgTagName(node.tagName);
  const lowerTagName = tagName.toLowerCase();
  if (
    !XML_NAME_RE.test(tagName) ||
    lowerTagName === "template" ||
    lowerTagName === "noscript" ||
    lowerTagName === "style"
  ) {
    return "";
  }

  const nextPrefixes = new Set(declaredPrefixes);
  const rawNames = node.getAttributeNames?.() ?? [];
  for (const name of rawNames) {
    const lower = name.toLowerCase();
    if (lower.startsWith("xmlns:")) {
      const prefix = lower.slice("xmlns:".length);
      if (prefix.length > 0) {
        nextPrefixes.add(prefix);
      }
    }
  }
  if (autoDeclareXlink) {
    nextPrefixes.add("xlink");
  }

  const emittedAttrs = new Set<string>();
  const attrParts: string[] = [];
  for (const rawName of rawNames) {
    const attrName = canonicalizeSvgAttrName(rawName);
    if (!XML_NAME_RE.test(attrName)) continue;
    const colonIndex = attrName.indexOf(":");
    if (colonIndex >= 0) {
      const prefix = attrName.slice(0, colonIndex).toLowerCase();
      if (prefix !== "xml" && prefix !== "xmlns" && !nextPrefixes.has(prefix)) {
        continue;
      }
    }
    if (emittedAttrs.has(attrName)) continue;
    emittedAttrs.add(attrName);
    const val = node.getAttribute?.(rawName) ?? "";
    attrParts.push(`${attrName}="${escapeXmlAttr(val)}"`);
  }
  if (autoDeclareXlink && !emittedAttrs.has("xmlns:xlink")) {
    attrParts.push(`xmlns:xlink="http://www.w3.org/1999/xlink"`);
  }

  let childrenXml = "";
  if (node.childNodes !== undefined) {
    for (const child of node.childNodes) {
      childrenXml += serializeSvgNodeRecursive(child, nextPrefixes, false);
    }
  }

  const openTag =
    attrParts.length > 0 ? `<${tagName} ${attrParts.join(" ")}` : `<${tagName}`;
  return childrenXml.length === 0
    ? `${openTag} />`
    : `${openTag}>${childrenXml}</${tagName}>`;
}

export function serializeSvgElementToXml(svg: CssDomElement): string {
  const needsXlink =
    !svg.hasAttribute("xmlns:xlink") && subtreeUsesXlinkPrefix(svg);
  return serializeSvgNodeRecursive(
    {
      nodeType: 1,
      tagName: svg.tagName,
      childNodes: svg.childNodes,
      getAttribute: (name) => svg.getAttribute(name),
      getAttributeNames: () => svg.getAttributeNames(),
    },
    new Set(["xml", "xmlns"]),
    needsXlink,
  );
}

function isCssDomElement(node: unknown): node is CssDomElement {
  return (
    typeof node === "object" &&
    node !== null &&
    "outerHTML" in node &&
    "tagName" in node &&
    "children" in node &&
    "childNodes" in node &&
    "querySelectorAll" in node
  );
}

export function resolveInlineSvgMarkupInDocument(
  svg: CssDomElement,
  pageStylesheet: ParsedSvgStylesheet,
): string {
  const localCssChunks: string[] = [];
  let localRemaining = MAX_CSS_INPUT_CHARS;
  for (const styleEl of svg.querySelectorAll("style")) {
    if (localRemaining <= 0) break;
    if (pageStylesheet.parsedStyleElements.has(styleEl)) continue;
    if (!isStyleElementApplicable(styleEl)) continue;
    const text = styleEl.textContent ?? "";
    if (text.length === 0) continue;
    const slice = text.slice(0, localRemaining);
    localCssChunks.push(slice);
    localRemaining -= slice.length;
  }
  const localSheet =
    localCssChunks.length > 0
      ? parseStylesheetChunks(
          localCssChunks,
          pageStylesheet.nextOrder,
          pageStylesheet.parsedStyleElements,
          pageStylesheet.layerTree,
        )
      : {
          rules: [],
          ancestorRules: [],
          nextOrder: pageStylesheet.nextOrder,
          layerTree: pageStylesheet.layerTree,
          parsedStyleElements: pageStylesheet.parsedStyleElements,
        };

  const combinedRules =
    localSheet.rules.length > 0
      ? [...pageStylesheet.rules, ...localSheet.rules]
      : pageStylesheet.rules;
  const ancestorRules =
    localSheet.ancestorRules.length > 0
      ? [...pageStylesheet.ancestorRules, ...localSheet.ancestorRules]
      : pageStylesheet.ancestorRules;

  const ancestors: CssDomElement[] = [];
  let cursor = svg.parentElement;
  while (cursor !== null) {
    ancestors.push(cursor);
    cursor = cursor.parentElement;
  }
  ancestors.reverse();

  const cloneNode = svg.cloneNode(true);
  if (!isCssDomElement(cloneNode)) {
    return serializeSvgElementToXml(svg);
  }

  const aliasContext = prepareAttrSelectorAliases(
    svg,
    ancestors,
    combinedRules,
    ancestorRules,
  );
  const svgHasText = svg.querySelector("text, tspan") !== null;
  const fallbackCollector: SvgClassFallbackCollector = {
    hasLightText: false,
    pendingShapes: [],
  };

  try {
    let vars = new Map<string, string>();
    let inheritedColor: string | null = null;
    let rootFontSizePx = 16;
    for (const anc of ancestors) {
      const ancTag = anc.tagName.toLowerCase();
      const cascaded = cascadeElementDeclarations(
        anc,
        aliasContext.ancestorRules,
        true,
      );
      vars = computeElementCustomProperties(vars, cascaded.customProps);
      if (ancTag === "html" || anc.parentElement === null) {
        const dynamicFont = expandDynamicFontShorthand(
          cascaded.svgEntries,
          vars,
          true,
        );
        const rawRootFontSize = dynamicFont.cleared.has("font-size")
          ? undefined
          : (dynamicFont.overrides.get("font-size") ??
            cascaded.svgProps.get("font-size"));
        if (rawRootFontSize !== undefined) {
          const resolvedSize = resolvePropertyValue(
            rawRootFontSize,
            "font-size",
            ancTag,
            vars,
            16,
          );
          if (resolvedSize !== null) {
            const parsedRootPx = parseRootFontSizePx(resolvedSize);
            if (parsedRootPx !== null) {
              rootFontSizePx = parsedRootPx;
            }
          }
        }
      }
      const rawColor = cascaded.svgProps.get("color");
      if (rawColor !== undefined) {
        const parentColorRgba =
          (inheritedColor !== null
            ? parseColorToRgba(inheritedColor, DEFAULT_CURRENT_COLOR_RGBA)
            : null) ?? DEFAULT_CURRENT_COLOR_RGBA;
        const resolved = resolvePropertyValue(
          rawColor,
          "color",
          ancTag,
          vars,
          rootFontSizePx,
          parentColorRgba,
        );
        if (resolved !== null) {
          inheritedColor = normalizeElementColorValue(resolved, inheritedColor);
        }
      }
    }

    const combinedRuleIndex = buildRuleBucketIndex(aliasContext.combinedRules);
    const useTargetIds = collectSvgUseTargetIds(svg);
    resolveSvgTreeRecursive(
      svg,
      cloneNode,
      combinedRuleIndex,
      vars,
      null,
      null,
      inheritedColor,
      rootFontSizePx,
      svgHasText,
      true,
      fallbackCollector,
      useTargetIds,
      false,
    );
  } finally {
    aliasContext.cleanup();
  }
  if (!fallbackCollector.hasLightText) {
    for (const shape of fallbackCollector.pendingShapes) {
      shape.props.set("fill", "#f3f4f6");
      if (!shape.hadStroke) {
        shape.props.set("stroke", "#d1d5db");
      }
      const serialized = Array.from(shape.props.entries())
        .map(([name, val]) => `${name}: ${val}`)
        .join("; ");
      shape.cloneEl.setAttribute("style", serialized);
    }
  }
  const styleNodes: CssDomElement[] = [];
  for (const styleEl of cloneNode.querySelectorAll("style")) {
    styleNodes.push(styleEl);
  }
  for (const styleEl of styleNodes) {
    styleEl.remove();
  }
  return serializeSvgElementToXml(cloneNode);
}
