import { describe, expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  buildReverseImportGraph,
  loadFullSuiteInputsConfig,
  readGitChangedFiles,
  selectAffectedTests,
} from "./ci-affected";

const CHECK_WORKFLOW_PATH = resolve(
  import.meta.dir,
  "../.github/workflows/check.yml",
);
const AGENTS_MD_PATH = resolve(import.meta.dir, "../AGENTS.md");

describe("tooling/ci-affected", () => {
  test("[control:ci-affected-full-triggers] merge_group, push, workflow_dispatch, and lockfile or workflow changes always force the full suite", () => {
    const graph = buildReverseImportGraph();
    const config = loadFullSuiteInputsConfig();

    for (const eventName of ["merge_group", "push", "workflow_dispatch"]) {
      const res = selectAffectedTests({
        eventName,
        changedFiles: ["apps/docs/src/lib/origins.ts"],
        ...graph,
        config,
      });
      expect(res.ok).toBe(true);
      expect(res.mode).toBe("full");
      expect(res.unitFiles).toEqual(graph.allUnitFiles);
      expect(res.dbFiles).toEqual(graph.allDbFiles);
      expect(res.uiFiles).toEqual(graph.allUiFiles);
      expect(res.storageFiles).toEqual(graph.allStorageFiles);
      expect(res.storageFiles).toContain(
        "tooling/storage/media.storage.test.ts",
      );
    }

    for (const triggerFile of [
      "bun.lock",
      "package.json",
      "turbo.json",
      ".github/workflows/check.yml",
      "packages/supabase/supabase/migrations/20261129000000_initial_spine.sql",
      "tooling/ci/full-suite-inputs.json",
    ]) {
      const res = selectAffectedTests({
        eventName: "pull_request",
        changedFiles: [triggerFile],
        ...graph,
        config,
      });
      expect(res.ok).toBe(true);
      expect(res.mode).toBe("full");
      expect(res.unitFiles).toEqual(graph.allUnitFiles);
      expect(res.dbFiles).toEqual(graph.allDbFiles);
      expect(res.uiFiles).toEqual(graph.allUiFiles);
      expect(res.storageFiles).toEqual(graph.allStorageFiles);
    }
  });

  test("[control:ci-affected-graph] PR changes narrow selection via transitive workspace import graph and UI route map", () => {
    const graph = buildReverseImportGraph();
    const config = loadFullSuiteInputsConfig();

    const docsRes = selectAffectedTests({
      eventName: "pull_request",
      changedFiles: ["apps/docs/src/lib/origins.ts"],
      ...graph,
      config,
    });
    expect(docsRes.ok).toBe(true);
    expect(docsRes.mode).toBe("affected");
    expect(docsRes.unitFiles).toContain("apps/docs/src/lib/origins.test.ts");
    expect(docsRes.dbFiles).toEqual(["tooling/ui-tokens.test.ts"]);
    expect(docsRes.uiFiles).toEqual([]);
    expect(docsRes.storageFiles).toEqual([]);

    expect(graph.allDbFiles.some((f) => f.endsWith(".storage.test.ts"))).toBe(
      false,
    );
    const mediaServiceRes = selectAffectedTests({
      eventName: "pull_request",
      changedFiles: ["apps/api/src/services/media.ts"],
      ...graph,
      config,
    });
    expect(mediaServiceRes.ok).toBe(true);
    expect(mediaServiceRes.storageFiles).toContain(
      "tooling/storage/media.storage.test.ts",
    );

    const recallRes = selectAffectedTests({
      eventName: "pull_request",
      changedFiles: ["packages/domain-recall/src/scheduler.ts"],
      ...graph,
      config,
    });
    expect(recallRes.ok).toBe(true);
    expect(recallRes.mode).toBe("affected");
    expect(recallRes.unitFiles).toContain(
      "packages/domain-recall/src/scheduler.test.ts",
    );
    expect(recallRes.dbFiles.length).toBeGreaterThan(0);
    expect(recallRes.uiFiles).toEqual(graph.allUiFiles);

    const readerRes = selectAffectedTests({
      eventName: "pull_request",
      changedFiles: ["apps/app/src/components/reader/reader-shell.tsx"],
      ...graph,
      config,
    });
    expect(readerRes.ok).toBe(true);
    expect(readerRes.mode).toBe("affected");
    expect(readerRes.dbFiles).toEqual([
      "tooling/e2e/pilot-m2/portal.test.ts",
      "tooling/ui-controls.test.ts",
      "tooling/ui-tokens.test.ts",
    ]);
    expect(readerRes.uiFiles).toEqual([
      "tooling/e2e/ui-smoke-experience-m1.spec.ts",
      "tooling/e2e/ui-smoke-experience-m2.spec.ts",
      "tooling/e2e/ui-smoke-imports.spec.ts",
      "tooling/e2e/ui-smoke-interactions.spec.ts",
      "tooling/e2e/ui-smoke-passages.spec.ts",
      "tooling/e2e/ui-smoke-routes-projects.spec.ts",
      "tooling/e2e/ui-smoke-web-reader.spec.ts",
    ]);

    const extHtmlRes = selectAffectedTests({
      eventName: "pull_request",
      changedFiles: ["apps/extension/public/popup.html"],
      ...graph,
      config,
    });
    expect(extHtmlRes.ok).toBe(true);
    expect(extHtmlRes.dbFiles).toEqual([
      "tooling/e2e/pilot-m2/portal.test.ts",
      "tooling/ui-controls.test.ts",
      "tooling/ui-tokens.test.ts",
    ]);

    const cjsRes = selectAffectedTests({
      eventName: "pull_request",
      changedFiles: ["apps/mobile/plugins/with-almetia-share-extension.cjs"],
      ...graph,
      config,
    });
    expect(cjsRes.ok).toBe(true);
    expect(cjsRes.unitFiles).toContain(
      "apps/mobile/plugins/with-almetia-share-extension.test.ts",
    );

    const mobileSyncRes = selectAffectedTests({
      eventName: "pull_request",
      changedFiles: ["apps/mobile/src/lib/mobile-sync.ts"],
      ...graph,
      config,
    });
    expect(mobileSyncRes.ok).toBe(true);
    expect(mobileSyncRes.unitFiles).toContain(
      "apps/mobile/src/lib/mobile.test.ts",
    );

    const recallPageRes = selectAffectedTests({
      eventName: "pull_request",
      changedFiles: ["apps/app/src/app/(portal)/recall/page.tsx"],
      ...graph,
      config,
    });
    expect(recallPageRes.ok).toBe(true);
    expect(recallPageRes.uiFiles).toContain(
      "tooling/e2e/ui-smoke-routes-tools.spec.ts",
    );

    const loginPageRes = selectAffectedTests({
      eventName: "pull_request",
      changedFiles: ["apps/app/src/app/(auth)/login/page.tsx"],
      ...graph,
      config,
    });
    expect(loginPageRes.ok).toBe(true);
    expect(loginPageRes.uiFiles).toContain("tooling/e2e/ui-smoke.spec.ts");

    const portalLayoutRes = selectAffectedTests({
      eventName: "pull_request",
      changedFiles: ["apps/app/src/app/(portal)/layout.tsx"],
      ...graph,
      config,
    });
    expect(portalLayoutRes.ok).toBe(true);
    expect(portalLayoutRes.uiFiles).toEqual(graph.allUiFiles);

    for (const experienceM1Input of [
      "apps/app/src/app/(portal)/highlights/page.tsx",
      "apps/app/src/app/(portal)/settings/page.tsx",
      "apps/app/src/components/ghostreader/reader-margin-intelligence.tsx",
    ]) {
      const m1Res = selectAffectedTests({
        eventName: "pull_request",
        changedFiles: [experienceM1Input],
        ...graph,
        config,
      });
      expect(m1Res.ok).toBe(true);
      expect(m1Res.uiFiles).toContain(
        "tooling/e2e/ui-smoke-experience-m1.spec.ts",
      );
    }

    for (const mobileDiskInput of [
      "apps/mobile/app.json",
      "apps/mobile/ios-extensions/ShareExtension/ShareExtensionView.swift",
    ]) {
      const mobileExtRes = selectAffectedTests({
        eventName: "pull_request",
        changedFiles: [mobileDiskInput],
        ...graph,
        config,
      });
      expect(mobileExtRes.ok).toBe(true);
      expect(mobileExtRes.unitFiles).toContain(
        "apps/mobile/plugins/with-almetia-share-extension.test.ts",
      );
      expect(mobileExtRes.dbFiles).toContain(
        "tooling/e2e/pilot-m3/share-flow.test.ts",
      );
    }

    for (const cssInput of [
      "packages/ui/src/styles/tokens.css",
      "packages/ui/src/styles/globals.css",
      "apps/app/src/app/globals.css",
    ]) {
      const tokensCssRes = selectAffectedTests({
        eventName: "pull_request",
        changedFiles: [cssInput],
        ...graph,
        config,
      });
      expect(tokensCssRes.ok).toBe(true);
      expect(tokensCssRes.dbFiles).toContain("tooling/ui-tokens.test.ts");
      expect(tokensCssRes.uiFiles).toEqual(graph.allUiFiles);
    }

    const apiServeRes = selectAffectedTests({
      eventName: "pull_request",
      changedFiles: ["apps/api/src/serve.ts"],
      ...graph,
      config,
    });
    expect(apiServeRes.ok).toBe(true);
    expect(apiServeRes.dbFiles).toContain("apps/api/src/serve.test.ts");
    expect(apiServeRes.dbFiles).toContain(
      "tooling/e2e/pilot-m1/capture.test.ts",
    );

    const extBuildRes = selectAffectedTests({
      eventName: "pull_request",
      changedFiles: ["apps/extension/scripts/build.ts"],
      ...graph,
      config,
    });
    expect(extBuildRes.ok).toBe(true);
    expect(extBuildRes.unitFiles).toContain("apps/extension/src/build.test.ts");
    expect(extBuildRes.unitFiles).toContain(
      "apps/extension/src/package.test.ts",
    );
    expect(extBuildRes.uiFiles).toContain(
      "tooling/e2e/ui-smoke-experience-m3.spec.ts",
    );

    const extConsentRes = selectAffectedTests({
      eventName: "pull_request",
      changedFiles: [
        "apps/app/src/components/settings/extension-connect-consent.tsx",
      ],
      ...graph,
      config,
    });
    expect(extConsentRes.ok).toBe(true);
    expect(extConsentRes.uiFiles).toContain(
      "tooling/e2e/ui-smoke-experience-m3.spec.ts",
    );

    expect(graph.allDbFiles).toContain(
      "packages/domain-ingestion/src/persist.test.ts",
    );
    expect(graph.allUnitFiles).not.toContain(
      "packages/domain-ingestion/src/persist.test.ts",
    );
    const ingestionRes = selectAffectedTests({
      eventName: "pull_request",
      changedFiles: ["packages/domain-ingestion/src/persist.ts"],
      ...graph,
      config,
    });
    expect(ingestionRes.ok).toBe(true);
    expect(ingestionRes.dbFiles).toContain(
      "packages/domain-ingestion/src/persist.test.ts",
    );
    expect(ingestionRes.unitFiles).not.toContain(
      "packages/domain-ingestion/src/persist.test.ts",
    );
  });

  test("[control:ci-affected-guard] fails safe when a changed source file selects zero tests, allows docs-only changes, and documents local loop in AGENTS.md", () => {
    const graph = buildReverseImportGraph();
    const config = loadFullSuiteInputsConfig();

    for (const unmappedPath of [
      "apps/desktop/src/untested-deliberate-miss.ts",
      "apps/desktop/src/untested-deliberate-miss.mts",
      "apps/desktop/src/untested-deliberate-miss.cts",
      "apps/desktop/src/review-probe.spec.ts",
    ]) {
      const unmappedSource = selectAffectedTests({
        eventName: "pull_request",
        changedFiles: [unmappedPath],
        ...graph,
        config,
      });
      expect(unmappedSource.ok).toBe(false);
      expect(unmappedSource.reason).toBe("no-test-selected");
      if (!unmappedSource.ok) {
        expect(unmappedSource.unmatchedSourceFiles).toEqual([unmappedPath]);
      }
    }

    const docsOnly = selectAffectedTests({
      eventName: "pull_request",
      changedFiles: ["README.md"],
      ...graph,
      config,
    });
    expect(docsOnly.ok).toBe(true);
    expect(docsOnly.unitFiles).toEqual([]);
    expect(docsOnly.dbFiles).toEqual([]);
    expect(docsOnly.uiFiles).toEqual([]);
    expect(docsOnly.storageFiles).toEqual([]);

    const workflow = z
      .object({
        jobs: z.record(
          z.string(),
          z.object({
            needs: z.union([z.string(), z.array(z.string())]).optional(),
          }),
        ),
      })
      .parse(Bun.YAML.parse(readFileSync(CHECK_WORKFLOW_PATH, "utf8")));
    expect(workflow.jobs["select-tests"]).toBeDefined();

    const agentsDoc = readFileSync(AGENTS_MD_PATH, "utf8");
    expect(agentsDoc).toContain("bun test --changed");
    expect(agentsDoc).toContain("bun run test");

    const tempRepo = mkdtempSync(join(tmpdir(), "almetia-ci-affected-"));
    try {
      const runGit = (args: readonly string[]) => {
        const res = Bun.spawnSync(["git", ...args], {
          cwd: tempRepo,
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(res.exitCode).toBe(0);
      };
      runGit(["init", "-q"]);
      writeFileSync(join(tempRepo, "README.md"), "base\n", "utf8");
      runGit(["add", "README.md"]);
      runGit([
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "base",
      ]);
      const nonAsciiRel = "apps/desktop/src/guard-é.ts";
      mkdirSync(join(tempRepo, "apps/desktop/src"), { recursive: true });
      writeFileSync(
        join(tempRepo, nonAsciiRel),
        "export const x = 1;\n",
        "utf8",
      );
      runGit(["add", nonAsciiRel]);
      runGit([
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "non-ascii source",
      ]);

      const changedFiles = readGitChangedFiles("HEAD~1", tempRepo);
      expect(changedFiles).toEqual([nonAsciiRel]);
      const nonAsciiRes = selectAffectedTests({
        eventName: "pull_request",
        changedFiles,
        ...graph,
        config,
      });
      expect(nonAsciiRes.ok).toBe(false);
      expect(nonAsciiRes.reason).toBe("no-test-selected");

      const renameSrc = "apps/desktop/src/rename-guard.ts";
      const renameDst = "apps/desktop/src/rename-guard.md";
      writeFileSync(
        join(tempRepo, renameSrc),
        "export const renamed = true;\n",
        "utf8",
      );
      runGit(["add", renameSrc]);
      runGit([
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "add rename source",
      ]);
      runGit(["mv", renameSrc, renameDst]);
      runGit([
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "rename source to markdown",
      ]);
      const renamedFiles = readGitChangedFiles("HEAD~1", tempRepo);
      expect(renamedFiles).toContain(renameSrc);
      expect(renamedFiles).toContain(renameDst);
      const renameRes = selectAffectedTests({
        eventName: "pull_request",
        changedFiles: renamedFiles,
        ...graph,
        config,
      });
      expect(renameRes.ok).toBe(false);
      expect(renameRes.reason).toBe("no-test-selected");
    } finally {
      rmSync(tempRepo, { recursive: true, force: true });
    }

    const emptyFullStorage = selectAffectedTests({
      eventName: "merge_group",
      changedFiles: [],
      ...graph,
      allStorageFiles: [],
      config,
    });
    expect(emptyFullStorage.ok).toBe(false);
    expect(emptyFullStorage.reason).toBe("empty-storage-suite");

    const isolatedDir = mkdtempSync(join(tmpdir(), "almetia-ci-no-nm-"));
    try {
      const isolatedTooling = join(isolatedDir, "tooling");
      mkdirSync(isolatedTooling, { recursive: true });
      for (const entry of readdirSync(import.meta.dir)) {
        if (
          entry.startsWith("ci-") &&
          entry.endsWith(".ts") &&
          !entry.endsWith(".test.ts")
        ) {
          copyFileSync(
            join(import.meta.dir, entry),
            join(isolatedTooling, entry),
          );
        }
      }
      const noInstallProc = Bun.spawnSync(
        ["bun", "--no-install", "-e", 'import "./tooling/ci-affected.ts"'],
        { cwd: isolatedDir, stdout: "pipe", stderr: "pipe" },
      );
      expect(noInstallProc.exitCode).toBe(0);
    } finally {
      rmSync(isolatedDir, { recursive: true, force: true });
    }
  });

  test("maps mobile generated tokens, .ios.tsx SwiftUI adapters, and Apple auth screens to tests", () => {
    const config = loadFullSuiteInputsConfig();
    const graph = buildReverseImportGraph();

    const swiftTokens = selectAffectedTests({
      eventName: "pull_request",
      changedFiles: [
        "apps/mobile/ios-extensions/ShareExtension/GeistTokens.generated.swift",
      ],
      ...graph,
      config,
    });
    expect(swiftTokens.ok).toBe(true);
    expect(swiftTokens.dbFiles).toContain("tooling/ui-tokens.test.ts");
    expect(swiftTokens.unitFiles).toContain(
      "apps/mobile/plugins/with-almetia-share-extension.test.ts",
    );

    const iosWidget = selectAffectedTests({
      eventName: "pull_request",
      changedFiles: ["apps/mobile/widgets/daily-recall.ios.tsx"],
      ...graph,
      config,
    });
    expect(iosWidget.ok).toBe(true);
    expect(iosWidget.dbFiles).toContain("tooling/boundaries.test.ts");
    expect(iosWidget.unitFiles).toContain("apps/mobile/src/lib/mobile.test.ts");

    const widgetImporters = graph.reverseImportGraph.get(
      "apps/mobile/widgets/daily-recall.ios.tsx",
    );
    expect(widgetImporters?.has("apps/mobile/src/lib/auth/supabase.ts")).toBe(
      true,
    );
    expect(
      widgetImporters?.has("apps/mobile/src/lib/sync-active-space.ts"),
    ).toBe(true);

    const loginScreen = selectAffectedTests({
      eventName: "pull_request",
      changedFiles: ["apps/mobile/app/login.tsx"],
      ...graph,
      config,
    });
    expect(loginScreen.ok).toBe(true);
    expect(loginScreen.unitFiles).toContain(
      "apps/mobile/src/lib/auth/apple-auth.test.ts",
    );
    expect(loginScreen.unitFiles).toContain(
      "apps/mobile/src/theme/theme-preference.test.ts",
    );
  });
});
