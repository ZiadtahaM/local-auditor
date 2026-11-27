# Local Auditor (`local-auditor`) — v1 Design Specification

> **Status:** Draft for user approval  
> **Project Size:** Full v1 open-source release  
> **License:** MIT

---

## 1. Overview, Intent & Why

Developers increasingly switch between multiple AI coding agents—Claude Code, OpenAI Codex CLI, Cursor, Aider, and others—across the same machine and repositories. Today, each tool stores session transcripts, tool calls, and token metadata in incompatible local formats (JSONL files, SQLite databases, or per-repo markdown logs). As a result, developers have no unified offline place to see:

- How many tokens and API-equivalent dollars each project, model, agent, or day actually consumed.
- Which prompts or agent sessions fell into expensive waste patterns—such as reading the same file 12 times, repeating failing tool calls, or blowing up context windows.

**`local-auditor`** solves this as a 100% offline, open-source CLI + local web dashboard that discovers local agent logs, normalizes them into a single schema, calculates API-equivalent cost, and runs deterministic waste & loop detection. It is explicitly architected around a minimal, contributor-friendly **Agent Parser Contract** so open-source contributors can add support for new coding agents in a focused pull request.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Zero-friction first 60 seconds:** Work immediately via `npx local-auditor --demo` (or `npx local-auditor ui --demo`) on any machine, even when no local agent logs exist yet, alongside instant scanning of real local logs.
- **v1 Agent Coverage:** First-class parsers for **Claude Code**, **OpenAI Codex CLI**, **Cursor**, and **Aider**.
- **Honest Metrics (`exact` vs `estimated`):** Preserve exact provider-reported token counts whenever available; explicitly mark character-based estimates when an agent (e.g., Cursor with zeroed `tokenCount` or Aider without token metadata) omits raw token numbers.
- **Offline Cost Breakdown:** Bundled model pricing catalog (`input`, `output`, `cacheRead`, `cacheWrite` per 1M tokens) plus user override support, aggregated by project, model, agent, and date.
- **Waste & Loop Audit Engine:** Deterministic detection of repeated file reads, retry/thrashing loops, context/cache bloat, and high-cost low-output turns—with evidence linked to exact session turns.
- **Dual Interface:** Scriptable terminal CLI (`summary`, `audit`, `sessions`, `ui`, `parsers`, `--json`) and an interactive local-only Web Dashboard (`127.0.0.1`) with a one-click **Privacy Mode** for safe screenshotting/sharing.
- **Open-Source Contributor Experience:** Small, strict `AgentParser` interface, golden fixture test harness, `CONTRIBUTING.md` ("Add a parser in 15 minutes"), MIT license, and clean `README.md`.

### Non-Goals (v1)
- Cloud sync, user accounts, telemetry, or any outbound HTTP/analytics requests.
- Live HTTP proxy/MITM interception of agent API traffic (v1 audits persisted local logs only).
- Scraping vendor billing portals or estimating subscription quota limits (e.g., Cursor Pro fast-request pools).
- Automated prompt rewriting or modifying agent configuration files.

### Anti-Goals
- **No network leaks:** The CLI and local server must never phone home or load external fonts/CDN scripts at runtime.
- **No native C++ build steps:** Avoid `better-sqlite3` or any `node-gyp` dependency that fails on clean Windows/macOS/Linux `npx` runs.
- **No silent metric conflation:** Never present heuristic token estimates as exact provider counts.
- **No destructive or blocking file access:** Never write to, lock, or fail permanently on locked/corrupted agent log files.

---

## 3. Technical Constraints

1. **Runtime:** Node.js `>=22.5.0` (tested on Node 24 LTS), TypeScript ESM (`"type": "module"`).
2. **SQLite Access without Native Addons:** Cursor stores session data in `state.vscdb` (SQLite). Use Node's built-in `node:sqlite` (`DatabaseSync`) opened read-only.
   - *Locked DB fallback (Our Call):* If Cursor is actively running and holds a lock causing `SQLITE_BUSY` / open error, copy `state.vscdb` (and `-wal` / `-shm` if present) into a temporary directory, open read-only, parse, and delete the temp copy in `finally`.
   - *Older Node fallback (Our Call):* Dynamically check `node:sqlite` availability; if unavailable (e.g., Node `<22.5`), emit a parser warning explaining the Node requirement and gracefully skip Cursor instead of crashing the whole CLI.
