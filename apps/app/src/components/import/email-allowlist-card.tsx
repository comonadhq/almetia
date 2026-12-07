"use client";

import {
  EmailAllowlistRuleSchema,
  MAX_EMAIL_ALLOWLIST_RULES,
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
import { AlertCircle, Plus, RefreshCw, ShieldCheck, X } from "lucide-react";
import { useState } from "react";
import { createApiClient, updateSpaceSettings } from "@/lib/api";

export type AllowlistLoadState = "loading" | "ready" | "error";

export function EmailAllowlistCard({
  allowlist,
  loadState,
  onAllowlistChange,
  onRetry,
}: {
  readonly allowlist: readonly string[];
  readonly loadState: AllowlistLoadState;
  readonly onAllowlistChange: (next: readonly string[]) => void;
  readonly onRetry?: () => void;
}) {
  const [draftRule, setDraftRule] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const canEdit = loadState === "ready" && !saving;

  async function persistAllowlist(
    nextRules: readonly string[],
    successMessage: string,
  ): Promise<boolean> {
    if (loadState !== "ready") return false;
    setSaving(true);
    setValidationError(null);
    try {
      const res = await updateSpaceSettings(createApiClient(), {
        emailAllowlist: [...nextRules],
      });
      onAllowlistChange(res.settings.emailAllowlist);
      toast.success(successMessage);
      return true;
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : "Could not save email sender allowlist.",
      );
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function handleAddRule(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (loadState !== "ready") return;
    const parsed = EmailAllowlistRuleSchema.safeParse(draftRule);
    if (!parsed.success) {
      setValidationError(
        "Enter an exact email address (name@example.com) or a domain rule (@example.com).",
      );
      return;
    }
    if (allowlist.includes(parsed.data)) {
      setValidationError(`"${parsed.data}" is already in your allowlist.`);
      return;
    }
    if (allowlist.length >= MAX_EMAIL_ALLOWLIST_RULES) {
      setValidationError(
        `Allowlist cannot exceed ${String(MAX_EMAIL_ALLOWLIST_RULES)} rules.`,
      );
      return;
    }
    const ok = await persistAllowlist(
      [...allowlist, parsed.data],
      `Added ${parsed.data} to email allowlist.`,
    );
    if (ok) {
      setDraftRule("");
    }
  }

  async function handleRemoveRule(rule: string) {
    if (loadState !== "ready") return;
    const next = allowlist.filter((entry) => entry !== rule);
    await persistAllowlist(next, `Removed ${rule} from email allowlist.`);
  }

  async function handleClearAll() {
    if (loadState !== "ready") return;
    await persistAllowlist(
      [],
      "Email sender allowlist cleared. All senders are now allowed.",
    );
  }

  const statusBadgeText =
    loadState === "loading"
      ? "Loading..."
      : loadState === "error"
        ? "Unavailable"
        : allowlist.length === 0
          ? "All senders allowed"
          : `${String(allowlist.length)} ${allowlist.length === 1 ? "rule" : "rules"} active`;

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldCheck
              className="size-4 text-muted-foreground"
              aria-hidden="true"
            />
            <CardTitle level={2}>Sender Allowlist</CardTitle>
          </div>
          <Badge
            variant={
              loadState === "ready" && allowlist.length > 0
                ? "evergreen"
                : "outline"
            }
          >
            {statusBadgeText}
          </Badge>
        </div>
        <CardDescription>
          Leave empty to accept forwarded email from any sender, or add exact
          addresses and <code>@domain.tld</code> rules. Blocked senders are
          discarded automatically.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {loadState === "error" ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-material-base bg-destructive-surface px-3 py-2.5 text-sm text-destructive"
          >
            <div className="flex items-start gap-2">
              <AlertCircle
                className="mt-0.5 size-4 shrink-0"
                aria-hidden="true"
              />
              <span>
                Could not load current sender allowlist settings. Retry before
                editing to avoid overwriting existing rules.
              </span>
            </div>
            {onRetry !== undefined ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={onRetry}
              >
                <RefreshCw className="size-3.5" aria-hidden="true" />
                <span>Retry</span>
              </Button>
            ) : null}
          </div>
        ) : null}

        <form
          onSubmit={(event) => void handleAddRule(event)}
          className="flex flex-col gap-3 sm:flex-row sm:items-end"
        >
          <Field className="flex-1">
            <FieldLabel>Allowed sender or domain</FieldLabel>
            <Input
              value={draftRule}
              disabled={!canEdit}
              onValueChange={(value) => {
                setDraftRule(value);
                if (validationError !== null) {
                  setValidationError(null);
                }
              }}
              placeholder="editor@example.com or @substack.com"
            />
            <FieldDescription>
              Up to {MAX_EMAIL_ALLOWLIST_RULES} exact addresses or domain rules.
            </FieldDescription>
          </Field>
          <Button
            type="submit"
            disabled={!canEdit || draftRule.trim().length === 0}
            className="sm:mb-6"
          >
            <Plus className="size-3.5" aria-hidden="true" />
            <span>{saving ? "Saving..." : "Add rule"}</span>
          </Button>
        </form>

        {validationError !== null ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-material-base bg-destructive-surface px-3 py-2 text-sm text-destructive"
          >
            <AlertCircle
              className="mt-0.5 size-4 shrink-0"
              aria-hidden="true"
            />
            <span>{validationError}</span>
          </div>
        ) : null}

        {loadState === "ready" && allowlist.length > 0 ? (
          <div className="flex flex-col gap-3">
            <ul
              aria-label="Allowed email senders"
              className="flex flex-wrap gap-2"
            >
              {allowlist.map((rule) => (
                <li
                  key={rule}
                  className="inline-flex items-center gap-1.5 rounded-material-base bg-gray-alpha-100 py-1 pl-2.5 pr-1 font-mono text-xs text-foreground"
                >
                  <span>{rule}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={!canEdit}
                    aria-label={`Remove ${rule}`}
                    onClick={() => void handleRemoveRule(rule)}
                    className="h-6 w-6 p-0"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </Button>
                </li>
              ))}
            </ul>
            <div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={!canEdit}
                onClick={() => void handleClearAll()}
              >
                Clear allowlist (allow all senders)
              </Button>
            </div>
          </div>
        ) : loadState === "ready" ? (
          <p className="text-xs text-muted-foreground">
            No allowlist rules configured. Every email sent to your{" "}
            <code>inbox.almetia.com</code> address is accepted.
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
