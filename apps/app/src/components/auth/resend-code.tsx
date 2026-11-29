"use client";

import { useEffect, useState } from "react";
import {
  cooldownRemaining,
  formatCooldown,
  RESEND_COOLDOWN_SECONDS,
} from "@/lib/auth/code-helpers";

export function ResendCode({
  onResend,
  onResent,
  disabled = false,
  cooldownSeconds = RESEND_COOLDOWN_SECONDS,
}: {
  readonly onResend: () => Promise<boolean>;
  readonly onResent?: () => void;
  readonly disabled?: boolean;
  readonly cooldownSeconds?: number;
}) {
  const [sentAt, setSentAt] = useState(() => Date.now());
  const [now, setNow] = useState(sentAt);
  const [resent, setResent] = useState(false);
  const [sending, setSending] = useState(false);
  const [threw, setThrew] = useState(false);

  const remaining = cooldownRemaining(sentAt, now, cooldownSeconds);

  useEffect(() => {
    const until = sentAt + cooldownSeconds * 1000;
    if (Date.now() >= until) {
      return;
    }
    const timer = setInterval(() => {
      const tick = Date.now();
      setNow(tick);
      if (tick >= until) {
        clearInterval(timer);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [sentAt, cooldownSeconds]);

  async function handleResend() {
    setSending(true);
    setResent(false);
    setThrew(false);
    let ok = false;
    try {
      ok = await onResend();
    } catch {
      setThrew(true);
    } finally {
      setSending(false);
    }
    if (!ok) return;

    const at = Date.now();
    setSentAt(at);
    setNow(at);
    setResent(true);
    onResent?.();
  }

  return (
    <div className="space-y-1 text-center text-sm">
      {resent ? (
        <p role="status" className="text-evergreen">
          Code and sign-in link sent again.
        </p>
      ) : null}
      {threw ? (
        <p role="alert" className="text-destructive">
          Could not resend the code. Try again in a moment.
        </p>
      ) : null}
      {remaining > 0 ? (
        <p className="text-muted-foreground">
          Resend in{" "}
          <span className="font-mono tabular-nums">
            {formatCooldown(remaining)}
          </span>
        </p>
      ) : (
        <button
          type="button"
          disabled={disabled || sending}
          onClick={() => void handleResend()}
          className="font-medium text-primary underline-offset-4 hover:underline disabled:opacity-50"
        >
          {sending ? "Sending..." : "Send a new code"}
        </button>
      )}
    </div>
  );
}
