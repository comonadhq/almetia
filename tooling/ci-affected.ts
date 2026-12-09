import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative, resolve } from "node:path";
import { DB_TEST_PACKAGES } from "./ci-db-packages";

const ROOT = resolve(import.meta.dir, "..");
const DEFAULT_CONFIG_PATH = join(ROOT, "tooling/ci/full-suite-inputs.json");

const DB_TEST_PACKAGE_SET = new Set<string>(DB_TEST_PACKAGES);

const IGNORED_DIRS = new Set([
  "node_modules",
  "dist",
  ".next",
  ".turbo",
  "ios",
  "android",
  "coverage",
  ".git",
]);

const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);
const RESOLVE_CANDIDATES = [
  "",
  ".ts",
  ".tsx",
  ".ios.ts",
  ".ios.tsx",
  ".android.ts",
  ".android.tsx",
  ".native.ts",
  ".native.tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  "/index.ts",
  "/index.tsx",
  "/index.ios.ts",
  "/index.ios.tsx",
  "/index.android.ts",
  "/index.android.tsx",
  "/index.native.ts",
  "/index.native.tsx",
  "/index.js",
  "/index.mjs",
  "/index.cjs",
] as const;

export interface FullSuiteInputsConfig {
  readonly version: 1;
  readonly fullSuiteGlobs: readonly string[];
  readonly sourceCodeGlobs: readonly string[];
  readonly uiSharedGlobs: readonly string[];
  readonly uiSpecGlobs: Readonly<Record<string, readonly string[]>>;
  readonly pathTestMap: Readonly<Record<string, readonly string[]>>;
}

export interface AffectedSelectionInput {
  readonly eventName: string;
  readonly changedFiles: readonly string[];
  readonly allUnitFiles: readonly string[];
  readonly allDbFiles: readonly string[];
  readonly allUiFiles: readonly string[];
  readonly allStorageFiles?: readonly string[] | undefined;
  readonly config: FullSuiteInputsConfig;
  readonly reverseImportGraph: ReadonlyMap<string, ReadonlySet<string>>;
  readonly packageFilesByDir?: ReadonlyMap<string, readonly string[]>;
}

export type AffectedSelectionResult =
  | {
      readonly ok: true;
      readonly mode: "full" | "affected";
      readonly reason: string;
      readonly unitFiles: readonly string[];
      readonly dbFiles: readonly string[];
      readonly uiFiles: readonly string[];
      readonly storageFiles: readonly string[];
    }
  | {
      readonly ok: false;
      readonly mode: "affected";
      readonly reason: "no-test-selected";
      readonly unmatchedSourceFiles: readonly string[];
      readonly unitFiles: readonly string[];
      readonly dbFiles: readonly string[];
      readonly uiFiles: readonly string[];
      readonly storageFiles: readonly string[];
    }
  | {
      readonly ok: false;
      readonly mode: "full";
      readonly reason: "empty-storage-suite";
      readonly unmatchedSourceFiles: readonly string[];
      readonly unitFiles: readonly string[];
      readonly dbFiles: readonly string[];
      readonly uiFiles: readonly string[];
      readonly storageFiles: readonly string[];
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStringArray(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value)) {
    throw new Error(`Expected array for ${field}`);
  }
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0) {
      throw new Error(`Expected non-empty string in ${field}`);
    }
    out.push(entry);
  }
  return out;
}

export function parseFullSuiteInputsConfig(
  raw: unknown,
): FullSuiteInputsConfig {
  if (!isRecord(raw)) {
    throw new Error("full-suite-inputs config must be an object");
  }
  if (raw.version !== 1) {
    throw new Error("full-suite-inputs config version must be 1");
  }
  const fullSuiteGlobs = parseStringArray(raw.fullSuiteGlobs, "fullSuiteGlobs");
  const sourceCodeGlobs = parseStringArray(
    raw.sourceCodeGlobs,
    "sourceCodeGlobs",
  );
  const uiSharedGlobs = parseStringArray(raw.uiSharedGlobs, "uiSharedGlobs");
  if (!isRecord(raw.uiSpecGlobs)) {
    throw new Error("Expected object for uiSpecGlobs");
  }
  const uiSpecGlobs: Record<string, readonly string[]> = {};
  for (const [specPath, globs] of Object.entries(raw.uiSpecGlobs)) {
    uiSpecGlobs[specPath] = parseStringArray(globs, `uiSpecGlobs.${specPath}`);
  }
  const pathTestMap: Record<string, readonly string[]> = {};
  if (raw.pathTestMap !== undefined) {
    if (!isRecord(raw.pathTestMap)) {
      throw new Error("Expected object for pathTestMap");
    }
    for (const [globPattern, tests] of Object.entries(raw.pathTestMap)) {
      pathTestMap[globPattern] = parseStringArray(
        tests,
        `pathTestMap.${globPattern}`,
      );
    }
  }
  return {
    version: 1,
    fullSuiteGlobs,
    sourceCodeGlobs,
    uiSharedGlobs,
    uiSpecGlobs,
    pathTestMap,
  };
}

