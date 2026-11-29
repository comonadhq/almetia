import { AppShell } from "@/components/app-shell";
import { readSupabasePublicEnv } from "@/lib/supabase/env";
import { createServerSupabaseClient } from "@/lib/supabase/server";

export default async function PortalLayout({
  children,
}: {
  readonly children: React.ReactNode;
}) {
  let userEmail: string | null = null;
  if (readSupabasePublicEnv() !== null) {
    const supabase = await createServerSupabaseClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    userEmail = user?.email ?? null;
  }

  return <AppShell userEmail={userEmail}>{children}</AppShell>;
}
