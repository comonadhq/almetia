import type { MetadataRoute } from "next";
import { DOCS_SITE_URL, source } from "@/lib/source";

export default function sitemap(): MetadataRoute.Sitemap {
  return source.getPages().map((page) => ({
    url: `${DOCS_SITE_URL}${page.url === "/" ? "" : page.url}`,
    changeFrequency: "weekly",
    priority: page.url === "/" ? 1 : 0.8,
  }));
}
