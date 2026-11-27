# Local Auditor (`local-auditor`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `local-auditor` v1 — a 100% offline, open-source TypeScript/Node.js CLI and embedded local React web dashboard that unifies local session logs from Claude Code, OpenAI Codex CLI, Cursor, and Aider, calculates API-equivalent costs, and detects wasteful repetition and loop patterns.

**Architecture:** Single npm package (`local-auditor`) with a TypeScript ESM core/CLI/server backend (`src/core`, `src/parsers`, `src/auditor`, `src/cli`, `src/server` using `node:http` and `node:sqlite`) and a Vite + React + Tailwind web dashboard (`web/`) prebuilt into `dist/web/`. Each AI tool implements a minimal `AgentParser` contract emitting normalized `Session`, `Turn`, and `ToolCall` records that feed a deterministic 4-rule Waste & Loop Audit Engine.

**Tech Stack:** Node.js `>=22.5.0` (ESM, `node:sqlite`, `node:http`, `node:readline`), TypeScript 5, Vitest, React 19, Vite, Tailwind CSS v4 (zero native C++ addons, zero outbound network calls).

**Spec:** `docs/superpowers/specs/2026-11-27-local-auditor-design.md`

---

## Global Constraints

- Runtime is Node.js `>=22.5.0`, TypeScript ESM (`"type": "module"`), single npm package `local-auditor` with `"bin": { "local-auditor": "./dist/cli/index.js" }` and prebuilt `dist/web/`.
- Zero native C++ addons (`better-sqlite3` / `node-gyp` forbidden); use built-in `node:sqlite` (`DatabaseSync`) opened read-only for Cursor DBs, with read-only temp-copy fallback on lock and graceful skip + `missing-sqlite` warning if `node:sqlite` is unavailable.
- Zero outbound network requests and zero external CDN scripts/fonts at runtime.
- HTTP server binds strictly to `127.0.0.1` (default port `4747`) and rejects non-local `Host` headers (`127.0.0.1` / `localhost` only).
- Read-only access to all agent logs; incremental cache stored only in the OS cache directory (`%LOCALAPPDATA%\local-auditor\cache`, `~/Library/Caches/local-auditor`, or `$XDG_CACHE_HOME/local-auditor` / `~/.cache/local-auditor`), keyed by `(parserId, filePath, mtimeMs, size, parserVersion)`.
- `1 Turn = 1 assistant LLM inference step` (`promptGroupId` groups steps triggered by one human prompt); Claude Code subagent transcripts (`<sessionId>/subagents/*.jsonl`) are emitted as standalone `Session` records with `isSubagent: true` and `parentExternalId`.
- `TokenUsage.accuracy` (`'exact' | 'estimated'`) tracks token count accuracy; `CostSource` (`'pricing-table' | 'reported' | 'estimated-model' | 'unpriced'`) tracks cost origin independently.
- Malformed JSON lines, missing fields, locked DBs, or unreadable files emit non-fatal `ParseWarning` records and never abort scanning.

## Review Focus

1. Cross-platform Windows vs POSIX path & casing normalization (`C:\repo\src\Auth.ts` vs `c:/repo/src/auth.ts`) in `normalizePath` and `repeated-file-read` — pinned in Task 1 and Task 7.
2. Duplicate streamed assistant chunks (`message.id`) in Claude Code and repeated cumulative `total_token_usage` snapshots in Codex must never double-count tokens — pinned in Task 3 and Task 4.
3. Locked SQLite DB (temp-copy fallback), missing `node:sqlite`, and malformed JSONL lines must emit `ParseWarning` and return valid sessions without crashing — pinned in Task 3, Task 4, and Task 5.
4. Non-local `Host` headers (DNS-rebinding → `403`) and path traversal (`GET /../../package.json` → `403`/`404`) on the `127.0.0.1` HTTP server must be blocked — pinned in Task 8.
5. Empty/zero-session machines must yield zeroed totals without `NaN`/divide-by-zero, and `--redact` / `?redact=1` must leak zero raw project paths, usernames, directory prefixes, or prompt previews — pinned in Task 2, Task 8, and Task 9.

---

## File Structure

