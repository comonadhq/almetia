import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { defineConfig } from "@trigger.dev/sdk/v3";

const GEIST_SANS_FONT_RE = /Regular|Medium|SemiBold|Bold|Italic|Black/;
const GEIST_MONO_FONT_RE = /Regular|SemiBold|Bold/;
const KATEX_FONT_RE = /Main|Math|SansSerif|AMS/;

function collectTtfFiles(
  dir: string,
  match: (filename: string) => boolean,
): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry.endsWith(".ttf") && !entry.includes("[wght]") && match(entry)) {
      files.push(join(dir, entry));
    }
  }
  return files.toSorted();
}

/** Copies Geist and KaTeX TTF font files into the Trigger.dev build output so resvg renders SVG text on Linux. */
export function bundleSvgRasterFontsIntoOutput(
  workingDir: string,
  outputPath: string,
): number {
  const req = createRequire(join(workingDir, "package.json"));
  const geistDist = dirname(req.resolve("geist/font/sans"));
  const katexDist = dirname(req.resolve("katex"));
  const sourceFiles = [
    ...collectTtfFiles(join(geistDist, "fonts/geist-sans"), (file) =>
      GEIST_SANS_FONT_RE.test(file),
    ),
    ...collectTtfFiles(join(geistDist, "fonts/geist-mono"), (file) =>
      GEIST_MONO_FONT_RE.test(file),
    ),
    ...collectTtfFiles(join(katexDist, "fonts"), (file) =>
      KATEX_FONT_RE.test(file),
    ),
  ];
  if (sourceFiles.length === 0) {
    throw new Error(
      "Expected Geist and KaTeX TTF font files when building Trigger.dev tasks",
    );
  }
  const destDir = join(outputPath, "svg-fonts");
  mkdirSync(destDir, { recursive: true });
  for (const sourcePath of sourceFiles) {
    copyFileSync(sourcePath, join(destDir, basename(sourcePath)));
  }
  return sourceFiles.length;
}

export default defineConfig({
  project: process.env.TRIGGER_PROJECT_REF || "proj_usbktuyehwitdsfclzbx",
  runtime: "node-22",
  dirs: ["./src/trigger"],
  maxDuration: 300,
  build: {
    external: ["@resvg/resvg-wasm"],
    extensions: [
      {
        name: "almetia-svg-raster-fonts",
        onBuildComplete: (context, manifest) => {
          const copied = bundleSvgRasterFontsIntoOutput(
            context.workingDir,
            manifest.outputPath,
          );
          context.logger.log(
            `[almetia-svg-raster-fonts] Bundled ${String(copied)} SVG font TTF files into svg-fonts/`,
          );
        },
      },
    ],
  },
  retries: {
    enabledInDev: true,
    default: {
      maxAttempts: 3,
      minTimeoutInMs: 1_000,
      maxTimeoutInMs: 30_000,
      factor: 2,
    },
  },
});