export function loadFullSuiteInputsConfig(
  configPath: string = DEFAULT_CONFIG_PATH,
): FullSuiteInputsConfig {
  return parseFullSuiteInputsConfig(
    JSON.parse(readFileSync(configPath, "utf8")),
  );
}

export function toPosixPath(filePath: string): string {
  return filePath.replaceAll("\\", "/");
}

export function matchesAnyGlob(
  filePath: string,
  globs: readonly string[],
): boolean {
  const normalized = toPosixPath(filePath);
  for (const pattern of globs) {
    if (new Bun.Glob(pattern).match(normalized)) {
      return true;
    }
  }
  return false;
}

interface WorkspacePackageInfo {
  readonly name: string;
  readonly relDir: string;
  readonly hasTestScript: boolean;
  readonly exportsMap: ReadonlyMap<string, string>;
}

function extractExportTarget(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (isRecord(value)) {
    for (const key of ["bun", "import", "default", "types"]) {
      const candidate = value[key];
      if (typeof candidate === "string") return candidate;
    }
  }
  return undefined;
}

function discoverWorkspacePackages(
  rootDir: string,
): readonly WorkspacePackageInfo[] {
  const packages: WorkspacePackageInfo[] = [];
  const manifestDirs: string[] = [];

  for (const parent of ["apps", "packages"]) {
    const absParent = join(rootDir, parent);
    if (!existsSync(absParent)) continue;
    for (const entry of readdirSync(absParent).sort()) {
      const relDir = `${parent}/${entry}`;
      if (existsSync(join(rootDir, relDir, "package.json"))) {
        manifestDirs.push(relDir);
      }
    }
  }
  if (existsSync(join(rootDir, "tooling/package.json"))) {
    manifestDirs.push("tooling");
  }

  for (const relDir of manifestDirs) {
    const raw: unknown = JSON.parse(
      readFileSync(join(rootDir, relDir, "package.json"), "utf8"),
    );
    if (!isRecord(raw) || typeof raw.name !== "string") continue;
    const scripts = isRecord(raw.scripts) ? raw.scripts : undefined;
    const hasTestScript = typeof scripts?.test === "string";

    const exportsMap = new Map<string, string>();
    if (isRecord(raw.exports)) {
      for (const [subpath, targetValue] of Object.entries(raw.exports)) {
        const target = extractExportTarget(targetValue);
        if (target === undefined) continue;
        const specifier =
          subpath === "."
            ? raw.name
            : `${raw.name}/${subpath.replace(/^\.\//, "")}`;
        exportsMap.set(specifier, toPosixPath(normalize(join(relDir, target))));
      }
    }
    if (!exportsMap.has(raw.name)) {
      const fallbackMain =
        typeof raw.main === "string"
          ? toPosixPath(normalize(join(relDir, raw.main)))
          : `${relDir}/src/index.ts`;
      exportsMap.set(raw.name, fallbackMain);
    }

    packages.push({
      name: raw.name,
      relDir,
      hasTestScript,
      exportsMap,
    });
  }
  return packages;
}

function collectFiles(
  absDir: string,
  rootDir: string,
  predicate: (name: string) => boolean,
  out: string[],
): void {
  if (!existsSync(absDir)) return;
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      collectFiles(join(absDir, entry.name), rootDir, predicate, out);
    } else if (entry.isFile() && predicate(entry.name)) {
      out.push(toPosixPath(relative(rootDir, join(absDir, entry.name))));
    }
  }
}

function hasCodeExtension(name: string): boolean {
  for (const ext of CODE_EXTENSIONS) {
    if (name.endsWith(ext)) return true;
  }
  return false;
}

