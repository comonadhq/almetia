"use client";

import {
  MAX_TRANSCRIPT_BYTES,
  utf8ByteLength,
  YouTubeDocumentMetadataSchema,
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
  Textarea,
  toast,
} from "@almetia/ui";
import { ExternalLink, FileText, Upload, Video } from "lucide-react";
import { type ChangeEvent, useState } from "react";
import { attachDocumentTranscript, createApiClient } from "@/lib/api";

interface SelectedTranscriptFile {
  readonly filename: string;
  readonly content: string;
  readonly byteSize: number;
}

function parseSafeHttpsUrl(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined || raw.trim().length === 0) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function formatBytes(byteSize: number): string {
  if (byteSize < 1024) return `${String(byteSize)} B`;
  const kb = byteSize / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

function YouTubeVideoPreview({
  title,
  canonicalUrl,
  channelName,
  thumbnailUrl,
}: {
  readonly title: string;
  readonly canonicalUrl: string | null;
  readonly channelName: string | null;
  readonly thumbnailUrl: string | null;
}) {
  const safeWatchUrl = parseSafeHttpsUrl(canonicalUrl);
  const safeThumbUrl = parseSafeHttpsUrl(thumbnailUrl);
  if (safeThumbUrl === null && safeWatchUrl === null) return null;

  return (
    <div className="flex flex-wrap items-center gap-3 rounded-material-small border border-border bg-muted/30 p-3">
      {safeThumbUrl !== null ? (
        <img
          src={safeThumbUrl}
          alt={title}
          className="h-16 w-28 shrink-0 rounded object-cover"
        />
      ) : null}
      <div className="min-w-0 flex-1">
        {channelName !== null ? (
          <p className="truncate text-sm font-medium text-foreground">
            {channelName}
          </p>
        ) : null}
        {safeWatchUrl !== null ? (
          <Button
            size="sm"
            variant="outline"
            className="mt-1.5"
            render={
              <a
                href={safeWatchUrl}
                target="_blank"
                rel="noopener noreferrer"
                aria-label="Watch on YouTube"
              />
            }
          >
            <ExternalLink className="size-3.5" aria-hidden="true" />
            <span>Watch on YouTube</span>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export interface YouTubeTranscriptCardProps {
  readonly documentId: string;
  readonly title: string;
  readonly canonicalUrl: string | null;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly onTranscriptAttached: () => Promise<void> | void;
}

export function YouTubeTranscriptCard({
  documentId,
  title,
  canonicalUrl,
  metadata,
  onTranscriptAttached,
}: YouTubeTranscriptCardProps) {
  const parsedMeta = YouTubeDocumentMetadataSchema.safeParse(metadata);
  const ytMeta = parsedMeta.success ? parsedMeta.data : null;
  const hasTranscript = ytMeta?.hasTranscript === true;

  const [pastedText, setPastedText] = useState("");
  const [selectedFile, setSelectedFile] =
    useState<SelectedTranscriptFile | null>(null);
  const [fileInputKey, setFileInputKey] = useState(0);
  const [saving, setSaving] = useState(false);

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (file === undefined) return;
    const content = await file.text();
    const byteSize = utf8ByteLength(content);
    if (byteSize === 0) {
      toast.error("Selected transcript file is empty.");
      return;
    }
    if (byteSize > MAX_TRANSCRIPT_BYTES) {
      toast.error("Transcript file must be 2 MB or smaller.");
      return;
    }
    setSelectedFile({
      filename: file.name || "transcript.txt",
      content,
      byteSize,
    });
  }

  async function handleAttach() {
    const isUpload = selectedFile !== null;
    const transcript = isUpload ? selectedFile.content : pastedText.trim();
    if (transcript.length === 0) {
      toast.error(
        "Paste transcript text or choose a .vtt, .srt, or .txt file.",
      );
      return;
    }
    if (utf8ByteLength(transcript) > MAX_TRANSCRIPT_BYTES) {
      toast.error("Transcript must be 2 MB or smaller.");
      return;
    }

    setSaving(true);
    try {
      const result = await attachDocumentTranscript(createApiClient(), {
        documentId,
        transcript,
        format: "auto",
        source: isUpload ? "upload" : "paste",
        ...(isUpload ? { filename: selectedFile.filename } : {}),
      });
      setPastedText("");
      setSelectedFile(null);
      setFileInputKey((prev) => prev + 1);
      toast.success(
        `Attached ${result.format.toUpperCase()} transcript (${String(result.cueCount)} cues).`,
      );
      await onTranscriptAttached();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to attach transcript.",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card id="youtube-transcript">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Video
              className="size-4 text-muted-foreground"
              aria-hidden="true"
            />
            <CardTitle level={2}>Video Transcript</CardTitle>
          </div>
          <Badge variant={hasTranscript ? "evergreen" : "outline"}>
            {hasTranscript ? "Transcript attached" : "No transcript yet"}
          </Badge>
        </div>
        <CardDescription>
          Paste transcript text or upload a <code>.vtt</code>, <code>.srt</code>
          , or <code>.txt</code> file up to 2 MB. Attaching a transcript appends
          a new Snapshot and keeps existing Highlights intact.
        </CardDescription>
      </CardHeader>

      <CardContent className="flex flex-col gap-4">
        <YouTubeVideoPreview
          title={title}
          canonicalUrl={canonicalUrl}
          channelName={ytMeta?.channelName ?? null}
          thumbnailUrl={ytMeta?.thumbnailUrl ?? null}
        />

        <Field>
          <FieldLabel>Upload transcript file (.vtt, .srt, .txt)</FieldLabel>
          <Input
            key={fileInputKey}
            type="file"
            accept=".vtt,.srt,.txt,text/vtt,text/plain"
            disabled={saving}
            onChange={(event) => void handleFileChange(event)}
            className="h-auto py-1.5 file:mr-3 file:rounded-material-small file:border-0 file:bg-background file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-foreground"
          />
          <FieldDescription>
            Maximum size is 2 MB. Files are sanitized and indexed for Brain
            search.
          </FieldDescription>
          {selectedFile !== null ? (
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <Badge variant="outline">
                <FileText className="mr-1 size-3" aria-hidden="true" />
                {selectedFile.filename} ({formatBytes(selectedFile.byteSize)})
              </Badge>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={saving}
                onClick={() => {
                  setSelectedFile(null);
                  setFileInputKey((prev) => prev + 1);
                }}
              >
                Clear file
              </Button>
            </div>
          ) : null}
        </Field>

        <Field>
          <FieldLabel>Or paste transcript text</FieldLabel>
          <Textarea
            rows={5}
            disabled={saving || selectedFile !== null}
            placeholder="WEBVTT or timestamped lines like 0:12 Key insight..."
            value={pastedText}
            onChange={(event) => setPastedText(event.target.value)}
          />
        </Field>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={
              saving ||
              (selectedFile === null && pastedText.trim().length === 0)
            }
            onClick={() => void handleAttach()}
          >
            <Upload className="size-3.5" aria-hidden="true" />
            <span>
              {saving
                ? "Attaching transcript..."
                : hasTranscript
                  ? "Update transcript"
                  : "Attach transcript"}
            </span>
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
