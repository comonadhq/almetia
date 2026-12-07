import { describe, expect, test } from "bun:test";
import {
  encodeZipArchive,
  ExportManifestV1Schema,
  filterExportManifestForProject,
  listZipBinaryEntries,
  listZipEntries,
  renderExportBundle,
  SPACE_DELETE_CONFIRMATION,
  SpaceDeleteInputSchema,
} from "./export";

const SPACE_ID = "10000000-0000-4000-8000-000000000001";
const SRC_ID = "20000000-0000-4000-8000-000000000001";
const PROJ_ID = "30000000-0000-4000-8000-000000000001";
const OTHER_PROJ_ID = "30000000-0000-4000-8000-000000000002";
const DOC_1 = "40000000-0000-4000-8000-000000000001";
const DOC_2 = "40000000-0000-4000-8000-000000000002";
const SNAP_1 = "50000000-0000-4000-8000-000000000001";
const HL_1 = "60000000-0000-4000-8000-000000000001";
const HL_STANDALONE = "60000000-0000-4000-8000-000000000002";
const NOTE_1 = "70000000-0000-4000-8000-000000000001";
const NOTE_OUTSIDE = "70000000-0000-4000-8000-000000000002";
const ITEM_1 = "80000000-0000-4000-8000-000000000001";
const ITEM_2 = "80000000-0000-4000-8000-000000000002";
const LINK_INSIDE = "90000000-0000-4000-8000-000000000001";
const LINK_CROSS = "90000000-0000-4000-8000-000000000002";
const ENROL_1 = "a0000000-0000-4000-8000-000000000001";
const CARD_1 = "b0000000-0000-4000-8000-000000000001";
const REV_1 = "c0000000-0000-4000-8000-000000000001";
const CLIENT_EVT_1 = "d0000000-0000-4000-8000-000000000001";
const TS = "2026-12-01T12:00:00.000Z";

