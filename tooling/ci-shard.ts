import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { z } from "zod";
import {
  discoverTestableWorkspacePackages,
  partitionWorkspaceTestPackages,
  resolveTurboTestConcurrency,
} from "./ci-workflow";

const ROOT = resolve(import.meta.dir, "..");
const DEFAULT_TIMINGS_PATH = join(ROOT, "tooling/ci/test-timings.json");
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

export type ShardSuite = "unit" | "db" | "ui" | "storage";

export const TestTimingsFileSchema = z.object({
  version: z.literal(1),
  files: z.record(z.string(), z.number().positive()),
});

export type TestTimingsFile = z.infer<typeof TestTimingsFileSchema>;

export const ShardReportSchema = z.object({
  suite: z.enum(["unit", "db", "ui", "storage"]),
  shardIndex: z.number().int().positive(),
  shardCount: z.number().int().positive(),
  wallDurationMs: z.number().nonnegative(),
  files: z.array(z.string()),
  fileDurationsMs: z.record(z.string(), z.number().positive()),
});

export type ShardReport = z.infer<typeof ShardReportSchema>;

export interface ShardAssignment {
  readonly shardIndex: number;
  readonly files: readonly string[];
  readonly estimatedMs: number;
}

export interface ShardVerificationResult {
  readonly coverageOk: boolean;
  readonly balanceOk: boolean;
  readonly missing: readonly string[];
  readonly duplicates: readonly string[];
  readonly totalExpected: number;
  readonly totalExecuted: number;
  readonly shardDurationsMs: readonly number[];
  readonly meanDurationMs: number;
  readonly maxDurationMs: number;
  readonly imbalanceRatio: number;
}

const PackageManifestSchema = z.object({
  name: z.string().min(1),
  scripts: z.record(z.string(), z.string()).optional(),
});

const BunTimingsFileSchema = z.object({
  version: z.number().int().positive().optional(),
  files: z.record(z.string(), z.number().nonnegative()),
});

const PlaywrightResultSchema = z.object({
  duration: z.number().nonnegative().optional(),
});

const PlaywrightTestSchema = z.object({
  results: z.array(PlaywrightResultSchema).optional(),
});

const PlaywrightSpecSchema = z.object({
  file: z.string().optional(),
  tests: z.array(PlaywrightTestSchema).optional(),
});

interface PlaywrightSuiteNode {
  readonly file?: string | undefined;
  readonly specs?: readonly z.infer<typeof PlaywrightSpecSchema>[] | undefined;
  readonly suites?: readonly PlaywrightSuiteNode[] | undefined;
}

const PlaywrightSuiteSchema: z.ZodType<PlaywrightSuiteNode> = z.lazy(() =>
  z.object({
    file: z.string().optional(),
    specs: z.array(PlaywrightSpecSchema).optional(),
    suites: z.array(PlaywrightSuiteSchema).optional(),
  }),
);

const PlaywrightReportSchema = z.object({
  suites: z.array(PlaywrightSuiteSchema).optional(),
});

export function toPosixPath(filePath: string): string {
  return filePath.replaceAll("\\", "/");
}

export function estimateFileDurationMs(
  filePath: string,
  timings: Readonly<Record<string, number>>,
  sizeBytes: number,
): number {
  const recorded = timings[filePath];
  if (recorded !== undefined && Number.isFinite(recorded) && recorded > 0) {
    return recorded;
  }
  return Math.max(1, Math.round(sizeBytes * 0.05));
}

export function assignShards(
  files: readonly string[],
  shardCount: number,
  timings: Readonly<Record<string, number>>,
  sizeLookup: (filePath: string) => number,
): readonly ShardAssignment[] {
  if (!Number.isInteger(shardCount) || shardCount < 1) {
    throw new Error(`Invalid shard count: ${String(shardCount)}`);
  }

  const uniqueFiles = [...new Set(files)];
  const weighted = uniqueFiles
    .map((file) => ({
      file,
      weight: estimateFileDurationMs(file, timings, sizeLookup(file)),
    }))
    .sort((a, b) => b.weight - a.weight || a.file.localeCompare(b.file));

  const buckets: {
    shardIndex: number;
    files: string[];
    estimatedMs: number;
  }[] = [];
  for (let i = 0; i < shardCount; i += 1) {
    buckets.push({ shardIndex: i + 1, files: [], estimatedMs: 0 });
  }

  for (const item of weighted) {
    let target = buckets[0];
    if (target === undefined) {
      throw new Error("Shard bucket initialization failed");
    }
    for (const candidate of buckets) {
      if (
        candidate.estimatedMs < target.estimatedMs ||
        (candidate.estimatedMs === target.estimatedMs &&
          candidate.shardIndex < target.shardIndex)
      ) {
        target = candidate;
      }
    }
    target.files.push(item.file);
    target.estimatedMs += item.weight;
  }

  return buckets.map((bucket) => ({
    shardIndex: bucket.shardIndex,
    files: [...bucket.files].sort(),
    estimatedMs: bucket.estimatedMs,
  }));
}

