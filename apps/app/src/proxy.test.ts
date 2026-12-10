import { afterEach, describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import proxy from "./proxy";

const ORIGINAL_SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const ORIGINAL_SUPABASE_KEY = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

function restoreEnv(): void {
  if (ORIGINAL_SUPABASE_URL === undefined) {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  } else {
    process.env.NEXT_PUBLIC_SUPABASE_URL = ORIGINAL_SUPABASE_URL;
  }
  if (ORIGINAL_SUPABASE_KEY === undefined) {
    delete process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  } else {
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = ORIGINAL_SUPABASE_KEY;
  }
}

function makeSignedInCookieHeader(): string {
  const session = {
    access_token: "test-access-token",
    refresh_token: "test-refresh-token",
    token_type: "bearer",
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user: {
      id: "11111111-1111-4111-8111-111111111111",
      email: "reader@example.com",
    },
  };
  const encoded = `base64-${Buffer.from(JSON.stringify(session), "utf8").toString("base64url")}`;
  return `sb-127-auth-token=${encoded}`;
}

describe("portal auth proxy redirects (issue 152)", () => {
  let server: ReturnType<typeof Bun.serve> | null = null;

  afterEach(() => {
    server?.stop(true);
    server = null;
    restoreEnv();
  });

  function startAuthStub(): string {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/auth/v1/user") {
          return Response.json({
            id: "11111111-1111-4111-8111-111111111111",
            email: "reader@example.com",
            aud: "authenticated",
            role: "authenticated",
          });
        }
        return new Response("Not found", { status: 404 });
      },
    });
    const baseUrl = `http://127.0.0.1:${server.port}`;
    process.env.NEXT_PUBLIC_SUPABASE_URL = baseUrl;
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "test-publishable-key";
    return baseUrl;
  }

  test("[control:login-proxy-redirect] returns HTTP 307 with an absolute Location URL for signed-in /login?next requests [criterion:BUG-152-1]", async () => {
    startAuthStub();
    const request = new NextRequest(
      "https://app.almetia.com/login?next=%2Freview%3FprojectId%3D11111111-1111-4111-8111-111111111111",
      {
        headers: {
          cookie: makeSignedInCookieHeader(),
        },
      },
    );

    const response = await proxy(request);
    expect(response.status).toBe(307);
    const location = response.headers.get("location");
    expect(location).toBe(
      "https://app.almetia.com/review?projectId=11111111-1111-4111-8111-111111111111",
    );
    expect(new URL(location ?? "").pathname).toBe("/review");
    expect(new URL(location ?? "").search).toBe(
      "?projectId=11111111-1111-4111-8111-111111111111",
    );
  });

  test("redirects signed-in /login?next with an external host to the same-origin root", async () => {
    startAuthStub();
    const request = new NextRequest(
      "https://app.almetia.com/login?next=https%3A%2F%2Fevil.example",
      {
        headers: {
          cookie: makeSignedInCookieHeader(),
        },
      },
    );

    const response = await proxy(request);
    expect(response.status).toBe(307);
    const location = response.headers.get("location");
    expect(location).toBe("https://app.almetia.com/");
    expect(new URL(location ?? "").origin).toBe("https://app.almetia.com");
    expect(new URL(location ?? "").pathname).toBe("/");
    expect(new URL(location ?? "").search).toBe("");
  });

  test("normalizes dot-segments before auth exclusions and preserves exact destination path from /login/", async () => {
    startAuthStub();

    for (const loopNext of ["/reader/../login", "/reader/../auth/confirm"]) {
      const loopReq = new NextRequest(
        `https://app.almetia.com/login?next=${encodeURIComponent(loopNext)}`,
        {
          headers: {
            cookie: makeSignedInCookieHeader(),
          },
        },
      );
      const loopRes = await proxy(loopReq);
      expect(loopRes.status).toBe(307);
      expect(loopRes.headers.get("location")).toBe("https://app.almetia.com/");
    }

    const trailingSlashReq = new NextRequest(
      "https://app.almetia.com/login/?next=%2Freview%3Fa%3D1%23frag",
      {
        headers: {
          cookie: makeSignedInCookieHeader(),
        },
      },
    );
    const trailingSlashRes = await proxy(trailingSlashReq);
    expect(trailingSlashRes.status).toBe(307);
    expect(trailingSlashRes.headers.get("location")).toBe(
      "https://app.almetia.com/review?a=1#frag",
    );
  });
});