function buildSampleManifest() {
  return ExportManifestV1Schema.parse({
    formatVersion: 1,
    exportedAt: TS,
    scope: { kind: "space" },
    space: { id: SPACE_ID, name: "Reader Space" },
    sources: [
      {
        id: SRC_ID,
        kind: "kindle_usb",
        name: "Kindle USB",
        externalId: null,
        lastSyncedAt: TS,
        createdAt: TS,
        updatedAt: TS,
      },
    ],
    projects: [
      {
        id: PROJ_ID,
        name: "Stoic Study",
        descriptionMarkdown: "Core Stoic passages.",
        status: "active",
        learningPaused: false,
        createdAt: TS,
        updatedAt: TS,
      },
      {
        id: OTHER_PROJ_ID,
        name: "Other Project",
        descriptionMarkdown: "",
        status: "active",
        learningPaused: false,
        createdAt: TS,
        updatedAt: TS,
      },
    ],
    documents: [
      {
        id: DOC_1,
        sourceId: SRC_ID,
        kind: "book",
        title: "Meditations: Book I",
        author: "Marcus Aurelius",
        canonicalUrl: null,
        asin: "B000MEDIT1",
        externalId: "meditations::marcus aurelius",
        readingStatus: "archived",
        brainStatus: "evergreen",
        fetchStatus: "ready",
        readingProgress: 0.5,
        lastReadAt: TS,
        wordCount: 1200,
        aiSummary: null,
        metadata: {},
        createdAt: TS,
        updatedAt: TS,
      },
      {
        id: DOC_2,
        sourceId: null,
        kind: "web",
        title: "Outside Essay",
        author: null,
        canonicalUrl: "https://example.com/outside",
        asin: null,
        externalId: null,
        readingStatus: "inbox",
        brainStatus: "none",
        fetchStatus: "ready",
        readingProgress: 0,
        lastReadAt: null,
        wordCount: null,
        aiSummary: null,
        metadata: {},
        createdAt: TS,
        updatedAt: TS,
      },
    ],
    snapshots: [
      {
        id: SNAP_1,
        documentId: DOC_1,
        markdownContent: "# Meditations\n\nBegin each day telling yourself...",
        sanitizedHtml: "<h1>Meditations</h1>",
        extractedWith: "defuddle",
        contentHash: "snap-hash-1",
        capturedAt: TS,
        createdAt: TS,
        updatedAt: TS,
      },
    ],
    highlights: [
      {
        id: HL_1,
        documentId: DOC_1,
        text: "The impediment to action advances action.",
        note: "Obstacle as fuel",
        color: "yellow",
        locationStart: "42",
        locationEnd: null,
        chapter: null,
        anchor: {},
        provenance: null,
        attributedTo: null,
        attributedWork: null,
        attributedUrl: null,
        attributedLocator: null,
        convertedFromDocumentId: null,
        contentHash: "hl-hash-1",
        importExternalId: "readwise:v2:42",
        importExternalIds: ["kobo:k-42"],
        importContentHash: "hl-hash-1",
        isFavorite: true,
        createdAt: TS,
        updatedAt: TS,
      },
      {
        id: HL_STANDALONE,
        documentId: null,
        text: "A commonplace book preserves fleeting thought.",
        note: null,
        color: null,
        locationStart: null,
        locationEnd: null,
        chapter: null,
        anchor: {},
        provenance: "verified",
        attributedTo: "Seneca",
        attributedWork: "Letters",
        attributedUrl: null,
        attributedLocator: null,
        convertedFromDocumentId: null,
        contentHash: "hl-hash-2",
        importExternalId: null,
        importExternalIds: [],
        importContentHash: null,
        isFavorite: false,
        createdAt: TS,
        updatedAt: TS,
      },
    ],
    notes: [
      {
        id: NOTE_1,
        title: "Obstacle Synthesis",
        slug: "obstacle-synthesis",
        bodyMarkdown: `Cites [impediment](almetia://highlight/${HL_1}?rel=supports).`,
        createdAt: TS,
        updatedAt: TS,
      },
      {
        id: NOTE_OUTSIDE,
        title: "Unrelated Note",
        slug: "unrelated-note",
        bodyMarkdown: "Outside project scope.",
        createdAt: TS,
        updatedAt: TS,
      },
    ],
    tags: [],
    projectItems: [
      {
        id: ITEM_1,
        projectId: PROJ_ID,
        documentId: DOC_1,
        highlightId: null,
        noteId: null,
        createdAt: TS,
        updatedAt: TS,
      },
      {
        id: ITEM_2,
        projectId: PROJ_ID,
        documentId: null,
        highlightId: null,
        noteId: NOTE_1,
        createdAt: TS,
        updatedAt: TS,
      },
    ],
    knowledgeLinks: [
      {
        id: LINK_INSIDE,
        fromType: "note",
        fromId: NOTE_1,
        toType: "highlight",
        toId: HL_1,
        relation: "supports",
        createdAt: TS,
      },
      {
        id: LINK_CROSS,
        fromType: "note",
        fromId: NOTE_1,
        toType: "note",
        toId: NOTE_OUTSIDE,
        relation: "supports",
        createdAt: TS,
      },
    ],
    learningEnrolments: [
      {
        id: ENROL_1,
        highlightId: HL_1,
        noteId: null,
        status: "active",
        enrolledAt: TS,
        createdAt: TS,
        updatedAt: TS,
      },
    ],
    recallCards: [
      {
        id: CARD_1,
        highlightId: HL_1,
        noteId: null,
        mode: "cloze",
        front: "The {{c1::impediment}} to action advances action.",
        back: "impediment",
        dueAt: TS,
        stability: 1.5,
        difficulty: 5.0,
        elapsedDays: 1,
        scheduledDays: 3,
        reps: 1,
        lapses: 0,
        state: 2,
        lastReviewAt: TS,
        muted: false,
        createdAt: TS,
        updatedAt: TS,
      },
    ],
    reviewEvents: [
      {
        id: REV_1,
        clientEventId: CLIENT_EVT_1,
        mode: "recall",
        highlightId: HL_1,
        noteId: null,
        cardId: CARD_1,
        rating: 3,
        surface: null,
        reviewedAt: TS,
        clientReviewedAt: TS,
        receivedAt: TS,
        durationMs: 1200,
        resultSnapshot: { state: 2 },
        createdAt: TS,
      },
    ],
  });
}

