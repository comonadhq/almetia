import { parseSidebarCookieValue, SIDEBAR_COOKIE } from "@almetia/ui";
import { cookies } from "next/headers";
import { AppShell } from "@/components/app-shell";
import { readSupabasePublicEnv } from "@/lib/supabase/env";
import { createServerSupabaseClient } from "@/lib/supabase/server";

export default async function PortalLayout({
  children,
}: {
  readonly children: React.ReactNode;
}) {
  let userEmail: string | null = null;
  let ownerId: string | null = null;
  if (readSupabasePublicEnv() !== null) {
    const supabase = await createServerSupabaseClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    userEmail = user?.email ?? null;
    ownerId = user?.id ?? null;
  }

  const cookieStore = await cookies();
  const initialSidebarState = parseSidebarCookieValue(
    cookieStore.get(SIDEBAR_COOKIE)?.value,
  );

  return (
    <AppShell
      ownerId={ownerId}
      userEmail={userEmail}
      initialSidebarState={initialSidebarState}
    >
      {children}
    </AppShell>
  );
}