export function mergeTimingsRunningAverage(
  existing: Readonly<Record<string, number>>,
  measured: Readonly<Record<string, number>>,
): Record<string, number> {
  const merged = new Map<string, number>(Object.entries(existing));
  for (const [file, durationMs] of Object.entries(measured)) {
    if (!Number.isFinite(durationMs) || durationMs <= 0) continue;
    const prev = merged.get(file);
    const next =
      prev !== undefined
        ? Math.max(1, Math.round((prev + durationMs) / 2))
        : Math.max(1, Math.round(durationMs));
    merged.set(file, next);
  }
  const sorted: Record<string, number> = {};
  for (const key of [...merged.keys()].sort()) {
    const val = merged.get(key);
    if (val !== undefined) {
      sorted[key] = val;
    }
  }
  return sorted;
}

export function verifyShardReports(
  expectedFiles: readonly string[],
  reports: readonly ShardReport[],
  maxImbalanceRatio = 0.15,
): ShardVerificationResult {
  const expectedSet = new Set(expectedFiles);
  const seenCounts = new Map<string, number>();

  for (const report of reports) {
    for (const file of report.files) {
      seenCounts.set(file, (seenCounts.get(file) ?? 0) + 1);
    }
  }

  const missing = [...expectedSet]
    .filter((file) => !seenCounts.has(file))
    .sort();
  const duplicates = [...seenCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([file]) => file)
    .sort();

  const sortedReports = [...reports].sort(
    (a, b) => a.shardIndex - b.shardIndex,
  );
  const shardDurationsMs = sortedReports.map((r) => r.wallDurationMs);
  const totalDuration = shardDurationsMs.reduce((sum, ms) => sum + ms, 0);
  const meanDurationMs =
    shardDurationsMs.length > 0 ? totalDuration / shardDurationsMs.length : 0;
  const maxDurationMs =
    shardDurationsMs.length > 0 ? Math.max(...shardDurationsMs) : 0;
  const imbalanceRatio =
    shardDurationsMs.length > 1 && meanDurationMs > 0
      ? (maxDurationMs - meanDurationMs) / meanDurationMs
      : 0;

  return {
    coverageOk: missing.length === 0 && duplicates.length === 0,
    balanceOk:
      shardDurationsMs.length <= 1 || imbalanceRatio <= maxImbalanceRatio,
    missing,
    duplicates,
    totalExpected: expectedSet.size,
    totalExecuted: seenCounts.size,
    shardDurationsMs,
    meanDurationMs,
    maxDurationMs,
    imbalanceRatio,
  };
}