- `package.json`, `tsconfig.json`, `tsconfig.build.json`, `vitest.config.ts`, `.gitignore`, `LICENSE`: Package metadata, build/test configuration, MIT license.
- `src/core/types.ts`: Shared normalized data model (`Session`, `Turn`, `ToolCall`, `TokenUsage`, `AuditFinding`, `ParseWarning`, `OverviewMetrics`).
- `src/core/paths.ts`: Cross-platform OS cache/config path helpers, canonical path normalization, and `estimateTokensFromChars`.
- `src/core/pricing.json` & `src/core/pricing.ts`: Bundled USD/1M token catalog, model normalization, override loader, and cost resolution.
- `src/core/cache.ts`: File-stat incremental JSON cache in OS cache dir (`--no-cache` bypass).
- `src/core/redact.ts`: Deterministic Privacy Mode / `--redact` masking for sessions and findings.
- `src/core/aggregator.ts`: Filtering (`agent`, `project`, `since`, `until`) and aggregations (totals, accuracy split, byAgent, byProject, byModel, dailyTrend).
- `src/core/demo.ts`: Deterministic 14-day, 3-project, 4-agent synthetic dataset triggering all 4 audit rules.
- `src/parsers/types.ts` & `src/parsers/registry.ts`: `AgentParser` plugin contract and discovery/parse/cache/pricing orchestration.
- `src/parsers/claude-code.ts`, `codex.ts`, `cursor.ts`, `aider.ts`: v1 agent parsers.
- `src/auditor/engine.ts` & `src/auditor/rules/*.ts`: 4 deterministic waste/loop rules (`repeated-file-read`, `retry-loop`, `context-bloat`, `expensive-turn`).
- `src/server/app.ts`: `127.0.0.1` `node:http` REST API + static `dist/web/` server with Host validation.
- `src/cli/index.ts`, `commands.ts`, `formatters.ts`: CLI argument parsing, command handlers (`summary`, `audit`, `sessions`, `ui`, `parsers`), terminal tables, and `--json`.
- `web/`: React + Vite + Tailwind CSS v4 dashboard (Overview, Waste & Loops, Sessions, Session Inspector, Privacy Mode toggle).
- `fixtures/` & `tests/`: Golden log fixtures, parser contract suite, unit tests, HTTP/CLI integration tests, and web build check.
- `README.md` & `CONTRIBUTING.md`: Open-source quickstart, privacy guarantees, and "Add a parser in 15 minutes" guide.

---

### Task 1: Project Scaffolding, Normalized Types & Offline Pricing Engine

**Files:**
- Create: `package.json`, `tsconfig.json`, `tsconfig.build.json`, `vitest.config.ts`, `.gitignore`, `LICENSE`
- Create: `src/core/types.ts`, `src/core/paths.ts`, `src/core/pricing.json`, `src/core/pricing.ts`
- Test: `tests/core/pricing.test.ts`

**Interfaces:**
- Produces (`src/core/types.ts`): `AgentId`, `Accuracy`, `CostSource`, `NormalizedAction`, `TokenUsage`, `ToolCall`, `Turn`, `Session`, `ParseWarning`, `AuditRuleId`, `Severity`, `AuditFinding`, `FilterOptions`, `OverviewMetrics`, `ParserStatus`.
- Produces (`src/core/paths.ts`):
  - `normalizePath(rawPath: string): string`
  - `estimateTokensFromChars(chars: number): number`
  - `getCacheDir(platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, homeDir?: string): string`
  - `getConfigDir(platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, homeDir?: string): string`
- Produces (`src/core/pricing.ts`):
  - `normalizeModelName(rawModel: string): string`
  - `loadPricingCatalog(overridePath?: string, defaultConfigDir?: string): Promise<PricingCatalog>`
  - `calculateTurnCost(tokens: TokenUsage, rawModel: string, catalog: PricingCatalog, reportedCostUsd?: number): { costUsd: number; normalizedModel: string; costSource: CostSource; isUnpricedModel: boolean }`
  - `applyPricingToSession(session: Session, catalog: PricingCatalog): Session`

- [ ] **Step 1: Initialize npm/TypeScript/Vitest config, `.gitignore`, MIT `LICENSE`, and `src/core/types.ts` + `src/core/paths.ts`**
  Scaffold `package.json` (`"name": "local-auditor"`, `"type": "module"`, `"engines": { "node": ">=22.5.0" }`, `"bin": { "local-auditor": "./dist/cli/index.js" }`, scripts `build`, `build:cli`, `build:web`, `test`, `typecheck`), `tsconfig.json`, `tsconfig.build.json`, `vitest.config.ts`, `.gitignore`, and `LICENSE` (MIT). Define exact TypeScript types from Spec Section 6 in `src/core/types.ts` and implement `src/core/paths.ts` (`normalizePath` converting backslashes to `/`, collapsing duplicate slashes, stripping trailing slash except root, and lowercasing Windows drive letters `C:\...` -> `c:/...`; `estimateTokensFromChars` returning `Math.ceil(Math.max(0, chars) / 4)`).

- [ ] **Step 2: Write the failing test in `tests/core/pricing.test.ts`**

