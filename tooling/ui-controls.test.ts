import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  type ControlHits,
  type ScanTargets,
  scanRawControls,
} from "./ui-controls-scan";

export { type ControlHits, type ScanTargets, scanRawControls };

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
