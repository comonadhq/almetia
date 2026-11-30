import {
  Badge,
  buttonVariants,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@almetia/ui";
import {
  ArrowUpRight,
  Cpu,
  Globe,
  Laptop,
  Layers,
  Smartphone,
  Terminal,
} from "lucide-react";
import { SITE } from "@/lib/site";

const SURFACES = [
  {
    id: "web",
    badge: "app.almetia.com",
    title: "Web Portal",
    icon: Globe,
    description:
      "Triage inbox, serif reader, highlight editor, daily FSRS recall deck, and Evergreen search in any browser.",
    points: [
      "Readwise CSV, v2, and Reader v3 import",
      "Kindle My Clippings.txt drag-and-drop",
      "Instant highlight-to-active-card upgrade",
    ],
  },
  {
    id: "desktop",
    badge: "macOS & Windows",
    title: "Desktop Companion",
    icon: Laptop,
    description:
      "Thin Electron shell with an isolated Kindle session, automatic USB clippings watcher, and local SQLite cache.",
    points: [
      "Dedicated persist:kindle cloud sync window",
      "Auto-ingests mounted Kindle USB devices",
      "Token-gated loopback Hono + SQLite mirror",
    ],
  },
  {
    id: "mobile",
    badge: "iOS · Offline-first",
    title: "Mobile App & Widget",
    icon: Smartphone,
    description:
      "Read cached essays on flights, capture links from Safari, queue highlights offline, and review from your Home Screen.",
    points: [
      "Zero-native expo-sqlite sync & outbox",
      "SwiftUI Daily Recall widget via App Group",
      "Background delta sync when connectivity returns",
    ],
  },
  {
    id: "api",
    badge: "tRPC · REST · MCP",
    title: "Open Agent Doors",
    icon: Terminal,
    description:
      "Every capability is registered once and exposed identically across typed tRPC, OpenAPI 3.1 REST, and Streamable HTTP MCP.",
    points: [
      "Personal Access Tokens & OAuth2 PKCE",
      "15 OpenAPI routes at api.almetia.com/v1",
      "Stateless MCP server for Claude, Codex, and agents",
    ],
  },
] as const;

export function TwoAxisSection() {
  return (
    <section id="two-axes" className="mx-auto max-w-6xl px-6 py-20">
      <div className="max-w-2xl">
        <Badge variant="evergreen">Architectural Principle</Badge>
        <h2 className="mt-4 text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">
          Reading queue state and Second Brain state do not belong in the same
          column.
        </h2>
        <p className="mt-4 text-base leading-relaxed text-muted-foreground">
          Bookmarks expire. Ideas endure. Almetia models every document on two
          independent axes so your daily inbox stays fast while your long-term
          archive stays clean.
        </p>
      </div>

      <div className="mt-10 grid gap-5 md:grid-cols-2">
        <Card>
          <CardHeader>
            <div className="flex items-center justify-between">
              <CardTitle className="font-mono text-sm">
                reading_status
              </CardTitle>
              <Badge variant="primary">Attention Queue</Badge>
            </div>
            <CardDescription>
              Controls what you want to read next without mutating retrieval.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <div className="flex items-center justify-between rounded-material-base border border-border bg-background px-3.5 py-2.5">
              <span className="font-mono text-xs text-foreground">inbox</span>
              <span className="text-muted-foreground">
                Fresh captures awaiting triage
              </span>
            </div>
            <div className="flex items-center justify-between rounded-material-base border border-border bg-background px-3.5 py-2.5">
              <span className="font-mono text-xs text-foreground">later</span>
              <span className="text-muted-foreground">
                Intentional deep-reading shortlist
              </span>
            </div>
            <div className="flex items-center justify-between rounded-material-base border border-border bg-background px-3.5 py-2.5">
              <span className="font-mono text-xs text-foreground">
                archived
              </span>
              <span className="text-muted-foreground">
                Finished or skipped without cluttering memory
              </span>
            </div>
          </CardContent>
        </Card>

        <Card className="border-evergreen/40">
          <CardHeader>
            <div className="flex items-center justify-between">
              <CardTitle className="font-mono text-sm">brain_status</CardTitle>
              <Badge variant="evergreen">Knowledge Scope</Badge>
            </div>
            <CardDescription>
              Governs what enters hybrid search, recall decks, and MCP answers.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <div className="flex items-center justify-between rounded-material-base border border-border bg-background px-3.5 py-2.5">
              <span className="font-mono text-xs text-foreground">none</span>
              <span className="text-muted-foreground">
                Excluded from Second Brain search
              </span>
            </div>
            <div className="flex items-center justify-between rounded-material-base border border-border bg-background px-3.5 py-2.5">
              <span className="font-mono text-xs text-foreground">
                reference
              </span>
              <span className="text-muted-foreground">
                Working notes &amp; active project references
              </span>
            </div>
            <div className="flex items-center justify-between rounded-material-base border border-evergreen/40 bg-evergreen-surface px-3.5 py-2.5">
              <span className="font-mono text-xs font-medium text-evergreen">
                evergreen
              </span>
              <span className="text-foreground">
                Default scope for hybrid search &amp; AI agents
              </span>
            </div>
          </CardContent>
        </Card>
      </div>
    </section>
  );
}

export function SurfacesSection() {
  return (
    <section
      id="surfaces"
      className="border-y border-border bg-background-subtle py-20"
    >
      <div className="mx-auto max-w-6xl px-6">
        <div className="max-w-2xl">
          <Badge variant="primary">Four Synchronized Surfaces</Badge>
          <h2 className="mt-4 text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">
            Built for quiet reading on mobile, fast triage on desktop, and
            structured access for agents.
          </h2>
        </div>

        <div className="mt-10 grid gap-5 md:grid-cols-2">
          {SURFACES.map((surface) => {
            const Icon = surface.icon;
            return (
              <Card key={surface.id}>
                <CardHeader>
                  <div className="flex items-center justify-between gap-2">
                    <div className="inline-flex size-9 items-center justify-center rounded-material-base border border-border bg-background text-foreground">
                      <Icon className="size-4" aria-hidden="true" />
                    </div>
                    <Badge variant="outline">{surface.badge}</Badge>
                  </div>
                  <CardTitle className="mt-3 text-xl font-semibold">
                    {surface.title}
                  </CardTitle>
                  <CardDescription className="leading-relaxed">
                    {surface.description}
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <ul className="space-y-2 text-sm text-muted-foreground">
                    {surface.points.map((point) => (
                      <li key={point} className="flex items-start gap-2">
                        <span className="mt-2 size-1.5 shrink-0 rounded-full bg-evergreen" />
                        <span>{point}</span>
                      </li>
                    ))}
                  </ul>
                </CardContent>
              </Card>
            );
          })}
        </div>
      </div>
    </section>
  );
}

export function OpenDoorsSection() {
  return (
    <section id="open-doors" className="mx-auto max-w-6xl px-6 py-20">
      <div className="grid items-start gap-10 lg:grid-cols-[1fr_1.1fr]">
        <div>
          <Badge variant="outline">Open Protocol &amp; Data Sovereignty</Badge>
          <h2 className="mt-4 text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">
            Your library belongs in Postgres and SQLite, never trapped inside a
            walled garden.
          </h2>
          <p className="mt-4 text-base leading-relaxed text-muted-foreground">
            Every Almetia workspace runs behind row-level security on Postgres
            17 + pgvector, syncs delta snapshots to local SQLite on your
            devices, and exposes every operation over documented REST and MCP
            endpoints.
          </p>

          <div className="mt-6 flex flex-wrap gap-3">
            <a
              href={SITE.openApiUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={buttonVariants({ variant: "outline" })}
            >
              <Layers className="size-4" aria-hidden="true" />
              <span>Inspect OpenAPI 3.1</span>
              <ArrowUpRight className="size-4" aria-hidden="true" />
            </a>
            <a
              href={SITE.portalUrl}
              className={buttonVariants({ variant: "default" })}
            >
              <span>Launch Portal</span>
              <ArrowUpRight className="size-4" aria-hidden="true" />
            </a>
          </div>
        </div>

        <Card className="overflow-hidden">
          <div className="flex items-center justify-between border-b border-border bg-background-subtle px-4 py-2.5 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 font-mono">
              <Cpu className="size-3.5 text-foreground" aria-hidden="true" />
              Live Production Doors
            </span>
            <Badge variant="evergreen">api.almetia.com</Badge>
          </div>
          <CardContent className="space-y-4 pt-4 font-mono text-xs leading-relaxed">
            <div>
              <p className="text-muted-foreground"># Check API health</p>
              <pre className="mt-1.5 overflow-x-auto rounded-material-base border border-border bg-background p-3 text-foreground">
                {`curl -s https://api.almetia.com/health\n# {"service":"almetia-api","status":"ok"}`}
              </pre>
            </div>
            <div>
              <p className="text-muted-foreground">
                # Search your Evergreen Second Brain via REST
              </p>
              <pre className="mt-1.5 overflow-x-auto rounded-material-base border border-border bg-background p-3 text-foreground">
                {`curl -s "https://api.almetia.com/v1/brain/search?q=spaced+repetition" \\
  -H "Authorization: Bearer alm_pat_..."`}
              </pre>
            </div>
            <div>
              <p className="text-muted-foreground">
                # Connect any MCP client (OAuth2 PKCE or PAT)
              </p>
              <pre className="mt-1.5 overflow-x-auto rounded-material-base border border-border bg-background p-3 text-foreground">
                {`https://api.almetia.com/mcp`}
              </pre>
            </div>
          </CardContent>
        </Card>
      </div>
    </section>
  );
}

export function FinalCtaSection() {
  return (
    <section className="mx-auto max-w-6xl px-6 pb-24">
      <Card className="px-8 py-12 text-center sm:px-14">
        <Badge variant="highlight">Ready on app.almetia.com</Badge>
        <h2 className="mx-auto mt-4 max-w-2xl text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">
          Bring your Kindle clippings, Readwise archive, and daily reading into
          one calm space.
        </h2>
        <p className="mx-auto mt-4 max-w-xl text-base text-muted-foreground">
          Sign in to the portal to import your first archive, highlight with
          clarity, and start your daily FSRS recall deck.
        </p>
        <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
          <a
            href={SITE.portalUrl}
            className={buttonVariants({ variant: "default", size: "lg" })}
          >
            <span>Open app.almetia.com</span>
            <ArrowUpRight className="size-4" aria-hidden="true" />
          </a>
          <a
            href="#workflow"
            className={buttonVariants({ variant: "outline", size: "lg" })}
          >
            Try the Interactive Preview
          </a>
        </div>
      </Card>
    </section>
  );
}