```ts
import { describe, it, expect } from 'vitest';
import { normalizePath } from '../../src/core/paths.js';
import { normalizeModelName, loadPricingCatalog, calculateTurnCost } from '../../src/core/pricing.js';

describe('paths & pricing', () => {
  it('normalizes Windows and POSIX paths consistently', () => {
    expect(normalizePath('C:\\Repo\\src\\Auth.ts\\')).toBe('c:/Repo/src/Auth.ts');
    expect(normalizePath('/home/dev/repo//src/app.ts')).toBe('/home/dev/repo/src/app.ts');
  });

  it('strips provider prefixes and date suffixes during model normalization', () => {
    expect(normalizeModelName('anthropic/claude-sonnet-4-5-20250929')).toBe('claude-sonnet-4-5');
    expect(normalizeModelName('openai/gpt-5-codex-2025-04-14')).toBe('gpt-5-codex');
  });

  it('calculates exact pricing-table USD and marks estimated-model separately', async () => {
    const catalog = await loadPricingCatalog();
    const claude = calculateTurnCost(
      { input: 1_000_000, output: 100_000, cacheRead: 500_000, cacheWrite: 0, total: 1_600_000, accuracy: 'exact' },
      'claude-sonnet-4-5',
      catalog,
    );
    expect(claude.costSource).toBe('pricing-table');
    expect(claude.costUsd).toBeGreaterThan(0);

    const cursor = calculateTurnCost(
      { input: 10_000, output: 1_000, cacheRead: 0, cacheWrite: 0, total: 11_000, accuracy: 'estimated' },
      'composer-2.5',
      catalog,
    );
    expect(cursor.costSource).toBe('estimated-model');
    expect(cursor.isUnpricedModel).toBe(false);
  });

  it('uses reportedCostUsd fallback when model is unknown, otherwise returns $0 unpriced', async () => {
    const catalog = await loadPricingCatalog();
    const reported = calculateTurnCost(
      { input: 5000, output: 500, cacheRead: 0, cacheWrite: 0, total: 5500, accuracy: 'exact' },
      'unknown',
      catalog,
      0.042,
    );
    expect(reported).toMatchObject({ costUsd: 0.042, costSource: 'reported', isUnpricedModel: false });

    const unpriced = calculateTurnCost(
      { input: 5000, output: 500, cacheRead: 0, cacheWrite: 0, total: 5500, accuracy: 'exact' },
      'mystery-local-7b',
      catalog,
    );
    expect(unpriced).toMatchObject({ costUsd: 0, costSource: 'unpriced', isUnpricedModel: true });
  });

  it('deep-merges user pricing override JSON over bundled rates', async () => {
    // Write temp override JSON { "mystery-local-7b": { input: 2, output: 8, cacheRead: 0, cacheWrite: 0 } }
    // Assert loadPricingCatalog(tempFile) prices 'mystery-local-7b' with costSource 'pricing-table' while keeping bundled models.
  });
});
```

- [ ] **Step 3: Run test to verify it fails**
  Run: `npx vitest run tests/core/pricing.test.ts`
  Expected: FAIL (`Cannot find module '../../src/core/pricing.js'`).

- [ ] **Step 4: Implement `src/core/pricing.json` and `src/core/pricing.ts`**
  Populate `src/core/pricing.json` with Spec Section 8 rates (`claude-sonnet-4-5`, `claude-opus-4-1`, `claude-haiku-4-5`, `claude-3-7-sonnet`, `claude-3-5-sonnet`, `gpt-5`, `gpt-5-codex`, `o3`, `o4-mini`, `gpt-4.1`, `gpt-4o`, `gemini-2.5-pro`, `gemini-2.5-flash`, `deepseek-chat`, `deepseek-reasoner`, plus `composer-2.5` and `default` with `"estimatedModel": true`). Implement `normalizeModelName`, `loadPricingCatalog`, `calculateTurnCost`, and `applyPricingToSession` (appending `unpriced-model` warnings on unknown models without reported cost).

- [ ] **Step 5: Run test and typecheck to verify pass**
  Run: `npx vitest run tests/core/pricing.test.ts && npm run typecheck`
  Expected: PASS (all 4 test cases pass, 0 type errors).

- [ ] **Step 6: Commit**
  ```bash
  git add package.json tsconfig.json tsconfig.build.json vitest.config.ts .gitignore LICENSE src/core/ tests/core/pricing.test.ts
  git commit -m "feat(core): scaffold project, normalized types, and offline pricing engine"
  ```

---

### Task 2: Incremental Cache, Redaction, Aggregator & Deterministic Demo Dataset

**Files:**
- Create: `src/core/cache.ts`, `src/core/redact.ts`, `src/core/aggregator.ts`, `src/core/demo.ts`
- Test: `tests/core/core-utils.test.ts`

**Interfaces:**
- Consumes: `src/core/types.ts`, `src/core/paths.ts`, `src/core/pricing.ts`.
- Produces:
  - `src/core/cache.ts`: `SessionCache` class (`load(): Promise<void>`, `get(parserId, source): Session[] | null`, `set(parserId, source, sessions): void`, `save(): Promise<void>`)
  - `src/core/redact.ts`: `redactSession(session: Session, aliasMap?: Map<string, string>): Session`, `redactFinding(finding: AuditFinding, aliasMap?: Map<string, string>): AuditFinding`, `redactAll(sessions: Session[], findings: AuditFinding[]): { sessions: Session[]; findings: AuditFinding[] }`
  - `src/core/aggregator.ts`: `filterSessions(sessions: Session[], filters: FilterOptions, now?: Date): Session[]`, `aggregateOverview(sessions: Session[], findings: AuditFinding[], warnings: ParseWarning[], isDemo: boolean): OverviewMetrics`
  - `src/core/demo.ts`: `createDemoSessions(referenceDate?: Date): Session[]`

