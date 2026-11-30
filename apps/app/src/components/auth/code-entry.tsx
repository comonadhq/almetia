"use client";

import {
  Button,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  OTPInput,
  OTPInputGroup,
  OTPInputSlot,
} from "@almetia/ui";
import { type ReactNode, useState } from "react";
import {
  CODE_INPUT_LENGTH,
  completesCode,
  sanitiseCode,
} from "@/lib/auth/code-helpers";
import { ResendCode } from "./resend-code";

export type CodeVerdict = "retry" | "done";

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
  const [code, setCode] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [verifying, setVerifying] = useState(false);
  const [threw, setThrew] = useState(false);

  const invalid = Boolean(error);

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
      <Field
        invalid={invalid || undefined}
        className="items-center gap-2.5 text-center"
      >
        <FieldLabel>6-digit code</FieldLabel>
        <OTPInput
          key={attempt}
          maxLength={CODE_INPUT_LENGTH}
          value={code}
          pattern="digits"
          inputMode="numeric"
          disabled={locked || verifying}
          onValueChange={(raw) => {
            const next = sanitiseCode(raw);
            setCode(next);
            setThrew(false);
            onEdit?.();
            if (completesCode(code, next)) {
              void submitCode(next);
            }
          }}
        >
          <OTPInputGroup>
            {Array.from({ length: CODE_INPUT_LENGTH }, (_, index) => (
              <OTPInputSlot key={`slot-${index}`} index={index} />
            ))}
          </OTPInputGroup>
        </OTPInput>
        <FieldDescription className="text-center">
          The code is checked as soon as all six digits are entered.
        </FieldDescription>
        {error ? (
          <FieldError match className="text-center text-sm">
            {error}
          </FieldError>
        ) : null}
      </Field>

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