export function extractPlaywrightFileDurations(
  rawJson: unknown,
  testDirRel = "tooling/e2e",
): Record<string, number> {
  const parsed = PlaywrightReportSchema.parse(rawJson);
  const totals = new Map<string, number>();

  function visitSuite(
    suite: PlaywrightSuiteNode,
    inheritedFile?: string,
  ): void {
    const suiteFile = suite.file ?? inheritedFile;
    for (const spec of suite.specs ?? []) {
      const specFile = spec.file ?? suiteFile;
      if (specFile === undefined) continue;
      const normalized = toPosixPath(
        specFile.startsWith(`${testDirRel}/`)
          ? specFile
          : `${testDirRel}/${specFile}`,
      );
      let durationMs = 0;
      for (const t of spec.tests ?? []) {
        for (const r of t.results ?? []) {
          durationMs += r.duration ?? 0;
        }
      }
      totals.set(normalized, (totals.get(normalized) ?? 0) + durationMs);
    }
    for (const child of suite.suites ?? []) {
      visitSuite(child, suiteFile);
    }
  }

  for (const suite of parsed.suites ?? []) {
    visitSuite(suite);
  }

  const result: Record<string, number> = {};
  for (const [file, ms] of [...totals.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    result[file] = Math.max(1, Math.round(ms));
  }
  return result;
}

export function loadTimingsFile(timingsPath: string): Record<string, number> {
  if (!existsSync(timingsPath)) {
    return {};
  }
  const parsed = TestTimingsFileSchema.parse(
    JSON.parse(readFileSync(timingsPath, "utf8")),
  );
  return { ...parsed.files };
}

export function writeTimingsFile(
  timingsPath: string,
  files: Readonly<Record<string, number>>,
): void {
  const sorted: Record<string, number> = {};
  for (const key of Object.keys(files).sort()) {
    const val = files[key];
    if (val !== undefined) {
      sorted[key] = val;
    }
  }
  mkdirSync(resolve(timingsPath, ".."), { recursive: true });
  writeFileSync(
    timingsPath,
    `${JSON.stringify({ version: 1, files: sorted }, null, 2)}\n`,
    "utf8",
  );
}

export function discoverWorkspacePackageDirs(
  rootDir: string = ROOT,
): ReadonlyMap<string, string> {
  const dirs = new Map<string, string>();
  for (const parent of ["apps", "packages"]) {
    const parentAbs = join(rootDir, parent);
    for (const entry of readdirSync(parentAbs).sort()) {
      const relDir = `${parent}/${entry}`;
      const manifestPath = join(rootDir, relDir, "package.json");
      if (!existsSync(manifestPath)) continue;
      const manifest = PackageManifestSchema.parse(
        JSON.parse(readFileSync(manifestPath, "utf8")),
      );
      if (manifest.scripts?.test !== undefined) {
        dirs.set(manifest.name, relDir);
      }
    }
  }
  const toolingManifest = PackageManifestSchema.parse(
    JSON.parse(readFileSync(join(rootDir, "tooling/package.json"), "utf8")),
  );
  if (toolingManifest.scripts?.test !== undefined) {
    dirs.set(toolingManifest.name, "tooling");
  }
  return dirs;
}

function collectTestFilesUnder(
  absDir: string,
  rootDir: string,
  matcher: (name: string) => boolean,
  out: string[],
): void {
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      collectTestFilesUnder(join(absDir, entry.name), rootDir, matcher, out);
    } else if (entry.isFile() && matcher(entry.name)) {
      out.push(toPosixPath(relative(rootDir, join(absDir, entry.name))));
    }
  }
}

export function discoverSuiteFiles(
  suite: ShardSuite,
  rootDir: string = ROOT,
): readonly string[] {
  if (suite === "ui") {
    const uiFiles: string[] = [];
    collectTestFilesUnder(
      join(rootDir, "tooling/e2e"),
      rootDir,
      (name) => name.startsWith("ui-smoke") && name.endsWith(".spec.ts"),
      uiFiles,
    );
    return uiFiles.sort();
  }

  if (suite === "storage") {
    const storageDir = join(rootDir, "tooling/storage");
    if (!existsSync(storageDir)) {
      return [];
    }
    const storageFiles: string[] = [];
    collectTestFilesUnder(
      storageDir,
      rootDir,
      (name) => name.endsWith(".storage.test.ts"),
      storageFiles,
    );
    return storageFiles.sort();
  }

  const partition = partitionWorkspaceTestPackages(
    discoverTestableWorkspacePackages(rootDir),
  );
  const pkgDirs = discoverWorkspacePackageDirs(rootDir);
  const targetPackages = suite === "db" ? partition.db : partition.unit;
  const files: string[] = [];
  for (const pkgName of targetPackages) {
    const relDir = pkgDirs.get(pkgName);
    if (relDir === undefined) {
      throw new Error(`Missing workspace directory for package ${pkgName}`);
    }
    collectTestFilesUnder(
      join(rootDir, relDir),
      rootDir,
      (name) =>
        !name.endsWith(".storage.test.ts") &&
        (name.endsWith(".test.ts") || name.endsWith(".test.tsx")),
      files,
    );
  }
  return files.sort();
}

export function parseShardSpec(spec: string): {
  readonly shardIndex: number;
  readonly shardCount: number;
} {
  const match = /^(\d+)\/(\d+)$/.exec(spec.trim());
  if (match === null) {
    throw new Error(
      `Invalid --shard value "${spec}". Expected "<index>/<total>".`,
    );
  }
  const shardIndex = Number(match[1]);
  const shardCount = Number(match[2]);
  if (
    !Number.isInteger(shardIndex) ||
    !Number.isInteger(shardCount) ||
    shardCount < 1 ||
    shardIndex < 1 ||
    shardIndex > shardCount
  ) {
    throw new Error(`Shard out of range: "${spec}"`);
  }
  return { shardIndex, shardCount };
}

