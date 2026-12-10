# Ingestion SVG CSS and Extraction Cleanup Contract (#177, #178)

- [criterion:BUG-177-1] Inline SVG rasterization resolves matching page and SVG `<style>` rules, inherited CSS custom properties (`var(--...)`), CSS Color 4 and `color-mix()` values, and safe light-surface fallbacks before `resvg` runs while neutralizing external `url(...)`, `image-set(...)`, `@import`, scripts, and `<feImage>`.
- [criterion:BUG-177-2] Inline SVG extraction reads `aria-label` and `aria-labelledby` when direct `<title>` is absent instead of emitting generic `Diagram` alt text.
- [criterion:BUG-178-1] Web extraction strips decorative overlay label containers paired with `aria-hidden="true"` `<canvas>` elements before Defuddle runs while keeping captions and article prose intact.
- [criterion:BUG-178-2] Web extraction strips article metadata and share `<dl>` footers whose values are empty, hold share controls, or carry footer `<time>` metadata while preserving author extraction and legitimate definition lists.
