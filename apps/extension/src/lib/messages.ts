import { ExtensionBrowserSchema } from "@almetia/schemas";
import { z } from "zod";
import { DocumentDetailHighlightSchema } from "./clipper";

export const PageHighlightRenderItemSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  note: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
});
export type PageHighlightRenderItem = z.infer<
  typeof PageHighlightRenderItemSchema
>;

export const ExtensionRuntimeMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("almetia:authenticate"),
    apiBaseUrl: z.url().optional(),
    portalBaseUrl: z.url().optional(),
    browser: ExtensionBrowserSchema.optional(),
    deviceLabel: z.string().trim().min(1).max(80).optional(),
  }),
  z.object({
    type: z.literal("almetia:clip_page"),
    tabId: z.number().int().optional(),
    url: z.string().min(1),
    title: z.string().optional(),
    mode: z.enum(["page_as_seen", "url_only"]).default("page_as_seen"),
    projectId: z.uuid().nullable().optional(),
    fallbackToInbox: z.boolean().optional(),
    readingStatus: z.enum(["inbox", "later", "archived"]).optional(),
    selectionText: z.string().optional(),
    note: z.string().optional(),
    transcriptText: z.string().optional(),
  }),
  z.object({
    type: z.literal("almetia:create_highlight"),
    tabId: z.number().int().optional(),
    url: z.string().min(1),
    title: z.string().optional(),
    text: z.string().min(1),
    note: z.string().optional(),
    color: z.string().optional(),
    projectId: z.uuid().nullable().optional(),
    documentId: z.string().nullable().optional(),
    mode: z.enum(["page_as_seen", "url_only"]).optional(),
    standalone: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("almetia:lookup_page"),
    tabId: z.number().int().optional(),
    url: z.string().min(1),
    injectHighlights: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("almetia:inject_highlights"),
    tabId: z.number().int(),
    highlights: z.array(PageHighlightRenderItemSchema),
  }),
  z.object({
    type: z.literal("almetia:flush_queue"),
    force: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("almetia:retry_queue_entry"),
    entryId: z.string().min(1),
  }),
  z.object({
    type: z.literal("almetia:discard_queue_entry"),
    entryId: z.string().min(1),
  }),
  z.object({
    type: z.literal("almetia:open_sidepanel"),
    windowId: z.number().int().optional(),
    tabId: z.number().int().optional(),
  }),
]);
export type ExtensionRuntimeMessage = z.infer<
  typeof ExtensionRuntimeMessageSchema
>;

export const ContentScriptMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("almetia:render_highlights"),
    highlights: z.array(PageHighlightRenderItemSchema),
  }),
  z.object({
    type: z.literal("almetia:clear_highlights"),
  }),
]);
export type ContentScriptMessage = z.infer<typeof ContentScriptMessageSchema>;

export const LookupPageResponseSchema = z.object({
  ok: z.literal(true),
  document: z
    .object({
      id: z.string(),
      title: z.string(),
      canonicalUrl: z.string().nullable(),
      readingStatus: z.string(),
      fetchStatus: z.string(),
    })
    .nullable(),
  highlights: z.array(DocumentDetailHighlightSchema),
  assignedProjects: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      status: z.enum(["active", "archived"]),
    }),
  ),
  authStatus: z.enum(["valid", "expired", "lapsed", "disconnected"]),
});
export type LookupPageResponse = z.infer<typeof LookupPageResponseSchema>;
