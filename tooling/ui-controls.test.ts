import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { describe, expect, test } from "bun:test";

const ROOT = resolve(import.meta.dir, "..");

const IGNORED_DIRS = new Set([
  "node_modules",
  ".next",
  "dist",
  ".turbo",
  ".source",
]);

const RAW_CONTROL_TAG_RE =
  /(?<![A-Za-z0-9_$])<(button|input|select|textarea|dialog|label)(?=[\s/>]|$)/g;

function walkMarkupFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    if (IGNORED_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walkMarkupFiles(full, out);
    } else if (/\.(tsx|jsx|html)$/.test(entry)) {
      out.push(full);
    }
  }
}

export type ScanTargets = readonly string[];
export type ControlHits = string[];

export function scanRawControls(
  paths: ScanTargets,
  rootDir: string = ROOT,
): ControlHits {
  const files: string[] = [];
  for (const target of paths) {
    const abs = resolve(rootDir, target);
    if (!existsSync(abs)) continue;
    const stat = statSync(abs);
    if (stat.isFile()) {
      files.push(abs);
    } else {
      walkMarkupFiles(abs, files);
    }
  }

  const hits: string[] = [];
  for (const file of files) {
    const rel = relative(rootDir, file).replaceAll("\\", "/");
    const lines = readFileSync(file, "utf8").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const lineText = lines[i];
      if (lineText === undefined) continue;
      RAW_CONTROL_TAG_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = RAW_CONTROL_TAG_RE.exec(lineText)) !== null) {
        const tag = match[1];
        if (tag !== undefined) {
          hits.push(`${rel}:${i + 1}:<${tag}>`);
        }
      }
    }
  }
  return hits;
}

describe("Raw control scan", () => {
  test("apps/app, apps/web, and apps/extension render zero raw controls while the fixture has two [control:raw-controls]", () => {
    const appHits = scanRawControls([
      "apps/app/src",
      "apps/web/src",
      "apps/extension/src",
      "apps/extension/public",
    ]);
    expect(appHits).toEqual([]);

    const fixtureHits = scanRawControls(["tooling/fixtures/raw-controls.tsx"]);
    expect(fixtureHits).toEqual([
      "tooling/fixtures/raw-controls.tsx:4:<button>",
      "tooling/fixtures/raw-controls.tsx:5:<input>",
    ]);
  });

  test("detects multi-line formatted raw HTML controls without false positives", () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-raw-controls-"));
    try {
      const fixturePath = join(dir, "multiline.tsx");
      writeFileSync(
        fixturePath,
        [
          "export function MultilineFixture() {",
          "  return (",
          "    <div>",
          "      <button",
          '        type="button"',
          "      >",
          "        Save",
          "      </button>",
          "      <input",
          '        type="text"',
          "      />",
          "      <select",
          '        name="scope"',
          "      />",
          "      <textarea",
          "        rows={3}",
          "      />",
          "      <dialog",
          "        open",
          "      />",
          "      <label",
          '        htmlFor="url"',
          "      />",
          "      <Button",
          '        type="button"',
          "      />",
          "      <button-group",
          '        data-slot="group"',
          "      />",
          "    </div>",
          "  );",
          "}",
        ].join("\n"),
        "utf8",
      );

      expect(scanRawControls(["multiline.tsx"], dir)).toEqual([
        "multiline.tsx:4:<button>",
        "multiline.tsx:9:<input>",
        "multiline.tsx:12:<select>",
        "multiline.tsx:15:<textarea>",
        "multiline.tsx:18:<dialog>",
        "multiline.tsx:21:<label>",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
