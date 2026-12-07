"use client";

import {
  type CaptureUploadProvider,
  MAX_CAPTURE_UPLOAD_BYTES,
} from "@almetia/schemas";
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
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
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab,
  Textarea,
  toast,
} from "@almetia/ui";
import {
  Bookmark,
  BookMarked,
  BookOpen,
  BookText,
  Check,
  Copy,
  FileText,
  Mail,
  RefreshCw,
  Rss,
  Tablet,
  Upload,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type AllowlistLoadState,
  EmailAllowlistCard,
} from "@/components/import/email-allowlist-card";
import { FeedsPanel } from "@/components/import/feeds-panel";
import {
  createApiClient,
  fetchSpaceMe,
  formatSpaceInboxAddress,
  type ImportSummaryResponse,
  importAppleBooks,
  importGooglePlayBooks,
  importInstapaper,
  importKindleClippings,
  importKobo,
  importNewsletter,
  importPocket,
  importReadwise,
  rotateSpaceInboxSlug,
  uploadCaptureFile,
} from "@/lib/api";

const MAX_DOCX_RAW_BYTES = 15 * 1024 * 1024;

interface SelectedImportFile {
  readonly filename: string;
  readonly contentType: string;
  readonly byteSize: number;
  readonly contentText: string;
  readonly rawFile?: File;
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(""));
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function readSelectedImportFile(
  file: File,
  options?: {
    readonly binaryAsBase64?: boolean;
    readonly maxRawBytes?: number;
  },
): Promise<SelectedImportFile | null> {
  const lowerName = file.name.toLowerCase();
  const isExplicitTextExt =
    lowerName.endsWith(".html") ||
    lowerName.endsWith(".htm") ||
    lowerName.endsWith(".md") ||
    lowerName.endsWith(".markdown") ||
    lowerName.endsWith(".txt") ||
    lowerName.endsWith(".csv") ||
    lowerName.endsWith(".json");
  const isDocxFile =
    lowerName.endsWith(".docx") ||
    file.type ===
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  const readAsBase64 =
    isDocxFile || (options?.binaryAsBase64 === true && !isExplicitTextExt);
  if (readAsBase64) {
    const buffer = await file.arrayBuffer();
    const byteSize = buffer.byteLength;
    const maxRaw = options?.maxRawBytes ?? MAX_DOCX_RAW_BYTES;
    if (byteSize < 1) {
      toast.error("Selected file is empty.");
      return null;
    }
    if (byteSize > maxRaw) {
      toast.error("DOCX file exceeds the 15 MB upload cap.");
      return null;
    }
    const contentText = bytesToBase64(new Uint8Array(buffer));
    if (contentText.length > MAX_CAPTURE_UPLOAD_BYTES) {
      toast.error("Encoded file exceeds the 20 MB Space upload cap.");
      return null;
    }
    return {
      filename: file.name || "notes.docx",
      contentType:
        file.type ||
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      byteSize,
      contentText,
      rawFile: file,
    };
  }
  const contentText = await file.text();
  const byteSize = new TextEncoder().encode(contentText).byteLength;
  if (byteSize < 1) {
    toast.error("Selected file is empty.");
    return null;
  }
  if (byteSize > MAX_CAPTURE_UPLOAD_BYTES) {
    toast.error("File exceeds the 20 MB Space upload cap.");
    return null;
  }
  return {
    filename: file.name || "import.txt",
    contentType: file.type || "text/plain",
    byteSize,
    contentText,
    rawFile: file,
  };
}

function CaptureFilePicker({
  label,
  accept,
  selectedFile,
  disabled,
  binaryAsBase64,
  description,
  onSelect,
  onClear,
}: {
  readonly label: string;
  readonly accept: string;
  readonly selectedFile: SelectedImportFile | null;
  readonly disabled: boolean;
  readonly binaryAsBase64?: boolean;
  readonly description?: string;
  readonly onSelect: (file: SelectedImportFile) => void;
  readonly onClear: () => void;
}) {
  async function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (file === undefined) return;
    const loaded = await readSelectedImportFile(
      file,
      binaryAsBase64 !== undefined ? { binaryAsBase64 } : undefined,
    );
    if (loaded !== null) {
      onSelect(loaded);
    }
  }

  return (
    <Field>
      <FieldLabel>{label}</FieldLabel>
      <Input
        type="file"
        accept={accept}
        disabled={disabled}
        onChange={(event) => void handleFileChange(event)}
        className="h-auto py-1.5 file:mr-3 file:rounded-material-small file:border-0 file:bg-background file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-foreground"
      />
      <FieldDescription>
        {description ??
          "Uploaded files stay private inside your Space (up to 20 MB) and are automatically removed after 30 days."}
      </FieldDescription>
      {selectedFile !== null ? (
        <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <Badge variant="outline">
            {selectedFile.filename} ({formatByteSize(selectedFile.byteSize)})
          </Badge>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={disabled}
            onClick={onClear}
          >
            Clear file
          </Button>
        </div>
      ) : null}
    </Field>
  );
}