3. **Cross-Platform Path Discovery:** Support Windows (`%USERPROFILE%`, `%APPDATA%`, `%LOCALAPPDATA%`), macOS (`~/Library/Application Support`, `~`), and Linux (`~/.config`, `~/.local/share`, `~`).
4. **Local Cache:** Store incremental parsed session cache strictly in the OS cache directory (`%LOCALAPPDATA%\local-auditor\cache` on Windows, `~/Library/Caches/local-auditor` on macOS, `$XDG_CACHE_HOME/local-auditor` or `~/.cache/local-auditor` on Linux), keyed by `(parserId, filePath, mtimeMs, size, parserVersion)`. `--no-cache` bypasses reading/writing the cache.
5. **Local Server Security:** Bind HTTP server strictly to `127.0.0.1` (default port `4747`, auto-incrementing or failing clearly if `--port` is taken) and validate `Host` header (`127.0.0.1` / `localhost`) to prevent DNS-rebinding attacks.
6. **Resilience:** Malformed JSON lines, missing optional fields, or unreadable files produce non-fatal `ParseWarning` entries and never abort scanning other sessions.

---

## 4. Approaches Considered

| Approach | Summary | Trade-offs | Decision |
|---|---|---|---|
| **1. Single-Ecosystem TypeScript / Node.js (`npx` CLI + Bundled React Dashboard)** | One npm package (`local-auditor`) containing CLI, core engine, parsers, `node:http` server, and prebuilt React/Vite assets (`dist/web/`). Uses `node:sqlite` for Cursor DBs. | Requires Node `>=22.5`; slightly slower raw throughput than Rust on multi-hundred-MB logs (mitigated via streaming + incremental file cache). | **Chosen.** Enables zero-install `npx local-auditor --demo`, shares TypeScript types end-to-end, avoids native addons, and maximizes open-source contributor reach for new parser PRs. |
| **2. Python CLI (`uvx`) + Separate JS Frontend** | Python 3.12+ backend (`sqlite3` stdlib) + separate Node/Vite frontend build packaged as static assets. | Dual-language toolchain complicates local dev, CI, and frontend/backend type sharing; `uvx` adoption is narrower than `npx`. | Rejected. |
| **3. Rust Single Binary + Embedded JS Frontend** | Rust core/CLI embedding built web assets. | Fastest raw parsing, but Rust + dual-language build raises contribution barrier for community parser PRs and complicates cross-platform release packaging. | Rejected. |

---

## 5. Architecture & Repository Layout *(Our Call)*

Single npm package (`local-auditor`) published with prebuilt `dist/cli/` and `dist/web/`:

```text
local-auditor/
├── package.json              # "bin": { "local-auditor": "./dist/cli/index.js" }
├── tsconfig.json
├── vite.config.ts            # Builds web/ -> dist/web/
├── LICENSE                   # MIT
├── README.md
├── CONTRIBUTING.md           # "Add a new agent parser in 15 minutes"
├── src/
│   ├── core/
│   │   ├── types.ts          # Normalized schema (Session, Turn, ToolCall, AuditFinding)
│   │   ├── pricing.ts        # Offline pricing lookup, model normalization, overrides
│   │   ├── pricing.json      # Bundled USD/1M token rates
│   │   ├── cache.ts          # Incremental file-stat cache
│   │   ├── aggregator.ts     # Filter + group by project/model/agent/date
│   │   ├── redact.ts         # Deterministic Privacy Mode / --redact masking
│   │   └── demo.ts           # Deterministic 14-day synthetic dataset generator
│   ├── parsers/
│   │   ├── types.ts          # AgentParser contract & ParserContext
│   │   ├── registry.ts       # Built-in parser registration & discovery orchestrator
│   │   ├── claude-code.ts
│   │   ├── codex.ts
│   │   ├── cursor.ts
│   │   └── aider.ts
│   ├── auditor/
│   │   ├── engine.ts         # Runs all rules & computes waste totals
│   │   └── rules/
│   │       ├── repeated-file-read.ts
│   │       ├── retry-loop.ts
│   │       ├── context-bloat.ts
│   │       └── expensive-turn.ts
│   ├── cli/
│   │   ├── index.ts          # Entry point & command dispatch
│   │   ├── commands.ts       # summary, audit, sessions, ui, parsers
│   │   └── formatters.ts     # Rich terminal tables & --json output
│   └── server/
│       └── app.ts            # 127.0.0.1 HTTP server: /api/* + static dist/web/
├── web/                      # React + Vite + Tailwind CSS dashboard
│   ├── index.html
│   └── src/
│       ├── App.tsx
│       ├── components/
│       └── pages/            # Overview, Waste & Loops, Sessions, Session Inspector
├── fixtures/                 # Anonymized golden sample logs for every parser
│   ├── claude-code/
│   ├── codex/
│   ├── cursor/
│   └── aider/
└── tests/
    ├── parsers/
    ├── auditor/
    └── core/
```

