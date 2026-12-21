import { expect, test } from "bun:test";
import {
  decideRemoval,
  removalMaterial,
  RemovalActionSchema,
  type RemovalFacts,
  type RemovalRefusal,
  removalChecks,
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
  expect(
    removalMaterial(
      id,
      { documentId: id, includeHighlights: true, kind: "delete_document" },
      rows,
    ),
  ).toEqual(key);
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

test("the first refusal stops evaluation regardless of grouping [control:removal-composition]", () => {
  type Check = (input: RemovalFacts) => RemovalFacts | RemovalRefusal;
  const identity: Check = (value) => value;
  const then =
    (left: Check, right: Check): Check =>
    (value) => {
      const result = left(value);
      return typeof result === "string" ? result : right(result);
    };
  const [checkAccess, checkExpiry, checkImpact] = removalChecks;
  const grouped = then(then(checkAccess, checkExpiry), checkImpact);
  const rules = [
    grouped,
    then(checkAccess, then(checkExpiry, checkImpact)),
    then(identity, grouped),
    then(grouped, identity),
  ];
  for (const authorized of [false, true]) {
    for (const now of [10, 11, 12]) {
      for (const actualKey of [key, "changed"]) {
        const input = { ...facts, authorized, now, actualKey };
        const checks = !authorized
          ? ["authorized"]
          : now >= 11
            ? ["authorized", "expiresAt", "now"]
            : ["authorized", "expiresAt", "now", "expectedKey", "actualKey"];
        const expected = !authorized
          ? "revoked"
          : now >= 11
            ? "expired"
            : actualKey !== key
              ? "stale"
              : "apply";
        for (const rule of [...rules, decideRemoval]) {
          const reads: string[] = [];
          const outcome = rule(
            new Proxy(input, {
              get(target, name, receiver) {
                reads.push(String(name));
                return Reflect.get(target, name, receiver);
              },
            }),
          );
          expect([
            typeof outcome === "string" ? outcome : "apply",
            reads,
          ]).toEqual([expected, checks]);
        }
      }
    }
  }
});
