import type { ItemSubject } from "@almetia/schemas";
import {
  addProjectItems,
  type AlmetiaApiClient,
  createProject,
  createStandaloneHighlight,
  type HighlightItem,
  type HighlightListResponse,
  listHighlights,
  listProjects,
  loadProjectDetail,
  type ProjectDetail,
  type ProjectItemsAddResponse,
  type ProjectItemsRemoveResponse,
  type ProjectListResponse,
  type ProjectMembershipAction,
  type ProjectMutationResponse,
  removeProjectItems,
  type StandaloneHighlightCreateResponse,
} from "../../../apps/app/src/lib/api";

export type B07ProjectDetail = ProjectDetail;
export type B07HighlightItem = HighlightItem;
export type B07ProjectMembershipAction = ProjectMembershipAction;

export const createProjectWitness: (
  client: AlmetiaApiClient,
  input: {
    readonly name: string;
    readonly descriptionMarkdown?: string;
  },
) => Promise<ProjectMutationResponse> = createProject;

export const loadProjectDetailWitness: (
  client: AlmetiaApiClient,
  id: string,
) => Promise<ProjectDetail> = loadProjectDetail;

export const listProjectsWitness: (
  client: AlmetiaApiClient,
) => Promise<ProjectListResponse> = listProjects;

export const listHighlightsWitness: (
  client: AlmetiaApiClient,
) => Promise<HighlightListResponse> = listHighlights;

export const createStandaloneHighlightWitness: (
  client: AlmetiaApiClient,
  input: { readonly text: string },
) => Promise<StandaloneHighlightCreateResponse> = createStandaloneHighlight;

export const addProjectItemsWitness: (
  client: AlmetiaApiClient,
  input: {
    readonly projectId: string;
    readonly items: readonly ItemSubject[];
  },
) => Promise<ProjectItemsAddResponse> = addProjectItems;

export const removeProjectItemsWitness: (
  client: AlmetiaApiClient,
  input: {
    readonly projectId: string;
    readonly items: readonly ItemSubject[];
  },
) => Promise<ProjectItemsRemoveResponse> = removeProjectItems;

export async function createAndLoadProjectWitness(
  client: AlmetiaApiClient,
  input: {
    readonly name: string;
    readonly descriptionMarkdown?: string;
  },
): Promise<ProjectDetail> {
  const created = await createProject(client, input);
  return loadProjectDetail(client, created.project.id);
}
