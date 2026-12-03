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
import { BillingCard } from "@/components/settings/billing-card";
import { DeleteSpaceCard } from "@/components/settings/delete-space-card";
import { DigestPreferencesCard } from "@/components/settings/digest-preferences-card";
import { ExportRestoreCard } from "@/components/settings/export-restore-card";
import { TelegramBotCard } from "@/components/settings/telegram-bot-card";
import { TokensManager } from "@/components/settings/tokens-manager";
import { WeeklyLoopCard } from "@/components/settings/weekly-loop-card";

export default function SettingsPage() {
  return (
    <div className="flex flex-col gap-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">
          Settings
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Manage your trial or subscription plan, weekly reading loop, theme
          preferences, Personal Access Tokens, Agent Grants, portable Space
          exports, and account deletion.
        </p>
      </header>

      <BillingCard />

      <WeeklyLoopCard />

      <DigestPreferencesCard />

      <Card>
        <CardHeader>
          <CardTitle>Appearance</CardTitle>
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

      <ExportRestoreCard />

      <TelegramBotCard />

      <Card>
        <CardHeader>
          <CardTitle>Newsletter Inbox Address</CardTitle>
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
