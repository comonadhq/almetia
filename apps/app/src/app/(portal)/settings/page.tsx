import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  ThemeSwitch,
} from "@almetia/ui";
import Link from "next/link";
import { AgentGrantsManager } from "@/components/settings/agent-grants-manager";
import { AgentRequests } from "@/components/settings/agent-requests";
import { BillingCard } from "@/components/settings/billing-card";
import { DeleteSpaceCard } from "@/components/settings/delete-space-card";
import { DigestPreferencesCard } from "@/components/settings/digest-preferences-card";
import { ExportRestoreCard } from "@/components/settings/export-restore-card";
import { TelegramBotCard } from "@/components/settings/telegram-bot-card";
import { TokensManager } from "@/components/settings/tokens-manager";
import { WeeklyLoopCard } from "@/components/settings/weekly-loop-card";

const SETTINGS_SECTIONS = [
  { href: "#billing", label: "Billing" },
  { href: "#weekly-loop", label: "Weekly Loop" },
  { href: "#study-digests", label: "Study Digests" },
  { href: "#appearance", label: "Appearance" },
  { href: "#tokens", label: "API Tokens" },
  { href: "#agent-grants", label: "Agent Grants" },
  { href: "#agent-requests", label: "Agent Requests" },
  { href: "#export-restore", label: "Export & Restore" },
  { href: "#telegram-bot", label: "Telegram" },
  { href: "#newsletter-inbox", label: "Newsletter" },
  { href: "#danger-zone", label: "Danger Zone" },
] as const;

export default function SettingsPage() {
  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-col gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            Settings
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Manage your trial or subscription plan, weekly reading loop, theme
            preferences, Personal Access Tokens, Agent Grants, Agent Requests,
            portable Space exports, and account deletion.
          </p>
        </div>
        <nav
          aria-label="Settings sections"
          className="flex flex-wrap gap-1.5 border-b border-gray-alpha-100 pb-4"
        >
          {SETTINGS_SECTIONS.map((section) => (
            <a
              key={section.href}
              href={section.href}
              className="rounded-material-small bg-gray-alpha-100 px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-gray-alpha-200 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {section.label}
            </a>
          ))}
        </nav>
      </header>

      <BillingCard />

      <WeeklyLoopCard />

      <DigestPreferencesCard />

      <Card id="appearance" className="scroll-mt-20">
        <CardHeader>
          <CardTitle level={2}>Appearance</CardTitle>
          <CardDescription>
            Switch between Light, System, and Dark color schemes.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ThemeSwitch label="Appearance theme" />
        </CardContent>
      </Card>

      <TokensManager />

      <AgentGrantsManager />

      <AgentRequests />

      <ExportRestoreCard />

      <TelegramBotCard />

      <Card id="newsletter-inbox" className="scroll-mt-20">
        <CardHeader>
          <CardTitle level={2}>Newsletter Inbox Address</CardTitle>
          <CardDescription>
            View, copy, or rotate your personal <code>inbox.almetia.com</code>{" "}
            forwarding address on the{" "}
            <Link href="/import" className="font-medium text-accent underline">
              Import
            </Link>{" "}
            page.
          </CardDescription>
        </CardHeader>
      </Card>

      <DeleteSpaceCard />
    </div>
  );
}
