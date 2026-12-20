"use client";

import {
  Button,
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Field,
  FieldLabel,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  toast,
} from "@almetia/ui";
import Link from "next/link";
import { useState } from "react";
import {
  addProjectItems,
  createApiClient,
  type HighlightItem,
} from "@/lib/api";
import type { useProjectOptions } from "@/lib/use-project-options";

export function AssignHighlightProjectDialog({
  highlight,
  list,
  onAssigned,
  open,
  onOpenChange,
}: {
  readonly highlight: HighlightItem | null;
  readonly list: ReturnType<typeof useProjectOptions>;
  readonly onAssigned?: (id: string) => void;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const [selectedProjectId, setSelectedProjectId] = useState<string>("");
  const [submitting, setSubmitting] = useState(false);

  const { projects } = list;
  const effectiveProjectId =
    projects.find((project) => project.id === selectedProjectId)?.id ??
    projects[0]?.id;
  const [failure, setFailure] = useState(false);

  async function handleAssign(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (highlight === null || !effectiveProjectId || submitting) return;
    setFailure(false);
    setSubmitting(true);
    try {
      const client = createApiClient();
      const res = await addProjectItems(client, {
        projectId: effectiveProjectId,
        items: [{ kind: "highlight", highlightId: highlight.id }],
      });
      if (
        res.projectId !== effectiveProjectId ||
        res.addedCount + res.alreadyPresentCount !== 1
      ) {
        setFailure(true);
        return;
      }
      onAssigned?.(res.projectId);
      toast.success(
        res.addedCount > 0
          ? "Highlight added to Project."
          : "Highlight is already in that Project.",
      );
      onOpenChange(false);
    } catch {
      setFailure(true);
    } finally {
      setSubmitting(false);
    }
  }

  const projectItems = projects.map((project) => ({
    value: project.id,
    label: project.name,
  }));

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!submitting) {
          setFailure(false);
          onOpenChange(next);
        }
      }}
    >
      <DialogBackdrop className="motion-reduce:transition-none" />
      <DialogContent className="motion-reduce:transition-none">
        <DialogTitle>Add Highlight to Project</DialogTitle>
        <DialogDescription>
          Link this passage directly to one of your Projects.
        </DialogDescription>
        {list.status === "failed" ? (
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm" role="alert">
              Could not load Projects.
            </p>
            <Button type="button" variant="outline" onClick={list.retry}>
              Retry
            </Button>
          </div>
        ) : list.status === "loading" ? (
          <p role="status" className="text-sm">
            Loading Projects…
          </p>
        ) : projects.length === 0 ? (
          <div className="flex flex-col gap-3">
            <p className="text-sm text-muted-foreground">
              Create a Project first to group passages across Documents and
              Standalone Highlights.
            </p>
            <div className="flex justify-end gap-2">
              <DialogClose>Close</DialogClose>
              <Link
                href="/projects"
                className="inline-flex h-9 items-center rounded-material-base bg-primary px-3.5 text-sm font-medium text-primary-foreground"
              >
                Open Projects
              </Link>
            </div>
          </div>
        ) : (
          <form
            onSubmit={(event) => void handleAssign(event)}
            className="flex flex-col gap-4"
          >
            <Field>
              <FieldLabel>Project</FieldLabel>
              <Select
                disabled={submitting}
                items={projectItems}
                value={effectiveProjectId}
                onValueChange={(value) => {
                  if (typeof value === "string") {
                    setFailure(false);
                    setSelectedProjectId(value);
                  }
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {projects.map((project) => (
                    <SelectItem key={project.id} value={project.id}>
                      {project.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            {failure && (
              <p role="alert" className="text-sm text-destructive">
                Could not confirm this Project. Try again.
              </p>
            )}
            <div className="flex justify-end gap-2">
              <DialogClose disabled={submitting}>Cancel</DialogClose>
              <Button
                type="submit"
                disabled={submitting || !effectiveProjectId}
              >
                {submitting ? "Adding..." : "Add to Project"}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
