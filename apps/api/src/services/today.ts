import {
  type AlmetiaDb,
  documents,
  highlights,
  type SpaceDb,
  withSpaceTransaction,
} from "@almetia/db";
import {
  HighlightProvenanceSchema,
  TODAY_REVIEW_LIMITS,
  type TodaySummary,
  type TodaySummaryInput,
  TodaySummarySchema,
} from "@almetia/schemas";
import { and, desc, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import { sessionClaimsForPrincipal } from "../auth/jwks";
import { type CaptureActor, listCaptureEvents } from "./captures";
import { loadActiveTodayQuote } from "./daily-quote";
import { getDailyReviewPlan } from "./learning";
import { listProjects } from "./projects";

const INBOX_PREVIEW_LIMIT = 5;
const CONTINUE_READING_LIMIT = 5;
const RECENT_HIGHLIGHTS_LIMIT = 6;
const ACTIVE_PROJECTS_LIMIT = 6;
const RECENT_CAPTURES_LIMIT = 5;

const TODAY_DOCUMENT_FIELDS = {
  id: documents.id,
  kind: documents.kind,
  title: documents.title,
  author: documents.author,
  canonicalUrl: documents.canonicalUrl,
  readingStatus: documents.readingStatus,
  brainStatus: documents.brainStatus,
  fetchStatus: documents.fetchStatus,
  readingProgress: documents.readingProgress,
  lastReadAt: documents.lastReadAt,
  createdAt: documents.createdAt,
  updatedAt: documents.updatedAt,
};

async function loadTodayDocuments(tx: AlmetiaDb, spaceId: string) {
  const liveDocument = and(
    eq(documents.spaceId, spaceId),
    isNull(documents.deletedAt),
  );
  const inboxCountRows = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(documents)
    .where(and(liveDocument, eq(documents.readingStatus, "inbox")));
  const inboxItems = await tx
    .select(TODAY_DOCUMENT_FIELDS)
    .from(documents)
    .where(and(liveDocument, eq(documents.readingStatus, "inbox")))
    .orderBy(desc(documents.createdAt), desc(documents.id))
    .limit(INBOX_PREVIEW_LIMIT);
  const continueReading = await tx
    .select(TODAY_DOCUMENT_FIELDS)
    .from(documents)
    .where(
      and(
        liveDocument,
        inArray(documents.readingStatus, ["inbox", "later"]),
        gt(documents.readingProgress, 0),
        lt(documents.readingProgress, 1),
      ),
    )
    .orderBy(
      desc(sql`coalesce(${documents.lastReadAt}, ${documents.updatedAt})`),
      desc(documents.id),
    )
    .limit(CONTINUE_READING_LIMIT);
  return {
    inboxCount: inboxCountRows[0]?.count ?? 0,
    inboxItems,
    continueReading,
  };
}

async function loadRecentHighlights(tx: AlmetiaDb, spaceId: string) {
  const rows = await tx
    .select({
      id: highlights.id,
      documentId: highlights.documentId,
      documentTitle: documents.title,
      text: highlights.text,
      note: highlights.note,
      provenance: highlights.provenance,
      attributedTo: highlights.attributedTo,
      attributedWork: highlights.attributedWork,
      createdAt: highlights.createdAt,
    })
    .from(highlights)
    .leftJoin(
      documents,
      and(eq(documents.id, highlights.documentId), isNull(documents.deletedAt)),
    )
    .where(and(eq(highlights.spaceId, spaceId), isNull(highlights.deletedAt)))
    .orderBy(desc(highlights.createdAt), desc(highlights.id))
    .limit(RECENT_HIGHLIGHTS_LIMIT);
  return rows.map(({ documentTitle, provenance, ...row }) => {
    const parsedProvenance = HighlightProvenanceSchema.safeParse(provenance);
    return {
      ...row,
      sourceTitle: documentTitle ?? row.attributedWork,
      provenance: parsedProvenance.success ? parsedProvenance.data : null,
    };
  });
}

function serializeTodayDocument<
  T extends {
    readonly lastReadAt: Date | null;
    readonly createdAt: Date;
    readonly updatedAt: Date;
  },
>(row: T) {
  return {
    ...row,
    lastReadAt: row.lastReadAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function fetchTodaySummary(
  spaceDb: SpaceDb,
  actor: CaptureActor,
  now: Date,
  input: TodaySummaryInput = {},
): Promise<TodaySummary> {
  const isAgent = actor.grantId !== undefined;
  return withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(actor),
    async (tx) => {
      const reviewOutcome = await getDailyReviewPlan(
        tx,
        actor.spaceId,
        { ...TODAY_REVIEW_LIMITS, ...input },
        now,
        { isAgent },
      );
      if (reviewOutcome.kind !== "ok") {
        throw new Error(
          `Space-wide daily review plan failed: ${reviewOutcome.message}`,
        );
      }
      const plan = reviewOutcome.value;
      const documentSections = await loadTodayDocuments(tx, actor.spaceId);
      const recentHighlights = await loadRecentHighlights(tx, actor.spaceId);
      const projects = await listProjects(
        tx,
        actor.spaceId,
        { status: "active", limit: ACTIVE_PROJECTS_LIMIT },
        { isAgent },
      );
      const recentCaptures = await listCaptureEvents(tx, actor.spaceId, {
        limit: RECENT_CAPTURES_LIMIT,
      });
      const { quote: quoteOfTheDay, observedAt: quoteObservedAt } =
        await loadActiveTodayQuote(tx, actor.spaceId, now);

      return TodaySummarySchema.parse({
        generatedAt: now.toISOString(),
        quoteOfTheDay,
        quoteObservedAt,
        review: {
          seed: plan.seed,
          ...(plan.dueRecallIds ? { dueRecallIds: plan.dueRecallIds } : {}),
          totalDueRecall: plan.totalDueRecall,
          recall: plan.recall.map((item) => ({
            cardId: item.cardId,
            subject: item.subject,
          })),
          rediscover: plan.rediscover.map((item) => ({
            subject: item.subject,
          })),
          reflect: plan.reflect.map((item) => ({ subject: item.subject })),
        },
        inbox: {
          count: documentSections.inboxCount,
          items: documentSections.inboxItems.map(serializeTodayDocument),
        },
        continueReading: documentSections.continueReading.map(
          serializeTodayDocument,
        ),
        recentHighlights: recentHighlights.map((row) => ({
          ...row,
          createdAt: row.createdAt.toISOString(),
        })),
        projects: projects.map((project) => ({
          id: project.id,
          name: project.name,
          descriptionMarkdown: project.descriptionMarkdown,
          status: project.status,
          learningPaused: project.learningPaused,
          documentCount: project.documentCount,
          highlightCount: project.highlightCount,
          noteCount: project.noteCount,
          updatedAt: project.updatedAt,
        })),
        recentCaptures,
      });
    },
  );
}
