import { Stack } from "expo-router";
import { ShareIntentProvider } from "expo-share-intent";
import { StatusBar } from "expo-status-bar";
import { MobileAuthProvider } from "@/lib/auth/auth-context";

export default function RootLayout() {
  return (
    <MobileAuthProvider>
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
