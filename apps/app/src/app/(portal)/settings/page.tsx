import { Card, CardDescription, CardHeader, CardTitle } from "@almetia/ui";
import Link from "next/link";
import { TokensManager } from "@/components/settings/tokens-manager";

export default function SettingsPage() {
  return (
    <div className="flex flex-col gap-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Manage Personal Access Tokens for MCP clients, CLI tools, and the
          Almetia Desktop companion.
        </p>
      </header>

      <TokensManager />

      <Card>
        <CardHeader>
          <CardTitle>Newsletter Inbox Address</CardTitle>
          <CardDescription>
            View, copy, or rotate your personal <code>inbox.almetia.com</code>{" "}
            forwarding address on the{" "}
            <Link href="/import" className="text-primary underline">
              Import Sources
            </Link>{" "}
            page.
          </CardDescription>
        </CardHeader>
      </Card>
    </div>
  );
}
