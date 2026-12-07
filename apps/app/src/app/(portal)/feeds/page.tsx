"use client";

import { FeedsPanel } from "@/components/import/feeds-panel";

export default function FeedsPage() {
  return (
    <div className="flex flex-col gap-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">
          Feeds
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Subscribe to RSS and Atom feeds, import OPML lists, and route new
          entries straight into your Inbox or a Project.
        </p>
      </header>

      <FeedsPanel />
    </div>
  );
}