---

## 6. Unified Normalized Data Model *(Our Call)*

All parsers emit the same normalized structures defined in `src/core/types.ts`:

```ts
export type AgentId = 'claude-code' | 'codex' | 'cursor' | 'aider' | (string & {});

export type Accuracy = 'exact' | 'estimated';

export type NormalizedAction = 'read' | 'edit' | 'write' | 'search' | 'shell' | 'other';

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;        // input + output + cacheRead + cacheWrite
  accuracy: Accuracy;
}

export interface ToolCall {
  id: string;
  name: string;         // Raw tool name from agent log (e.g. "Read", "read_file_v2")
  normalizedAction: NormalizedAction;
  target?: string;      // Normalized file path, glob pattern, or command summary
  status: 'ok' | 'error' | 'unknown';
  inputChars?: number;
  outputChars?: number;
  errorSnippet?: string;
}

export type CostSource = 'pricing-table' | 'reported' | 'estimated-model' | 'unpriced';

export interface Turn {
  id: string;
  index: number;        // 0-based order within session (1 Turn = 1 assistant LLM inference step)
  promptGroupId?: string; // Shared ID grouping all inference steps triggered by one human prompt
  timestamp: string;    // ISO-8601 UTC
  model: string;        // Normalized model name (or "unknown")
  promptPreview?: string; // Truncated user prompt on the step that started the promptGroup (max 200 chars; masked under --redact)
  tokens: TokenUsage;
  reportedCostUsd?: number; // Optional cost logged directly by the agent (used only when pricing table cannot price the model)
  costUsd: number;
  costSource: CostSource;
  isUnpricedModel?: boolean;
  toolCalls: ToolCall[];
  durationMs?: number;
}

export interface Session {
  id: string;           // Deterministic hash of (agent + sourceSessionId/sourcePath)
  externalId: string;   // Original agent session/composer ID
  parentExternalId?: string; // Set when session is an isolated subagent/sidechain transcript
  isSubagent?: boolean;
  agent: AgentId;
  projectPath: string;  // Canonical path or "unknown"
  projectName: string;  // Basename of projectPath (or stable alias when redacted)
  startedAt: string;    // ISO-8601 UTC
  endedAt: string;      // ISO-8601 UTC
  models: string[];     // Distinct models used in session
  turns: Turn[];
  totals: TokenUsage;   // Sum of turn tokens; 'exact' only if all turns are 'exact', else 'estimated'
  costUsd: number;
  accuracy: Accuracy;   // Reflects token count accuracy ('exact' | 'estimated')
  costSource: CostSource; // 'estimated-model' or 'unpriced' if any turn used baseline/unpriced rates
  sourceFiles: string[];
  warnings: ParseWarning[];
}

export interface ParseWarning {
  parserId: AgentId;
  code: 'malformed-line' | 'missing-sqlite' | 'db-locked-fallback' | 'unpriced-model' | 'estimated-tokens' | 'io-error';
  message: string;
  sourceFile?: string;
  line?: number;
}

export type AuditRuleId =
  | 'repeated-file-read'
  | 'retry-loop'
  | 'context-bloat'
  | 'expensive-turn';

export type Severity = 'info' | 'warn' | 'critical';

export interface AuditFinding {
  id: string;
  ruleId: AuditRuleId;
  severity: Severity;
  sessionId: string;
  agent: AgentId;
  projectName: string;
  title: string;
  summary: string;
  turnIndices: number[];
  target?: string;
  occurrences: number;
  estimatedWastedTokens: number;
  estimatedWastedUsd: number;
  accuracy: Accuracy;
  recommendation: string;
}
```

