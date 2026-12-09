import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

const CLIENT_PREFIXES = [
  "apps/app/",
  "apps/web/",
  "apps/docs/",
  "apps/mobile/",
  "apps/extension/",
  "apps/desktop/src/renderer/",
  "packages/ui/",
] as const;

const FORBIDDEN_CLIENT_IMPORTS = [
  /^effect(?:\/|$)/,
  /^@almetia\/runtime(?:\/|$)/,
  /^@almetia\/db(?:\/|$)/,
] as const;

const IOS_ONLY_SWIFT_UI_IMPORT = /^@expo\/ui\/swift-ui(?:\/|$)/;

const IMPORT_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|(?:import|require)\(\s*["']([^"']+)["']\s*\)/g;

export interface BoundaryViolation {
  readonly file: string;
  readonly specifier: string;
  readonly reason: string;
}

function walkTsFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    if (
      entry === "node_modules" ||
      entry === ".next" ||
      entry === "dist" ||
      entry === ".turbo"
    ) {
      continue;
    }
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walkTsFiles(full, out);
    } else if (/\.(ts|tsx|mts|cts)$/.test(entry)) {
      out.push(full);
    }
  }
}

export function checkBoundaries(rootDir: string = ROOT): {
  readonly ok: boolean;
  readonly violations: readonly BoundaryViolation[];
} {
  const files: string[] = [];
  for (const prefix of CLIENT_PREFIXES) {
    walkTsFiles(join(rootDir, prefix), files);
  }

  const violations: BoundaryViolation[] = [];
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    const rel = relative(rootDir, file).replaceAll("\\", "/");
    let match: RegExpExecArray | null;
    IMPORT_RE.lastIndex = 0;
    while ((match = IMPORT_RE.exec(content)) !== null) {
      const specifier = match[1] ?? match[2];
      if (specifier === undefined) continue;
      for (const pattern of FORBIDDEN_CLIENT_IMPORTS) {
        if (pattern.test(specifier)) {
          violations.push({
            file: rel,
            specifier,
            reason:
              "Client apps and UI packages must not import effect, @almetia/runtime, or @almetia/db (ADR 0002)",
          });
        }
      }
      if (
        IOS_ONLY_SWIFT_UI_IMPORT.test(specifier) &&
        !rel.endsWith(".ios.tsx")
      ) {
        violations.push({
          file: rel,
          specifier,
          reason:
            "@expo/ui/swift-ui imports must stay strictly inside .ios.tsx adapters (ADR 0014 D4)",
        });
      }
    }
  }

  return { ok: violations.length === 0, violations };
}

if (import.meta.main) {
  const verdict = checkBoundaries();
  if (!verdict.ok) {
    for (const v of verdict.violations) {
      process.stderr.write(
        `boundaries FAIL: ${v.file} imports "${v.specifier}" — ${v.reason}\n`,
      );
    }
    process.exit(1);
  }
  process.stdout.write("boundaries PASS: zero forbidden client imports.\n");
}