function getFileSizeBytes(rootDir: string, relPath: string): number {
  const fullPath = join(rootDir, relPath);
  if (!existsSync(fullPath)) return 1000;
  return statSync(fullPath).size;
}

function groupFilesByPackage(
  files: readonly string[],
  pkgDirs: ReadonlyMap<string, string>,
): ReadonlyMap<string, readonly string[]> {
  const sortedDirs = [...pkgDirs.values()].sort((a, b) => b.length - a.length);
  const grouped = new Map<string, string[]>();
  for (const file of files) {
    const matchedDir = sortedDirs.find((dir) => file.startsWith(`${dir}/`));
    if (matchedDir === undefined) {
      throw new Error(`Could not map test file to workspace package: ${file}`);
    }
    const pkgRelative = file.slice(matchedDir.length + 1);
    const list = grouped.get(matchedDir) ?? [];
    list.push(pkgRelative);
    grouped.set(matchedDir, list);
  }
  return grouped;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<number>,
): Promise<number> {
  let nextIndex = 0;
  let exitCode = 0;

  async function loop(): Promise<void> {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      const item = items[idx];
      if (item === undefined) continue;
      const code = await worker(item);
      if (code !== 0 && exitCode === 0) {
        exitCode = code;
      }
    }
  }

  const workers: Promise<void>[] = [];
  const workerCount = Math.max(1, Math.min(limit, items.length));
  for (let i = 0; i < workerCount; i += 1) {
    workers.push(loop());
  }
  await Promise.all(workers);
  return exitCode;
}

export interface PackageTestBatch {
  readonly pkgDir: string;
  readonly batchIndex: number;
  readonly files: readonly string[];
  readonly estimatedMs: number;
}

const SERIAL_UNIT_PACKAGES = new Set(["apps/extension"]);
const MAX_UNIT_PACKAGE_BATCHES = 4;

export function resolveShardPackageConcurrency(
  suite: "unit" | "db" | "storage",
  cpuCount?: number,
): number {
  return suite === "unit" ? resolveTurboTestConcurrency(cpuCount) : 1;
}

export function planSuitePackageBatches(
  suite: "unit" | "db" | "storage",
  grouped: ReadonlyMap<string, readonly string[]>,
  concurrency: number,
  timings: Readonly<Record<string, number>>,
  sizeLookup: (filePath: string) => number,
): readonly PackageTestBatch[] {
  const pkgStats = [...grouped.entries()]
    .map(([pkgDir, pkgFiles]) => {
      const sortedFiles = [...pkgFiles].sort();
      const estimatedMs = sortedFiles.reduce(
        (sum, rel) =>
          sum +
          estimateFileDurationMs(
            toPosixPath(`${pkgDir}/${rel}`),
            timings,
            sizeLookup(toPosixPath(`${pkgDir}/${rel}`)),
          ),
        0,
      );
      return { pkgDir, files: sortedFiles, estimatedMs };
    })
    .sort((a, b) => a.pkgDir.localeCompare(b.pkgDir));

  if (suite !== "unit" || concurrency <= 1) {
    return pkgStats.map((pkg) => ({
      pkgDir: pkg.pkgDir,
      batchIndex: 1,
      files: pkg.files,
      estimatedMs: pkg.estimatedMs,
    }));
  }

  const totalEstimatedMs = pkgStats.reduce(
    (sum, pkg) => sum + pkg.estimatedMs,
    0,
  );
  const splitThresholdMs = totalEstimatedMs / concurrency;
  const maxBatches = Math.min(concurrency, MAX_UNIT_PACKAGE_BATCHES);
  const batches: PackageTestBatch[] = [];

  for (const pkg of pkgStats) {
    const canSplit =
      !SERIAL_UNIT_PACKAGES.has(pkg.pkgDir) &&
      pkg.files.length >= 2 &&
      pkg.estimatedMs > splitThresholdMs &&
      maxBatches > 1;
    if (!canSplit) {
      batches.push({
        pkgDir: pkg.pkgDir,
        batchIndex: 1,
        files: pkg.files,
        estimatedMs: pkg.estimatedMs,
      });
      continue;
    }
    const desiredBatches = Math.min(
      maxBatches,
      pkg.files.length,
      Math.max(2, Math.ceil(pkg.estimatedMs / Math.max(1, splitThresholdMs))),
    );
    const repoRelFiles = pkg.files.map((rel) =>
      toPosixPath(`${pkg.pkgDir}/${rel}`),
    );
    const split = assignShards(
      repoRelFiles,
      desiredBatches,
      timings,
      sizeLookup,
    );
    const prefix = `${pkg.pkgDir}/`;
    for (const part of split) {
      if (part.files.length === 0) continue;
      batches.push({
        pkgDir: pkg.pkgDir,
        batchIndex: part.shardIndex,
        files: part.files.map((file) =>
          file.startsWith(prefix) ? file.slice(prefix.length) : file,
        ),
        estimatedMs: part.estimatedMs,
      });
    }
  }

  return batches.sort(
    (a, b) =>
      b.estimatedMs - a.estimatedMs ||
      a.pkgDir.localeCompare(b.pkgDir) ||
      a.batchIndex - b.batchIndex,
  );
}