### Redaction & Privacy Mode *(Our Call)*
When `--redact` (CLI) or Privacy Mode (Dashboard) is active:
- `projectPath` becomes `[project-1]`, `[project-2]` (stable deterministic hash per run); `projectName` becomes `project-<shortHash>`.
- `ToolCall.target` replaces directory prefixes with `<repo>/.../<basename>` or hashed token for commands.
- `Turn.promptPreview` is replaced with `[redacted]`.
- `sourceFiles` paths replace home directory with `~` and strip username segments.

---

## 7. Parser Plugin Contract & v1 Parsers

### `AgentParser` Contract (`src/parsers/types.ts`)
Adding a new agent requires implementing one file adhering to:

```ts
export interface DiscoverOptions {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  scanDirs: string[];   // Extra directories passed via --scan-dir (plus cwd)
}

export interface DiscoveredSource {
  path: string;
  kind: 'file' | 'sqlite';
  mtimeMs: number;
  size: number;
}

export interface ParseContext {
  estimateTokensFromChars: (chars: number) => number; // Default: Math.ceil(chars / 4)
  normalizePath: (rawPath: string) => string;
}

export interface ParseResult {
  sessions: Session[];
  warnings: ParseWarning[];
}

export interface AgentParser {
  readonly id: AgentId;
  readonly displayName: string;
  readonly description: string;
  defaultLocations(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, homeDir: string): string[];
  discover(opts: DiscoverOptions): Promise<DiscoveredSource[]>;
  parse(source: DiscoveredSource, ctx: ParseContext): Promise<ParseResult>;
}
```

### Turn Granularity & Subagent Semantics *(Our Call)*
- **1 `Turn` = 1 assistant LLM inference step:** A single human prompt that triggers 6 sequential tool-use round-trips produces 6 `Turn` records sharing the same `promptGroupId`. Only the first step of the group carries `promptPreview` (for display in the Session Inspector), while every step carries its own API `tokens`, `costUsd`, and `toolCalls`. This ensures sliding-window rules (`retry-loop` 5-turn window, `context-bloat` consecutive-turn streaks, and `expensive-turn` zero-edit checks) operate accurately on real inference steps.
- **Claude Code subagent / sidechain transcripts:** Files under `<sessionId>/subagents/*.jsonl` (or records marked `isSidechain: true` in their own JSONL) are emitted as standalone `Session` records with `isSubagent: true` and `parentExternalId` pointing to the parent session ID. Keeping subagent transcripts as separate sessions preserves each subagent's independent context window for `context-bloat` and `repeated-file-read` checks without interleaving parallel tool streams, while counting 100% of subagent spend under the parent project.

### v1 Parser Specifications

1. **Claude Code (`src/parsers/claude-code.ts`)**
   - **Discovery:** `~/.claude/projects/**/*.jsonl` (plus `CLAUDE_CONFIG_DIR` if set). Matches both top-level `<sessionId>.jsonl` files and nested `<sessionId>/subagents/agent-*.jsonl` files (marked `isSubagent: true`). Decodes Claude's encoded project directory name when `cwd` is missing, preferring `cwd` field inside JSONL records when present.
   - **Parsing:** Streaming line-by-line JSONL reader (`readline`). Distinguishes true human prompts (`type: "user"` without `tool_result` content blocks) from tool-result user events (`type: "user"` containing `tool_result` blocks). Each distinct `assistant` `message.id` / `requestId` becomes one `Turn` (deduplicating streamed chunks by keeping the final usage snapshot per `message.id`), while `promptGroupId` links steps back to the initiating human prompt.
   - **Tokens (`exact`):** Reads `message.usage`: `input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`.
   - **Tool Calls:** Extracts `tool_use` content blocks (`Read`, `Edit`, `Write`, `MultiEdit`, `Grep`, `Glob`, `Bash`, etc.) and correlates `tool_result` blocks (`is_error: true`) via `tool_use_id`.