- [ ] **Step 1: Write the failing test in `tests/core/core-utils.test.ts`**
  Cover:
  1. `SessionCache`: cache hit on matching `(parserId, path, mtimeMs, size, parserVersion)` and cache miss when `mtimeMs` or `size` changes (using a temp cache directory).
  2. `redactAll`: masks `projectPath` (`[project-1]`), `projectName` (`project-...`), `promptPreview` (`[redacted]`), `ToolCall.target` directory prefixes (`<repo>/.../<basename>`), and `sourceFiles` home/username segments — asserting zero leakage of raw username or repo path strings.
  3. `aggregateOverview` on empty `[]` sessions: returns `0` totals without `NaN` (`accuracyBreakdown` percentages = `0`).
  4. `createDemoSessions`: deterministic across two calls, spans 14 days, covers all 4 agents (`claude-code`, `codex`, `cursor`, `aider`) and 3 projects (`api-gateway`, `checkout-web`, `ml-pipeline`), includes both `exact` and `estimated` accuracy.

- [ ] **Step 2: Run test to verify it fails**
  Run: `npx vitest run tests/core/core-utils.test.ts`
  Expected: FAIL (`Cannot find module '../../src/core/cache.js'`).

- [ ] **Step 3: Implement `cache.ts`, `redact.ts`, `aggregator.ts`, and `demo.ts`**
  - `cache.ts`: JSON index file (`cache-v1.json`) in OS cache dir; silently ignores corrupt cache files.
  - `redact.ts`: Deterministic SHA-256 short aliases per project path so cross-session grouping stays intact when redacted.
  - `aggregator.ts`: Parses `--since` (`7d`, `30d`, `YYYY-MM-DD`) and `--until` (`YYYY-MM-DD`), computes `totals`, `accuracyBreakdown` (`exactSessions`, `estimatedSessions`, `exactTokens`, `estimatedTokens`), `byAgent`, `byProject`, `byModel`, `dailyTrend` (sorted ascending by `YYYY-MM-DD`).
  - `demo.ts`: Builds deterministic sessions with realistic turns & tool calls embedding all 4 audit trigger patterns (Spec Section 12).

