# B20 Cited MCP Tools and Agent Capture Contract

This contract defines the acceptance criteria for Milestone M6 block B20/S1.

- [criterion:B20-CITATIONS-1] Given `library.search`, `brain.relatedHighlights`, `review.daily`, `highlights.list`, `documents.get`, and `notes.get` across all three doors, each record carries a canonical `citation` with anchor, locator, provenance, and visible-only `projectIds`.
- [criterion:B20-REDACT-1] Given a Project A grant without `source:read`, `documents.get` returns metadata with `snapshot: null` and `sourceTextRedacted: true`, and `brain.relatedHighlights` returns cited Project A Highlights without error. Adding `source:read` exposes the Snapshot and Document chunks.
- [criterion:B20-CAPTURE-1] Given a `capture:write` grant on Project A without `projects:write`, agent capture calls insert `capture_events` with `grant_id`, `destination_project_id = Project A`, and `fallback_to_inbox = false`. Owner-bound replay attaches `project_items` and `chunks`, while ungranted or missing destinations fail `403`.
- [criterion:B20-MCP-SDK-1] Given a live `@modelcontextprotocol/sdk` `Client` over `StreamableHTTPClientTransport`, OAuth discovery, PKCE consent, `listTools`, and `callTool` (`structuredContent` plus JSON text) pass. Cited outputs show zero Project B leakage, and revocation denies access immediately.
