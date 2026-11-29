import { AlmetiaMark } from "@almetia/ui";
import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";

export function baseOptions(): BaseLayoutProps {
  return {
    nav: {
      title: (
        <span className="inline-flex items-center gap-2 font-serif text-base font-medium tracking-tight">
          <AlmetiaMark className="size-5" />
          <span>Almetia Docs</span>
        </span>
      ),
    },
    links: [
      {
        text: "Portal",
        url: "https://app.almetia.com",
        external: true,
      },
      {
        text: "Website",
        url: "https://almetia.com",
        external: true,
      },
    ],
  };
}