async function runBunSuiteShard(options: {
  readonly suite: "unit" | "db" | "storage";
  readonly shardIndex: number;
  readonly shardCount: number;
  readonly timingsPath: string;
  readonly reportPath: string | undefined;
  readonly explicitFiles: readonly string[] | undefined;
}): Promise<number> {
  const allFiles =
    options.explicitFiles ?? discoverSuiteFiles(options.suite, ROOT);
  if (options.suite === "storage" && allFiles.length === 0) {
    process.stderr.write(
      "[ci-shard] storage suite failed: 0 storage test files selected\n",
    );
    return 1;
  }
  const timings = loadTimingsFile(options.timingsPath);
  const assignments = assignShards(
    allFiles,
    options.shardCount,
    timings,
    (file) => getFileSizeBytes(ROOT, file),
  );
  const assignment = assignments[options.shardIndex - 1];
  if (assignment === undefined) {
    throw new Error(
      `Missing assignment for shard ${String(options.shardIndex)}`,
    );
  }

  process.stdout.write(
    `[ci-shard] suite=${options.suite} shard=${String(options.shardIndex)}/${String(options.shardCount)} files=${String(assignment.files.length)} estimatedMs=${String(assignment.estimatedMs)}\n`,
  );

  const pkgDirs = discoverWorkspacePackageDirs(ROOT);
  const grouped = groupFilesByPackage(assignment.files, pkgDirs);

  const fileDurationsMs: Record<string, number> = {};
  const startedAt = performance.now();
  const concurrency = resolveShardPackageConcurrency(options.suite);
  const batches = planSuitePackageBatches(
    options.suite,
    grouped,
    concurrency,
    timings,
    (file) => getFileSizeBytes(ROOT, file),
  );

  const exitCode = await runWithConcurrency(
    batches,
    concurrency,
    async (batch) => {
      const { pkgDir, batchIndex, files: pkgFiles } = batch;
      const tempTimingFile = join(
        tmpdir(),
        `almetia-bun-timings-${options.suite}-${String(options.shardIndex)}-${pkgDir.replaceAll("/", "_")}-b${String(batchIndex)}-${String(Date.now())}.json`,
      );
      const pkgStart = performance.now();
      const proc = Bun.spawn(
        [
          "bun",
          "test",
          `--timings=${tempTimingFile}`,
          "--update-timings",
          ...pkgFiles,
        ],
        {
          cwd: join(ROOT, pkgDir),
          stdio: ["inherit", "inherit", "inherit"],
        },
      );
      const code = await proc.exited;
      const pkgElapsed = Math.max(1, Math.round(performance.now() - pkgStart));

      if (existsSync(tempTimingFile)) {
        try {
          const parsed = BunTimingsFileSchema.parse(
            JSON.parse(readFileSync(tempTimingFile, "utf8")),
          );
          for (const [relInPkg, ms] of Object.entries(parsed.files)) {
            const repoRel = toPosixPath(`${pkgDir}/${relInPkg}`);
            fileDurationsMs[repoRel] = Math.max(1, Math.round(ms));
          }
        } finally {
          rmSync(tempTimingFile, { force: true });
        }
      }

      for (const relInPkg of pkgFiles) {
        const repoRel = toPosixPath(`${pkgDir}/${relInPkg}`);
        if (fileDurationsMs[repoRel] === undefined) {
          fileDurationsMs[repoRel] = Math.max(
            1,
            Math.round(pkgElapsed / Math.max(1, pkgFiles.length)),
          );
        }
      }
      return code;
    },
  );

  const wallDurationMs = Math.max(1, Math.round(performance.now() - startedAt));
  if (options.reportPath !== undefined) {
    const report: ShardReport = {
      suite: options.suite,
      shardIndex: options.shardIndex,
      shardCount: options.shardCount,
      wallDurationMs,
      files: [...assignment.files],
      fileDurationsMs,
    };
    mkdirSync(resolve(options.reportPath, ".."), { recursive: true });
    writeFileSync(
      options.reportPath,
      `${JSON.stringify(report, null, 2)}\n`,
      "utf8",
    );
  }
  return exitCode;
}