- [ ] **Step 4: Run test to verify it passes**
  Run: `npx vitest run tests/core/core-utils.test.ts && npm run typecheck`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/core/cache.ts src/core/redact.ts src/core/aggregator.ts src/core/demo.ts tests/core/core-utils.test.ts
  git commit -m "feat(core): add incremental cache, privacy redaction, aggregator, and demo dataset"
  ```

---

### Task 3: Parser Contract, Registry & Claude Code Parser

**Files:**
- Create: `src/parsers/types.ts`, `src/parsers/registry.ts`, `src/parsers/claude-code.ts`
- Create: `fixtures/claude-code/main-session.jsonl`, `fixtures/claude-code/subagent-session.jsonl`
- Test: `tests/parsers/claude-code.test.ts`

**Interfaces:**
- Consumes: `src/core/types.ts`, `src/core/paths.ts`, `src/core/cache.ts`, `src/core/pricing.ts`.
- Produces:
  - `src/parsers/types.ts`: `DiscoverOptions`, `DiscoveredSource`, `ParseContext`, `ParseResult`, `AgentParser` (exact Spec Section 7 signatures).
  - `src/parsers/registry.ts`: `ScanOptions` (`{ agents?: AgentId[]; scanDirs?: string[]; pricingPath?: string; noCache?: boolean; env?: NodeJS.ProcessEnv; homeDir?: string; platform?: NodeJS.Platform }`), `getBuiltInParsers(): AgentParser[]`, `getParserById(id: string): AgentParser | undefined`, `scanLocalSessions(opts?: ScanOptions): Promise<{ sessions: Session[]; warnings: ParseWarning[]; parserStatuses: ParserStatus[] }>`.
  - `src/parsers/claude-code.ts`: `claudeCodeParser: AgentParser`.

- [ ] **Step 1: Create `src/parsers/types.ts` and realistic golden fixtures under `fixtures/claude-code/`**
  - `main-session.jsonl`: Multi-step tool loop (`user` human prompt → `assistant` streamed chunk + final `message.id` with `usage` and `Read` `tool_use` → `user` `tool_result` → `assistant` `Edit` `tool_use` + `Bash` error `tool_result` → final `assistant`), plus 1 malformed JSON line to test resilience.
  - `subagent-session.jsonl`: Placed under a `<sessionId>/subagents/agent-1.jsonl` layout in test or fixture with `isSidechain: true`.

- [ ] **Step 2: Write the failing test in `tests/parsers/claude-code.test.ts`**
  Assert:
  1. Streamed duplicate `message.id` chunks are deduplicated (keeps final usage snapshot only, never double-counts tokens).
  2. `user` records with `tool_result` blocks do NOT start new `promptGroupId` or overwrite `promptPreview`; each assistant `message.id` becomes 1 `Turn` (`promptGroupId` shared across steps of one human prompt).
  3. `tool_use` (`Read`, `Edit`, `Bash`, `Grep`, `Glob`, `Write`) maps to `normalizedAction` and correlates `tool_result.is_error` to `status: 'error'`.
  4. Subagent file (`.../subagents/agent-1.jsonl`) produces `isSubagent: true` and `parentExternalId` matching parent `<sessionId>`.
  5. Malformed line emits `ParseWarning` (`code: 'malformed-line'`) while still returning valid turns.

- [ ] **Step 3: Run test to verify it fails**
  Run: `npx vitest run tests/parsers/claude-code.test.ts`
  Expected: FAIL.

- [ ] **Step 4: Implement `src/parsers/claude-code.ts` and `src/parsers/registry.ts`**
  Stream JSONL line-by-line with `node:readline`, apply `SessionCache` + `loadPricingCatalog` + `applyPricingToSession` inside `scanLocalSessions`, and register `claudeCodeParser`.

- [ ] **Step 5: Run test to verify it passes**
  Run: `npx vitest run tests/parsers/claude-code.test.ts && npm run typecheck`
  Expected: PASS.

- [ ] **Step 6: Commit**
  ```bash
  git add src/parsers/ fixtures/claude-code/ tests/parsers/claude-code.test.ts
  git commit -m "feat(parsers): add parser plugin contract, registry, and Claude Code parser"
  ```

---

### Task 4: OpenAI Codex CLI Parser

**Files:**
- Create: `src/parsers/codex.ts`, `fixtures/codex/rollout-sample.jsonl`
- Modify: `src/parsers/registry.ts` (register `codexParser`)
- Test: `tests/parsers/codex.test.ts`

**Interfaces:**
- Consumes: `src/parsers/types.ts`, `src/core/types.ts`.
- Produces: `src/parsers/codex.ts`: `codexParser: AgentParser`.

- [ ] **Step 1: Create `fixtures/codex/rollout-sample.jsonl` and write failing `tests/parsers/codex.test.ts`**
  Fixture includes `session_meta`, `turn_context`, user `response_item` (`message`), `function_call` / `custom_tool_call` + `function_call_output` (one success, one non-zero exit error), repeated cumulative `token_count` events (`last_token_usage` + `total_token_usage` with `cached_input_tokens`), and a corrupt JSON line.
  Assert:
  1. `cached_input_tokens` is subtracted from `input_tokens` so uncached `input` + `cacheRead` equals total input without double-counting.
  2. Duplicate/repeated cumulative `total_token_usage` snapshots are deduplicated.
  3. Tool calls map to `normalizedAction` (`read`, `edit`, `shell`, `search`) and correlate errors from `function_call_output`.
  4. `accuracy === 'exact'`, malformed line emits `malformed-line` warning.

- [ ] **Step 2: Run test to verify it fails**
  Run: `npx vitest run tests/parsers/codex.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `src/parsers/codex.ts` and register in `src/parsers/registry.ts`**
  Discover `~/.codex/sessions/**/rollout-*.jsonl` (respecting `CODEX_HOME`), stream via `readline`, emit 1 `Turn` per inference step grouped by human message `promptGroupId`.

- [ ] **Step 4: Run test to verify it passes**
  Run: `npx vitest run tests/parsers/codex.test.ts && npm run typecheck`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/parsers/codex.ts src/parsers/registry.ts fixtures/codex/ tests/parsers/codex.test.ts
  git commit -m "feat(parsers): add OpenAI Codex CLI rollout JSONL parser"
  ```

---

### Task 5: Cursor SQLite Parser

**Files:**
- Create: `src/parsers/cursor.ts`
- Modify: `src/parsers/registry.ts` (register `cursorParser`)
- Test: `tests/parsers/cursor.test.ts`

**Interfaces:**
- Consumes: `src/parsers/types.ts`, `src/core/types.ts`, `node:sqlite`.
- Produces: `src/parsers/cursor.ts`: `cursorParser: AgentParser`.

- [ ] **Step 1: Write the failing test in `tests/parsers/cursor.test.ts`**
  Create an in-test temporary SQLite DB matching the verified Cursor `cursorDiskKV` schema (`composerData:<id>`, `bubbleId:<composerId>:<bubbleId>`):
  - Composer A: `bubble.tokenCount = { inputTokens: 0, outputTokens: 0 }`, `modelInfo.modelName = 'composer-2.5'`, `toolFormerData` entries (`read_file_v2`, `edit_file_v2`, `run_terminal_command_v2` with error). Assert `accuracy === 'estimated'`, `estimated-tokens` warning emitted, `toolCalls` mapped, and project path resolved from `trackedGitRepos` / `relevantFiles`.
  - Composer B: non-zero `bubble.tokenCount = { inputTokens: 1200, outputTokens: 350 }`, `modelInfo.modelName = 'claude-3-5-sonnet'`. Assert `accuracy === 'exact'`.
  - Locked DB / missing `node:sqlite` simulation: inject/trigger temp-copy fallback (returns `db-locked-fallback` warning and still parses) and missing-sqlite branch (returns `missing-sqlite` warning with 0 crash).

- [ ] **Step 2: Run test to verify it fails**
  Run: `npx vitest run tests/parsers/cursor.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `src/parsers/cursor.ts` and register in `src/parsers/registry.ts`**
  Dynamically import `node:sqlite`; open DB read-only (`{ readOnly: true }`), falling back to copying `state.vscdb` (+ `-wal`/`-shm` if present) into a temp dir on lock errors and cleaning up in `finally`.

