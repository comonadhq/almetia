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
import { AlertCircle, Plus, ShieldCheck, X } from "lucide-react";
import { useState } from "react";
import { createApiClient, updateSpaceSettings } from "@/lib/api";

export function EmailAllowlistCard({
  allowlist,
  loading,
  onAllowlistChange,
}: {
  readonly allowlist: readonly string[];
  readonly loading: boolean;
  readonly onAllowlistChange: (next: readonly string[]) => void;
}) {
  const [draftRule, setDraftRule] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function persistAllowlist(
    nextRules: readonly string[],
    successMessage: string,
  ): Promise<boolean> {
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
    const next = allowlist.filter((entry) => entry !== rule);
    await persistAllowlist(next, `Removed ${rule} from email allowlist.`);
  }

  async function handleClearAll() {
    await persistAllowlist(
      [],
      "Email sender allowlist cleared. All senders are now allowed.",
    );
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldCheck
              className="size-4 text-muted-foreground"
              aria-hidden="true"
            />
            <CardTitle>Sender Allowlist</CardTitle>
          </div>
          <Badge variant={allowlist.length === 0 ? "outline" : "evergreen"}>
            {loading
              ? "Loading..."
              : allowlist.length === 0
                ? "All senders allowed"
                : `${String(allowlist.length)} ${allowlist.length === 1 ? "rule" : "rules"} active`}
          </Badge>
        </div>
        <CardDescription>
          Leave empty to accept forwarded email from any sender, or add exact
          addresses and <code>@domain.tld</code> rules. Blocked senders are
          discarded automatically.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <form
          onSubmit={(event) => void handleAddRule(event)}
          className="flex flex-col gap-3 sm:flex-row sm:items-end"
        >
          <Field className="flex-1">
            <FieldLabel>Allowed sender or domain</FieldLabel>
            <Input
              value={draftRule}
              disabled={loading || saving}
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
            disabled={loading || saving || draftRule.trim().length === 0}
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

        {allowlist.length > 0 ? (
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
                    disabled={saving}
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
                disabled={saving}
                onClick={() => void handleClearAll()}
              >
                Clear allowlist (allow all senders)
              </Button>
            </div>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            No allowlist rules configured. Every email sent to your{" "}
            <code>inbox.almetia.com</code> address is accepted.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
