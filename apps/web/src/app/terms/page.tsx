import type { Metadata } from "next";
import Link from "next/link";
import { SITE } from "@/lib/site";

export const metadata: Metadata = {
  title: "Terms of Service",
  description:
    "Terms governing your use of Almetia (Comonad) web, desktop, mobile, billing, API, and MCP services.",
  alternates: {
    canonical: `${SITE.url}/terms`,
  },
};

export default function TermsPage() {
  return (
    <article className="mx-auto max-w-3xl px-6 py-16 sm:py-20">
      <header className="border-b border-border pb-8">
        <p className="font-mono text-xs uppercase tracking-wider text-evergreen">
          Legal Pilot Draft · Updated December 2, 2026
        </p>
        <h1 className="mt-3 font-serif text-4xl font-medium tracking-tight text-foreground">
          Terms of Service
        </h1>
        <p className="mt-3 text-base leading-relaxed text-muted-foreground">
          These terms govern your access to Almetia, provided by Comonad
          (comonad.co.uk). By creating an account or using the service, you
          agree to these terms.
        </p>
        <p
          role="note"
          className="mt-4 rounded-md border border-border bg-muted/40 px-4 py-3 text-xs leading-relaxed text-muted-foreground"
        >
          <strong className="text-foreground">Pilot Draft Notice:</strong> These
          terms of service are drafted for the paid pilot release and await
          final legal counsel sign-off prior to general availability.
        </p>
      </header>

      <div className="mt-10 space-y-8 text-sm leading-7 text-foreground/90">
        <section className="space-y-2.5">
          <h2 className="font-serif text-2xl font-medium text-foreground">
            1. Your Account &amp; Personal Space
          </h2>
          <p>
            You are responsible for maintaining access to your sign-in email,
            Google account, and any personal access tokens or OAuth clients you
            authorize for your Space. Notify{" "}
            <a
              href="mailto:support@comonad.co.uk"
              className="text-primary underline underline-offset-4"
            >
              support@comonad.co.uk
            </a>{" "}
            if you suspect unauthorized access.
          </p>
        </section>

        <section className="space-y-2.5">
          <h2 className="font-serif text-2xl font-medium text-foreground">
            2. 14-Day Cardless Trial, Pricing &amp; Lapsed Access
          </h2>
          <p>
            New accounts start with a 14-day cardless free trial with full
            access to reading, imports, offline sync, active review, and
            Ghostreader. Paid plans are billed via Stripe at{" "}
            <strong className="text-foreground">$10 USD/month</strong> or{" "}
            <strong className="text-foreground">$96 USD/year</strong>, and you
            can switch plans or cancel at any time in the Stripe Customer
            Portal.
          </p>
          <p>
            If a recurring payment fails, your Space remains active while Stripe
            retries payment. If your trial ends without upgrading or your
            subscription becomes unpaid or canceled, your Space enters a lapsed
            read-only state: writes, sync pushes, new OAuth authorizations, and
            AI Ghostreader pause until renewal, while reads, portable Space
            exports, billing management, token revocation, and account deletion
            always remain open.
          </p>
        </section>

        <section className="space-y-2.5">
          <h2 className="font-serif text-2xl font-medium text-foreground">
            3. Ownership of Your Content &amp; Deletion
          </h2>
          <p>
            You retain full ownership of the highlights, annotations, notes, and
            archived snapshots you store in Almetia. You grant Comonad a
            limited, revocable license to host, index, back up, and process your
            content solely to deliver the service to you.
          </p>
          <p>
            You may export your Space as Markdown and JSON or permanently delete
            your Space and account from Settings at any time. Deleting your
            account automatically cancels any active Stripe subscription before
            erasing your Space data.
          </p>
        </section>

        <section className="space-y-2.5">
          <h2 className="font-serif text-2xl font-medium text-foreground">
            4. Acceptable Use
          </h2>
          <p>
            You agree to use Almetia only for lawful personal reading, research,
            and study. You must not attempt to bypass rate limits, probe other
            users&apos; Spaces, redistribute copyrighted books publicly through
            the service, or abuse inbound email and webhook endpoints.
          </p>
        </section>

        <section className="space-y-2.5">
          <h2 className="font-serif text-2xl font-medium text-foreground">
            5. Service Availability &amp; Warranty
          </h2>
          <p>
            Almetia is provided on an &ldquo;as is&rdquo; and &ldquo;as
            available&rdquo; basis during pilot and ongoing releases. While we
            maintain encrypted backups and strict tenant isolation, you are
            encouraged to keep periodic exports of critical archives.
          </p>
        </section>

        <section className="space-y-2.5">
          <h2 className="font-serif text-2xl font-medium text-foreground">
            6. Changes &amp; Contact
          </h2>
          <p>
            We may update these terms as Almetia evolves and will update the
            effective date at the top of this page. Questions about these terms
            can be sent to{" "}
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
          <Link href="/privacy" className="text-primary hover:underline">
            Privacy Policy
          </Link>
        </div>
      </div>
    </article>
  );
}
