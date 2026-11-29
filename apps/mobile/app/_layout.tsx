import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";

export default function RootLayout() {
  return (
    <>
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
      </Stack>
    </>
  );
}
