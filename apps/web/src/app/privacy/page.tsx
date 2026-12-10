import type { Metadata } from "next";
import Link from "next/link";
import { SITE } from "@/lib/site";

export const metadata: Metadata = {
  title: "Privacy Policy",
  description:
    "How Almetia (Comonad) collects, stores, and protects your reading library, highlights, notes, billing, and account data.",
  alternates: {
    canonical: `${SITE.url}/privacy`,
  },
};

export default function PrivacyPage() {
  return (
    <article className="mx-auto max-w-3xl px-6 py-16 sm:py-20">
      <header className="border-b border-border pb-8">
        <p className="font-mono text-xs uppercase tracking-wider text-evergreen">
          Legal · Updated December 10, 2026
        </p>
        <h1 className="mt-3 font-serif text-4xl font-medium tracking-tight text-foreground">
          Privacy Policy
        </h1>
        <p className="mt-3 text-base leading-relaxed text-muted-foreground">
          Almetia is operated by Comonad (comonad.co.uk). This policy explains
          what data Almetia processes when you use{" "}
          <span className="font-mono text-sm">almetia.com</span>,{" "}
          <span className="font-mono text-sm">app.almetia.com</span>, the
          browser extensions (Chrome, Edge, and Firefox), the desktop companion,
          the mobile app, and the API.
        </p>
      </header>

      <div className="mt-10 space-y-8 text-sm leading-7 text-foreground/90">
        <section className="space-y-2.5">
          <h2 className="font-serif text-2xl font-medium text-foreground">
            1. Data You Provide
          </h2>
          <p>
            When you create an account with email or Google sign-in, we store
            your email address and authentication identifiers in Supabase Auth
            to provision your personal Space, 14-day cardless trial window, and
            private newsletter inbox slug.
          </p>
          <p>
            When you import or save reading material, we store your documents,
            cached snapshots, highlights, annotations, notes, learning
            enrolments, review history, and embeddings inside your isolated
            Space protected by PostgreSQL row-level security.
          </p>
        </section>

        <section className="space-y-2.5">
          <h2 className="font-serif text-2xl font-medium text-foreground">
            2. Local-First, Kindle Credentials &amp; Analytics
          </h2>
          <p>
            Almetia never asks for or stores your Amazon password on our
            servers. Kindle Cloud sync runs strictly inside an isolated browser
            session on your own desktop computer, and offline caches stay in
            local SQLite storage on your devices.
          </p>
          <p>
            Weekly reading loop progress is derived directly from your own Space
            tables (captures, document reading progress, highlights, and review
            events). The signed-in app, desktop companion, mobile app, and
            browser extensions run zero third-party behavioral analytics or
            advertising trackers.
          </p>
          <p>
            The public marketing site at almetia.com uses Plausible to count
            pageviews. Plausible is cookieless analytics: it does not set a
            cookie, and it does not follow visitors across other websites.
          </p>
        </section>

        <section className="space-y-2.5">
          <h2 className="font-serif text-2xl font-medium text-foreground">
            3. AI Processing &amp; Zero Data Retention
          </h2>
          <p>
            Enrichment summaries, vector embeddings, active recall card drafts,
            and Ghostreader synthesis route through Vercel AI Gateway with{" "}
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">
              zeroDataRetention: true
            </code>
            . Your reading library is never used to train third-party AI models.
          </p>
        </section>

        <section className="space-y-2.5">
          <h2 className="font-serif text-2xl font-medium text-foreground">
            4. Subprocessors
          </h2>
          <ul className="list-disc space-y-1.5 pl-5 text-muted-foreground">
            <li>
              <strong className="text-foreground">Supabase</strong> (EU West):
              PostgreSQL database, pgvector search, backups, and authentication.
            </li>
            <li>
              <strong className="text-foreground">Fly.io</strong> (London): API
              runtime (<code>api.almetia.com</code>).
            </li>
            <li>
              <strong className="text-foreground">Vercel</strong>: Web portal (
              <code>app.almetia.com</code>), marketing site (
              <code>almetia.com</code>), and AI Gateway routing.
            </li>
            <li>
              <strong className="text-foreground">Stripe</strong>: Paid plan
              checkout, recurring subscription billing, and Customer Portal.
              Payment card details are processed exclusively by Stripe and never
              stored on Almetia servers.
            </li>
            <li>
              <strong className="text-foreground">Resend</strong> (EU West):
              Transactional sign-in emails (<code>mail.almetia.com</code>) and
              inbound newsletter routing (<code>inbox.almetia.com</code>).
            </li>
            <li>
              <strong className="text-foreground">Trigger.dev</strong>:
              Background document caching and enrichment tasks (receiving opaque
              IDs only).
            </li>
            <li>
              <strong className="text-foreground">Plausible</strong> (EU):
              cookieless pageview counts for the public marketing site (
              <code>almetia.com</code>) only.
            </li>
          </ul>
        </section>

        <section className="space-y-2.5">
          <h2 className="font-serif text-2xl font-medium text-foreground">
            5. Cookies &amp; Sessions
          </h2>
          <p>
            Almetia uses essential HttpOnly cookies solely to maintain your
            signed-in session and remember your preferred sign-in method. We do
            not sell personal data or run third-party advertising trackers.
            Plausible on the marketing site is cookieless analytics and does not
            set a cookie.
          </p>
        </section>

        <section id="browser-extensions" className="space-y-2.5">
          <h2 className="font-serif text-2xl font-medium text-foreground">
            6. Browser Extensions (Web Clipper)
          </h2>
          <p>
            The Almetia Web Clipper for Chrome, Microsoft Edge, and Firefox uses
            narrow{" "}
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">
              activeTab
            </code>{" "}
            permissions with zero broad host permissions (
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">
              &lt;all_urls&gt;
            </code>{" "}
            or{" "}
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">
              https://*/*
            </code>
            ) and performs zero passive background browsing tracking.
          </p>
          <p>
            Page data is read only when you explicitly invoke the extension
            (clicking Save, highlighting a passage, or opening the Sidepanel).
            Depending on your chosen mode, the extension transmits the active
            tab URL, title, optional rendered page HTML and readable page
            images, selected Highlights, and visible YouTube transcript text
            directly to your isolated Almetia Space at{" "}
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">
              api.almetia.com
            </code>{" "}
            using your revocable 180-day scoped Personal Access Token.
          </p>
          <p>
            When you are offline, pending captures are compressed locally in
            extension IndexedDB and{" "}
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">
              storage.local
            </code>{" "}
            until delivered; disconnecting clears the local queue immediately.
            The extension never collects third-party site passwords, runs zero
            analytics or advertising trackers, and adheres to Chrome Web Store
            Limited Use, Microsoft Edge Add-ons, and Mozilla AMO data-use
            policies.
          </p>
        </section>

        <section className="space-y-2.5">
          <h2 className="font-serif text-2xl font-medium text-foreground">
            7. Portable Export, Account Deletion &amp; Contact
          </h2>
          <p>
            You own your library and can download a lossless ZIP and Markdown
            export of your entire Space or any single Project from Settings, the
            REST API, or MCP at any time, including after a trial or plan
            lapses.
          </p>
          <p>
            You can permanently delete your Space and account directly from
            Settings. Account deletion cancels any active Stripe subscription
            first, removes your authentication account, and cascades all tenant
            records across your Space. For privacy questions or manual requests,
            email{" "}
            <a
              href="mailto:support@comonad.co.uk"
              className="text-primary underline underline-offset-4"
            >
              support@comonad.co.uk
            </a>
            .
          </p>
        </section>

        <div className="border-t border-border pt-6 text-xs text-muted-foreground">
          <Link href="/" className="text-primary hover:underline">
            Back to Almetia
          </Link>
          <span className="mx-2">·</span>
          <Link href="/terms" className="text-primary hover:underline">
            Terms of Service
          </Link>
        </div>
      </div>
    </article>
  );
}
