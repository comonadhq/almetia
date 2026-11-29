import { NextResponse } from "next/server";
import { internalPath } from "./internal-path";

export function redirectToPath(
  href: string,
  status: 302 | 303 | 307 = 307,
): NextResponse {
  return new NextResponse(null, {
    status,
    headers: { Location: internalPath(href) },
  });
}