function resolveImportTargets(
  importerRel: string,
  specifier: string,
  knownFiles: ReadonlySet<string>,
  workspaceExports: ReadonlyMap<string, string>,
  workspacePkgDirs: ReadonlyMap<string, string>,
): readonly string[] {
  const tryBase = (baseRel: string): readonly string[] => {
    const cleaned = toPosixPath(normalize(baseRel)).replace(/^\.\//, "");
    const stripped = cleaned.replace(/\.(js|jsx|mjs|cjs)$/, "");
    const matches: string[] = [];
    const seen = new Set<string>();
    for (const base of stripped === cleaned ? [cleaned] : [cleaned, stripped]) {
      for (const suffix of RESOLVE_CANDIDATES) {
        const candidate = `${base}${suffix}`;
        if (knownFiles.has(candidate) && !seen.has(candidate)) {
          seen.add(candidate);
          matches.push(candidate);
        }
      }
    }
    return matches;
  };

  if (specifier.startsWith(".")) {
    return tryBase(join(dirname(importerRel), specifier));
  }

  if (specifier.startsWith("@/")) {
    const parts = importerRel.split("/");
    const appDir =
      parts[0] === "apps" && parts[1] !== undefined
        ? `apps/${parts[1]}`
        : undefined;
    if (appDir !== undefined) {
      return tryBase(`${appDir}/src/${specifier.slice(2)}`);
    }
  }

  const directExport = workspaceExports.get(specifier);
  if (directExport !== undefined) {
    const resolved = tryBase(directExport);
    if (resolved.length > 0) return resolved;
  }

  for (const [pkgName, pkgDir] of workspacePkgDirs.entries()) {
    if (specifier.startsWith(`${pkgName}/`)) {
      const rest = specifier.slice(pkgName.length + 1);
      const fromRoot = tryBase(`${pkgDir}/${rest}`);
      if (fromRoot.length > 0) return fromRoot;
      const fromSrc = tryBase(`${pkgDir}/src/${rest}`);
      if (fromSrc.length > 0) return fromSrc;
    }
  }

  return [];
}

export function buildReverseImportGraph(rootDir: string = ROOT): {
  readonly reverseImportGraph: ReadonlyMap<string, ReadonlySet<string>>;
  readonly allUnitFiles: readonly string[];
  readonly allDbFiles: readonly string[];
  readonly allUiFiles: readonly string[];
  readonly allStorageFiles: readonly string[];
  readonly packageFilesByDir: ReadonlyMap<string, readonly string[]>;
} {
  const packages = discoverWorkspacePackages(rootDir);
  const workspaceExports = new Map<string, string>();
  const workspacePkgDirs = new Map<string, string>();
  const allUnitFiles: string[] = [];
  const allDbFiles: string[] = [];
  const allStorageFiles: string[] = [];
  const allCodeFiles: string[] = [];
  const packageFilesByDir = new Map<string, readonly string[]>();

  for (const pkg of packages) {
    workspacePkgDirs.set(pkg.name, pkg.relDir);
    for (const [spec, target] of pkg.exportsMap.entries()) {
      workspaceExports.set(spec, target);
    }
    const pkgCodeFiles: string[] = [];
    collectFiles(
      join(rootDir, pkg.relDir),
      rootDir,
      hasCodeExtension,
      pkgCodeFiles,
    );
    for (const f of pkgCodeFiles) {
      allCodeFiles.push(f);
    }
    const pkgTests = pkgCodeFiles
      .filter(
        (f) =>
          !f.endsWith(".storage.test.ts") &&
          (f.endsWith(".test.ts") || f.endsWith(".test.tsx")),
      )
      .sort();
    packageFilesByDir.set(pkg.relDir, pkgTests);
    if (pkg.hasTestScript) {
      const bucket = DB_TEST_PACKAGE_SET.has(pkg.name)
        ? allDbFiles
        : allUnitFiles;
      for (const t of pkgTests) {
        bucket.push(t);
      }
    }
  }

  collectFiles(
    join(rootDir, "tooling/storage"),
    rootDir,
    (name) => name.endsWith(".storage.test.ts"),
    allStorageFiles,
  );

  const allUiFiles: string[] = [];
  collectFiles(
    join(rootDir, "tooling/e2e"),
    rootDir,
    (name) => name.startsWith("ui-smoke") && name.endsWith(".spec.ts"),
    allUiFiles,
  );

  const knownFiles = new Set(allCodeFiles);
  const reverse = new Map<string, Set<string>>();
  const transpilers = {
    ts: new Bun.Transpiler({ loader: "ts" }),
    tsx: new Bun.Transpiler({ loader: "tsx" }),
    js: new Bun.Transpiler({ loader: "js" }),
    jsx: new Bun.Transpiler({ loader: "jsx" }),
  };

  for (const fileRel of allCodeFiles) {
    const source = readFileSync(join(rootDir, fileRel), "utf8");
    const transpiler = fileRel.endsWith(".tsx")
      ? transpilers.tsx
      : fileRel.endsWith(".jsx")
        ? transpilers.jsx
        : fileRel.endsWith(".js") ||
            fileRel.endsWith(".mjs") ||
            fileRel.endsWith(".cjs")
          ? transpilers.js
          : transpilers.ts;
    const imports = transpiler.scanImports(source);
    for (const entry of imports) {
      const targets = resolveImportTargets(
        fileRel,
        entry.path,
        knownFiles,
        workspaceExports,
        workspacePkgDirs,
      );
      for (const target of targets) {
        if (target === fileRel) continue;
        let importers = reverse.get(target);
        if (importers === undefined) {
          importers = new Set<string>();
          reverse.set(target, importers);
        }
        importers.add(fileRel);
      }
    }
  }

  return {
    reverseImportGraph: reverse,
    allUnitFiles: allUnitFiles.sort(),
    allDbFiles: allDbFiles.sort(),
    allUiFiles: allUiFiles.sort(),
    allStorageFiles: allStorageFiles.sort(),
    packageFilesByDir,
  };
}

export function selectAffectedTests(
  input: AffectedSelectionInput,
): AffectedSelectionResult {
  const allStorageFiles = input.allStorageFiles ?? [];
  const makeFullResult = (reason: string): AffectedSelectionResult => {
    if (allStorageFiles.length === 0) {
      return {
        ok: false,
        mode: "full",
        reason: "empty-storage-suite",
        unmatchedSourceFiles: [],
        unitFiles: [...input.allUnitFiles].sort(),
        dbFiles: [...input.allDbFiles].sort(),
        uiFiles: [...input.allUiFiles].sort(),
        storageFiles: [],
      };
    }
    return {
      ok: true,
      mode: "full",
      reason,
      unitFiles: [...input.allUnitFiles].sort(),
      dbFiles: [...input.allDbFiles].sort(),
      uiFiles: [...input.allUiFiles].sort(),
      storageFiles: [...allStorageFiles].sort(),
    };
  };

  if (input.eventName !== "pull_request") {
    return makeFullResult(`event:${input.eventName}`);
  }

  const normalizedChanged = [
    ...new Set(input.changedFiles.map(toPosixPath)),
  ].sort();

  for (const changedFile of normalizedChanged) {
    if (matchesAnyGlob(changedFile, input.config.fullSuiteGlobs)) {
      return makeFullResult(`full-suite-trigger:${changedFile}`);
    }
  }

  const reachable = new Set<string>();
  const queue: string[] = [];
  for (const file of normalizedChanged) {
    reachable.add(file);
    queue.push(file);
  }
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) continue;
    const importers = input.reverseImportGraph.get(current);
    if (importers === undefined) continue;
    for (const importer of importers) {
      if (!reachable.has(importer)) {
        reachable.add(importer);
        queue.push(importer);
      }
    }
  }

  if (input.packageFilesByDir !== undefined) {
    for (const changedFile of normalizedChanged) {
      if (changedFile.endsWith(".css") || changedFile.endsWith(".sql")) {
        for (const [pkgDir, pkgTests] of input.packageFilesByDir.entries()) {
          if (changedFile.startsWith(`${pkgDir}/`)) {
            for (const t of pkgTests) {
              reachable.add(t);
            }
          }
        }
      }
    }
  }

  for (const [globPattern, mappedTests] of Object.entries(
    input.config.pathTestMap,
  )) {
    const matcher = new Bun.Glob(globPattern);
    if (normalizedChanged.some((file) => matcher.match(file))) {
      for (const mappedTest of mappedTests) {
        reachable.add(mappedTest);
      }
    }
  }

  const unitFiles = input.allUnitFiles.filter((f) => reachable.has(f)).sort();
  const dbFiles = input.allDbFiles.filter((f) => reachable.has(f)).sort();
  const storageFiles = allStorageFiles.filter((f) => reachable.has(f)).sort();

  const reachableList = [...reachable];
  const triggersAllUi = reachableList.some((file) =>
    matchesAnyGlob(file, input.config.uiSharedGlobs),
  );
  const uiFiles = triggersAllUi
    ? [...input.allUiFiles].sort()
    : input.allUiFiles
        .filter((specFile) => {
          if (reachable.has(specFile)) return true;
          const globs = input.config.uiSpecGlobs[specFile] ?? [];
          return reachableList.some((file) => matchesAnyGlob(file, globs));
        })
        .sort();

  const knownTestFiles = new Set([
    ...input.allUnitFiles,
    ...input.allDbFiles,
    ...input.allUiFiles,
    ...allStorageFiles,
  ]);
  const changedSourceFiles = normalizedChanged.filter(
    (file) =>
      matchesAnyGlob(file, input.config.sourceCodeGlobs) &&
      !knownTestFiles.has(file),
  );
  const totalSelected =
    unitFiles.length + dbFiles.length + uiFiles.length + storageFiles.length;

  if (changedSourceFiles.length > 0 && totalSelected === 0) {
    return {
      ok: false,
      mode: "affected",
      reason: "no-test-selected",
      unmatchedSourceFiles: changedSourceFiles,
      unitFiles: [],
      dbFiles: [],
      uiFiles: [],
      storageFiles: [],
    };
  }

  return {
    ok: true,
    mode: "affected",
    reason: `affected:${String(totalSelected)}-files`,
    unitFiles,
    dbFiles,
    uiFiles,
    storageFiles,
  };
}

