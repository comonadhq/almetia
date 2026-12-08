import { afterEach, describe, expect, test } from "bun:test";
import { ClientEventIdSchema, DEFAULT_DIGEST_SETTINGS } from "@almetia/schemas";
import {
  cleanup,
  render,
  screen,
  testNavigation,
  trpcOk,
  userEvent,
  waitFor,
} from "./setup";
import { GhostreaderRenderer } from "@/components/ghostreader/ghostreader-renderer";
import { NoteBacklinks } from "@/components/notes/note-backlinks";
import { NoteEditor } from "@/components/notes/note-editor";
import { DocumentHighlightsSidebar } from "@/components/reader/document-highlights-sidebar";
import { PendingAgentGrades } from "@/components/review/pending-agent-grades";
import { RecallCard } from "@/components/review/recall-card";
import { RediscoverCard } from "@/components/review/rediscover-card";
import { ReflectCard } from "@/components/review/reflect-card";
import { DigestPreferencesCard } from "@/components/settings/digest-preferences-card";

const ORIGINAL_FETCH = globalThis.fetch;

const SPACE_ID = "11111111-1111-4111-8111-111111111111";
const DOC_ID = "22222222-2222-4222-8222-222222222222";
const HL_ID = "33333333-3333-4333-8333-333333333333";
const NOTE_ID = "44444444-4444-4444-8444-444444444444";
const CARD_ID = "55555555-5555-4555-8555-555555555555";
const PROJECT_ID = "66666666-6666-4666-8666-666666666666";

function installFetchMock(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
): void {
  const mocked = async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    return handler(url, init);
  };
  Reflect.set(globalThis, "fetch", mocked);
}

afterEach(() => {
  cleanup();
  globalThis.fetch = ORIGINAL_FETCH;
  testNavigation.params = {};
  testNavigation.pathname = "/";
  testNavigation.pushed = [];
  testNavigation.searchParams = new URLSearchParams();
});