async function runUiSuiteShard(options: {
  readonly shardIndex: number;
  readonly shardCount: number;
  readonly timingsPath: string;
  readonly reportPath: string | undefined;
  readonly explicitFiles: readonly string[] | undefined;
}): Promise<number> {
  const allFiles = options.explicitFiles ?? discoverSuiteFiles("ui", ROOT);
  const timings = loadTimingsFile(options.timingsPath);
  const assignments = assignShards(
    allFiles,
    options.shardCount,
    timings,
    (file) => getFileSizeBytes(ROOT, file),
  );
  const assignment = assignments[options.shardIndex - 1];
  if (assignment === undefined) {
    throw new Error(
      `Missing assignment for UI shard ${String(options.shardIndex)}`,
    );
  }

  process.stdout.write(
    `[ci-shard] suite=ui shard=${String(options.shardIndex)}/${String(options.shardCount)} files=${String(assignment.files.length)} estimatedMs=${String(assignment.estimatedMs)}\n`,
  );

  const tempPwJson = join(
    tmpdir(),
    `almetia-pw-shard-${String(options.shardIndex)}-${String(Date.now())}.json`,
  );
  const startedAt = performance.now();
  const code =
    assignment.files.length === 0
      ? 0
      : await Bun.spawn(
          [
            "bunx",
            "--no-install",
            "playwright",
            "test",
            "-c",
            "tooling/e2e/playwright.config.ts",
            ...assignment.files,
          ],
          {
            cwd: ROOT,
            stdio: ["inherit", "inherit", "inherit"],
            env: {
              ...process.env,
              PLAYWRIGHT_JSON_OUTPUT_NAME: tempPwJson,
            },
          },
        ).exited;

  const wallDurationMs = Math.max(1, Math.round(performance.now() - startedAt));
  let fileDurationsMs: Record<string, number> = {};
  if (existsSync(tempPwJson)) {
    try {
      fileDurationsMs = extractPlaywrightFileDurations(
        JSON.parse(readFileSync(tempPwJson, "utf8")),
      );
    } finally {
      rmSync(tempPwJson, { force: true });
    }
  }
  for (const file of assignment.files) {
    if (fileDurationsMs[file] === undefined) {
      fileDurationsMs[file] = Math.max(
        1,
        Math.round(wallDurationMs / Math.max(1, assignment.files.length)),
      );
    }
  }

  if (options.reportPath !== undefined) {
    const report: ShardReport = {
      suite: "ui",
      shardIndex: options.shardIndex,
      shardCount: options.shardCount,
      wallDurationMs,
      files: [...assignment.files],
      fileDurationsMs,
    };
    mkdirSync(resolve(options.reportPath, ".."), { recursive: true });
    writeFileSync(
      options.reportPath,
      `${JSON.stringify(report, null, 2)}\n`,
      "utf8",
    );
  }
  return code;
}

function collectShardReports(
  dir: string,
  suite?: ShardSuite,
): readonly ShardReport[] {
  const reports: ShardReport[] = [];
  function walk(current: string): void {
    if (!existsSync(current)) return;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".json")) {
        const parsed = ShardReportSchema.parse(
          JSON.parse(readFileSync(fullPath, "utf8")),
        );
        if (suite === undefined || parsed.suite === suite) {
          reports.push(parsed);
        }
      }
    }
  }
  walk(dir);
  return reports;
}

