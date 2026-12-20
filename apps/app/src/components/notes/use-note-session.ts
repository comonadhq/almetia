import { useEffect, useState } from "react";
import { subscribeOfflineAuthInvalidation } from "@/lib/offline-store";

export function useNoteSessionActive() {
  const [active, setActive] = useState(true);
  useEffect(() => subscribeOfflineAuthInvalidation(() => setActive(false)), []);
  return active;
}
