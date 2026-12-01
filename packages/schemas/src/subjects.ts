import { z } from "zod";
import type { Result } from "./result";

const DocumentSubjectSchema = z.strictObject({
  kind: z.literal("document"),
  documentId: z.uuid(),
});

const HighlightSubjectSchema = z.strictObject({
  kind: z.literal("highlight"),
  highlightId: z.uuid(),
});

const NoteSubjectSchema = z.strictObject({
  kind: z.literal("note"),
  noteId: z.uuid(),
});

export const ItemSubjectSchema = z.discriminatedUnion("kind", [
  DocumentSubjectSchema,
  HighlightSubjectSchema,
  NoteSubjectSchema,
]);
export type ItemSubject = z.infer<typeof ItemSubjectSchema>;

export const LearningSubjectSchema = z.discriminatedUnion("kind", [
  HighlightSubjectSchema,
  NoteSubjectSchema,
]);
export type LearningSubject = z.infer<typeof LearningSubjectSchema>;

export interface SubjectColumns {
  readonly documentId: string | null;
  readonly highlightId: string | null;
  readonly noteId: string | null;
}

export type LearningSubjectColumns = Omit<SubjectColumns, "documentId">;

export type SubjectColumnsError = "no_subject" | "several_subjects";

export function toSubjectColumns(subject: ItemSubject): SubjectColumns {
  switch (subject.kind) {
    case "document":
      return {
        documentId: subject.documentId,
        highlightId: null,
        noteId: null,
      };
    case "highlight":
      return {
        documentId: null,
        highlightId: subject.highlightId,
        noteId: null,
      };
    case "note":
      return {
        documentId: null,
        highlightId: null,
        noteId: subject.noteId,
      };
    default: {
      const exhaustive: never = subject;
      return exhaustive;
    }
  }
}

export function fromSubjectColumns(
  columns: SubjectColumns,
): Result<ItemSubject, SubjectColumnsError> {
  const present: ItemSubject[] = [];
  if (columns.documentId !== null) {
    present.push({ kind: "document", documentId: columns.documentId });
  }
  if (columns.highlightId !== null) {
    present.push({ kind: "highlight", highlightId: columns.highlightId });
  }
  if (columns.noteId !== null) {
    present.push({ kind: "note", noteId: columns.noteId });
  }
  const first = present[0];
  if (first === undefined) {
    return { ok: false, error: "no_subject" };
  }
  if (present.length > 1) {
    return { ok: false, error: "several_subjects" };
  }
  return { ok: true, value: first };
}

export function toLearningSubjectColumns(
  subject: LearningSubject,
): LearningSubjectColumns {
  switch (subject.kind) {
    case "highlight":
      return { highlightId: subject.highlightId, noteId: null };
    case "note":
      return { highlightId: null, noteId: subject.noteId };
    default: {
      const exhaustive: never = subject;
      return exhaustive;
    }
  }
}

export function fromLearningSubjectColumns(
  columns: LearningSubjectColumns,
): Result<LearningSubject, SubjectColumnsError> {
  const present: LearningSubject[] = [];
  if (columns.highlightId !== null) {
    present.push({ kind: "highlight", highlightId: columns.highlightId });
  }
  if (columns.noteId !== null) {
    present.push({ kind: "note", noteId: columns.noteId });
  }
  const first = present[0];
  if (first === undefined) {
    return { ok: false, error: "no_subject" };
  }
  if (present.length > 1) {
    return { ok: false, error: "several_subjects" };
  }
  return { ok: true, value: first };
}
