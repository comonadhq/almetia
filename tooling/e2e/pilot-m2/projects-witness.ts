import type { AlmetiaDb } from "@almetia/db";
import {
  addProjectItems,
  deleteProject,
  getProjectDetail,
  type ProjectDeleteResult,
  type ProjectDetailDto,
  type ProjectItemsAddResult,
  type ProjectOutcome,
  removeProjectItems,
} from "../../../apps/api/src/services/projects";
import {
  type ProjectHighlightEntry,
  type ProjectItemsChangeInput,
  type ProjectMembershipSnapshot,
  resolveProjectHighlights,
} from "../../../packages/schemas/src/projects";
import type { ItemSubject } from "../../../packages/schemas/src/subjects";

export type B05ProjectItemsInput = ProjectItemsChangeInput;
export type B05ProjectSnapshot = ProjectMembershipSnapshot;
export type B05ProjectHighlightEntry = ProjectHighlightEntry;
export type B05ProjectDetail = ProjectDetailDto;

export const resolveWitness: (
  snapshot: ProjectMembershipSnapshot,
) => readonly ProjectHighlightEntry[] = resolveProjectHighlights;

export const addItemsWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  input: {
    readonly projectId: string;
    readonly items: readonly ItemSubject[];
  },
) => Promise<ProjectOutcome<ProjectItemsAddResult>> = addProjectItems;

export const removeItemsWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  input: {
    readonly projectId: string;
    readonly items: readonly ItemSubject[];
  },
) => Promise<
  ProjectOutcome<{ readonly projectId: string; readonly removedCount: number }>
> = removeProjectItems;

export const getDetailWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  projectId: string,
) => Promise<ProjectOutcome<ProjectDetailDto>> = getProjectDetail;

export const deleteProjectWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  projectId: string,
) => Promise<ProjectOutcome<ProjectDeleteResult>> = deleteProject;
