import { Stack } from "expo-router";
import { ShareIntentProvider } from "expo-share-intent";
import { StatusBar } from "expo-status-bar";
import { useEffect } from "react";
import { MobileAuthProvider, useMobileAuth } from "@/lib/auth/auth-context";
import { bootstrapBackgroundSync, register } from "@/lib/background-sync";

export async function bootstrap(isSignedIn: boolean): Promise<boolean> {
  return bootstrapBackgroundSync({
    isSignedIn,
    registerTask: () => register(isSignedIn),
  });
}

function BackgroundSyncBootstrap() {
  const { loading, session } = useMobileAuth();

  useEffect(() => {
    if (!loading && session !== null) {
      void bootstrap(true);
    }
  }, [loading, session]);

  return null;
}

export default function RootLayout() {
  return (
    <MobileAuthProvider>
      <BackgroundSyncBootstrap />
      <ShareIntentProvider
        options={{ scheme: "almetia", resetOnBackground: true }}
      >
        <StatusBar style="auto" />
        <Stack screenOptions={{ headerShown: false }}>
          <Stack.Screen name="(tabs)" />
          <Stack.Screen
            name="document/[id]"
            options={{ headerShown: true, title: "Reader" }}
          />
          <Stack.Screen
            name="share"
            options={{
              presentation: "modal",
              headerShown: true,
              title: "Save to Almetia",
            }}
          />
          <Stack.Screen
            name="login"
            options={{
              presentation: "modal",
              headerShown: true,
              title: "Account",
            }}
          />
          <Stack.Screen name="auth/callback" />
        </Stack>
      </ShareIntentProvider>
    </MobileAuthProvider>
  );
}
