"use client";

import { Badge, Button, Input } from "@almetia/ui";
import { Mail } from "lucide-react";
import { useId, useState } from "react";
import {
  normalizeEmail,
  type PreferredSignInProvider,
} from "@/lib/auth/code-helpers";
import { safePostAuthPath } from "@/lib/auth/internal-path";
import {
  sendEmailSignInCode,
  signInWithGoogleOAuth,
  verifyEmailSignInCode,
} from "@/lib/auth/sign-in";
import { AuthCard } from "./auth-card";
import { CodeEntry, type CodeVerdict } from "./code-entry";

function GoogleGlyph() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M23.745 12.27c0-.79-.07-1.54-.19-2.27h-11.3v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"
      />
      <path
        fill="#34A853"
        d="M12.255 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96h-3.98v3.09C3.515 21.3 7.565 24 12.255 24z"
      />
      <path
        fill="#FBBC05"
        d="M5.525 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62h-3.98a11.86 11.86 0 0 0 0 10.76l3.98-3.09z"
      />
      <path
        fill="#EA4335"
        d="M12.255 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C18.205 1.19 15.495 0 12.255 0c-4.69 0-8.74 2.7-10.71 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96z"
      />
    </svg>
  );
}

function GoogleSignInSection({
  next,
  showLastUsed,
  disabled,
}: {
  readonly next: string | null;
  readonly showLastUsed: boolean;
  readonly disabled: boolean;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleGoogleClick() {
    setError(null);
    setLoading(true);
    try {
      const result = await signInWithGoogleOAuth(next);
      if (!result.ok) {
        setError(result.message);
      }
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <div className="space-y-2">
        <Button
          type="button"
          variant="outline"
          size="lg"
          className="relative w-full"
          disabled={loading || disabled}
          onClick={() => void handleGoogleClick()}
        >
          <GoogleGlyph />
          <span>
            {loading ? "Redirecting to Google..." : "Continue with Google"}
          </span>
          {showLastUsed && !loading ? (
            <Badge variant="default" className="absolute right-3 text-[10px]">
              Last used
            </Badge>
          ) : null}
        </Button>
        {error ? (
          <p role="alert" className="text-center text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </div>

      <div className="relative">
        <div className="absolute inset-0 flex items-center">
          <span className="w-full border-t border-border" />
        </div>
        <div className="relative flex justify-center text-xs uppercase tracking-wider">
          <span className="bg-card px-2.5 text-muted-foreground">
            or continue with email
          </span>
        </div>
      </div>
    </>
  );
}

function EmailOtpStep({
  email,
  next,
  onBack,
}: {
  readonly email: string;
  readonly next: string | null;
  readonly onBack: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [locked, setLocked] = useState(false);

  async function handleVerify(code: string): Promise<CodeVerdict | undefined> {
    setError(null);
    setFormError(null);
    const result = await verifyEmailSignInCode(email, code);
    if (!result.ok) {
      if (result.reason === "locked") {
        setLocked(true);
        setError("Too many attempts. Send a new code below.");
        return undefined;
      }
      if (result.reason === "error") {
        setFormError("Network error while checking the code. Try again.");
        return undefined;
      }
      setError("That code did not match or has expired.");
      return "retry";
    }
    window.location.assign(safePostAuthPath(next));
    return "done";
  }

  async function handleResend(): Promise<boolean> {
    setError(null);
    setFormError(null);
    const result = await sendEmailSignInCode(email, next);
    if (result.ok) {
      setLocked(false);
      return true;
    }
    setFormError(
      result.reason === "rate_limited"
        ? "Too many requests. Wait one minute and try again."
        : "Could not send a new code right now. Try again.",
    );
    return false;
  }

  return (
    <AuthCard
      title="Check your email"
      subtitle={
        <>
          We sent a 6-digit code and sign-in link to{" "}
          <span className="font-medium text-foreground">{email}</span>.
        </>
      }
    >
      <CodeEntry
        onVerify={handleVerify}
        onResend={handleResend}
        error={error}
        formError={formError}
        locked={locked}
        onEdit={() => setError(null)}
      >
        <Button
          type="button"
          variant="outline"
          size="lg"
          className="w-full"
          onClick={onBack}
        >
          Use a different email
        </Button>
      </CodeEntry>
    </AuthCard>
  );
}

export function SignInPanel({
  next,
  googleEnabled,
  preferredMethod,
  hasLinkError,
}: {
  readonly next: string | null;
  readonly googleEnabled: boolean;
  readonly preferredMethod: PreferredSignInProvider | null;
  readonly hasLinkError: boolean;
}) {
  const emailId = useId();
  const [emailInput, setEmailInput] = useState("");
  const [sentEmail, setSentEmail] = useState<string | null>(null);
  const [emailError, setEmailError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  async function handleEmailSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setEmailError(null);
    const normalized = normalizeEmail(emailInput);
    if (normalized === null) {
      setEmailError("Enter a valid email address.");
      return;
    }
    setSending(true);
    try {
      const result = await sendEmailSignInCode(normalized, next);
      if (result.ok) {
        setSentEmail(normalized);
      } else {
        setEmailError(
          result.reason === "rate_limited"
            ? "Too many requests. Wait one minute and try again."
            : "Could not send a sign-in email right now. Try again.",
        );
      }
    } finally {
      setSending(false);
    }
  }

  if (sentEmail !== null) {
    return (
      <EmailOtpStep
        email={sentEmail}
        next={next}
        onBack={() => setSentEmail(null)}
      />
    );
  }

  const linkAlert = hasLinkError ? (
    <div
      role="alert"
      className="rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
    >
      <p className="font-medium">This sign-in link is no longer valid.</p>
      <p className="mt-1 text-xs opacity-90">
        Enter your email below to receive a fresh 6-digit code and link.
      </p>
    </div>
  ) : undefined;

  return (
    <AuthCard
      title="Welcome to Almetia"
      subtitle="Sign in or create your personal reading and recall Space."
      alert={linkAlert}
    >
      <div className="space-y-5">
        {googleEnabled ? (
          <GoogleSignInSection
            next={next}
            showLastUsed={preferredMethod === "google"}
            disabled={sending}
          />
        ) : null}

        <form noValidate className="space-y-3" onSubmit={handleEmailSubmit}>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label
                htmlFor={emailId}
                className="text-sm font-medium text-foreground"
              >
                Email address
              </label>
              {preferredMethod === "email" ? (
                <Badge variant="default" className="text-[10px]">
                  Last used
                </Badge>
              ) : null}
            </div>
            <Input
              id={emailId}
              type="email"
              value={emailInput}
              onChange={(event) => {
                setEmailError(null);
                setEmailInput(event.target.value);
              }}
              placeholder="you@domain.com"
              autoComplete="email"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              disabled={sending}
              aria-invalid={emailError ? true : undefined}
            />
            {emailError ? (
              <p role="alert" className="text-xs text-destructive">
                {emailError}
              </p>
            ) : null}
          </div>

          <Button type="submit" size="lg" className="w-full" disabled={sending}>
            <Mail className="size-4" />
            <span>
              {sending ? "Sending code..." : "Send sign-in link & code"}
            </span>
          </Button>
        </form>

        <p className="text-center text-xs leading-relaxed text-muted-foreground">
          New to Almetia? Your personal Space and private inbox address are
          created automatically on your first sign-in.
        </p>
      </div>
    </AuthCard>
  );
}