export function readGitChangedFiles(
  baseRef: string,
  rootDir: string,
): readonly string[] {
  const mergeBaseProc = Bun.spawnSync(["git", "merge-base", baseRef, "HEAD"], {
    cwd: rootDir,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (mergeBaseProc.exitCode !== 0) {
    throw new Error(
      `git merge-base ${baseRef} HEAD failed: ${mergeBaseProc.stderr.toString("utf8").trim()}`,
    );
  }
  const mergeBase = mergeBaseProc.stdout.toString("utf8").trim();
  const diffProc = Bun.spawnSync(
    ["git", "diff", "--name-only", "--no-renames", "-z", `${mergeBase}...HEAD`],
    { cwd: rootDir, stdout: "pipe", stderr: "pipe" },
  );
  if (diffProc.exitCode !== 0) {
    throw new Error(
      `git diff --name-only -z failed: ${diffProc.stderr.toString("utf8").trim()}`,
    );
  }
  return diffProc.stdout
    .toString("utf8")
    .split("\0")
    .filter((line) => line.length > 0);
}

function readFlag(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  return argv[index + 1];
}

function encodeFileList(files: readonly string[]): string {
  return Buffer.from(JSON.stringify(files), "utf8").toString("base64");
}

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  const eventName =
    readFlag(argv, "--event") ??
    process.env.GITHUB_EVENT_NAME ??
    "pull_request";
  const baseRef = readFlag(argv, "--base") ?? "origin/main";
  const configPath = readFlag(argv, "--config") ?? DEFAULT_CONFIG_PATH;
  const githubOutputPath = readFlag(argv, "--github-output");

  const config = loadFullSuiteInputsConfig(configPath);
  const graph = buildReverseImportGraph(ROOT);
  const changedFiles =
    eventName === "pull_request" ? readGitChangedFiles(baseRef, ROOT) : [];

  const selection = selectAffectedTests({
    eventName,
    changedFiles,
    allUnitFiles: graph.allUnitFiles,
    allDbFiles: graph.allDbFiles,
    allUiFiles: graph.allUiFiles,
    allStorageFiles: graph.allStorageFiles,
    config,
    reverseImportGraph: graph.reverseImportGraph,
    packageFilesByDir: graph.packageFilesByDir,
  });

  process.stdout.write(`${JSON.stringify(selection, null, 2)}\n`);

  if (!selection.ok) {
    const detail =
      selection.reason === "empty-storage-suite"
        ? "FAIL-SAFE GUARD: full CI run discovered 0 storage test files under tooling/storage/*.storage.test.ts.\n"
        : `FAIL-SAFE GUARD: source files changed (${selection.unmatchedSourceFiles.join(", ")}) selected 0 tests. Add test coverage or add the path to tooling/ci/full-suite-inputs.json.\n`;
    process.stderr.write(detail);
    process.exit(1);
  }

  if (githubOutputPath !== undefined && githubOutputPath.length > 0) {
    const lines = [
      `mode=${selection.mode}`,
      `reason=${selection.reason}`,
      `run_unit=${selection.unitFiles.length > 0 ? "true" : "false"}`,
      `run_db=${selection.dbFiles.length > 0 ? "true" : "false"}`,
      `run_ui=${selection.uiFiles.length > 0 ? "true" : "false"}`,
      `run_storage=${selection.storageFiles.length > 0 ? "true" : "false"}`,
      `unit_files_b64=${encodeFileList(selection.unitFiles)}`,
      `db_files_b64=${encodeFileList(selection.dbFiles)}`,
      `ui_files_b64=${encodeFileList(selection.uiFiles)}`,
      `storage_files_b64=${encodeFileList(selection.storageFiles)}`,
    ];
    appendFileSync(githubOutputPath, `${lines.join("\n")}\n`, "utf8");
  }
}
