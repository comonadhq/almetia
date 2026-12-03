# B26 YouTube Metadata and Permitted Transcripts Contract

This contract defines the acceptance criteria for Milestone M7 block B26/S1.

- [criterion:B26-CANON-1] Given YouTube URL variants (`watch`, `youtu.be`, `m.youtube.com`, `/shorts/`, `/embed/`) and non-YouTube URLs with `t`/`list`, `canonicalizeUrl` normalizes only YouTube videos and rejects malformed video IDs.
- [criterion:B26-OEMBED-1] Given `documents.saveUrl` and `executeCacheDocumentUrl` on a YouTube link, only pinned `https://www.youtube.com/oembed` runs (0 `timedtext` calls). `documents.kind` becomes `'video'`, `fetch_status` reaches `'ready'`, and `documents.get` returns `metadata`.
- [criterion:B26-TRANSCRIPT-1] Given `documents.attachTranscript` (`parity:doors` and `doors.test.ts` green) with `.vtt`, `.srt`, `.txt`, or Web Clipper transcript text up to `2 MB`, a sanitized Snapshot appends and only Document-level `chunks` refresh. Highlights anchor cleanly and prior Snapshot anchors stay valid.
- [criterion:B26-UI-1] Given Web Reader transcript paste/upload UI on `@almetia/ui` over `/trpc` and Web Clipper `popup.tsx` YouTube tab capture, mounted tests pass. `ui-controls.test.ts`, `apps/extension`, and `react-doctor` pass with 0 raw controls and 0 `/v1` calls.
