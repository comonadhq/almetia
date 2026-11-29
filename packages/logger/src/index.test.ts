import { describe, expect, test } from "bun:test";
import { formatLogRecord, runWithRequestContext } from "./index";

describe("@almetia/logger", () => {
  test("propagates correlationId and via through AsyncLocalStorage", () => {
    const serialized = runWithRequestContext(
      { correlationId: "corr-123", via: "mcp", spaceId: "space-1" },
      () => formatLogRecord("info", "door.call", { action: "space.me" }),
    );
    const parsed: unknown = JSON.parse(serialized);
    expect(parsed).toMatchObject({
      correlationId: "corr-123",
      via: "mcp",
      spaceId: "space-1",
    });
  });

  test("redacts sensitive headers, tokens, cookies, and embedded JWTs", () => {
    const fakeJwt = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signature123";
    const serialized = formatLogRecord("error", "auth.failed", {
      authorization: `Bearer secret-pat-999`,
      cookie: "sb-access-token=supersecret",
      nested: {
        api_key: "sk-live-secret",
        note: `failed for Bearer another-secret and ${fakeJwt}`,
      },
    });
    expect(serialized).not.toContain("secret-pat-999");
    expect(serialized).not.toContain("supersecret");
    expect(serialized).not.toContain("sk-live-secret");
    expect(serialized).not.toContain("another-secret");
    expect(serialized).not.toContain(fakeJwt);
    expect(serialized).toContain("[REDACTED]");
    expect(serialized).toContain("[REDACTED_JWT]");
  });
});