describe("B04 web Markdown edit and display surfaces [criterion:B04-EDIT-1] [criterion:B04-RENDER-1]", () => {
  test("opens NoteEditor, ReflectCard, and Highlight reflection notes in WYSIWYG by default while keeping verbatim Highlight passages plain text [criterion:B04-EDIT-1] [control:b04-edit-surfaces]", async () => {
    const { container: noteContainer, unmount: unmountNote } = render(
      <NoteEditor
        mode="create"
        spaceId={SPACE_ID}
        initialTitle="Draft Note"
        initialSlug="draft-note"
        initialBodyMarkdown="Write **formatted** prose."
        linkTargets={[]}
      />,
    );
    await waitFor(() => {
      const editorEl = noteContainer.querySelector(
        '[data-slot="markdown-editor"][data-mode="wysiwyg"]',
      );
      expect(editorEl).not.toBeNull();
      expect(
        noteContainer.querySelector(".ProseMirror strong")?.textContent,
      ).toBe("formatted");
    });
    unmountNote();

    const { container: reflectContainer, unmount: unmountReflect } = render(
      <ReflectCard
        spaceId={SPACE_ID}
        ownerId={null}
        item={{
          subject: { kind: "highlight", highlightId: HL_ID },
          text: "Verbatim **stars** stay literal in Highlights.",
          note: null,
          title: "Source Book",
          author: "Ada",
          documentId: DOC_ID,
          lastReflectedAt: null,
          createdAt: "2026-12-01T10:00:00.000Z",
        }}
        remaining={1}
        startedAtMs={Date.now()}
        linkTargets={[]}
        existingSlugs={new Set()}
        onSaved={() => {}}
        onSkip={() => {}}
      />,
    );
    await waitFor(() => {
      expect(
        reflectContainer.querySelector(
          '[data-slot="markdown-editor"][data-mode="wysiwyg"]',
        ),
      ).not.toBeNull();
    });
    const reflectQuote = reflectContainer.querySelector("blockquote");
    expect(reflectQuote?.textContent).toBe(
      "Verbatim **stars** stay literal in Highlights.",
    );
    expect(reflectQuote?.querySelector("strong")).toBeNull();
    unmountReflect();

    const { container: sidebarContainer } = render(
      <DocumentHighlightsSidebar
        documentId={DOC_ID}
        highlights={[
          {
            id: HL_ID,
            documentId: DOC_ID,
            documentTitle: null,
            documentAuthor: null,
            text: "Exact **verbatim** quote",
            note: "My **Markdown** reflection with `code`.",
            color: "amber",
            locationStart: null,
            anchor: null,
            provenance: null,
            attributedTo: null,
            attributedWork: null,
            attributedUrl: null,
            attributedLocator: null,
            convertedFromDocumentId: null,
            createdAt: "2026-12-01T10:00:00.000Z",
          },
        ]}
        resolvedByHighlightId={new Map()}
        onLocateHighlight={() => {}}
        onHighlightsChanged={async () => {}}
      />,
    );

    await waitFor(() => {
      expect(
        sidebarContainer.querySelector(
          '[data-slot="markdown-editor"][data-mode="wysiwyg"]',
        ),
      ).not.toBeNull();
    });
    const passageInput = screen.getByRole("textbox", {
      name: "Highlight passage",
    });
    expect(passageInput instanceof HTMLTextAreaElement).toBe(true);
    const displayedQuote = sidebarContainer.querySelector("blockquote");
    expect(displayedQuote?.textContent).toBe("Exact **verbatim** quote");
    expect(displayedQuote?.querySelector("strong")).toBeNull();
    expect(
      sidebarContainer.querySelector('[data-slot="markdown-content"] strong')
        ?.textContent,
    ).toBe("Markdown");
    expect(
      sidebarContainer.querySelector('[data-slot="markdown-content"] code')
        ?.textContent,
    ).toBe("code");
  });

  test("renders Markdown across Backlinks, Recall, Rediscover, PendingAgentGrades, Ghostreader, and Digest preview while blocking remote AI images and preserving verbatim passages [criterion:B04-RENDER-1] [control:b04-render-surfaces]", async () => {
    const user = userEvent.setup();

    const { container: backlinksContainer, unmount: unmountBacklinks } = render(
      <NoteBacklinks
        backlinks={[
          {
            linkId: "77777777-7777-4777-8777-777777777777",
            fromNoteId: NOTE_ID,
            fromNoteTitle: "Synthesis Note",
            fromNoteSlug: "synthesis-note",
            relation: "supports",
            excerpt: "Cites **bold claim** and `evidence`.",
            updatedAt: "2026-12-01T10:00:00.000Z",
          },
        ]}
      />,
    );
    expect(backlinksContainer.querySelector("strong")?.textContent).toBe(
      "bold claim",
    );
    expect(backlinksContainer.querySelector("code")?.textContent).toBe(
      "evidence",
    );
    unmountBacklinks();

    const { container: recallContainer, unmount: unmountRecall } = render(
      <RecallCard
        card={{
          cardId: CARD_ID,
          subject: { kind: "highlight", highlightId: HL_ID },
          mode: "qa",
          front: "Why does **active recall** beat rereading?",
          back: "Because *retrieval* strengthens `memory` traces.",
          dueAt: "2026-12-01T10:00:00.000Z",
          stability: 2,
          difficulty: 5,
          elapsedDays: 0,
          scheduledDays: 1,
          reps: 1,
          lapses: 0,
          state: 2,
          lastReviewAt: null,
          documentId: DOC_ID,
          documentTitle: "Make It Stick",
          documentAuthor: "Brown",
          noteTitle: null,
        }}
        remaining={1}
        revealed={true}
        submitting={false}
        onReveal={() => {}}
        onRate={() => {}}
        onSkip={() => {}}
      />,
    );
    expect(recallContainer.querySelector("strong")?.textContent).toBe(
      "active recall",
    );
    expect(recallContainer.querySelector("em")?.textContent).toBe("retrieval");
    expect(recallContainer.querySelector("code")?.textContent).toBe("memory");
    unmountRecall();

    const { container: rediscoverContainer, unmount: unmountRediscover } =
      render(
        <RediscoverCard
          item={{
            subject: { kind: "highlight", highlightId: HL_ID },
            text: "Literal **passage** stays plain.",
            note: "Reflection with **emphasis**.",
            title: "Essay",
            author: null,
            documentId: DOC_ID,
            isFavorite: false,
            lastSeenAt: null,
            createdAt: "2026-12-01T10:00:00.000Z",
          }}
          remaining={1}
          submitting={false}
          onContinue={() => {}}
          onSkip={() => {}}
        />,
      );
    expect(rediscoverContainer.querySelector("blockquote strong")).toBeNull();
    expect(
      rediscoverContainer.querySelector('[data-slot="markdown-content"] strong')
        ?.textContent,
    ).toBe("emphasis");
    unmountRediscover();

    const { container: ghostContainer, unmount: unmountGhost } = render(
      <GhostreaderRenderer
        spec={{
          root: "stack",
          elements: {
            stack: {
              type: "GhostreaderStack",
              props: { title: "Margin Synthesis" },
              children: ["takeaways", "citation", "compare", "prompt"],
            },
            takeaways: {
              type: "KeyTakeawaysCard",
              props: {
                heading: "Key Takeaways",
                bullets: [
                  "**Spacing** beats cramming ![Tracker](https://evil.example/pixel.png)",
                ],
              },
              children: [],
            },
            citation: {
              type: "CitationCard",
              props: {
                sourceTitle: "Past Book",
                excerpt: "Verbatim **literal** excerpt",
                note: "Linked *note* commentary",
              },
              children: [],
            },
            compare: {
              type: "ConceptCompareCard",
              props: {
                heading: "Comparison",
                supports: "Reinforces **deep** encoding.",
                tension: "Conflicts with `shallow` skimming.",
              },
              children: [],
            },
            prompt: {
              type: "ActionPromptCard",
              props: {
                heading: "Suggested Card",
                kind: "qa",
                prompt: "Explain **desirable difficulty**.",
                answer: "Short-term friction improves *long-term* retention.",
              },
              children: [],
            },
          },
        }}
      />,
    );
    expect(ghostContainer.querySelector("img")).toBeNull();
    expect(ghostContainer.querySelector("blockquote strong")).toBeNull();
    expect(
      Array.from(ghostContainer.querySelectorAll("strong")).map(
        (el) => el.textContent,
      ),
    ).toEqual(["Spacing", "deep", "desirable difficulty"]);
    expect(ghostContainer.querySelector("code")?.textContent).toBe("shallow");
    unmountGhost();

    installFetchMock((url) => {
      if (url.includes("/trpc/review.listPendingAgentReviews")) {
        const pendingId = "88888888-8888-4888-8888-888888888888";
        return trpcOk({
          pendingReviews: [
            {
              id: pendingId,
              spaceId: SPACE_ID,
              grantId: "99999999-9999-4999-8999-999999999999",
              grantLabel: "Tutor Agent",
              clientEventId: ClientEventIdSchema.parse(pendingId),
              cardId: CARD_ID,
              subject: { kind: "highlight", highlightId: HL_ID },
              cardFront: "Explain spacing",
              cardBack: "Active recall builds retention.",
              passageText: "Verbatim **passage** text",
              proposedRating: 3,
              reviewedAt: "2026-12-07T00:00:00.000Z",
              durationMs: 3200,
              evidence: {
                prompt:
                  "Define **spaced retrieval** ![Spy](https://evil.example/spy.png)",
                userResponse: "Reviewing at *expanding* intervals.",
                rationale: "Matches `fsrs` rubric.",
                confidence: "unclear",
              },
              status: "pending",
              resolvedRating: null,
              resolvedEventId: null,
              resolvedAt: null,
              expiresAt: "2026-12-14T00:00:00.000Z",
              createdAt: "2026-12-07T00:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: SPACE_ID,
          ownerId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          name: "Personal",
          inboxSlug: "0123456789",
          plan: "trial",
          createdAt: "2026-12-01T00:00:00.000Z",
          settings: {
            onboardingDismissed: false,
            onboardingDismissedAt: null,
            dailyRecallLimit: 15,
            timezone: "UTC",
            emailAllowlist: [],
            digest: {
              ...DEFAULT_DIGEST_SETTINGS,
              enabled: true,
              timezone: "UTC",
            },
          },
        });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({
          projects: [
            {
              id: PROJECT_ID,
              spaceId: SPACE_ID,
              name: "Research",
              descriptionMarkdown: "Track **active** claims.",
              status: "active",
              learningPaused: false,
              emailAlias: null,
              documentCount: 0,
              highlightCount: 0,
              noteCount: 1,
              syncSeq: 1,
              syncXid: 1,
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/trpc/telegram.status")) {
        return trpcOk({
          linked: false,
          botConfigured: false,
          botUsername: null,
          link: null,
        });
      }
      if (url.includes("/trpc/digests.preview")) {
        return trpcOk({
          digestDate: "2026-12-07",
          cadence: "daily",
          timezone: "UTC",
          projectId: null,
          subject: "Your daily digest",
          items: [
            {
              subjectKey: `note:${NOTE_ID}`,
              kind: "note",
              id: NOTE_ID,
              title: "Evergreen Synthesis",
              author: null,
              text: "Distill **key ideas** into `atomic` Notes.",
              note: null,
              documentId: null,
              openUrl: `/notes/${NOTE_ID}`,
            },
            {
              subjectKey: `highlight:${HL_ID}`,
              kind: "highlight",
              id: HL_ID,
              title: "Source Article",
              author: "Grace",
              text: "Verbatim **quote** stays literal.",
              note: "Highlight *commentary* renders.",
              documentId: DOC_ID,
              openUrl: `/documents/${DOC_ID}`,
            },
          ],
          html: "<p>digest</p>",
          plainText: "digest",
          telegramText: "digest",
        });
      }
      return trpcOk({});
    });

    const { container: agentContainer, unmount: unmountAgent } = render(
      <PendingAgentGrades />,
    );
    await screen.findByText("Tutor Agent");
    expect(agentContainer.querySelector("img")).toBeNull();
    expect(agentContainer.querySelector("dd strong")?.textContent).toBe(
      "spaced retrieval",
    );
    expect(agentContainer.querySelector("dd em")?.textContent).toBe(
      "expanding",
    );
    expect(agentContainer.querySelector("dd code")?.textContent).toBe("fsrs");
    unmountAgent();

    const { container: digestContainer } = render(<DigestPreferencesCard />);
    const previewButton = await screen.findByRole("button", {
      name: "Preview digest",
    });
    await user.click(previewButton);
    await screen.findByText("Your daily digest");
    expect(
      digestContainer.querySelector('[data-slot="markdown-content"] strong')
        ?.textContent,
    ).toBe("key ideas");
    expect(
      digestContainer.querySelector('[data-slot="markdown-content"] code')
        ?.textContent,
    ).toBe("atomic");
    expect(
      digestContainer.querySelector('[data-slot="markdown-content"] em')
        ?.textContent,
    ).toBe("commentary");
    expect(screen.getByText("Verbatim **quote** stays literal.")).toBeTruthy();
  });

  test("uses the same math, Mermaid, sup/sub, and cached almetia-media renderer across Cloze Recall, Rediscover, Reflect, and PendingAgentGrades [criterion:B08-UI-1]", async () => {
    const mediaId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    installFetchMock((url) => {
      if (url.includes("/trpc/media.resolve")) {
        return trpcOk({
          items: [
            {
              mediaId,
              url: "https://storage.almetia.test/object/sign/document-media/fft.png",
              mimeType: "image/png",
              byteSize: 2048,
              width: 640,
              height: 360,
              contentHash: "a".repeat(64),
              expiresAt: "2026-12-08T10:10:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/trpc/review.listPendingAgentReviews")) {
        const pendingId = "88888888-8888-4888-8888-888888888889";
        return trpcOk({
          pendingReviews: [
            {
              id: pendingId,
              spaceId: SPACE_ID,
              grantId: "99999999-9999-4999-8999-999999999999",
              grantLabel: "Math Coach",
              clientEventId: ClientEventIdSchema.parse(pendingId),
              cardId: CARD_ID,
              subject: { kind: "highlight", highlightId: HL_ID },
              cardFront:
                "State the FFT bound {{c1::$O(n \\cdot \\log(n)^{1+\\epsilon})$}}",
              cardBack: "Beats $O(n^2)$.",
              passageText: "FFT runs in $O(n \\log n)$ and O(n<sup>9/4</sup>).",
              proposedRating: 3,
              reviewedAt: "2026-12-08T10:00:00.000Z",
              durationMs: 2500,
              evidence: {
                prompt: "Evaluate $w \\cdot (b - 1)^2 < m$.",
                userResponse: "It holds when $m = 337$.",
                rationale: "Matches the modulus condition.",
                confidence: "unclear",
              },
              status: "pending",
              resolvedRating: null,
              resolvedEventId: null,
              resolvedAt: null,
              expiresAt: "2026-12-15T10:00:00.000Z",
              createdAt: "2026-12-08T10:00:00.000Z",
            },
          ],
        });
      }
      return trpcOk({});
    });

    const clozeFront = [
      "Algorithm runs in {{c1::$O(n \\cdot \\log(n)^{1+\\epsilon})$}} vs O(n<sup>9/4</sup>).",
      "",
      `![FFT Diagram](almetia-media:${mediaId})`,
      "",
      "```mermaid",
      "graph LR",
      "  A[Digits] --> B[FFT]",
      "```",
    ].join("\n");

    const { container: maskedRecall, unmount: unmountMasked } = render(
      <RecallCard
        card={{
          cardId: CARD_ID,
          subject: { kind: "highlight", highlightId: HL_ID },
          mode: "cloze",
          front: clozeFront,
          back: "Modulus satisfies $w \\cdot (b - 1)^2 < m$.",
          dueAt: "2026-12-08T10:00:00.000Z",
          stability: 2,
          difficulty: 5,
          elapsedDays: 0,
          scheduledDays: 1,
          reps: 1,
          lapses: 0,
          state: 2,
          lastReviewAt: null,
          documentId: DOC_ID,
          documentTitle: "Sub-n-log-n Multiplication",
          documentAuthor: "Vitalik",
          noteTitle: null,
        }}
        remaining={1}
        revealed={false}
        submitting={false}
        onReveal={() => {}}
        onRate={() => {}}
        onSkip={() => {}}
      />,
    );
    expect(
      maskedRecall.querySelector('[data-slot="cloze-blank"]')?.textContent,
    ).toBe("[...]");
    expect(maskedRecall.querySelector("sup")?.textContent).toBe("9/4");
    expect(
      maskedRecall.querySelector('[data-slot="mermaid-diagram-canvas"] svg'),
    ).not.toBeNull();
    await waitFor(() => {
      expect(maskedRecall.querySelector("img")?.getAttribute("src")).toBe(
        "https://storage.almetia.test/object/sign/document-media/fft.png",
      );
    });
    unmountMasked();

    const { container: revealedRecall, unmount: unmountRevealed } = render(
      <RecallCard
        card={{
          cardId: CARD_ID,
          subject: { kind: "highlight", highlightId: HL_ID },
          mode: "cloze",
          front: clozeFront,
          back: "Modulus satisfies $w \\cdot (b - 1)^2 < m$.",
          dueAt: "2026-12-08T10:00:00.000Z",
          stability: 2,
          difficulty: 5,
          elapsedDays: 0,
          scheduledDays: 1,
          reps: 1,
          lapses: 0,
          state: 2,
          lastReviewAt: null,
          documentId: DOC_ID,
          documentTitle: "Sub-n-log-n Multiplication",
          documentAuthor: "Vitalik",
          noteTitle: null,
        }}
        remaining={1}
        revealed={true}
        submitting={false}
        onReveal={() => {}}
        onRate={() => {}}
        onSkip={() => {}}
      />,
    );
    expect(
      revealedRecall.querySelector('[data-slot="cloze-reveal"] .katex'),
    ).not.toBeNull();
    expect(
      revealedRecall.querySelectorAll(".katex").length,
    ).toBeGreaterThanOrEqual(2);
    unmountRevealed();

    const { container: rediscover, unmount: unmountRediscover } = render(
      <RediscoverCard
        item={{
          subject: { kind: "highlight", highlightId: HL_ID },
          text: "Classic **FFT** runs in $O(n \\log n)$ and O(n<sup>9/4</sup>).",
          note: `See ![FFT](almetia-media:${mediaId}) and $m = 337$.`,
          title: "Sub-n-log-n",
          author: "Vitalik",
          documentId: DOC_ID,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-08T10:00:00.000Z",
        }}
        remaining={1}
        submitting={false}
        onContinue={() => {}}
        onSkip={() => {}}
      />,
    );
    expect(rediscover.querySelector("blockquote strong")).toBeNull();
    expect(rediscover.querySelector("blockquote .katex")).not.toBeNull();
    expect(rediscover.querySelector("blockquote sup")?.textContent).toBe("9/4");
    await waitFor(() => {
      expect(rediscover.querySelector("img")?.getAttribute("src")).toBe(
        "https://storage.almetia.test/object/sign/document-media/fft.png",
      );
    });
    unmountRediscover();

    const { container: reflect, unmount: unmountReflect } = render(
      <ReflectCard
        spaceId={SPACE_ID}
        ownerId={null}
        item={{
          subject: { kind: "highlight", highlightId: HL_ID },
          text: "Passage **literal** with $O(n \\log n)$ and D<sub>1</sub>.",
          note: null,
          title: "Sub-n-log-n",
          author: "Vitalik",
          documentId: DOC_ID,
          lastReflectedAt: null,
          createdAt: "2026-12-08T10:00:00.000Z",
        }}
        remaining={1}
        startedAtMs={Date.now()}
        linkTargets={[]}
        existingSlugs={new Set()}
        onSaved={() => {}}
        onSkip={() => {}}
      />,
    );
    expect(reflect.querySelector("blockquote strong")).toBeNull();
    expect(reflect.querySelector("blockquote .katex")).not.toBeNull();
    expect(reflect.querySelector("blockquote sub")?.textContent).toBe("1");
    unmountReflect();

    const { container: agentGrades, unmount: unmountAgentGrades } = render(
      <PendingAgentGrades />,
    );
    await screen.findByText("Math Coach");
    expect(
      agentGrades.querySelector('[data-slot="cloze-reveal"] .katex'),
    ).not.toBeNull();
    expect(agentGrades.querySelector("sup")?.textContent).toBe("9/4");
    unmountAgentGrades();

    const { container: backlinks, unmount: unmountBacklinks } = render(
      <NoteBacklinks
        backlinks={[
          {
            linkId: HL_ID,
            fromNoteId: NOTE_ID,
            fromNoteTitle: "FFT Note",
            fromNoteSlug: "fft-note",
            relation: "supports",
            excerpt: `See ![FFT](almetia-media:${mediaId}) and $O(n \\log n)$.`,
            updatedAt: "2026-12-08T10:00:00.000Z",
          },
        ]}
      />,
    );
    await waitFor(() => {
      expect(backlinks.querySelector("img")?.getAttribute("src")).toBe(
        "https://storage.almetia.test/object/sign/document-media/fft.png",
      );
    });
    expect(backlinks.querySelector(".katex")).not.toBeNull();
    unmountBacklinks();

    const { container: ghost } = render(
      <GhostreaderRenderer
        spec={{
          root: "stack",
          elements: {
            stack: {
              type: "GhostreaderStack",
              props: { title: "Synthesis" },
              children: ["cite"],
            },
            cite: {
              type: "CitationCard",
              props: {
                sourceTitle: "Sub-n-log-n",
                excerpt: "FFT runs in $O(n \\log n)$.",
                note: `Figure ![FFT](almetia-media:${mediaId})`,
              },
              children: [],
            },
          },
        }}
      />,
    );
    await waitFor(() => {
      expect(ghost.querySelector("img")?.getAttribute("src")).toBe(
        "https://storage.almetia.test/object/sign/document-media/fft.png",
      );
    });
    expect(ghost.querySelector(".katex")).not.toBeNull();
  });

  test("renews signed Markdown media URLs before expiresAt so long-lived views never keep stale URLs", async () => {
    const mediaId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    let resolveVersion = 0;
    installFetchMock((url) => {
      if (url.includes("/trpc/media.resolve")) {
        resolveVersion += 1;
        const expiresAt =
          resolveVersion === 1
            ? new Date(Date.now() + 120).toISOString()
            : new Date(Date.now() + 600_000).toISOString();
        return trpcOk({
          items: [
            {
              mediaId,
              url: `https://storage.almetia.test/object/sign/document-media/renew-v${resolveVersion}.png`,
              mimeType: "image/png",
              byteSize: 5000,
              width: 600,
              height: 400,
              contentHash: "b".repeat(64),
              expiresAt,
            },
          ],
        });
      }
      return trpcOk({});
    });

    const { container } = render(
      <NoteBacklinks
        backlinks={[
          {
            linkId: HL_ID,
            fromNoteId: NOTE_ID,
            fromNoteTitle: "Renew Test",
            fromNoteSlug: "renew-test",
            relation: "supports",
            excerpt: `![Renewed](almetia-media:${mediaId})`,
            updatedAt: "2026-12-08T10:00:00.000Z",
          },
        ]}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector("img")?.getAttribute("src")).toBe(
        "https://storage.almetia.test/object/sign/document-media/renew-v1.png",
      );
    });
    await waitFor(
      () => {
        expect(container.querySelector("img")?.getAttribute("src")).toBe(
          "https://storage.almetia.test/object/sign/document-media/renew-v2.png",
        );
      },
      { timeout: 1500 },
    );
    expect(resolveVersion).toBe(2);
  });
});