function readFlagValue(
  argv: readonly string[],
  flag: string,
): string | undefined {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  return argv[index + 1];
}

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  const command = argv[0];
  const timingsPath = readFlagValue(argv, "--timings") ?? DEFAULT_TIMINGS_PATH;

  switch (command) {
    case "plan": {
      const suiteRaw = readFlagValue(argv, "--suite");
      const shardCountRaw = readFlagValue(argv, "--shards") ?? "2";
      if (
        suiteRaw !== "unit" &&
        suiteRaw !== "db" &&
        suiteRaw !== "ui" &&
        suiteRaw !== "storage"
      ) {
        process.stderr.write(
          "usage: plan --suite <unit|db|ui|storage> --shards <n>\n",
        );
        process.exit(2);
      }
      const files = discoverSuiteFiles(suiteRaw, ROOT);
      const timings = loadTimingsFile(timingsPath);
      const plan = assignShards(files, Number(shardCountRaw), timings, (f) =>
        getFileSizeBytes(ROOT, f),
      );
      process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
      break;
    }
    case "run-unit":
    case "run-db":
    case "run-ui":
    case "run-storage": {
      const shardSpec = readFlagValue(argv, "--shard") ?? "1/1";
      const reportPath = readFlagValue(argv, "--report");
      const filesListPath = readFlagValue(argv, "--files-json");
      const { shardIndex, shardCount } = parseShardSpec(shardSpec);
      const explicitFiles =
        filesListPath !== undefined
          ? z
              .array(z.string())
              .parse(JSON.parse(readFileSync(filesListPath, "utf8")))
          : undefined;
      if (command === "run-ui") {
        process.exit(
          await runUiSuiteShard({
            shardIndex,
            shardCount,
            timingsPath,
            reportPath,
            explicitFiles,
          }),
        );
      }
      process.exit(
        await runBunSuiteShard({
          suite:
            command === "run-db"
              ? "db"
              : command === "run-storage"
                ? "storage"
                : "unit",
          shardIndex,
          shardCount,
          timingsPath,
          reportPath,
          explicitFiles,
        }),
      );
    }
    case "verify": {
      const suiteRaw = readFlagValue(argv, "--suite");
      const reportsDir = readFlagValue(argv, "--reports-dir");
      const expectedFilesPath = readFlagValue(argv, "--expected-files-json");
      const maxImbalanceRaw = readFlagValue(argv, "--max-imbalance") ?? "0.15";
      if (
        (suiteRaw !== "unit" &&
          suiteRaw !== "db" &&
          suiteRaw !== "ui" &&
          suiteRaw !== "storage") ||
        reportsDir === undefined
      ) {
        process.stderr.write(
          "usage: verify --suite <unit|db|ui|storage> --reports-dir <dir> [--expected-files-json <path>]\n",
        );
        process.exit(2);
      }
      const expectedFiles =
        expectedFilesPath !== undefined
          ? z
              .array(z.string())
              .parse(JSON.parse(readFileSync(expectedFilesPath, "utf8")))
          : discoverSuiteFiles(suiteRaw, ROOT);
      const reports = collectShardReports(reportsDir, suiteRaw);
      const result = verifyShardReports(
        expectedFiles,
        reports,
        Number(maxImbalanceRaw),
      );
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      if (!result.coverageOk) {
        process.stderr.write(
          `Shard coverage check failed for ${suiteRaw}: missing=${String(result.missing.length)} duplicates=${String(result.duplicates.length)}\n`,
        );
        process.exit(1);
      }
      break;
    }
    case "merge-timings": {
      const reportsDir = readFlagValue(argv, "--reports-dir");
      if (reportsDir === undefined) {
        process.stderr.write(
          "usage: merge-timings --reports-dir <dir> [--timings <path>]\n",
        );
        process.exit(2);
      }
      const existing = loadTimingsFile(timingsPath);
      const reports = collectShardReports(reportsDir);
      const measured: Record<string, number> = {};
      for (const report of reports) {
        for (const [file, ms] of Object.entries(report.fileDurationsMs)) {
          measured[file] = ms;
        }
      }
      const merged = mergeTimingsRunningAverage(existing, measured);
      writeTimingsFile(timingsPath, merged);
      process.stdout.write(
        `Merged ${String(Object.keys(measured).length)} file timings into ${timingsPath} (${String(Object.keys(merged).length)} total).\n`,
      );
      break;
    }
    default: {
      process.stderr.write(
        "usage: bun tooling/ci-shard.ts <plan|run-unit|run-db|run-ui|run-storage|verify|merge-timings> ...\n",
      );
      process.exit(2);
    }
  }
}