interface ImportCallbacks {
  readonly onStart: () => void;
  readonly onDone: (summary: ImportSummaryResponse) => void;
  readonly onError: (message: string) => void;
  readonly onFinish: () => void;
  readonly busy: boolean;
}

function JsonSourceForm({
  provider,
  title,
  description,
  placeholder,
  fileLabel,
  fieldLabel,
  submitLabel,
  onSubmitPayload,
  onSubmitUploadId,
  callbacks,
}: {
  readonly provider: CaptureUploadProvider;
  readonly title: string;
  readonly description: string;
  readonly placeholder: string;
  readonly fileLabel: string;
  readonly fieldLabel: string;
  readonly submitLabel: string;
  readonly onSubmitPayload: (
    payload: unknown,
  ) => Promise<ImportSummaryResponse>;
  readonly onSubmitUploadId: (
    uploadId: string,
  ) => Promise<ImportSummaryResponse>;
  readonly callbacks: ImportCallbacks;
}) {
  const [text, setText] = useState("");
  const [selectedFile, setSelectedFile] = useState<SelectedImportFile | null>(
    null,
  );

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    callbacks.onStart();
    try {
      let result: ImportSummaryResponse;
      if (selectedFile !== null) {
        const client = createApiClient();
        const uploaded = await uploadCaptureFile(client, {
          provider,
          filename: selectedFile.filename,
          contentType: selectedFile.contentType,
          contentText: selectedFile.contentText,
        });
        result = await onSubmitUploadId(uploaded.upload.id);
      } else {
        const payload: unknown = JSON.parse(text);
        result = await onSubmitPayload(payload);
      }
      callbacks.onDone(result);
    } catch (err) {
      callbacks.onError(
        err instanceof Error ? err.message : "Source import failed.",
      );
    } finally {
      callbacks.onFinish();
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle level={2}>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="flex flex-col gap-3"
        >
          <CaptureFilePicker
            label={fileLabel}
            accept=".json,application/json"
            selectedFile={selectedFile}
            disabled={callbacks.busy}
            onSelect={setSelectedFile}
            onClear={() => setSelectedFile(null)}
          />
          <Field>
            <FieldLabel>{fieldLabel}</FieldLabel>
            <Textarea
              required={selectedFile === null}
              value={text}
              onValueChange={setText}
              placeholder={placeholder}
              className="min-h-48 font-mono text-xs"
            />
          </Field>
          <Button
            type="submit"
            disabled={
              callbacks.busy ||
              (selectedFile === null && text.trim().length === 0)
            }
            className="self-start"
          >
            {callbacks.busy ? "Importing..." : submitLabel}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

function SpaceInboxAddressBox({
  inboxAddress,
  loading,
  rotating,
  onRotate,
}: {
  readonly inboxAddress: string | null;
  readonly loading: boolean;
  readonly rotating: boolean;
  readonly onRotate: () => Promise<void>;
}) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function handleCopy() {
    if (!inboxAddress) return;
    try {
      await navigator.clipboard.writeText(inboxAddress);
      setCopied(true);
      toast.success("Inbox address copied.");
    } catch {
      setCopied(false);
      toast.error("Could not copy inbox address.");
    }
  }

  return (
    <div className="mb-5 flex flex-col gap-3 rounded-material-base bg-background px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Your personal newsletter inbox
          </p>
          <p className="mt-1 truncate font-mono text-sm text-foreground">
            {inboxAddress ??
              (loading
                ? "Loading your Space address..."
                : "Sign in to load your inbox.almetia.com address")}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!inboxAddress || rotating}
            onClick={() => void handleCopy()}
          >
            {copied ? (
              <>
                <Check className="size-3.5" aria-hidden="true" />
                <span>Copied</span>
              </>
            ) : (
              <>
                <Copy className="size-3.5" aria-hidden="true" />
                <span>Copy address</span>
              </>
            )}
          </Button>
          <AlertDialog>
            <AlertDialogTrigger
              variant="ghost"
              size="sm"
              disabled={!inboxAddress || rotating}
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              <span>Rotate address</span>
            </AlertDialogTrigger>
            <AlertDialogBackdrop />
            <AlertDialogContent>
              <AlertDialogTitle>Rotate inbox address?</AlertDialogTitle>
              <AlertDialogDescription>
                Rotating replaces your current newsletter address immediately so
                senders using the old address stop reaching your Inbox.
              </AlertDialogDescription>
              <div className="flex justify-end gap-2">
                <AlertDialogClose variant="outline">Cancel</AlertDialogClose>
                <AlertDialogClose
                  variant="destructive"
                  value="confirm"
                  data-agent-confirm="Rotates the personal newsletter inbox address immediately"
                  disabled={rotating}
                  onClick={() => {
                    void onRotate();
                    setCopied(false);
                  }}
                >
                  {rotating ? "Rotating..." : "Replace address"}
                </AlertDialogClose>
              </div>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </div>
    </div>
  );
}