2. **OpenAI Codex CLI (`src/parsers/codex.ts`)**
   - **Discovery:** `~/.codex/sessions/**/*.jsonl` (`rollout-*.jsonl`, plus `CODEX_HOME` if set).
   - **Parsing:** Streaming JSONL reader emitting 1 `Turn` per `token_count` / inference step (grouped by human `message` `promptGroupId`):
     - `session_meta`: Extracts `id`, `cwd` (`projectPath`), `timestamp`, `cli_version`.
     - `turn_context`: Extracts active `model` and `cwd`.
     - `event_msg` (`payload.type === 'token_count'`): Extracts `info.last_token_usage` (`input_tokens`, `cached_input_tokens`, `output_tokens`, `reasoning_output_tokens`). Deduplicates cumulative `total_token_usage` snapshots so tokens are never double-counted; uses delta of `total_token_usage` if `last_token_usage` is absent.
     - `response_item`: Extracts `message` (user prompt preview) and `function_call` / `custom_tool_call` + `function_call_output` (`status` error detection and target file/command extraction).
   - **Accuracy:** `exact`.

3. **Cursor (`src/parsers/cursor.ts`)**
   - **Discovery:**
     - Windows: `%APPDATA%\Cursor\User\globalStorage\state.vscdb`
     - macOS: `~/Library/Application Support/Cursor/User/globalStorage/state.vscdb`
     - Linux: `~/.config/Cursor/User/globalStorage/state.vscdb`
   - **Parsing:** Uses `node:sqlite` (`DatabaseSync`, read-only, with temp-copy fallback if locked). Reads `cursorDiskKV` table:
     - `composerData:<composerId>` provides session metadata (`createdAt`, `modelConfig.modelName`, `trackedGitRepos`, `fullConversationHeadersOnly`, `text`).
     - `bubbleId:<composerId>:<bubbleId>` provides individual turns (`type`: 1 = user prompt starting a `promptGroupId`, 2 = assistant inference step, `createdAt`, `modelInfo.modelName`, `tokenCount`, `toolFormerData`, `codeBlocks`, `relevantFiles`, `text`).
   - **Project Path Resolution:** Uses `trackedGitRepos` if present, otherwise infers common root from `relevantFiles` / `toolFormerData` paths, or joins workspace folder metadata from `workspaceStorage/*/workspace.json` when available; falls back to `"cursor-workspace"`.
   - **Tokens & Accuracy *(Our Call)*:**
     - Driven at bubble granularity: if `bubble.tokenCount` has non-zero `inputTokens` or `outputTokens`, that turn gets `accuracy: 'exact'`.
     - If `bubble.tokenCount` is `{ inputTokens: 0, outputTokens: 0 }` (observed on local Cursor v2+ builds using `composer-2.5` / `default`), deterministically estimate per-turn tokens via `Math.ceil(chars / 4)` across prompt text, context/relevant file references, `codeBlocks`, `toolFormerData.rawArgs`, and `toolFormerData.result`, set `accuracy: 'estimated'`, and emit an `estimated-tokens` session warning. (Session-level `composerData.usageData` is not allocated across zeroed bubbles, keeping token accuracy transparent.)
   - **Tool Calls:** Maps `toolFormerData` (`read_file_v2` → `read`, `edit_file_v2` / `write_file` → `edit`/`write`, `ripgrep_raw_search` / `glob_file_search` → `search`, `run_terminal_command_v2` → `shell`) and checks `toolFormerData.status` / `result` for errors.

