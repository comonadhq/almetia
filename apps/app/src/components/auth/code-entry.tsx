"use client";

import { Button, InputOTP, InputOTPGroup, InputOTPSlot } from "@almetia/ui";
import { type ReactNode, useId, useState } from "react";
import {
  CODE_INPUT_LENGTH,
  codeDigits,
  completesCode,
  sanitiseCode,
} from "@/lib/auth/code-helpers";
import { ResendCode } from "./resend-code";

export type CodeVerdict = "retry" | "done";

const DIGITS_PATTERN = "^\\d*$";

export function CodeEntry({
  onVerify,
  onResend,
  error,
  formError,
  locked = false,
  onEdit,
  children,
}: {
  readonly onVerify: (code: string) => Promise<CodeVerdict | undefined>;
  readonly onResend: () => Promise<boolean>;
  readonly error?: string | null;
  readonly formError?: string | null;
  readonly locked?: boolean;
  readonly onEdit?: () => void;
  readonly children?: ReactNode;
}) {
  const fieldId = useId();
  const hintId = `${fieldId}-hint`;
  const errorId = `${fieldId}-error`;
  const [code, setCode] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [verifying, setVerifying] = useState(false);
  const [threw, setThrew] = useState(false);

  const invalid = Boolean(error);
  const describedBy = [hintId, invalid ? errorId : null]
    .filter((part): part is string => part !== null)
    .join(" ");

  async function submitCode(typed: string) {
    if (verifying || locked || typed.length !== CODE_INPUT_LENGTH) {
      return;
    }
    setVerifying(true);
    setThrew(false);
    let verdict: CodeVerdict | undefined;
    try {
      verdict = await onVerify(typed);
    } catch {
      setThrew(true);
    }
    if (verdict === "done") {
      return;
    }
    if (verdict === "retry") {
      setCode("");
      setAttempt((current) => current + 1);
    }
    setVerifying(false);
  }

  return (
    <form
      noValidate
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submitCode(code);
      }}
    >
      <div className="flex flex-col items-center gap-2.5">
        <label
          htmlFor={fieldId}
          className="text-sm font-medium text-foreground"
        >
          6-digit code
        </label>
        <InputOTP
          key={attempt}
          id={fieldId}
          maxLength={CODE_INPUT_LENGTH}
          value={code}
          pattern={DIGITS_PATTERN}
          pasteTransformer={codeDigits}
          autoFocus={!locked && !verifying}
          autoComplete="one-time-code"
          inputMode="numeric"
          disabled={locked || verifying}
          aria-invalid={invalid ? true : undefined}
          aria-describedby={describedBy}
          onChange={(raw) => {
            const next = sanitiseCode(raw);
            setCode(next);
            setThrew(false);
            onEdit?.();
            if (completesCode(code, next)) {
              void submitCode(next);
            }
          }}
        >
          <InputOTPGroup invalid={invalid}>
            {Array.from({ length: CODE_INPUT_LENGTH }, (_, index) => (
              <InputOTPSlot key={`slot-${index}`} index={index} />
            ))}
          </InputOTPGroup>
        </InputOTP>
        <p id={hintId} className="text-center text-xs text-muted-foreground">
          The code is checked as soon as all six digits are entered.
        </p>
        {error ? (
          <p
            id={errorId}
            role="alert"
            className="text-center text-sm text-destructive"
          >
            {error}
          </p>
        ) : null}
      </div>

      {formError || threw ? (
        <p role="alert" className="text-center text-sm text-destructive">
          {formError || "Something went wrong. Try again."}
        </p>
      ) : null}

      <Button
        type="submit"
        size="lg"
        className="w-full"
        disabled={verifying || locked || code.length !== CODE_INPUT_LENGTH}
      >
        {verifying ? "Verifying..." : "Verify and sign in"}
      </Button>

      <ResendCode
        onResend={onResend}
        onResent={() => {
          setCode("");
          setAttempt((current) => current + 1);
        }}
        disabled={verifying}
      />

      {children}
    </form>
  );
}