function NewsletterImportForm({
  callbacks,
}: {
  readonly callbacks: ImportCallbacks;
}) {
  const [inboxAddress, setInboxAddress] = useState<string | null>(null);
  const [emailAllowlist, setEmailAllowlist] = useState<readonly string[]>([]);
  const [spaceLoadState, setSpaceLoadState] =
    useState<AllowlistLoadState>("loading");
  const [rotatingAddress, setRotatingAddress] = useState(false);
  const [from, setFrom] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const requestIdRef = useRef(0);

  const loadSpaceSettings = useCallback(() => {
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    setSpaceLoadState("loading");
    const client = createApiClient();
    fetchSpaceMe(client)
      .then((space) => {
        if (requestIdRef.current !== requestId) return;
        setInboxAddress(formatSpaceInboxAddress(space.inboxSlug));
        setEmailAllowlist(space.settings?.emailAllowlist ?? []);
        setSpaceLoadState("ready");
      })
      .catch(() => {
        if (requestIdRef.current !== requestId) return;
        setInboxAddress(null);
        setSpaceLoadState("error");
      });
  }, []);

  useEffect(() => {
    loadSpaceSettings();
    return () => {
      requestIdRef.current += 1;
    };
  }, [loadSpaceSettings]);

  async function handleRotateAddress() {
    setRotatingAddress(true);
    try {
      const rotated = await rotateSpaceInboxSlug(createApiClient());
      setInboxAddress(formatSpaceInboxAddress(rotated.inboxSlug));
      toast.success("Newsletter inbox address rotated.");
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not rotate inbox address.",
      );
    } finally {
      setRotatingAddress(false);
    }
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    callbacks.onStart();
    try {
      const client = createApiClient();
      const result = await importNewsletter(client, {
        from: from.trim(),
        to: inboxAddress ?? "inbox@inbox.almetia.com",
        subject: subject.trim(),
        html: body,
      });
      callbacks.onDone(result);
    } catch (err) {
      callbacks.onError(
        err instanceof Error ? err.message : "Newsletter import failed.",
      );
    } finally {
      callbacks.onFinish();
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle level={2}>Newsletter Issue Import</CardTitle>
          <CardDescription>
            Subscribe with or forward newsletters and attachments (PDF, EPUB,
            HTML, Markdown, or text) to your personal{" "}
            <code>inbox.almetia.com</code> address, or paste an HTML issue
            below. Issues arrive in your Inbox without auto-enrolling recall.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <SpaceInboxAddressBox
            inboxAddress={inboxAddress}
            loading={spaceLoadState === "loading"}
            rotating={rotatingAddress}
            onRotate={handleRotateAddress}
          />
          <form
            onSubmit={(event) => void handleSubmit(event)}
            className="flex flex-col gap-3"
          >
            <Field>
              <FieldLabel>Newsletter sender</FieldLabel>
              <Input
                required
                value={from}
                onValueChange={setFrom}
                placeholder="Stratechery <ben@stratechery.com>"
              />
            </Field>
            <Field>
              <FieldLabel>Newsletter subject</FieldLabel>
              <Input
                required
                value={subject}
                onValueChange={setSubject}
                placeholder="Issue subject"
              />
            </Field>
            <Field>
              <FieldLabel>Newsletter content</FieldLabel>
              <Textarea
                required
                value={body}
                onValueChange={setBody}
                placeholder="Paste newsletter HTML or plain text..."
                className="min-h-40 font-mono text-xs"
              />
            </Field>
            <Button
              type="submit"
              disabled={callbacks.busy}
              className="self-start"
            >
              {callbacks.busy ? "Importing..." : "Import Newsletter"}
            </Button>
          </form>
        </CardContent>
      </Card>

      <EmailAllowlistCard
        allowlist={emailAllowlist}
        loadState={spaceLoadState}
        onAllowlistChange={setEmailAllowlist}
        onRetry={loadSpaceSettings}
      />
    </div>
  );
}

