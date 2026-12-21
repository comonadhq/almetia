import { ExtensionBrowserSchema, HttpUrlSchema } from "@almetia/schemas";
import { z } from "zod";

export const PageHighlightRenderItemSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  prefix: z.string().optional(),
  suffix: z.string().optional(),
  note: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
});
export type PageHighlightRenderItem = z.infer<
  typeof PageHighlightRenderItemSchema
>;

const captureRequest = {
  idempotencyKey: z.string().min(1).max(250).optional(),
  owner: z
    .object({
      apiBaseUrl: HttpUrlSchema,
      spaceId: z.string().nullable(),
      tokenId: z.string().optional(),
    })
    .optional(),
};

export const ExtensionRuntimeMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("almetia:authenticate"),
    apiBaseUrl: HttpUrlSchema.optional(),
    portalBaseUrl: HttpUrlSchema.optional(),
    browser: ExtensionBrowserSchema.optional(),
    deviceLabel: z.string().trim().min(1).max(80).optional(),
  }),
  z.object({
    type: z.literal("almetia:clip_page"),
    ...captureRequest,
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
    video: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("almetia:create_highlight"),
    ...captureRequest,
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

export const SidepanelNotificationSchema = z.object({
  type: z.literal("almetia:refresh_active_tab"),
});
