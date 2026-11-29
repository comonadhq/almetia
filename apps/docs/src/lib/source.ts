import { loader } from "fumadocs-core/source";
import { docs } from "fumadocs-mdx:collections/server";

export const DOCS_SITE_URL = "https://docs.almetia.com";

export const source = loader({
  baseUrl: "/",
  source: docs.toFumadocsSource(),
});
