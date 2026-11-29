"use client";

import { Button } from "@almetia/ui";
import { useEffect, useState } from "react";

export function ContinueForm({
  tokenHash,
  type,
  next,
}: {
  readonly tokenHash: string;
  readonly type: string;
  readonly next: string;
}) {
  const [sent, setSent] = useState(false);

  useEffect(() => {
    function handlePageShow(event: PageTransitionEvent) {
      if (event.persisted) {
        setSent(false);
      }
    }
    window.addEventListener("pageshow", handlePageShow);
    return () => window.removeEventListener("pageshow", handlePageShow);
  }, []);

  return (
    <form
      method="post"
      action="/auth/confirm"
      className="space-y-3"
      aria-busy={sent}
      onSubmit={(event) => {
        if (sent) {
          event.preventDefault();
          return;
        }
        setSent(true);
      }}
    >
      <input type="hidden" name="token_hash" value={tokenHash} />
      <input type="hidden" name="type" value={type} />
      <input type="hidden" name="next" value={next} />
      <Button type="submit" size="lg" className="w-full" disabled={sent}>
        {sent ? "Signing you in..." : "Continue to Almetia"}
      </Button>
    </form>
  );
}
