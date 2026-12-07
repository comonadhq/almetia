"use client";

import {
  ExportBundleV1Schema,
  type ExportManifestV1,
  ExportManifestV1Schema,
  type ExportRestoreSummary,
} from "@almetia/schemas";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Field,
  FieldDescription,
  FieldLabel,
  Input,
  toast,
} from "@almetia/ui";
import { AlertCircle, CheckCircle2, Download, Upload } from "lucide-react";
import { useRef, useState } from "react";
import {
  createApiClient,
  createSpaceExport,
  resolveMediaUrls,
  restoreSpaceExport,
} from "@/lib/api";
import { downloadExportZip } from "@/lib/zip";

interface LoadedManifestFile {
  readonly filename: string;
  readonly manifest: ExportManifestV1;
}

function parseManifestJson(rawText: string): ExportManifestV1 | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  const direct = ExportManifestV1Schema.safeParse(parsed);
  if (direct.success) {
    return direct.data;
  }
  const wrapped = ExportBundleV1Schema.safeParse(parsed);
  if (wrapped.success) {
    return wrapped.data.manifest;
  }
  return null;
}

export function ExportRestoreCard() {
  const [exporting, setExporting] = useState(false);
  const [lastExport, setLastExport] = useState<{
    readonly filename: string;
    readonly fileCount: number;
  } | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  const [loadedFile, setLoadedFile] = useState<LoadedManifestFile | null>(null);
  const [readingFile, setReadingFile] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoreSummary, setRestoreSummary] =
    useState<ExportRestoreSummary | null>(null);
  const fileReadSeqRef = useRef(0);

  async function handleExportSpace() {
    setExporting(true);
    setExportError(null);
    try {
      const client = createApiClient();
      const bundle = await createSpaceExport(client);
      const { filename, entryCount } = await downloadExportZip(bundle, {
        refreshUrls: async (mediaIds) => {
          const resolved = await resolveMediaUrls(client, mediaIds);
          return new Map(
            resolved.items.map((item) => [item.mediaId, item.url] as const),
          );
        },
      });
      setLastExport({ filename, fileCount: entryCount });
      toast.success(`Downloaded ${filename}.`);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Could not export Space.";
      setExportError(message);
      toast.error(message);
    } finally {
      setExporting(false);
    }
  }

  async function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const readId = fileReadSeqRef.current + 1;
    fileReadSeqRef.current = readId;
    setLoadedFile(null);
    setRestoreError(null);
    setRestoreSummary(null);
    const file = event.target.files?.[0];
    if (file === undefined) {
      setReadingFile(false);
      return;
    }
    setReadingFile(true);
    try {
      const text = await file.text();
      if (fileReadSeqRef.current !== readId) return;
      const manifest = parseManifestJson(text);
      if (manifest === null) {
        setLoadedFile(null);
        setRestoreError(
          "Selected file is not a valid Almetia formatVersion 1 manifest.json.",
        );
        return;
      }
      setLoadedFile({ filename: file.name, manifest });
    } catch {
      if (fileReadSeqRef.current !== readId) return;
      setLoadedFile(null);
      setRestoreError("Could not read selected manifest file.");
    } finally {
      if (fileReadSeqRef.current === readId) {
        setReadingFile(false);
      }
    }
  }

  async function handleRestore() {
    if (loadedFile === null || readingFile) return;
    setRestoring(true);
    setRestoreError(null);
    setRestoreSummary(null);
    try {
      const client = createApiClient();
      const summary = await restoreSpaceExport(client, loadedFile.manifest);
      setRestoreSummary(summary);
      toast.success("Space restore complete.");
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Could not restore manifest.";
      setRestoreError(message);
      toast.error(message);
    } finally {
      setRestoring(false);
    }
  }

  return (
    <Card id="export-restore" className="scroll-mt-20">
      <CardHeader>
        <CardTitle level={2}>Export &amp; Restore</CardTitle>
        <CardDescription>
          Download your full Space as readable Markdown files plus a lossless{" "}
          <code>manifest.json</code>, or restore an existing{" "}
          <code>manifest.json</code> while preserving all IDs.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              variant="outline"
              disabled={exporting}
              onClick={() => void handleExportSpace()}
            >
              <Download className="size-4" aria-hidden="true" />
              <span>
                {exporting ? "Preparing ZIP..." : "Download Space ZIP"}
              </span>
            </Button>
            {lastExport !== null ? (
              <Badge variant="evergreen">
                Exported {String(lastExport.fileCount)} files (
                {lastExport.filename})
              </Badge>
            ) : null}
          </div>
          {exportError !== null ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-material-base bg-destructive-surface px-3 py-2.5 text-sm text-destructive"
            >
              <AlertCircle
                className="mt-0.5 size-4 shrink-0"
                aria-hidden="true"
              />
              <span>{exportError}</span>
            </div>
          ) : null}
        </div>

        <div className="flex flex-col gap-3 border-t border-gray-alpha-100 pt-5">
          <Field>
            <FieldLabel>Restore from manifest.json</FieldLabel>
            <Input
              type="file"
              accept=".json,application/json"
              disabled={restoring}
              onChange={(event) => void handleFileChange(event)}
              className="h-auto py-1.5 file:mr-3 file:rounded-material-small file:border-0 file:bg-background file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-foreground"
            />
            <FieldDescription>
              Restoring runs atomically inside one transaction and rebuilds
              search chunks. Foreign-Space ID or unique conflicts roll back with
              zero partial writes.
            </FieldDescription>
          </Field>

          {loadedFile !== null ? (
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <Badge variant="outline">{loadedFile.filename}</Badge>
              <span>
                {String(loadedFile.manifest.documents.length)} Documents,{" "}
                {String(loadedFile.manifest.highlights.length)} Highlights,{" "}
                {String(loadedFile.manifest.notes.length)} Notes
              </span>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              disabled={loadedFile === null || readingFile || restoring}
              onClick={() => void handleRestore()}
            >
              <Upload className="size-4" aria-hidden="true" />
              <span>{restoring ? "Restoring..." : "Restore manifest"}</span>
            </Button>
          </div>

          {restoreError !== null ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-material-base bg-destructive-surface px-3 py-2.5 text-sm text-destructive"
            >
              <AlertCircle
                className="mt-0.5 size-4 shrink-0"
                aria-hidden="true"
              />
              <span>{restoreError}</span>
            </div>
          ) : null}

          {restoreSummary !== null ? (
            <div className="flex flex-col gap-2 rounded-material-base bg-gray-alpha-100 px-4 py-3 text-sm">
              <p className="flex items-center gap-2 font-medium text-foreground">
                <CheckCircle2
                  className="size-4 text-evergreen"
                  aria-hidden="true"
                />
                <span>Restore complete</span>
              </p>
              <p className="text-xs text-muted-foreground">
                Restored {String(restoreSummary.restored.documents)} Documents,{" "}
                {String(restoreSummary.restored.highlights)} Highlights,{" "}
                {String(restoreSummary.restored.notes)} Notes,{" "}
                {String(restoreSummary.restored.projects)} Projects, and rebuilt{" "}
                {String(restoreSummary.restored.chunksRebuilt)} search chunks (
                {String(restoreSummary.skippedReviewEvents)} existing Review
                Events skipped).
              </p>
            </div>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}
