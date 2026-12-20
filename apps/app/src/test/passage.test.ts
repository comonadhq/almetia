import { expect, test } from "bun:test";
import {
  requestedOrigin,
  passageHref,
  passagePath,
  resolveReaderBackOrigin,
  backHref,
} from "@/lib/passage";

const documentId = "11111111-1111-4111-8111-111111111111";
const first = "22222222-2222-4222-8222-222222222222";
const second = "33333333-3333-4333-8333-333333333333";

test("sibling passages and standalone text retain their own identity and origin [control:passage-destination]", () => {
  const from = "/search?q=reading%20%26%20memory";
  for (const id of [first, second]) {
    expect(passagePath({ id, documentId })).toBe(
      `/documents/${documentId}?highlight=${id}`,
    );
    expect(passageHref({ id, documentId }, from)).toBe(
      `/documents/${documentId}?highlight=${id}&from=%2Fsearch%3Fq%3Dreading%2520%2526%2520memory`,
    );
    expect(passageHref({ id, documentId: null }, from)).toBe(
      `/highlights/${id}?from=%2Fsearch%3Fq%3Dreading%2520%2526%2520memory`,
    );
    expect(passageHref({ id, documentId: null })).toBe(`/highlights/${id}`);
  }
});

test("Back only accepts reading origins and keeps the local fallback [control:passage-origin]", () => {
  for (const input of [
    null,
    "",
    "//outside.test",
    "https://outside.test",
    "/auth/callback",
    "/documents/" + documentId,
    "/highlights?edit=" + first,
    "/inbox?save=link",
    "/highlights?save=passage",
  ]) {
    expect(backHref(resolveReaderBackOrigin(input))).toBe("/library");
    expect(backHref(resolveReaderBackOrigin(input, "/highlights"))).toBe(
      "/highlights",
    );
  }
  for (const input of [
    "/",
    "/search?q=an%20idea",
    "/projects/" + first,
    "/notes/" + second,
    "/highlights",
  ]) {
    expect<string>(
      backHref(resolveReaderBackOrigin(input, "/highlights")),
    ).toBe(input);
  }
});

function compose<A, B, C>(g: (value: B) => C, f: (value: A) => B) {
  return (value: A) => g(f(value));
}

test("a round trip preserves the origin with either grouping and rejects conflicting origins [control:passage-composition]", () => {
  const identity = <T>(value: T) => value;
  const read = compose(resolveReaderBackOrigin, requestedOrigin);
  const route = compose(backHref, resolveReaderBackOrigin);
  for (const supplied of [
    "/search?q=1%262",
    "/notes/" + first,
    "/projects/" + second,
    "/login",
    "//example.org",
    "/highlights?edit=" + first,
    "/",
  ]) {
    const expected =
      supplied.startsWith("/search") ||
      supplied.startsWith("/notes") ||
      supplied.startsWith("/projects") ||
      supplied === "/"
        ? supplied
        : "/library";
    const query = new URLSearchParams({ from: supplied });
    expect(compose(identity, read)(query)).toEqual(read(query));
    expect(compose(read, identity<URLSearchParams>)(query)).toEqual(
      read(query),
    );
    const left = compose(backHref, read)(query);
    const right = compose(route, requestedOrigin)(query);
    expect(left).toBe(right);
    expect<string>(left).toBe(expected);
    query.append("from", "/inbox");
    expect(compose(route, requestedOrigin)(query)).toBe("/library");
    expect(query.getAll("from")).toEqual([supplied, "/inbox"]);
  }
});