4. **Aider (`src/parsers/aider.ts`)**
   - **Discovery & Precedence *(Our Call)*:** Scans `scanDirs` (passed via `--scan-dir`, plus current working directory by default; recursive up to depth 3 excluding `node_modules`, `.git`, `dist`, `target`, `.venv`). Discovers **at most one primary source per directory** to prevent double-counting: prefers `.aider.chat.history.md`, falling back to `.aider.analytics.jsonl` only if `.aider.chat.history.md` does not exist in that directory (`.aider.llm.history` is ignored for session counting because it duplicates raw prompt text from `.aider.chat.history.md`).
   - **Parsing:**
     - Splits `.aider.chat.history.md` by `# aider chat started at YYYY-MM-DD HH:MM:SS` headers into sessions rooted at the directory containing the file.
     - Parses each `#### ...` user prompt + subsequent assistant response block as a `Turn`, extracting inline token/cost lines (`Tokens: Xk sent, Yk received. Cost: $Z message, $W session.`) when present (`accuracy: 'exact'`, setting `reportedCostUsd: Z` when available) and falling back to `Math.ceil(chars / 4)` (`accuracy: 'estimated'`) when absent.
     - When falling back to `.aider.analytics.jsonl` (only if no `.aider.chat.history.md` exists in that directory), reads JSONL event records carrying model, prompt/completion tokens, and cost into sessions.
     - Detects file-read/add signals (`/add`, `/read-only`, `Added ... to the chat`) and `SEARCH/REPLACE` edit blocks to populate `ToolCall` records (`read` / `edit`).

---

## 8. Offline Pricing Engine (`src/core/pricing.ts` & `pricing.json`) *(Our Call)*

- **Bundled Catalog (`src/core/pricing.json`):** Stores USD rates per 1,000,000 tokens (`input`, `output`, `cacheRead`, `cacheWrite`) for current Anthropic (`claude-sonnet-4-5`, `claude-opus-4-1`, `claude-haiku-4-5`, `claude-3-7-sonnet`, `claude-3-5-sonnet`), OpenAI (`gpt-5`, `gpt-5-codex`, `o3`, `o4-mini`, `gpt-4.1`, `gpt-4o`), Google (`gemini-2.5-pro`, `gemini-2.5-flash`), DeepSeek (`deepseek-chat`, `deepseek-reasoner`), and Cursor baseline models (`composer-2.5`, `default` marked as `estimatedModel: true` in the catalog so `costSource` is `'estimated-model'`, independent of `TokenUsage.accuracy`).
- **Model Name Normalization:** Strips provider prefixes (`anthropic/`, `openai/`, `openrouter/`) and trailing date stamps (`-20250514`, `-2025-04-14`) before matching exact keys, then prefix-matches longest known family.
- **Cost Resolution Precedence & Formula:**
  1. If the model matches a standard catalog entry (or user override): `costSource = 'pricing-table'` and compute:
     ```text
     costUsd = (input * rates.input + output * rates.output + cacheRead * rates.cacheRead + cacheWrite * rates.cacheWrite) / 1_000_000
     ```
  2. If the model matches a baseline/alias entry marked `estimatedModel: true` (e.g., Cursor `default`, `composer-2.5`): compute using the baseline rates and set `costSource = 'estimated-model'` (does **not** mutate `TokenUsage.accuracy`).
  3. If the model is `'unknown'` or unpriced **and** `turn.reportedCostUsd` is present (e.g., Aider chat history logging `$Z` without model name): use `turn.reportedCostUsd` and set `costSource = 'reported'`, `isUnpricedModel = false`.
  4. Otherwise (unpriced model with no reported cost): `costUsd = 0`, `costSource = 'unpriced'`, `isUnpricedModel = true`, and record an `unpriced-model` warning.
  *(Note: For OpenAI/Codex logs where `cached_input_tokens` is a subset of `input_tokens`, the Codex parser subtracts `cached_input_tokens` from `input` so uncached + cached are never double-billed.)*
- **User Overrides:** Loads `~/.config/local-auditor/pricing.json` (or `%APPDATA%\local-auditor\pricing.json`) if present, or explicit `--pricing <file>`, deep-merging overrides over the bundled table.

---

## 9. Waste & Loop Audit Engine (`src/auditor/`)

Every session is evaluated against 4 deterministic rules. Each finding estimates wasted tokens and wasted USD directly from the offending turns so results can be ranked by real cost impact.

1. **`repeated-file-read`**
   - **Trigger:** Same normalized file `target` is accessed with `normalizedAction === 'read'` `>= 3` times within a single session without an intervening `'edit'` or `'write'` on that same file.
   - **Severity:** `warn` for 3–4 redundant reads; `critical` for `>= 5` reads OR `>= 25,000` estimated wasted tokens.
   - **Waste Estimate:** Sum of input + cacheRead tokens attributed to redundant read turns (proportional split if a turn has multiple tool calls) minus the first read.

