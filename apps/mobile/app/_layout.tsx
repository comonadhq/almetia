import { Stack } from "expo-router";
import { ShareIntentProvider } from "expo-share-intent";
import { StatusBar } from "expo-status-bar";
import { useEffect, useRef } from "react";
import { AppState } from "react-native";
import { MobileAuthProvider, useMobileAuth } from "@/lib/auth/auth-context";
import { bootstrapBackgroundSync, register } from "@/lib/background-sync";
import { getMobileSpaceStore } from "@/lib/local-db";
import { drainForegroundSharedCaptures } from "@/lib/share-capture";
import { syncActiveMobileSpace } from "@/lib/sync-active-space";

export async function bootstrap(isSignedIn: boolean): Promise<boolean> {
  return bootstrapBackgroundSync({
    isSignedIn,
    registerTask: () => register(isSignedIn),
  });
}

function BackgroundSyncBootstrap() {
  const { loading, session } = useMobileAuth();
  const appStateRef = useRef<string | null | undefined>(AppState.currentState);

  useEffect(() => {
    appStateRef.current = AppState.currentState;
    if (loading || session === null) {
      return;
    }
    const userId = session.user.id;
    void bootstrap(true);

    const subscription = AppState.addEventListener("change", (nextState) => {
      const previousState = appStateRef.current;
      appStateRef.current = nextState;
      if (previousState !== "active" && nextState === "active") {
        void drainForegroundSharedCaptures({
          sessionUserId: userId,
          getStore: getMobileSpaceStore,
          syncActiveSpace: () =>
            syncActiveMobileSpace({ expectedUserId: userId }),
        }).catch(() => undefined);
      }
    });

    return () => {
      subscription.remove();
    };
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
