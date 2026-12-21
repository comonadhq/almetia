import { expect, test } from "bun:test";
import {
  decideRemoval,
  removalMaterial,
  RemovalActionSchema,
  type RemovalFacts,
} from "./removal";

const id = "6ac8544b-8f95-4f3e-8810-ba88d69ca372";
const action = {
  kind: "delete_document",
  documentId: id,
  includeHighlights: true,
} as const;
const rows = ["document:1:37", "highlight:2:42", "highlight:3:47"];
const key = removalMaterial(id, action, rows);
const facts: RemovalFacts = {
  expectedKey: key,
  actualKey: key,
  now: 10,
  expiresAt: 11,
  authorized: true,
};

test("confirmation binds every identity, origin and revision across any row order [control:exact-impact]", () => {
  expect(decideRemoval(facts)).toBe("apply");
  expect(removalMaterial(id, action, rows.toReversed())).toEqual(key);
  for (const actualKey of [
    removalMaterial("other", action, rows),
    removalMaterial(id, { ...action, includeHighlights: false }, rows),
    ...["highlight:4:47", "highlight:3:48", "converted:3:47"].map((next) =>
      removalMaterial(id, action, rows.with(2, next)),
    ),
    removalMaterial(id, action, rows.slice(1)),
    removalMaterial(id, action, [...rows, "highlight:4:48"]),
  ])
    expect(decideRemoval({ ...facts, actualKey })).toBe("stale");
  expect(decideRemoval({ ...facts, now: 11 })).toBe("expired");
  expect(decideRemoval({ ...facts, authorized: false })).toBe("revoked");
  expect(
    RemovalActionSchema.safeParse({ ...action, includeHighlights: undefined })
      .success,
  ).toBe(false);
  expect(
    RemovalActionSchema.safeParse({
      kind: "end_learning",
      subject: { kind: "document", documentId: id },
    }).success,
  ).toBe(false);
});