2. **`retry-loop`**
   - **Trigger:** Either `>= 3` consecutive tool calls with `status === 'error'`, OR the same `(normalizedAction, target)` pair executed `>= 3` times within a 5-turn sliding window without success/progress.
   - **Severity:** `warn` for 3–4 repeats; `critical` for `>= 5` repeats.
   - **Waste Estimate:** Tokens and USD of all repeated turns after the first attempt in the loop window.

3. **`context-bloat`**
   - **Trigger:** A turn has `(input + cacheRead) >= 100,000` tokens AND either:
     - `(input + cacheRead) >= 3 * sessionMedianContext` (for sessions with `>= 4` turns), OR
     - `>= 5` consecutive turns have `cacheRead / (input + cacheRead) > 0.85` while `output < 500` tokens (stalled high-context loop).
   - **Severity:** `warn` (or `critical` if `(input + cacheRead) >= 200,000` or streak `>= 8` turns).
   - **Waste Estimate:** Excess context tokens above `2 * sessionMedianContext` (or 50% of stalled-streak context cost).

4. **`expensive-turn`**
   - **Trigger:** A single turn has `costUsd >= 0.50` (or `tokens.total >= 50,000`) AND zero `'edit' | 'write'` tool calls AND `tokens.output < 300`.
   - **Severity:** `warn` (`$0.50–$1.49`), `critical` (`>= $1.50`).
   - **Waste Estimate:** 75% of that turn's total tokens and USD (representing high-spend, zero-code-change churn).

Findings are deduplicated per `(sessionId, ruleId, target)` and sorted descending by `estimatedWastedUsd`, then `estimatedWastedTokens`.

---

## 10. CLI Specification (`src/cli/`)

Binary name: `local-auditor`

### Commands
- `local-auditor` (alias for `local-auditor summary`): Prints overall totals (sessions, turns, exact vs estimated split, total tokens, total USD, potential waste USD), breakdown tables by **Agent**, **Project**, **Model**, and **Daily Trend**, plus top 3 audit findings.
- `local-auditor audit`: Prints ranked `AuditFinding` list with severity badge, agent, project, wasted tokens/USD, turn indices, evidence summary, and actionable fix recommendation.
- `local-auditor sessions`: Lists sessions sorted by cost or date (`--sort cost|date|tokens|findings`, `--limit <n>`).
- `local-auditor ui [--port 4747] [--no-open]`: Starts the offline local HTTP server on `127.0.0.1` and opens the default browser (unless `--no-open` is passed).
- `local-auditor parsers`: Lists all registered parsers, their default OS paths, discovered source counts, and any runtime/access warnings.

### Global Flags
- `--demo`: Use built-in deterministic synthetic dataset instead of scanning local files.
- `--agent <csv>`: Filter by agent IDs (e.g., `claude-code,cursor`).
- `--project <substr>`: Case-insensitive substring filter on project name/path.
- `--since <7d|30d|YYYY-MM-DD>`: Lower bound on session start date.
- `--until <YYYY-MM-DD>`: Upper bound on session start date.
- `--scan-dir <path>`: Repeatable extra root directory to scan (primarily for Aider repo-local logs).
- `--pricing <file>`: Path to custom pricing JSON override.
- `--json`: Machine-readable JSON output (valid JSON on stdout, warnings on stderr or in JSON `warnings` field).
- `--redact`: Apply Privacy Mode masking to all CLI / JSON / UI outputs.
- `--no-cache`: Ignore and skip updating the local incremental parse cache.

---

## 11. Local Web Dashboard & HTTP API (`src/server/` & `web/`)

### Local HTTP API (`127.0.0.1` only)
All `GET` endpoints accept query parameters: `agent`, `project`, `since`, `until`, `redact` (`1`/`true`).

