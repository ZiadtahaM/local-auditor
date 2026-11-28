# Contributing to Local Auditor

Thank you for contributing to `local-auditor`! The codebase is structured around a small, strict **Agent Parser Contract** so you can add support for a new AI coding agent in about **15 minutes** with a single parser file, a golden fixture, and a passing contract test suite.

---

## Add a New Agent Parser in 15 Minutes

### 1. Review the `AgentParser` Contract (`src/parsers/types.ts`)

Every parser implements `AgentParser`:

```ts
export interface AgentParser {
  readonly id: AgentId;
  readonly displayName: string;
  readonly description: string;
  defaultLocations(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, homeDir: string): string[];
  discover(opts: DiscoverOptions): Promise<DiscoveredSource[]>;
  parse(source: DiscoveredSource, ctx: ParseContext): Promise<ParseResult>;
}
```

Key schema rules from `src/core/types.ts` and `src/parsers/types.ts`:

- **1 `Turn` = 1 assistant LLM inference step:** A single user prompt that triggers multiple sequential tool calls produces multiple `Turn` records sharing the same `promptGroupId`. Only the first step in the group needs `promptPreview` (truncated to <= 200 chars).
- **Token totals & accuracy:**
  - `turn.tokens.total` MUST equal `input + output + cacheRead + cacheWrite` (non-negative).
  - Set `tokens.accuracy` to `'exact'` only when the agent log provides actual provider token counts.
  - When estimating from text length, use `ctx.estimateTokensFromChars(chars)`, set `tokens.accuracy = 'estimated'`, and include a `ParseWarning` with `code: 'estimated-tokens'`.
  - Session `totals` must equal the sum of all turn tokens, and `session.accuracy` is `'exact'` only if every turn is `'exact'`, otherwise `'estimated'`.
- **Deterministic IDs:** Compute `session.id` deterministically (e.g. a SHA-256 hex digest of `agent + externalId/sourcePath`, >= 16 hex chars) so re-parsing the same fixture yields the exact same ID.
- **Pricing is automatic:** Leave `turn.costUsd = 0` and `turn.costSource = 'pricing-table'` (or set `turn.reportedCostUsd` if the log reports cost directly); `src/parsers/registry.ts` calls `applyPricingToSession` automatically after `parse()`.
- **Non-throwing resilience:** Malformed lines, empty files, or unreadable/locked files should emit `ParseWarning` entries and return `{ sessions: [], warnings }` rather than throwing.
- **Normalize paths & actions:** Use `ctx.normalizePath(rawPath)` for file paths and map tool names to `NormalizedAction` (`'read' | 'edit' | 'write' | 'search' | 'shell' | 'other'`).

### 2. Create Your Parser (`src/parsers/<agent>.ts`)

Use one of the existing parsers as a template:
- Streaming JSONL parser: [`src/parsers/claude-code.ts`](./src/parsers/claude-code.ts) or [`src/parsers/codex.ts`](./src/parsers/codex.ts)
- SQLite (`node:sqlite`) parser: [`src/parsers/cursor.ts`](./src/parsers/cursor.ts)
- Markdown / repo-local log parser: [`src/parsers/aider.ts`](./src/parsers/aider.ts)

### 3. Register the Parser (`src/parsers/registry.ts`)

Import your parser in [`src/parsers/registry.ts`](./src/parsers/registry.ts) and add it to `BUILT_IN_PARSERS`:

```ts
const BUILT_IN_PARSERS: AgentParser[] = [
  claudeCodeParser,
  codexParser,
  cursorParser,
  aiderParser,
  yourNewParser,
];
```

Also add your parser's `id` literal to `AgentId` in [`src/core/types.ts`](./src/core/types.ts) for autocomplete across the CLI and web dashboard.

### 4. Add an Anonymized Golden Fixture (`fixtures/<agent>/`)

Create a minimal, completely anonymized sample log under `fixtures/<agent>/` (e.g. `fixtures/gemini-cli/session-sample.jsonl`). Never commit personal paths, API keys, proprietary source code, or real user prompts.

### 5. Wire Up the Golden Contract Tests (`tests/parsers/contract.test.ts`)

1. Open [`tests/parsers/contract.test.ts`](./tests/parsers/contract.test.ts).
2. Add your parser's fixture(s) to `resolveGoldenSourcesForParser` and update the built-in parser IDs assertion.
3. Add a dedicated unit test file `tests/parsers/<agent>.test.ts` covering discovery across OS paths, edge cases, and malformed input.

The golden contract suite automatically verifies:
- Valid metadata (`id`, `displayName`, `description`, `defaultLocations`) and registry lookup via `getParserById`.
- Non-empty parsed sessions with deterministic hex IDs (`>= 16` chars).
- Valid UTC ISO-8601 timestamps (`startedAt <= endedAt`).
- Exact `TokenUsage.total` arithmetic and `exact` / `estimated` consistency (`estimated-tokens` warning when estimated).
- Non-throwing behavior on empty and garbage inputs.

### 6. Verify Before Opening a PR

Run the full verification suite:

```bash
npm run typecheck
npm run build
npm test
```

Check that `dist/web/` remains 100% offline (zero external network URLs) and that all tests pass without native addons.
