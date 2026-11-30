import { Badge, buttonVariants } from "@almetia/ui";
import {
  ArrowRight,
  ArrowUpRight,
  BookMarked,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import {
  FinalCtaSection,
  OpenDoorsSection,
  SurfacesSection,
  TwoAxisSection,
} from "@/components/feature-sections";
import { WorkflowPreview } from "@/components/workflow-preview";
import { SITE } from "@/lib/site";

const HERO_PILLARS = [
  {
    icon: BookMarked,
    text: "Kindle USB, Cloud & Readwise import",
  },
  {
    icon: Sparkles,
    text: "Dual-track FSRS recall (82% / 90%)",
  },
  {
    icon: ShieldCheck,
    text: "Offline SQLite + open REST & MCP",
  },
] as const;

export default function HomePage() {
  return (
    <>
      <section className="relative overflow-hidden border-b border-border">
        <div className="mx-auto max-w-6xl px-6 pt-16 pb-20 sm:pt-24 sm:pb-24">
          <div className="mx-auto max-w-3xl text-center">
            <Badge variant="evergreen">
              Personal Reading · Recall · Second Brain
            </Badge>

            <h1 className="mt-6 text-4xl font-semibold tracking-tight text-foreground sm:text-6xl sm:leading-[1.08]">
              Read deliberately.{" "}
              <span className="text-accent">Keep what lasts.</span>
            </h1>

            <p className="mx-auto mt-6 max-w-2xl text-base leading-relaxed text-muted-foreground sm:text-lg">
              Almetia unifies your reading inbox, Kindle and Readwise
              highlights, dual-track FSRS recall, and Evergreen Second Brain
              into one calm system with offline clients and open MCP doors.
            </p>

            <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
              <a
                href={SITE.portalUrl}
                className={buttonVariants({ variant: "default", size: "lg" })}
              >
                <span>Open Portal</span>
                <ArrowUpRight className="size-4" aria-hidden="true" />
              </a>
              <a
                href="#workflow"
                className={buttonVariants({ variant: "outline", size: "lg" })}
              >
                <span>Explore the Workflow</span>
                <ArrowRight className="size-4" aria-hidden="true" />
              </a>
            </div>

            <div className="mt-10 flex flex-wrap items-center justify-center gap-x-6 gap-y-2.5 text-sm text-muted-foreground">
              {HERO_PILLARS.map((pillar) => {
                const Icon = pillar.icon;
                return (
                  <span
                    key={pillar.text}
                    className="inline-flex items-center gap-2"
                  >
                    <Icon
                      className="size-4 text-evergreen"
                      aria-hidden="true"
                    />
                    {pillar.text}
                  </span>
                );
              })}
            </div>
          </div>

          <div id="workflow" className="mt-14 scroll-mt-24">
            <WorkflowPreview />
          </div>
        </div>
      </section>

      <TwoAxisSection />
      <SurfacesSection />
      <OpenDoorsSection />
      <FinalCtaSection />
    </>
  );
}