- `GET /api/overview` → `{ totals, accuracyBreakdown, byAgent, byProject, byModel, dailyTrend, topFindings, warnings, isDemo }`
- `GET /api/sessions` → `{ sessions: SessionSummary[], totalCount }` (supports `sort`, `order`, `limit`, `offset`)
- `GET /api/sessions/:id` → `{ session: Session, findings: AuditFinding[] }` (404 if not found)
- `GET /api/findings` → `{ findings: AuditFinding[], totalWastedUsd, totalWastedTokens }` (supports `ruleId`, `severity`)
- `GET /api/parsers` → `{ parsers: ParserStatus[] }`
- `POST /api/rescan` → Clears in-memory snapshot, re-runs discovery/parsing (honoring cache unless `?nocache=1`), returns updated counts.

### Dashboard Views (`web/`)
1. **Overview:** Top KPI cards (Total Cost, Total Tokens, Potential Waste Saved, Sessions Audited), exact/estimated accuracy pill, daily stacked cost/token chart, and sortable breakdown tables/bars by Project, Model, and Agent.
2. **Waste & Loops:** Filterable feed of `AuditFinding` cards ranked by wasted USD, showing rule badge, affected file/command, turn numbers, and one-click jump into **Session Inspector** at the offending turn.
3. **Sessions:** Searchable, filterable table of all sessions (Agent, Project, Date, Models, Turns, Tokens, Cost, Accuracy badge, Findings count).
4. **Session Inspector:** Turn-by-turn token waterfall (input / cacheRead / cacheWrite / output), expandable tool-call timeline with error highlights, inline loop/waste markers on flagged turns, and prompt preview.

### Global Dashboard Controls
- Persistent filter bar: Date range (`7d` / `30d` / `All`), Agent multi-select, Project selector.
- **Privacy Mode toggle** in the top header (switches `?redact=1` across all API requests and masks paths/prompts immediately for clean GitHub/social screenshots).
- **Rescan** button + clear **DEMO MODE** banner when launched with `--demo`.

---

## 12. Built-in Demo Mode (`--demo`)

`src/core/demo.ts` generates a deterministic dataset (no randomness, reproducible across runs and screenshots) featuring:
- **14 days** of activity across **3 realistic projects** (`api-gateway`, `checkout-web`, `ml-pipeline`) and **all 4 agents** (`claude-code`, `codex`, `cursor`, `aider`).
- Both `exact` sessions (Claude Code, Codex) and `estimated` sessions (Cursor with zeroed token counts, Aider history).
- Embedded showcase incidents triggering **all 4 audit rules**:
  - A Claude Code session reading `src/middleware/auth.ts` 7 times without editing (`repeated-file-read`, `critical`).
  - A Codex CLI session stuck in a failing `npm test` retry loop 5 times (`retry-loop`, `critical`).
  - A Cursor session exhibiting `context-bloat` across large attached file contexts.
  - An Aider/Claude session with a `$0.85` zero-edit `expensive-turn`.

---

## 13. Open-Source Contributor Experience

- **`CONTRIBUTING.md`:** Step-by-step guide ("Add a new agent parser in 15 minutes") showing how to copy a minimal template, implement `AgentParser`, register it in `src/parsers/registry.ts`, add an anonymized golden fixture under `fixtures/<agent>/`, and run `npm test`.
- **Golden Fixture Harness (`tests/parsers/`):** Contract test suite verifying every registered parser against its fixture(s): non-empty sessions, valid ISO timestamps, `TokenUsage.total` consistency, deterministic IDs, non-throwing behavior on malformed input, and accurate `exact`/`estimated` tagging.
- **Clean `README.md`:** Badges, 1-command `npx local-auditor --demo` quickstart, CLI command cheatsheet, dashboard preview section, privacy guarantee ("100% offline, 0 network requests"), and contributor roadmap for upcoming agents (Gemini CLI, OpenCode, Windsurf, Copilot).

---

## 14. Left to Builder *(Explicit Implementation Freedom)*

The following choices are intentionally left to the implementation plan / builder:
- Specific Tailwind color palette, typography, and UI component primitives.
- Charting library (e.g., Recharts vs lightweight custom SVG charts).
- CLI argument parsing library (`commander` vs Node's `util.parseArgs`) and terminal table/color helpers.
- Test runner (`vitest` recommended for TypeScript ESM + React/core tests).
- Exact internal `node:http` router and static asset MIME-type handler.
