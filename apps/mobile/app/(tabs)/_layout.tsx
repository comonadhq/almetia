import { Tabs } from "expo-router";

export default function TabsLayout() {
  return (
    <Tabs
      screenOptions={{
        headerStyle: { backgroundColor: "#faf8f4" },
        headerTitleStyle: { color: "#1a1c1e", fontWeight: "600" },
        tabBarActiveTintColor: "#1d5b79",
      }}
    >
      <Tabs.Screen name="index" options={{ title: "Library" }} />
      <Tabs.Screen name="recall" options={{ title: "Daily Recall" }} />
    </Tabs>
  );
}
