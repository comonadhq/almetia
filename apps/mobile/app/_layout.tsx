import { Stack } from "expo-router";
import { ShareIntentProvider } from "expo-share-intent";
import { StatusBar } from "expo-status-bar";
import { useEffect } from "react";
import { AppState } from "react-native";
import { MobileAuthProvider, useMobileAuth } from "@/lib/auth/auth-context";
import { bootstrapBackgroundSync, register } from "@/lib/background-sync";
import { getMobileSpaceStore } from "@/lib/local-db";
import {
  drainForegroundSharedCaptures,
  startForegroundShareDrainBootstrap,
} from "@/lib/share-capture";
import { syncActiveMobileSpace } from "@/lib/sync-active-space";
import { MobileThemeProvider, useMobileTheme } from "@/theme/theme-context";

export async function bootstrap(isSignedIn: boolean): Promise<boolean> {
  return bootstrapBackgroundSync({
    isSignedIn,
    registerTask: () => register(isSignedIn),
  });
}

function BackgroundSyncBootstrap() {
  const { loading, session } = useMobileAuth();

  useEffect(() => {
    if (loading || session === null) {
      return;
    }
    const userId = session.user.id;
    void bootstrap(true);

    return startForegroundShareDrainBootstrap({
      initialState: AppState.currentState,
      subscribeAppState: (listener) => {
        const subscription = AppState.addEventListener("change", listener);
        return () => {
          subscription.remove();
        };
      },
      drain: () =>
        drainForegroundSharedCaptures({
          sessionUserId: userId,
          getStore: getMobileSpaceStore,
          syncActiveSpace: () =>
            syncActiveMobileSpace({ expectedUserId: userId }),
        }),
    });
  }, [loading, session]);

  return null;
}

function RootStackShell() {
  const { scheme, tokens } = useMobileTheme();

  return (
    <ShareIntentProvider
      options={{ scheme: "almetia", resetOnBackground: true }}
    >
      <StatusBar style={scheme === "dark" ? "light" : "dark"} />
      <Stack
        screenOptions={{
          headerShown: false,
          headerStyle: { backgroundColor: tokens.colors.surface },
          headerTintColor: tokens.colors.text,
          contentStyle: { backgroundColor: tokens.colors.background },
        }}
      >
        <Stack.Screen name="(tabs)" />
        <Stack.Screen
          name="document/[id]"
          options={{ headerShown: true, title: "Reader" }}
        />
        <Stack.Screen
          name="notes/index"
          options={{ headerShown: true, title: "Notes" }}
        />
        <Stack.Screen
          name="notes/[id]"
          options={{ headerShown: true, title: "Note" }}
        />
        <Stack.Screen
          name="highlights"
          options={{ headerShown: true, title: "Highlights" }}
        />
        <Stack.Screen
          name="projects/index"
          options={{ headerShown: true, title: "Projects" }}
        />
        <Stack.Screen
          name="projects/[id]"
          options={{ headerShown: true, title: "Project" }}
        />
        <Stack.Screen
          name="search"
          options={{ headerShown: true, title: "Search" }}
        />
        <Stack.Screen
          name="settings"
          options={{ headerShown: true, title: "Settings" }}
        />
        <Stack.Screen name="recall" />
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
  );
}

export default function RootLayout() {
  return (
    <MobileThemeProvider>
      <MobileAuthProvider>
        <BackgroundSyncBootstrap />
        <RootStackShell />
      </MobileAuthProvider>
    </MobileThemeProvider>
  );
}
