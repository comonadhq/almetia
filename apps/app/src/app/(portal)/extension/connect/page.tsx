import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@almetia/ui";
import Link from "next/link";
import { ExtensionConnectConsent } from "@/components/settings/extension-connect-consent";
import { parseExtensionConnectParams } from "@/lib/extension-connect";

export default async function ExtensionConnectPage({
  searchParams,
}: {
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const parsed = parseExtensionConnectParams(params);

  if (!parsed.ok) {
    return (
      <div className="mx-auto max-w-2xl space-y-4">
        <h1 className="text-2xl font-semibold">Connect Browser Extension</h1>
        <Card className="w-full max-w-2xl">
          <CardHeader>
            <CardTitle level={2}>
              Invalid extension connection request
            </CardTitle>
            <CardDescription>
              The browser extension link is missing required PKCE S256
              parameters or contains invalid values.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <p role="alert" className="text-sm text-destructive">
              Return to your browser extension popup and start the sign-in flow
              again. No redirect was issued.
            </p>
            <Button variant="outline" render={<Link href="/settings" />}>
              Return to Settings
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-2xl space-y-4">
      <h1 className="text-2xl font-semibold">Connect Browser Extension</h1>
      <ExtensionConnectConsent
        key={`${parsed.data.browser}:${parsed.data.redirectUri}:${parsed.data.state}`}
        request={parsed.data}
      />
    </div>
  );
}