- [ ] **Step 4: Run test to verify it passes**
  Run: `npx vitest run tests/parsers/cursor.test.ts && npm run typecheck`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/parsers/cursor.ts src/parsers/registry.ts tests/parsers/cursor.test.ts
  git commit -m "feat(parsers): add Cursor SQLite state.vscdb parser"
  ```

---

### Task 6: Aider Parser & Golden Parser Contract Test Suite

**Files:**
- Create: `src/parsers/aider.ts`, `fixtures/aider/.aider.chat.history.md`, `fixtures/aider/.aider.analytics.jsonl`
- Modify: `src/parsers/registry.ts` (register `aiderParser`)
- Create: `tests/parsers/aider.test.ts`, `tests/parsers/contract.test.ts`

**Interfaces:**
- Consumes: `src/parsers/types.ts`, `src/parsers/registry.ts`.
- Produces: `src/parsers/aider.ts`: `aiderParser: AgentParser`.

- [ ] **Step 1: Create Aider fixtures and write failing `tests/parsers/aider.test.ts` + `tests/parsers/contract.test.ts`**
  - `tests/parsers/aider.test.ts`:
    1. Directory with BOTH `.aider.chat.history.md` and `.aider.analytics.jsonl` discovers ONLY `.aider.chat.history.md` (no double-counting).
    2. Directory with ONLY `.aider.analytics.jsonl` parses JSONL events into sessions.
    3. `.aider.chat.history.md` splits `# aider chat started at ...` into separate sessions, parses `Tokens: 12k sent, 1.5k received. Cost: $0.04 message` into `exact` tokens + `reportedCostUsd`, falls back to `estimated` when token footer is absent, and extracts `read` (`/add`, `/read-only`, `Added ... to the chat`) and `edit` (`SEARCH/REPLACE`) tool calls.
  - `tests/parsers/contract.test.ts`: Iterates over every parser from `getBuiltInParsers()` and verifies contract invariants on golden fixtures (non-empty `sessions`, valid ISO timestamps, `totals.total === input + output + cacheRead + cacheWrite`, deterministic `session.id`, non-throwing on empty/garbage files).

- [ ] **Step 2: Run tests to verify they fail**
  Run: `npx vitest run tests/parsers/aider.test.ts tests/parsers/contract.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `src/parsers/aider.ts` and register in `src/parsers/registry.ts`**

- [ ] **Step 4: Run all parser tests to verify pass**
  Run: `npx vitest run tests/parsers/ && npm run typecheck`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/parsers/aider.ts src/parsers/registry.ts fixtures/aider/ tests/parsers/aider.test.ts tests/parsers/contract.test.ts
  git commit -m "feat(parsers): add Aider parser and golden parser contract test suite"
  ```

---

### Task 7: Waste & Loop Audit Engine (4 Rules)

**Files:**
- Create: `src/auditor/engine.ts`
- Create: `src/auditor/rules/repeated-file-read.ts`, `src/auditor/rules/retry-loop.ts`, `src/auditor/rules/context-bloat.ts`, `src/auditor/rules/expensive-turn.ts`
- Test: `tests/auditor/engine.test.ts`

**Interfaces:**
- Consumes: `src/core/types.ts`, `src/core/paths.ts`.
- Produces (`src/auditor/engine.ts`):
  - `auditSession(session: Session): AuditFinding[]`
  - `auditSessions(sessions: Session[]): AuditFinding[]`

- [ ] **Step 1: Write the failing test in `tests/auditor/engine.test.ts`**
  Test exact thresholds from Spec Section 9:
  1. `repeated-file-read`: 4 reads of `C:\repo\src\Auth.ts` vs `c:/repo/src/auth.ts` (different path styles) without intervening edit triggers `warn`; 5 reads triggers `critical`; an intervening `edit` resets the streak so 2 reads + edit + 2 reads does NOT trigger.
  2. `retry-loop`: 3 consecutive error tool calls OR 3 identical `(normalizedAction, target)` calls within a 5-turn sliding window triggers `warn`, 5 repeats triggers `critical`.
  3. `context-bloat`: turn `(input + cacheRead) >= 100_000` AND (`>= 3 * sessionMedianContext` OR 5 consecutive turns with `cacheRead / context > 0.85` and `output < 500`) triggers finding.
  4. `expensive-turn`: turn with `costUsd >= 0.50`, zero `edit`/`write` calls, and `output < 300` triggers `warn` (`$0.50–$1.49`) / `critical` (`>= $1.50`) with 75% waste estimate.
  5. Deduplication & sorting: results deduplicated by `(sessionId, ruleId, target)` and sorted descending by `estimatedWastedUsd`, then `estimatedWastedTokens`.

