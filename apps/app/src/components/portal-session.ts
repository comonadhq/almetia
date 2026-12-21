import { createContext, useEffect, useState } from "react";
import { subscribeOfflineAuthInvalidation } from "@/lib/offline-store";

export const PortalOwnerContext = createContext<string | null>(null);

export function usePortalSessionActive() {
  const [active, setActive] = useState(true);
  useEffect(() => subscribeOfflineAuthInvalidation(() => setActive(false)), []);
  return active;
}
