import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  ThemeSwitch,
} from "@almetia/ui";
import Link from "next/link";
import { TokensManager } from "@/components/settings/tokens-manager";

export default function SettingsPage() {
  return (
    <div className="flex flex-col gap-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">
          Settings
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Manage theme preferences and Personal Access Tokens for MCP clients,
          CLI tools, and the Almetia Desktop companion.
        </p>
      </header>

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
    </div>
  );
}