- [ ] **Step 2: Run test to verify it fails**
  Run: `npx vitest run tests/auditor/engine.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement the 4 rules and `src/auditor/engine.ts`**

- [ ] **Step 4: Run test to verify it passes**
  Run: `npx vitest run tests/auditor/engine.test.ts && npm run typecheck`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/auditor/ tests/auditor/engine.test.ts
  git commit -m "feat(auditor): implement 4-rule waste and loop audit engine"
  ```

---

### Task 8: Local HTTP Server (`127.0.0.1` REST API + Static Assets)

**Files:**
- Create: `src/server/app.ts`
- Test: `tests/server/app.test.ts`

**Interfaces:**
- Consumes: `src/core/types.ts`, `src/core/aggregator.ts`, `src/core/redact.ts`, `src/core/demo.ts`, `src/parsers/registry.ts`, `src/auditor/engine.ts`.
- Produces (`src/server/app.ts`):
  - `ServerOptions`: `{ port?: number; isDemo?: boolean; scanDirs?: string[]; pricingPath?: string; noCache?: boolean; staticDir?: string }`
  - `createAuditorServer(opts: ServerOptions): { server: http.Server; start(): Promise<{ url: string; port: number }>; stop(): Promise<void> }`

- [ ] **Step 1: Write the failing test in `tests/server/app.test.ts`**
  Launch server on port `0` (`127.0.0.1`) in demo mode (`isDemo: true`) and assert:
  1. `GET /api/overview`, `GET /api/sessions`, `GET /api/sessions/:id`, `GET /api/findings`, `GET /api/parsers`, and `POST /api/rescan` return `200` with expected JSON shapes; unknown session ID returns `404`.
  2. Query filters (`?agent=claude-code`, `?redact=1`) filter results and mask `projectPath`/`promptPreview` when `redact=1`.
  3. Security: request with `Host: evil.example.com` returns `403`; path traversal `GET /../../package.json` returns `403` or `404`.

- [ ] **Step 2: Run test to verify it fails**
  Run: `npx vitest run tests/server/app.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `src/server/app.ts`**
  Use `node:http` bound strictly to `'127.0.0.1'`. Validate `Host` header against `127.0.0.1` / `localhost` (with optional port). Serve JSON API routes and safe-resolved static files from `dist/web/` (SPA fallback to `index.html` for non-`/api` routes, clean 404/fallback message if `dist/web/` is not built).

- [ ] **Step 4: Run test to verify it passes**
  Run: `npx vitest run tests/server/app.test.ts && npm run typecheck`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/server/app.ts tests/server/app.test.ts
  git commit -m "feat(server): add 127.0.0.1 local HTTP API and static asset server"
  ```

---

### Task 9: CLI Commands, Formatters & End-to-End CLI Tests

**Files:**
- Create: `src/cli/index.ts`, `src/cli/commands.ts`, `src/cli/formatters.ts`
- Test: `tests/cli/cli.test.ts`

**Interfaces:**
- Consumes: `src/core/*`, `src/parsers/registry.ts`, `src/auditor/engine.ts`, `src/server/app.ts`.
- Produces (`src/cli/commands.ts`):
  - `CliIO`: `{ stdout: (text: string) => void; stderr: (text: string) => void; openBrowser?: (url: string) => Promise<void> }`
  - `runCli(argv: string[], io?: CliIO): Promise<number>` (testable exit-code entrypoint without `process.exit` side effects; `src/cli/index.ts` adds `#!/usr/bin/env node` and invokes `runCli`).

- [ ] **Step 1: Write the failing test in `tests/cli/cli.test.ts`**
  Assert:
  1. `['--demo', '--json']` (default `summary`) returns exit code `0` and valid JSON matching `OverviewMetrics` with non-zero sessions across all 4 agents.
  2. `['audit', '--demo', '--json']` returns ranked findings covering all 4 `ruleId`s.
  3. `['sessions', '--demo', '--agent', 'claude-code', '--sort', 'cost', '--limit', '2', '--json']` returns `<= 2` filtered, cost-sorted sessions.
  4. `['--demo', '--redact', '--json']` leaks zero raw project names (`api-gateway`, `checkout-web`, `ml-pipeline`) or prompt text.
  5. `['parsers', '--json']` lists all 4 registered parsers (`claude-code`, `codex`, `cursor`, `aider`).

