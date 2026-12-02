# B22 MCP Recipes and M6 E2E Contract

This contract defines the acceptance criteria for Milestone M6 block B22/S1.

- [criterion:B22-PROMPTS-1] Given a granted MCP session via `@modelcontextprotocol/sdk`, `listPrompts` exposes `almetia_spaced_retrieval_game` and `almetia_study_podcast_brief` only when required effective grant scopes are present, and `getPrompt` strictly validates string-encoded arguments (`projectId`, `rounds`, `minutes`, `topic`) and returns grant-aware instructions.
- [criterion:B22-DOCS-1] Given `apps/docs/content/docs/agent-recipes.mdx` registered in `apps/docs/content/docs/meta.json` and linked from `apps/docs/content/docs/api-and-mcp.mdx`, `apps/docs` builds with 0 MDX errors and 0 broken links and documents setup checklists for Claude Desktop, Cursor, Windsurf, and Codex CLI.
- [criterion:B22-M6-E2E-1] Given `bun run test:e2e:pilot-m6`, all Milestone M6 stages pass over live Streamable HTTP proving OAuth Project A isolation, zero Project B leakage, `source:read` toggle redaction and elevation, spaced-retrieval game clear folding and unclear pending confirmation, study podcast `exposure` (`surface: "agent"`) with 0 FSRS drift, `agent_grant_events` audit logs, and immediate revocation.