function PlayBooksImportForm({
  callbacks,
}: {
  readonly callbacks: ImportCallbacks;
}) {
  const [format, setFormat] = useState<"html" | "markdown" | "docx">("html");
  const [text, setText] = useState("");
  const [selectedFile, setSelectedFile] = useState<SelectedImportFile | null>(
    null,
  );

  async function handleFormatChange(next: "html" | "markdown" | "docx") {
    setFormat(next);
    const currentRaw = selectedFile?.rawFile;
    if (currentRaw !== undefined) {
      const reloaded = await readSelectedImportFile(currentRaw, {
        binaryAsBase64: next === "docx",
      });
      if (reloaded !== null) {
        setSelectedFile((prev) =>
          prev?.rawFile === currentRaw ? reloaded : prev,
        );
      }
    }
  }

  function handleSelectFile(file: SelectedImportFile) {
    setSelectedFile(file);
    const lower = file.filename.toLowerCase();
    if (lower.endsWith(".docx")) {
      setFormat("docx");
    } else if (lower.endsWith(".md") || lower.endsWith(".markdown")) {
      setFormat("markdown");
    } else if (lower.endsWith(".html") || lower.endsWith(".htm")) {
      setFormat("html");
    }
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    callbacks.onStart();
    try {
      const client = createApiClient();
      let result: ImportSummaryResponse;
      if (selectedFile !== null) {
        const uploaded = await uploadCaptureFile(client, {
          provider: "google_play_books",
          filename: selectedFile.filename,
          contentType: selectedFile.contentType,
          contentText: selectedFile.contentText,
        });
        result = await importGooglePlayBooks(client, {
          format,
          filename: selectedFile.filename,
          uploadId: uploaded.upload.id,
        });
      } else if (format === "docx") {
        result = await importGooglePlayBooks(client, {
          format: "docx",
          contentBase64: text.trim(),
        });
      } else {
        result = await importGooglePlayBooks(client, {
          format,
          contentText: text,
        });
      }
      callbacks.onDone(result);
    } catch (err) {
      callbacks.onError(
        err instanceof Error ? err.message : "Google Play Books import failed.",
      );
    } finally {
      callbacks.onFinish();
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle level={2}>Google Play Books Notes</CardTitle>
        <CardDescription>
          Export your Play Books Notes file from Google Docs as HTML, Markdown,
          or DOCX (up to 15 MB) and upload it directly without Google Drive
          OAuth.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="flex flex-col gap-3"
        >
          <Field>
            <FieldLabel>Play Books export format</FieldLabel>
            <SegmentedControl
              value={format}
              onValueChange={(next) => {
                if (next === "html" || next === "markdown" || next === "docx") {
                  void handleFormatChange(next);
                }
              }}
            >
              <SegmentedControlIndicator />
              <SegmentedControlItem value="html">HTML</SegmentedControlItem>
              <SegmentedControlItem value="markdown">
                Markdown
              </SegmentedControlItem>
              <SegmentedControlItem value="docx">DOCX</SegmentedControlItem>
            </SegmentedControl>
          </Field>
          <CaptureFilePicker
            label="Upload Google Play Books Notes file"
            accept=".html,.htm,.md,.markdown,.docx,text/html,text/markdown,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            binaryAsBase64={format === "docx"}
            description="DOCX files encode safely to base64 UTF-8 (up to 15 MB raw) before upload and purge 30 days after completion."
            selectedFile={selectedFile}
            disabled={callbacks.busy}
            onSelect={handleSelectFile}
            onClear={() => setSelectedFile(null)}
          />
          <Field>
            <FieldLabel>
              {format === "docx"
                ? "Google Play Books DOCX base64 payload"
                : "Google Play Books Notes payload"}
            </FieldLabel>
            <Textarea
              required={selectedFile === null}
              value={text}
              onValueChange={setText}
              placeholder={
                format === "docx"
                  ? "Upload a .docx file above or paste base64 DOCX..."
                  : "Paste exported Google Play Books HTML or Markdown notes..."
              }
              className="min-h-48 font-mono text-xs"
            />
          </Field>
          <Button
            type="submit"
            disabled={
              callbacks.busy ||
              (selectedFile === null && text.trim().length === 0)
            }
            className="self-start"
          >
            {callbacks.busy ? "Importing..." : "Import Play Books Notes"}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

function BookmarkExportImportForm({
  provider,
  title,
  description,
  fileLabel,
  fieldLabel,
  submitLabel,
  defaultFormat,
  formats,
  placeholder,
  onSubmitFormat,
  callbacks,
}: {
  readonly provider: "pocket" | "instapaper";
  readonly title: string;
  readonly description: string;
  readonly fileLabel: string;
  readonly fieldLabel: string;
  readonly submitLabel: string;
  readonly defaultFormat: "html" | "csv";
  readonly formats: readonly {
    readonly value: "html" | "csv";
    readonly label: string;
  }[];
  readonly placeholder: string;
  readonly onSubmitFormat: (input: {
    readonly format: "html" | "csv";
    readonly contentText?: string;
    readonly uploadId?: string;
  }) => Promise<ImportSummaryResponse>;
  readonly callbacks: ImportCallbacks;
}) {
  const [format, setFormat] = useState<"html" | "csv">(defaultFormat);
  const [text, setText] = useState("");
  const [selectedFile, setSelectedFile] = useState<SelectedImportFile | null>(
    null,
  );

  function handleSelectFile(file: SelectedImportFile) {
    setSelectedFile(file);
    const lower = file.filename.toLowerCase();
    if (lower.endsWith(".csv")) {
      setFormat("csv");
    } else if (lower.endsWith(".html") || lower.endsWith(".htm")) {
      setFormat("html");
    }
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    callbacks.onStart();
    try {
      const client = createApiClient();
      let result: ImportSummaryResponse;
      if (selectedFile !== null) {
        const uploaded = await uploadCaptureFile(client, {
          provider,
          filename: selectedFile.filename,
          contentType: selectedFile.contentType,
          contentText: selectedFile.contentText,
        });
        result = await onSubmitFormat({
          format,
          uploadId: uploaded.upload.id,
        });
      } else {
        result = await onSubmitFormat({
          format,
          contentText: text,
        });
      }
      callbacks.onDone(result);
    } catch (err) {
      callbacks.onError(
        err instanceof Error ? err.message : `${title} import failed.`,
      );
    } finally {
      callbacks.onFinish();
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle level={2}>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="flex flex-col gap-3"
        >
          <Field>
            <FieldLabel>{title} format</FieldLabel>
            <SegmentedControl
              value={format}
              onValueChange={(next) => {
                if (next === "html" || next === "csv") {
                  setFormat(next);
                }
              }}
            >
              <SegmentedControlIndicator />
              {formats.map((item) => (
                <SegmentedControlItem key={item.value} value={item.value}>
                  {item.label}
                </SegmentedControlItem>
              ))}
            </SegmentedControl>
          </Field>
          <CaptureFilePicker
            label={fileLabel}
            accept=".html,.htm,.csv,text/html,text/csv"
            selectedFile={selectedFile}
            disabled={callbacks.busy}
            onSelect={handleSelectFile}
            onClear={() => setSelectedFile(null)}
          />
          <Field>
            <FieldLabel>{fieldLabel}</FieldLabel>
            <Textarea
              required={selectedFile === null}
              value={text}
              onValueChange={setText}
              placeholder={placeholder}
              className="min-h-48 font-mono text-xs"
            />
          </Field>
          <Button
            type="submit"
            disabled={
              callbacks.busy ||
              (selectedFile === null && text.trim().length === 0)
            }
            className="self-start"
          >
            {callbacks.busy ? "Importing..." : submitLabel}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

export default function ImportSourcesPage() {
  const [readwiseFormat, setReadwiseFormat] = useState<
    "v2_json" | "csv" | "reader_v3"
  >("v2_json");
  const [readwiseText, setReadwiseText] = useState("");
  const [readwiseFile, setReadwiseFile] = useState<SelectedImportFile | null>(
    null,
  );
  const [clippingsText, setClippingsText] = useState("");
  const [clippingsFile, setClippingsFile] = useState<SelectedImportFile | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [summary, setSummary] = useState<ImportSummaryResponse | null>(null);

  const callbacks: ImportCallbacks = {
    busy,
    onStart: () => {
      setBusy(true);
      setSummary(null);
    },
    onDone: (result) => {
      setSummary(result);
      toast.success(
        `Imported ${result.documentsCreated} Documents and ${result.highlightsCreated} Highlights.`,
      );
    },
    onError: (message) => toast.error(message),
    onFinish: () => setBusy(false),
  };

  async function handleReadwiseSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    callbacks.onStart();
    try {
      const client = createApiClient();
      let result: ImportSummaryResponse;
      if (readwiseFile !== null) {
        const uploaded = await uploadCaptureFile(client, {
          provider: "readwise",
          filename: readwiseFile.filename,
          contentType: readwiseFile.contentType,
          contentText: readwiseFile.contentText,
        });
        result = await importReadwise(client, {
          format: readwiseFormat,
          uploadId: uploaded.upload.id,
        });
      } else {
        const payload: unknown =
          readwiseFormat === "csv" ? readwiseText : JSON.parse(readwiseText);
        result = await importReadwise(client, {
          format: readwiseFormat,
          payload,
        });
      }
      callbacks.onDone(result);
    } catch (err) {
      callbacks.onError(
        err instanceof Error ? err.message : "Readwise import failed.",
      );
    } finally {
      callbacks.onFinish();
    }
  }

  async function handleKindleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    callbacks.onStart();
    try {
      const client = createApiClient();
      let result: ImportSummaryResponse;
      if (clippingsFile !== null) {
        const uploaded = await uploadCaptureFile(client, {
          provider: "kindle_clippings",
          filename: clippingsFile.filename,
          contentType: clippingsFile.contentType,
          contentText: clippingsFile.contentText,
        });
        result = await importKindleClippings(client, {
          uploadId: uploaded.upload.id,
        });
      } else {
        result = await importKindleClippings(client, clippingsText);
      }
      callbacks.onDone(result);
    } catch (err) {
      callbacks.onError(
        err instanceof Error ? err.message : "Kindle import failed.",
      );
    } finally {
      callbacks.onFinish();
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">
          Import
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Bring Readwise, Kindle, Apple Books, Kobo, Google Play Books, Pocket,
          Instapaper, and newsletters into Almetia. Re-importing is idempotent
          with zero duplicate Highlights.
        </p>
      </header>

      {summary ? (
        <Card>
          <CardContent className="flex flex-wrap items-center gap-3 pt-5 text-sm">
            <Badge variant="evergreen">Import Complete</Badge>
            <span>Documents created: {summary.documentsCreated}</span>
            <span>Documents matched: {summary.documentsMatched}</span>
            <span>Highlights created: {summary.highlightsCreated}</span>
            <span>Duplicates skipped: {summary.highlightsSkipped}</span>
            <span>Recall Cards enrolled: {summary.recallCardsCreated}</span>
          </CardContent>
        </Card>
      ) : null}

      <Tabs defaultValue="readwise">
        <TabsList
          aria-label="Import source tabs"
          className="h-auto w-full flex-wrap justify-start gap-1"
        >
          <TabsTab value="readwise">
            <Upload className="size-3.5" aria-hidden="true" />
            <span>Readwise</span>
          </TabsTab>
          <TabsTab value="kindle">
            <BookOpen className="size-3.5" aria-hidden="true" />
            <span>Kindle</span>
          </TabsTab>
          <TabsTab value="apple-books">
            <BookMarked className="size-3.5" aria-hidden="true" />
            <span>Apple Books</span>
          </TabsTab>
          <TabsTab value="kobo">
            <Tablet className="size-3.5" aria-hidden="true" />
            <span>Kobo</span>
          </TabsTab>
          <TabsTab value="play-books">
            <BookText className="size-3.5" aria-hidden="true" />
            <span>Play Books</span>
          </TabsTab>
          <TabsTab value="pocket">
            <Bookmark className="size-3.5" aria-hidden="true" />
            <span>Pocket</span>
          </TabsTab>
          <TabsTab value="instapaper">
            <FileText className="size-3.5" aria-hidden="true" />
            <span>Instapaper</span>
          </TabsTab>
          <TabsTab value="newsletter">
            <Mail className="size-3.5" aria-hidden="true" />
            <span>Newsletter</span>
          </TabsTab>
          <TabsTab value="feeds">
            <Rss className="size-3.5" aria-hidden="true" />
            <span>Feeds &amp; OPML</span>
          </TabsTab>
        </TabsList>

        <TabsPanel value="readwise">
          <Card>
            <CardHeader>
              <CardTitle level={2}>
                Readwise v2 JSON, CSV, or Reader v3 JSON
              </CardTitle>
              <CardDescription>
                Paste your exported Readwise payload below.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form
                onSubmit={(event) => void handleReadwiseSubmit(event)}
                className="flex flex-col gap-3"
              >
                <Field>
                  <FieldLabel>Export format</FieldLabel>
                  <SegmentedControl
                    value={readwiseFormat}
                    onValueChange={(next) => {
                      if (
                        next === "v2_json" ||
                        next === "csv" ||
                        next === "reader_v3"
                      ) {
                        setReadwiseFormat(next);
                      }
                    }}
                  >
                    <SegmentedControlIndicator />
                    <SegmentedControlItem value="v2_json">
                      v2 JSON
                    </SegmentedControlItem>
                    <SegmentedControlItem value="csv">CSV</SegmentedControlItem>
                    <SegmentedControlItem value="reader_v3">
                      Reader v3
                    </SegmentedControlItem>
                  </SegmentedControl>
                </Field>
                <CaptureFilePicker
                  label="Upload Readwise export file"
                  accept=".json,.csv,application/json,text/csv"
                  selectedFile={readwiseFile}
                  disabled={busy}
                  onSelect={setReadwiseFile}
                  onClear={() => setReadwiseFile(null)}
                />
                <Field>
                  <FieldLabel>Readwise export payload</FieldLabel>
                  <Textarea
                    required={readwiseFile === null}
                    value={readwiseText}
                    onValueChange={setReadwiseText}
                    placeholder="Paste Readwise JSON or CSV..."
                    className="min-h-48 font-mono text-xs"
                  />
                </Field>
                <Button
                  type="submit"
                  disabled={
                    busy ||
                    (readwiseFile === null && readwiseText.trim().length === 0)
                  }
                  className="self-start"
                >
                  {busy ? "Importing..." : "Import Readwise Archive"}
                </Button>
              </form>
            </CardContent>
          </Card>
        </TabsPanel>

        <TabsPanel value="kindle">
          <Card>
            <CardHeader>
              <CardTitle level={2}>Kindle USB My Clippings.txt</CardTitle>
              <CardDescription>
                Upload or paste contents of{" "}
                <code>/Volumes/Kindle/documents/My Clippings.txt</code>.
                Overlapping highlights are automatically collapsed and notes
                stay attached.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form
                onSubmit={(event) => void handleKindleSubmit(event)}
                className="flex flex-col gap-3"
              >
                <CaptureFilePicker
                  label="Upload Kindle Clippings file"
                  accept=".txt,text/plain"
                  selectedFile={clippingsFile}
                  disabled={busy}
                  onSelect={setClippingsFile}
                  onClear={() => setClippingsFile(null)}
                />
                <Field>
                  <FieldLabel>Kindle My Clippings text</FieldLabel>
                  <Textarea
                    required={clippingsFile === null}
                    value={clippingsText}
                    onValueChange={setClippingsText}
                    placeholder="Paste My Clippings.txt contents..."
                    className="min-h-48 font-mono text-xs"
                  />
                </Field>
                <Button
                  type="submit"
                  disabled={
                    busy ||
                    (clippingsFile === null &&
                      clippingsText.trim().length === 0)
                  }
                  className="self-start"
                >
                  {busy ? "Importing..." : "Import Kindle Clippings"}
                </Button>
              </form>
            </CardContent>
          </Card>
        </TabsPanel>

        <TabsPanel value="apple-books">
          <JsonSourceForm
            provider="apple_books"
            title="Apple Books Annotations JSON"
            description="Upload or paste extracted Apple Books annotations JSON ({ annotations: [...] }) from macOS Books SQLite."
            placeholder='{"annotations":[{"assetId":"...","title":"...","selectedText":"..."}]}'
            fileLabel="Upload Apple Books JSON file"
            fieldLabel="Apple Books annotations JSON"
            submitLabel="Import Apple Books"
            onSubmitPayload={(payload) =>
              importAppleBooks(createApiClient(), payload)
            }
            onSubmitUploadId={(uploadId) =>
              importAppleBooks(createApiClient(), { uploadId })
            }
            callbacks={callbacks}
          />
        </TabsPanel>

        <TabsPanel value="kobo">
          <JsonSourceForm
            provider="kobo"
            title="Kobo Reader Bookmarks JSON"
            description="Upload or paste extracted Kobo bookmarks JSON ({ bookmarks: [...] }) from KoboReader.sqlite."
            placeholder='{"bookmarks":[{"volumeId":"...","title":"...","text":"..."}]}'
            fileLabel="Upload Kobo JSON file"
            fieldLabel="Kobo bookmarks JSON"
            submitLabel="Import Kobo"
            onSubmitPayload={(payload) =>
              importKobo(createApiClient(), payload)
            }
            onSubmitUploadId={(uploadId) =>
              importKobo(createApiClient(), { uploadId })
            }
            callbacks={callbacks}
          />
        </TabsPanel>

        <TabsPanel value="play-books">
          <PlayBooksImportForm callbacks={callbacks} />
        </TabsPanel>

        <TabsPanel value="pocket">
          <BookmarkExportImportForm
            provider="pocket"
            title="Pocket Export"
            description="Import Pocket HTML (ril_export.html) or CSV exports. Unread saves stay in your Inbox with zero auto-enrolled recall."
            fileLabel="Upload Pocket export file"
            fieldLabel="Pocket HTML or CSV payload"
            submitLabel="Import Pocket Export"
            defaultFormat="html"
            formats={[
              { value: "html", label: "HTML" },
              { value: "csv", label: "CSV" },
            ]}
            placeholder="Paste Pocket ril_export.html or CSV rows..."
            onSubmitFormat={(input) => importPocket(createApiClient(), input)}
            callbacks={callbacks}
          />
        </TabsPanel>

        <TabsPanel value="instapaper">
          <BookmarkExportImportForm
            provider="instapaper"
            title="Instapaper Export"
            description="Import Instapaper CSV or HTML exports. Unread saves arrive in Inbox, custom folders in Later, and Archive in Reference."
            fileLabel="Upload Instapaper export file"
            fieldLabel="Instapaper CSV or HTML payload"
            submitLabel="Import Instapaper Export"
            defaultFormat="csv"
            formats={[
              { value: "csv", label: "CSV" },
              { value: "html", label: "HTML" },
            ]}
            placeholder="Paste Instapaper CSV or HTML rows..."
            onSubmitFormat={(input) =>
              importInstapaper(createApiClient(), input)
            }
            callbacks={callbacks}
          />
        </TabsPanel>

        <TabsPanel value="newsletter">
          <NewsletterImportForm callbacks={callbacks} />
        </TabsPanel>

        <TabsPanel value="feeds">
          <FeedsPanel />
        </TabsPanel>
      </Tabs>

      <Card>
        <CardHeader>
          <CardTitle level={2}>Telegram Bot Capture</CardTitle>
          <CardDescription>
            Link your Space to the shared Almetia Telegram bot to forward URLs
            and passages from private chats on{" "}
            <Link
              href="/settings#telegram-bot"
              className="font-medium text-accent underline"
            >
              Settings
            </Link>
            .
          </CardDescription>
        </CardHeader>
      </Card>
    </div>
  );
}