- [ ] **Step 2: Run test to verify it fails**
  Run: `npx vitest run tests/cli/cli.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `src/cli/formatters.ts`, `src/cli/commands.ts`, and `src/cli/index.ts`**
  Parse commands (`summary`, `audit`, `sessions`, `ui`, `parsers`) and all global flags (`--demo`, `--agent`, `--project`, `--since`, `--until`, `--scan-dir`, `--pricing`, `--json`, `--redact`, `--no-cache`, `--port`, `--no-open`, `--help`, `--version`) using Node's `util.parseArgs`. Render clean ANSI-aware terminal tables when `--json` is not set.

- [ ] **Step 4: Run test and CLI build check**
  Run: `npx vitest run tests/cli/cli.test.ts && npm run build:cli`
  Expected: PASS and `dist/cli/index.js` builds cleanly.

- [ ] **Step 5: Commit**
  ```bash
  git add src/cli/ tests/cli/cli.test.ts
  git commit -m "feat(cli): implement summary, audit, sessions, ui, and parsers commands"
  ```

---

### Task 10: Embedded React + Vite Web Dashboard & Open-Source Docs

**Files:**
- Create: `vite.config.ts`, `web/index.html`, `web/src/main.tsx`, `web/src/index.css`, `web/src/api.ts`, `web/src/App.tsx`
- Create: `web/src/components/FilterBar.tsx`, `web/src/components/KpiCards.tsx`, `web/src/components/DailyChart.tsx`
- Create: `web/src/pages/OverviewPage.tsx`, `web/src/pages/FindingsPage.tsx`, `web/src/pages/SessionsPage.tsx`, `web/src/pages/SessionInspectorPage.tsx`
- Create: `README.md`, `CONTRIBUTING.md`
- Test: `tests/web/build-and-serve.test.ts`

**Interfaces:**
- Consumes: HTTP API from `src/server/app.ts` (`/api/overview`, `/api/sessions`, `/api/sessions/:id`, `/api/findings`, `/api/parsers`, `/api/rescan`) and shared types from `src/core/types.ts`.
- Produces: Prebuilt static bundle in `dist/web/` served by `local-auditor ui`.

- [ ] **Step 1: Write the failing test in `tests/web/build-and-serve.test.ts`**
  Assert:
  1. `dist/web/index.html` exists after `npm run build` and contains zero external `https://` `<script>`/`<link>` tags (strictly offline).
  2. Serving via `createAuditorServer` returns `200` with `text/html` on `GET /` and `application/javascript` on the referenced JS asset.

- [ ] **Step 2: Run test to verify it fails**
  Run: `npx vitest run tests/web/build-and-serve.test.ts`
  Expected: FAIL (`dist/web/index.html` missing).

- [ ] **Step 3: Build `web/` React + Vite + Tailwind v4 dashboard**
  Implement all 4 views from Spec Section 11:
  - **Persistent Header & `FilterBar`**: `DEMO MODE` banner when active, Date range (`7d`/`30d`/`All`), Agent multi-select, Project selector, **Privacy Mode** toggle (`?redact=1`), and **Rescan** button (`POST /api/rescan`).
  - **OverviewPage**: KPI cards (Total Cost, Total Tokens, Potential Waste Saved, Sessions Audited), exact vs estimated badge, Daily stacked SVG/chart trend, and breakdown tables by Project, Model, and Agent.
  - **FindingsPage**: Ranked `AuditFinding` cards with severity, rule badge, target file/command, wasted tokens/USD, recommendation, and one-click jump to **SessionInspectorPage** scrolled/highlighted at offending `turnIndices`.
  - **SessionsPage**: Searchable, sortable table of sessions (Agent, Project, Date, Models, Turns, Tokens, Cost, Accuracy, Findings count).
  - **SessionInspectorPage**: Turn-by-turn token waterfall (`input` / `cacheRead` / `cacheWrite` / `output`), tool-call timeline with error highlights, inline finding badges, and prompt preview.

- [ ] **Step 4: Write `README.md` and `CONTRIBUTING.md`**
  - `README.md`: Clear open-source overview, 1-command `npx local-auditor --demo` quickstart, CLI reference, dashboard overview, 100% offline privacy guarantee, and supported/upcoming agents table.
  - `CONTRIBUTING.md`: "Add a new agent parser in 15 minutes" guide referencing `src/parsers/types.ts`, `src/parsers/registry.ts`, `fixtures/<agent>/`, and `tests/parsers/contract.test.ts`.

- [ ] **Step 5: Run full build, full test suite, and smoke CLI check**
  Run: `npm run build && npm test && node dist/cli/index.js --demo`
  Expected: `dist/cli/` and `dist/web/` build cleanly, all Vitest suites pass, and `node dist/cli/index.js --demo` prints summary tables + findings without errors.

- [ ] **Step 6: Commit**
  ```bash
  git add vite.config.ts web/ README.md CONTRIBUTING.md tests/web/build-and-serve.test.ts
  git commit -m "feat(web): add embedded React dashboard, docs, and offline build verification"
  ```
