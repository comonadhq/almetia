"use client";

import { useState, useEffect } from "react";
import { createApiClient, listProjects, type ProjectSummary } from "@/lib/api";
import { subscribeOfflineAuthInvalidation } from "@/lib/offline-store";

type ProjectList = {
  readonly status: "loading" | "ready" | "failed";
  readonly projects: readonly ProjectSummary[];
};

export function useProjectOptions(scope: "all" | "active", enabled = true) {
  const [attempt, setAttempt] = useState(0);
  const [list, setList] = useState<ProjectList>({
    status: "loading",
    projects: [],
  });
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const unsubscribe = subscribeOfflineAuthInvalidation(() => {
      active = false;
      setList({ status: "failed", projects: [] });
    });
    async function load() {
      const client = createApiClient();
      const projects = new Map<string, ProjectSummary>();
      let offset = 0;
      while (active) {
        const page = await listProjects(client, {
          ...(scope === "active" ? { status: "active" } : {}),
          limit: 100,
          offset,
        });
        if (!active) return;
        for (const project of page.projects) projects.set(project.id, project);
        if (page.nextOffset == null) break;
        if (page.nextOffset <= offset || page.projects.length === 0)
          throw new Error("Project listing did not advance.");
        offset = page.nextOffset;
      }
      if (active)
        setList({ status: "ready", projects: [...projects.values()] });
    }
    void load().catch(() => {
      if (active) setList({ status: "failed", projects: [] });
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [enabled, attempt, scope]);
  function retry() {
    setList({ status: "loading", projects: [] });
    setAttempt((previous) => previous + 1);
  }
  return { ...list, retry };
}
