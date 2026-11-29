import { AlmetiaMark } from "@almetia/ui";
import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";
import {
  DEFAULT_API_URL,
  DEFAULT_APP_URL,
  DEFAULT_WEB_URL,
  safeOrigin,
} from "./origins";

export function baseOptions(): BaseLayoutProps {
  const apiUrl = safeOrigin(process.env.NEXT_PUBLIC_API_URL, DEFAULT_API_URL);
  const appUrl = safeOrigin(process.env.NEXT_PUBLIC_APP_URL, DEFAULT_APP_URL);
  const webUrl = safeOrigin(process.env.NEXT_PUBLIC_WEB_URL, DEFAULT_WEB_URL);

  return {
    nav: {
      title: (
        <span className="inline-flex items-center gap-2 font-serif text-base font-medium tracking-tight">
          <AlmetiaMark className="size-5" />
          <span>Almetia Docs</span>
        </span>
      ),
      url: "/",
    },
    links: [
      {
        text: "Portal",
        url: appUrl,
        external: true,
      },
      {
        text: "OpenAPI",
        url: `${apiUrl}/v1/openapi.json`,
        external: true,
      },
      {
        text: "Website",
        url: webUrl,
        external: true,
      },
    ],
  };
}