describe("B17 export, restore, ZIP encoder, and Space delete schemas", () => {
  test("validates SpaceDeleteInputSchema strictly against DELETE MY SPACE", () => {
    expect(
      SpaceDeleteInputSchema.safeParse({
        confirmation: SPACE_DELETE_CONFIRMATION,
      }).success,
    ).toBe(true);
    expect(
      SpaceDeleteInputSchema.safeParse({ confirmation: "delete my space" })
        .success,
    ).toBe(false);
    expect(SpaceDeleteInputSchema.safeParse({ confirmation: "" }).success).toBe(
      false,
    );
  });

  test("renderExportBundle produces deterministic YAML-frontmatter Markdown files plus manifest.json and round-trips through pure ZIP encoder", () => {
    const manifest = buildSampleManifest();
    const bundle1 = renderExportBundle(manifest);
    const bundle2 = renderExportBundle(manifest);
    expect(bundle1).toEqual(bundle2);

    const paths = bundle1.files.map((f) => f.path);
    expect(paths).toContain("manifest.json");
    expect(paths).toContain("README.md");
    expect(paths.some((p) => p.startsWith("documents/"))).toBe(true);
    expect(paths.some((p) => p.startsWith("highlights/standalone/"))).toBe(
      true,
    );
    expect(paths.some((p) => p.startsWith("notes/"))).toBe(true);
    expect(paths.some((p) => p.startsWith("projects/"))).toBe(true);

    const docFile = bundle1.files.find((f) =>
      f.path.startsWith("documents/meditations-book-i-"),
    );
    expect(docFile?.content).toContain(`id: "${DOC_1}"`);
    expect(docFile?.content).toContain(
      "The impediment to action advances action.",
    );
    expect(docFile?.content).toContain("Obstacle as fuel");

    const zip1 = encodeZipArchive(bundle1.files);
    const zip2 = encodeZipArchive(bundle2.files);
    expect(Buffer.from(zip1).equals(Buffer.from(zip2))).toBe(true);

    const entries = listZipEntries(zip1);
    expect(entries.map((e) => e.path)).toEqual(paths);
    const manifestEntry = entries.find((e) => e.path === "manifest.json");
    expect(manifestEntry).toBeDefined();
    if (manifestEntry !== undefined) {
      expect(
        ExportManifestV1Schema.parse(JSON.parse(manifestEntry.content)),
      ).toEqual(manifest);
    }
  });

  test("filterExportManifestForProject scopes entities and drops cross-Project knowledge_links", () => {
    const full = buildSampleManifest();
    const scoped = filterExportManifestForProject(full, PROJ_ID);
    expect(scoped).not.toBeNull();
    if (scoped === null) return;

    expect(scoped.scope).toEqual({
      kind: "project",
      projectId: PROJ_ID,
      projectName: "Stoic Study",
    });
    expect(scoped.projects.map((p) => p.id)).toEqual([PROJ_ID]);
    expect(scoped.documents.map((d) => d.id)).toEqual([DOC_1]);
    expect(scoped.snapshots.map((s) => s.id)).toEqual([SNAP_1]);
    expect(scoped.highlights.map((h) => h.id)).toEqual([HL_1]);
    expect(scoped.notes.map((n) => n.id)).toEqual([NOTE_1]);
    expect(scoped.sources.map((s) => s.id)).toEqual([SRC_ID]);
    expect(scoped.knowledgeLinks.map((l) => l.id)).toEqual([LINK_INSIDE]);
    expect(scoped.learningEnrolments.map((e) => e.id)).toEqual([ENROL_1]);
    expect(scoped.recallCards.map((c) => c.id)).toEqual([CARD_1]);
    expect(scoped.reviewEvents.map((r) => r.id)).toEqual([REV_1]);

    expect(
      filterExportManifestForProject(
        full,
        "99999999-9999-4999-8999-999999999999",
      ),
    ).toBeNull();
  });

  test("accepts persisted imported highlights, notes, titles, and cards longer than interactive limits", () => {
    const base = buildSampleManifest();
    const longPassage = "A".repeat(25_000);
    const longTitle = "T".repeat(600);
    const parsed = ExportManifestV1Schema.parse({
      ...base,
      documents: base.documents.map((doc, idx) =>
        idx === 0 ? { ...doc, title: longTitle } : doc,
      ),
      highlights: base.highlights.map((hl, idx) =>
        idx === 0 ? { ...hl, text: longPassage, note: longPassage } : hl,
      ),
      recallCards: base.recallCards.map((card, idx) =>
        idx === 0 ? { ...card, front: longPassage, back: longPassage } : card,
      ),
    });

    expect(parsed.highlights[0]?.text.length).toBe(25_000);
    expect(parsed.documents[0]?.title.length).toBe(600);
    expect(parsed.recallCards[0]?.front.length).toBe(25_000);
  });

  test("rejects ZIP archives that exceed PKZIP 16-bit entry count or filename byte limits instead of silently wrapping", () => {
    const sentinelEntries = Array.from({ length: 65_535 }, (_, idx) => ({
      path: `f/${String(idx)}.txt`,
      content: "",
    }));
    expect(() => encodeZipArchive(sentinelEntries)).toThrow(
      /exceeds maximum PKZIP entry count/i,
    );

    const oversizedEntries = [
      ...sentinelEntries,
      { path: "f/65535.txt", content: "" },
    ];
    expect(() => encodeZipArchive(oversizedEntries)).toThrow(
      /exceeds maximum PKZIP entry count/i,
    );

    const oversizedName = [{ path: "a".repeat(65_536), content: "x" }];
    expect(() => encodeZipArchive(oversizedName)).toThrow(
      /exceeds maximum PKZIP filename length/i,
    );
  });

  test("renders collision-free Markdown paths when standalone Highlights, Documents, Projects, or Notes share an 8-char UUID prefix", () => {
    const base = buildSampleManifest();
    const standaloneTemplate = base.highlights.find(
      (hl) => hl.documentId === null,
    );
    const docTemplate = base.documents[0];
    const projTemplate = base.projects[0];
    const noteTemplate = base.notes[0];
    if (
      standaloneTemplate === undefined ||
      docTemplate === undefined ||
      projTemplate === undefined ||
      noteTemplate === undefined
    ) {
      throw new Error("Missing sample fixtures");
    }

    const bundle = renderExportBundle({
      ...base,
      projects: [
        {
          ...projTemplate,
          id: "32345678-0000-4000-8000-000000000001",
          name: "Shared Name",
        },
        {
          ...projTemplate,
          id: "32345678-0000-4000-8000-000000000002",
          name: "Shared Name",
        },
      ],
      documents: [
        {
          ...docTemplate,
          id: "22345678-0000-4000-8000-000000000001",
          title: "Shared Title",
        },
        {
          ...docTemplate,
          id: "22345678-0000-4000-8000-000000000002",
          title: "Shared Title",
        },
      ],
      highlights: [
        {
          ...standaloneTemplate,
          id: "12345678-0000-4000-8000-000000000001",
          text: "First standalone passage.",
        },
        {
          ...standaloneTemplate,
          id: "12345678-0000-4000-8000-000000000002",
          text: "Second standalone passage.",
        },
      ],
      notes: [
        {
          ...noteTemplate,
          id: "42345678-0000-4000-8000-000000000001",
          slug: "shared-slug",
        },
        {
          ...noteTemplate,
          id: "42345678-0000-4000-8000-000000000002",
          slug: "shared-slug",
        },
      ],
      snapshots: [],
      projectItems: [],
      knowledgeLinks: [],
      learningEnrolments: [],
      recallCards: [],
      reviewEvents: [],
    });

    const paths = bundle.files.map((file) => file.path);
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths).toContain(
      "highlights/standalone/12345678-0000-4000-8000-000000000001.md",
    );
    expect(paths).toContain(
      "highlights/standalone/12345678-0000-4000-8000-000000000002.md",
    );
  });

  test("ExportDocumentSchema preserves lastReadAt and defaults missing legacy lastReadAt to null", () => {
    const manifest = buildSampleManifest();
    const docWithRead = manifest.documents[0];
    if (docWithRead === undefined) {
      throw new Error("Expected fixture document");
    }

    const { lastReadAt: _omitted, ...legacyDoc } = docWithRead;
    const parsedLegacy = ExportManifestV1Schema.parse({
      ...manifest,
      documents: [legacyDoc],
    });
    expect(parsedLegacy.documents[0]?.lastReadAt).toBeNull();

    const parsedCurrent = ExportManifestV1Schema.parse(manifest);
    expect(parsedCurrent.documents[0]?.lastReadAt).toBe(TS);
    const bundle = renderExportBundle(parsedCurrent);
    const docMd = bundle.files.find((file) =>
      file.path.startsWith("documents/meditations-book-i-"),
    );
    expect(docMd?.content).toContain(`lastReadAt: "${TS}"`);
  });

  test("preserves exact non-UTF-8 binary entries in ZIP archives and detects CRC32 corruption", () => {
    const rawBinary = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x80, 0x01, 0x7f, 0x99, 0xaa,
    ]);
    const archive = encodeZipArchive([
      { path: "README.md", content: "# Hello" },
      {
        path: "media/e0000000-0000-4000-8000-000000000001.png",
        bytes: rawBinary,
      },
    ]);
    const entries = listZipBinaryEntries(archive);
    expect(entries.map((entry) => entry.path)).toEqual([
      "README.md",
      "media/e0000000-0000-4000-8000-000000000001.png",
    ]);
    expect(entries[1]?.bytes).toEqual(rawBinary);

    const corrupted = new Uint8Array(archive);
    const flipIdx = corrupted.indexOf(0xaa);
    if (flipIdx >= 0) {
      corrupted[flipIdx] = 0xab;
    }
    expect(() => listZipBinaryEntries(corrupted)).toThrow(/CRC32 mismatch/i);
  });

  test("filters manifest media strictly to exported Project Documents and Snapshots and accepts legacy V1 manifests without media fields", () => {
    const base = buildSampleManifest();
    const MEDIA_IN = "e0000000-0000-4000-8000-000000000001";
    const MEDIA_OUT = "e0000000-0000-4000-8000-000000000002";
    const MEDIA_DOC_ONLY = "e0000000-0000-4000-8000-000000000003";
    const MEDIA_DOC_OUT = "e0000000-0000-4000-8000-000000000004";
    const SNAP_2 = "50000000-0000-4000-8000-000000000002";

    expect(base.media).toEqual([]);
    expect(base.documents[0]?.mediaIds).toEqual([]);
    expect(base.snapshots[0]?.mediaIds).toEqual([]);

    const withMedia = ExportManifestV1Schema.parse({
      ...base,
      documents: [
        { ...base.documents[0], mediaIds: [MEDIA_DOC_ONLY] },
        { ...base.documents[1], mediaIds: [MEDIA_DOC_OUT] },
      ],
      snapshots: [
        { ...base.snapshots[0], mediaIds: [MEDIA_IN] },
        {
          id: SNAP_2,
          documentId: DOC_2,
          markdownContent: "# Outside",
          sanitizedHtml: null,
          extractedWith: "defuddle",
          contentHash: "snap-hash-2",
          mediaIds: [MEDIA_OUT],
          capturedAt: TS,
          createdAt: TS,
          updatedAt: TS,
        },
      ],
      media: [
        {
          id: MEDIA_IN,
          path: `media/${MEDIA_IN}.png`,
          contentHash: "a".repeat(64),
          mimeType: "image/png",
          byteSize: 256,
          width: 32,
          height: 32,
          origin: "upload",
          sourceUrl: null,
          createdAt: TS,
          updatedAt: TS,
        },
        {
          id: MEDIA_OUT,
          path: `media/${MEDIA_OUT}.jpg`,
          contentHash: "b".repeat(64),
          mimeType: "image/jpeg",
          byteSize: 512,
          width: 64,
          height: 64,
          origin: "rehost",
          sourceUrl: "https://example.com/out.jpg",
          createdAt: TS,
          updatedAt: TS,
        },
        {
          id: MEDIA_DOC_ONLY,
          path: `media/${MEDIA_DOC_ONLY}.webp`,
          contentHash: "c".repeat(64),
          mimeType: "image/webp",
          byteSize: 128,
          width: 16,
          height: 16,
          origin: "upload",
          sourceUrl: null,
          createdAt: TS,
          updatedAt: TS,
        },
        {
          id: MEDIA_DOC_OUT,
          path: `media/${MEDIA_DOC_OUT}.png`,
          contentHash: "d".repeat(64),
          mimeType: "image/png",
          byteSize: 128,
          width: 16,
          height: 16,
          origin: "upload",
          sourceUrl: null,
          createdAt: TS,
          updatedAt: TS,
        },
      ],
    });

    const projectFiltered = filterExportManifestForProject(withMedia, PROJ_ID);
    expect(projectFiltered?.media.map((m) => m.id).sort()).toEqual(
      [MEDIA_DOC_ONLY, MEDIA_IN].sort(),
    );
    expect(projectFiltered?.documents.map((d) => d.mediaIds)).toEqual([
      [MEDIA_DOC_ONLY],
    ]);
    expect(projectFiltered?.snapshots.map((s) => s.mediaIds)).toEqual([
      [MEDIA_IN],
    ]);

    const snapshotlessProject = filterExportManifestForProject(
      { ...withMedia, snapshots: [] },
      PROJ_ID,
    );
    expect(snapshotlessProject?.media.map((m) => m.id)).toEqual([
      MEDIA_DOC_ONLY,
    ]);
  });
});
