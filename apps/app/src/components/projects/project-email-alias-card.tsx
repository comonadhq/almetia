"use client";

import { ProjectEmailAliasSchema } from "@almetia/schemas";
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
import { AlertCircle, Check, Copy, Mail } from "lucide-react";
import { useState } from "react";
import {
  ApiClientError,
  createApiClient,
  formatProjectInboxAddress,
  updateProject,
} from "@/lib/api";

export function ProjectEmailAliasCard({
  projectId,
  currentAlias,
  inboxSlug,
  onUpdated,
}: {
  readonly projectId: string;
  readonly currentAlias: string | null;
  readonly inboxSlug: string | null;
  readonly onUpdated: (nextAlias: string | null) => void;
}) {
  const [draftAlias, setDraftAlias] = useState(currentAlias ?? "");
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const normalizedDraft = draftAlias.trim().toLowerCase();
  const parsedDraft =
    normalizedDraft.length > 0
      ? ProjectEmailAliasSchema.safeParse(normalizedDraft)
      : null;
  const savedRoutingAddress =
    inboxSlug !== null && currentAlias !== null
      ? formatProjectInboxAddress(inboxSlug, currentAlias)
      : null;
  const draftPreviewAddress =
    inboxSlug !== null &&
    parsedDraft !== null &&
    parsedDraft.success &&
    parsedDraft.data !== currentAlias
      ? formatProjectInboxAddress(inboxSlug, parsedDraft.data)
      : null;

  async function handleCopyAddress() {
    if (savedRoutingAddress === null) return;
    try {
      await navigator.clipboard.writeText(savedRoutingAddress);
      setCopied(true);
      toast.success("Project email routing address copied.");
    } catch {
      setCopied(false);
      toast.error("Could not copy Project email routing address.");
    }
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setErrorMessage(null);

    let nextAlias: string | null = null;
    if (normalizedDraft.length > 0) {
      const checked = ProjectEmailAliasSchema.safeParse(normalizedDraft);
      if (!checked.success) {
        setErrorMessage(
          "Alias must start with a letter or digit and use only lowercase letters, digits, or hyphens (1-32 characters).",
        );
        return;
      }
      nextAlias = checked.data;
    }

    setSaving(true);
    try {
      const res = await updateProject(createApiClient(), {
        id: projectId,
        emailAlias: nextAlias,
      });
      setCopied(false);
      onUpdated(res.project.emailAlias ?? null);
      toast.success(
        nextAlias !== null
          ? `Project email alias saved (+${nextAlias}).`
          : "Project email alias cleared.",
      );
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 409) {
        setErrorMessage(err.message);
      } else {
        toast.error(
          err instanceof Error
            ? err.message
            : "Could not save Project email alias.",
        );
      }
    } finally {
      setSaving(false);
    }
  }

  async function handleClear() {
    setErrorMessage(null);
    setSaving(true);
    try {
      const res = await updateProject(createApiClient(), {
        id: projectId,
        emailAlias: null,
      });
      setDraftAlias("");
      setCopied(false);
      onUpdated(res.project.emailAlias ?? null);
      toast.success("Project email alias cleared.");
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : "Could not clear Project email alias.",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Mail className="size-4 text-muted-foreground" aria-hidden="true" />
            <CardTitle level={2}>Email Capture Alias</CardTitle>
          </div>
          <Badge variant={currentAlias !== null ? "evergreen" : "outline"}>
            {currentAlias !== null ? `+${currentAlias}` : "Not configured"}
          </Badge>
        </div>
        <CardDescription>
          Forward newsletters and PDF, EPUB, HTML, Markdown, or text attachments
          to this Project&apos;s plus-alias address to attach every extracted
          Document directly here.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {savedRoutingAddress !== null ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-material-base bg-background px-3 py-2.5">
            <div className="min-w-0">
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Project routing address
              </p>
              <p className="mt-0.5 truncate font-mono text-sm text-foreground">
                {savedRoutingAddress}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={saving}
              onClick={() => void handleCopyAddress()}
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
          </div>
        ) : null}

        {errorMessage !== null ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-material-base bg-destructive-surface px-3 py-2 text-sm text-destructive"
          >
            <AlertCircle
              className="mt-0.5 size-4 shrink-0"
              aria-hidden="true"
            />
            <span>{errorMessage}</span>
          </div>
        ) : null}

        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="flex flex-col gap-3 sm:flex-row sm:items-end"
        >
          <Field className="flex-1">
            <FieldLabel>Project email alias</FieldLabel>
            <Input
              value={draftAlias}
              disabled={saving}
              onValueChange={(value) => {
                setDraftAlias(value);
                setCopied(false);
                if (errorMessage !== null) {
                  setErrorMessage(null);
                }
              }}
              placeholder="research"
            />
            <FieldDescription>
              {draftPreviewAddress !== null ? (
                <>
                  Save to activate{" "}
                  <span className="font-mono text-foreground">
                    {draftPreviewAddress}
                  </span>
                  .
                </>
              ) : (
                "Lowercase letters, digits, and hyphens (1–32 characters). Unique across active Projects in your Space."
              )}
            </FieldDescription>
          </Field>
          <div className="flex items-center gap-2 sm:mb-6">
            <Button type="submit" disabled={saving}>
              {saving ? "Saving..." : "Save alias"}
            </Button>
            {currentAlias !== null ? (
              <Button
                type="button"
                variant="ghost"
                disabled={saving}
                onClick={() => void handleClear()}
              >
                Clear alias
              </Button>
            ) : null}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
