# Architecture decision records

| Number                                                                                     | Title                                                                                                      | Status   |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- | -------- |
| [0001](./0001-the-tenant-is-the-space-one-per-user.md)                                     | The tenant is the Space, one per user, enforced by RLS                                                     | Accepted |
| [0002](./0002-effect-stays-inside-domain-and-runtime-packages.md)                          | Effect stays inside domain and runtime packages                                                            | Accepted |
| [0003](./0003-electron-runs-a-local-companion-server-and-isolated-kindle-session.md)       | Electron runs a local companion server and an isolated Kindle session                                      | Accepted |
| [0004](./0004-reading-triage-and-second-brain-curation-are-separate-axes.md)               | Reading triage and second-brain curation are separate axes                                                 | Accepted |
| [0005](./0005-every-capability-ships-across-trpc-rest-and-mcp-from-one-registry.md)        | Every capability ships across tRPC, REST, and MCP from one registry and dispatches IDs-only jobs           | Accepted |
| [0006](./0006-projects-are-a-third-axis-held-in-one-membership-table.md)                   | Projects are a third axis held in one membership table                                                     | Accepted |
| [0007](./0007-a-standalone-highlight-has-no-document-and-keeps-its-provenance.md)          | A standalone Highlight has no Document and keeps its provenance                                            | Accepted |
| [0008](./0008-learning-enrolment-is-its-own-axis-and-only-graded-recall-moves-fsrs.md)     | Learning enrolment is its own axis and only graded Recall moves FSRS                                       | Accepted |
| [0009](./0009-each-capture-writes-a-capture-event-first.md)                                | Each capture writes a Capture Event first                                                                  | Accepted |
| [0010](./0010-agent-grants-scope-mcp-clients-to-projects-through-an-agent-role.md)         | Agent grants scope MCP clients to Projects through an agent role                                           | Accepted |
| [0011](./0011-space-deletion-and-paid-trial-lifecycle.md)                                  | Space deletion cascades user auth and new Spaces start a 14-day cardless trial                             | Accepted |
| [0012](./0012-permitted-ingestion-channels-and-exposure-only-digests.md)                   | Permitted ingestion channels and exposure-only digests                                                     | Accepted |
| [0013](./0013-m8-p2-channel-gates-adapters-and-non-endorsing-routing.md)                   | M8 P2 channel gates, zero-CASA book adapters, and non-endorsing semantic routing                           | Accepted |
| [0014](./0014-private-document-media-zero-drift-projection-and-extension-auth.md)          | Private Document Media, zero-drift images, extension PKCE auth, mobile Geist codegen, and WYSIWYG Markdown | Accepted |
| [0015](./0015-unified-hybrid-library-search-replaces-brain-search-and-scopes-by-rls.md)    | Unified hybrid library search replaces brain.search and scopes by RLS                                      | Accepted |
| [0016](./0016-mobile-reading-preserves-offline-identity-search-scope-and-utf16-anchors.md) | Mobile reading preserves offline identity, search scope, and UTF-16 anchors                                | Accepted |
| [0017](./0017-each-agent-gets-a-library-scope-and-a-separate-set-of-actions.md)            | Each agent gets a library scope and a separate set of actions                                              | Accepted |
| [0018](./0018-readers-can-end-practice-and-delete-content-independently.md)                | Readers can end practice and delete content independently                                                  | Proposed |
