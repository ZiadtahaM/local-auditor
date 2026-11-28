import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import type {
  NormalizedAction,
  ParseWarning,
  Session,
  TokenUsage,
  ToolCall,
  Turn,
} from '../core/types.js';
import type {
  AgentParser,
  DiscoveredSource,
  DiscoverOptions,
  ParseContext,
  ParseResult,
} from './types.js';

const MAX_PROMPT_PREVIEW_CHARS = 200;
const MAX_COMMAND_TARGET_CHARS = 200;
const MAX_ERROR_SNIPPET_CHARS = 200;

interface RawTokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
}

interface ToolResultInfo {
  status: 'ok' | 'error';
  outputChars: number;
  errorSnippet?: string;
}

interface PendingTurn {
  id: string;
  promptGroupId: string;
  promptPreview?: string;
  timestamp: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  toolCalls: ToolCall[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonNegInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.floor(value);
}

function truncateText(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) {
    return collapsed;
  }
  return `${collapsed.slice(0, maxChars - 3)}...`;
}

function toIsoTimestamp(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) {
    return undefined;
  }
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) {
    return undefined;
  }
  return new Date(ms).toISOString();
}

function deriveProjectName(projectPath: string): string {
  if (!projectPath || projectPath === 'unknown') {
    return 'unknown';
  }
  const base = path.posix.basename(projectPath);
  return base || projectPath;
}

function extractCodexMessageText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }

  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block);
    } else if (
      isRecord(block) &&
      (block.type === 'input_text' || block.type === 'text' || block.type === 'output_text') &&
      typeof block.text === 'string'
    ) {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function isCodexMetaContextMessage(text: string): boolean {
  const trimmed = text.trim();
  return (
    (/^<environment_context>[\s\S]*<\/environment_context>$/i.test(trimmed)) ||
    (/^<user_instructions>[\s\S]*<\/user_instructions>$/i.test(trimmed))
  );
}

function parseRawUsage(usage: Record<string, unknown>): RawTokenUsage {
  return {
    inputTokens: nonNegInt(usage.input_tokens),
    cachedInputTokens: nonNegInt(usage.cached_input_tokens),
    outputTokens: nonNegInt(usage.output_tokens),
    reasoningOutputTokens: nonNegInt(usage.reasoning_output_tokens),
    totalTokens: nonNegInt(usage.total_tokens),
  };
}

function isSameUsage(a: RawTokenUsage, b: RawTokenUsage): boolean {
  return (
    a.inputTokens === b.inputTokens &&
    a.cachedInputTokens === b.cachedInputTokens &&
    a.outputTokens === b.outputTokens &&
    a.reasoningOutputTokens === b.reasoningOutputTokens &&
    a.totalTokens === b.totalTokens
  );
}

function normalizeCodexToolAction(toolName: string): NormalizedAction {
  switch (toolName.toLowerCase()) {
    case 'read_file':
    case 'read':
    case 'view_file':
    case 'open_file':
      return 'read';
    case 'apply_patch':
    case 'edit_file':
    case 'edit':
    case 'replace_in_file':
    case 'patch_file':
    case 'multi_edit':
      return 'edit';
    case 'write_file':
    case 'write':
    case 'create_file':
      return 'write';
    case 'grep_files':
    case 'grep':
    case 'search_files':
    case 'find_files':
    case 'glob':
    case 'list_dir':
    case 'ls':
    case 'ripgrep':
    case 'web_search':
      return 'search';
    case 'shell':
    case 'shell_command':
    case 'exec_command':
    case 'local_shell_call':
    case 'container.exec':
    case 'bash':
      return 'shell';
    default:
      return 'other';
  }
}

function formatShellCommand(rawCommand: unknown): string | undefined {
  if (typeof rawCommand === 'string' && rawCommand.trim()) {
    return truncateText(rawCommand, MAX_COMMAND_TARGET_CHARS);
  }
  if (!Array.isArray(rawCommand)) {
    return undefined;
  }

  const parts = rawCommand.filter((item): item is string => typeof item === 'string');
  if (parts.length === 0) {
    return undefined;
  }

  // Unwrap standard Codex shell invocation wrappers like ["bash", "-lc", "npm test"]
  if (
    parts.length >= 3 &&
    /^(?:\/bin\/)?(?:ba)?sh$/i.test(parts[0]!) &&
    /^-(?:lc|c)$/i.test(parts[1]!)
  ) {
    return truncateText(parts.slice(2).join(' '), MAX_COMMAND_TARGET_CHARS);
  }

  return truncateText(parts.join(' '), MAX_COMMAND_TARGET_CHARS);
}

function extractPatchTarget(
  patchText: string,
  normalizePath: (rawPath: string) => string,
): string | undefined {
  const match = patchText.match(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/m);
  if (match && match[1]?.trim()) {
    return normalizePath(match[1].trim());
  }
  return undefined;
}

function extractCodexToolTarget(
  toolName: string,
  argsObj: Record<string, unknown> | undefined,
  rawInputText: string | undefined,
  normalizePath: (rawPath: string) => string,
): string | undefined {
  const action = normalizeCodexToolAction(toolName);
  const rawFile =
    argsObj &&
    ((typeof argsObj.file_path === 'string' && argsObj.file_path) ||
      (typeof argsObj.path === 'string' && argsObj.path) ||
      (typeof argsObj.file === 'string' && argsObj.file) ||
      undefined);

  if (action === 'shell') {
    if (argsObj) {
      return (
        formatShellCommand(argsObj.command) ??
        formatShellCommand(argsObj.cmd) ??
        undefined
      );
    }
    return rawInputText?.trim()
      ? truncateText(rawInputText, MAX_COMMAND_TARGET_CHARS)
      : undefined;
  }

  if (action === 'edit') {
    if (rawFile) {
      return normalizePath(rawFile);
    }
    const patchSource =
      (argsObj && typeof argsObj.patch === 'string' && argsObj.patch) ||
      (argsObj && typeof argsObj.input === 'string' && argsObj.input) ||
      rawInputText;
    if (patchSource) {
      const fromPatch = extractPatchTarget(patchSource, normalizePath);
      if (fromPatch) {
        return fromPatch;
      }
    }
    return undefined;
  }

  if (action === 'read' || action === 'write') {
    return rawFile ? normalizePath(rawFile) : undefined;
  }

  if (action === 'search') {
    if (argsObj) {
      const pattern =
        (typeof argsObj.pattern === 'string' && argsObj.pattern.trim()) ||
        (typeof argsObj.query === 'string' && argsObj.query.trim()) ||
        (typeof argsObj.regex === 'string' && argsObj.regex.trim()) ||
        undefined;
      if (pattern) {
        return pattern;
      }
      const dir =
        rawFile ||
        (typeof argsObj.dir_path === 'string' && argsObj.dir_path) ||
        (typeof argsObj.directory === 'string' && argsObj.directory) ||
        undefined;
      if (dir) {
        return normalizePath(dir);
      }
    }
    return undefined;
  }

  if (rawFile) {
    return normalizePath(rawFile);
  }
  return undefined;
}

function tryParseJson(raw: unknown): unknown {
  if (typeof raw !== 'string') {
    return raw;
  }
  const trimmed = raw.trim();
  if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function parseCodexToolOutput(
  rawOutput: unknown,
  payload: Record<string, unknown>,
): ToolResultInfo {
  const outputText =
    typeof rawOutput === 'string'
      ? rawOutput
      : rawOutput !== undefined
        ? JSON.stringify(rawOutput)
        : '';

  let isError = payload.is_error === true || payload.status === 'error';
  let errorBody = outputText;

  const parsed = isRecord(rawOutput) ? rawOutput : tryParseJson(outputText);
  if (isRecord(parsed)) {
    const metadata = isRecord(parsed.metadata) ? parsed.metadata : undefined;
    const exitCode =
      typeof metadata?.exit_code === 'number'
        ? metadata.exit_code
        : typeof parsed.exit_code === 'number'
          ? parsed.exit_code
          : typeof parsed.exitCode === 'number'
            ? parsed.exitCode
            : undefined;

    if (exitCode !== undefined && exitCode !== 0) {
      isError = true;
    } else if (
      parsed.is_error === true ||
      parsed.status === 'error' ||
      parsed.success === false
    ) {
      isError = true;
    }

    if (typeof parsed.output === 'string') {
      errorBody = parsed.output;
    } else if (typeof parsed.error === 'string') {
      errorBody = parsed.error;
      isError = true;
    }
  } else if (outputText) {
    const exitMatch = outputText.match(
      /^(?:exit code|process exited with code)\s*:?\s*(\d+)/im,
    );
    if (exitMatch) {
      const code = Number(exitMatch[1]);
      if (Number.isFinite(code) && code !== 0) {
        isError = true;
      }
    } else if (/^(?:error:|apply_patch verification failed|failed to )/i.test(outputText.trim())) {
      isError = true;
    }
  }

  return {
    status: isError ? 'error' : 'ok',
    outputChars: outputText.length,
    errorSnippet:
      isError && errorBody.trim()
        ? truncateText(errorBody, MAX_ERROR_SNIPPET_CHARS)
        : undefined,
  };
}

const MAX_DISCOVERY_DEPTH = 10;

async function collectRolloutFiles(
  rootDir: string,
  out: DiscoveredSource[],
  depth = 0,
  visitedDirs: Set<string> = new Set(),
): Promise<void> {
  if (depth > MAX_DISCOVERY_DEPTH) {
    return;
  }

  let canonicalDir: string;
  try {
    canonicalDir = await fsp.realpath(rootDir);
  } catch {
    return;
  }
  const visitKey = process.platform === 'win32' ? canonicalDir.toLowerCase() : canonicalDir;
  if (visitedDirs.has(visitKey)) {
    return;
  }
  visitedDirs.add(visitKey);

  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(rootDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      await collectRolloutFiles(fullPath, out, depth + 1, visitedDirs);
    } else if (entry.isFile() && /^rollout-.*\.jsonl$/i.test(entry.name)) {
      try {
        const stat = await fsp.stat(fullPath);
        if (stat.isFile()) {
          out.push({
            path: fullPath,
            kind: 'file',
            mtimeMs: stat.mtimeMs,
            size: stat.size,
          });
        }
      } catch {
        // Ignore transient or unreadable files during discovery.
      }
    }
  }
}

export const codexParser: AgentParser = {
  id: 'codex',
  displayName: 'OpenAI Codex CLI',
  description: 'OpenAI Codex CLI rollout JSONL transcripts (~/.codex/sessions)',

  defaultLocations(
    platform: NodeJS.Platform,
    env: NodeJS.ProcessEnv,
    homeDir: string,
  ): string[] {
    const pathMod = platform === 'win32' ? path.win32 : path.posix;
    const codexHome = env.CODEX_HOME?.trim();
    if (codexHome) {
      return [pathMod.join(codexHome, 'sessions')];
    }
    return [pathMod.join(homeDir, '.codex', 'sessions')];
  },

  async discover(opts: DiscoverOptions): Promise<DiscoveredSource[]> {
    const roots = this.defaultLocations(opts.platform, opts.env, opts.homeDir);
    const sources: DiscoveredSource[] = [];
    for (const root of roots) {
      await collectRolloutFiles(root, sources);
    }
    sources.sort((a, b) => a.path.localeCompare(b.path));
    return sources;
  },

  async parse(source: DiscoveredSource, ctx: ParseContext): Promise<ParseResult> {
    const normSourcePath = ctx.normalizePath(source.path);
    const fileStem = path.posix.basename(normSourcePath, '.jsonl');
    const warnings: ParseWarning[] = [];

    const toolResultByCallId = new Map<string, ToolResultInfo>();
    const pendingTurns: PendingTurn[] = [];
    let pendingToolCalls: ToolCall[] = [];

    let metaSessionId: string | undefined;
    let firstCwd: string | undefined;
    let activeModel = 'unknown';
    let minTimestampMs = Number.POSITIVE_INFINITY;
    let maxTimestampMs = Number.NEGATIVE_INFINITY;

    let promptSeq = 0;
    let currentPromptGroupId = 'pg-0';
    let pendingPromptPreview: string | undefined;
    let prevTotalUsage: RawTokenUsage | null = null;

    const recordTimestamp = (isoTs: string | undefined): void => {
      if (!isoTs) return;
      const ms = Date.parse(isoTs);
      if (ms < minTimestampMs) minTimestampMs = ms;
      if (ms > maxTimestampMs) maxTimestampMs = ms;
    };

    const stream = fs.createReadStream(source.path, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    let lineNumber = 0;
    try {
      for await (const rawLine of rl) {
        lineNumber += 1;
        const trimmed = rawLine.trim();
        if (!trimmed) {
          continue;
        }

        let record: unknown;
        try {
          record = JSON.parse(trimmed);
        } catch {
          warnings.push({
            parserId: 'codex',
            code: 'malformed-line',
            message: `Malformed JSON at line ${lineNumber}`,
            sourceFile: normSourcePath,
            line: lineNumber,
          });
          continue;
        }

        if (!isRecord(record)) {
          warnings.push({
            parserId: 'codex',
            code: 'malformed-line',
            message: `Expected JSON object at line ${lineNumber}`,
            sourceFile: normSourcePath,
            line: lineNumber,
          });
          continue;
        }

        const isoTs = toIsoTimestamp(record.timestamp);
        recordTimestamp(isoTs);

        const payload = isRecord(record.payload) ? record.payload : undefined;
        if (!payload) {
          continue;
        }

        if (record.type === 'session_meta') {
          if (!metaSessionId && typeof payload.id === 'string' && payload.id.trim()) {
            metaSessionId = payload.id.trim();
          }
          if (!firstCwd && typeof payload.cwd === 'string' && payload.cwd.trim()) {
            firstCwd = payload.cwd.trim();
          }
          recordTimestamp(toIsoTimestamp(payload.timestamp));
          continue;
        }

        if (record.type === 'turn_context') {
          if (typeof payload.model === 'string' && payload.model.trim()) {
            activeModel = payload.model.trim();
          }
          if (!firstCwd && typeof payload.cwd === 'string' && payload.cwd.trim()) {
            firstCwd = payload.cwd.trim();
          }
          continue;
        }

        if (record.type === 'response_item') {
          const itemType = payload.type;
          if (itemType === 'message') {
            if (payload.role === 'user') {
              const text = extractCodexMessageText(payload.content).trim();
              if (text && !isCodexMetaContextMessage(text)) {
                promptSeq += 1;
                currentPromptGroupId =
                  typeof payload.id === 'string' && payload.id.trim()
                    ? payload.id.trim()
                    : `pg-${promptSeq}`;
                pendingPromptPreview = truncateText(text, MAX_PROMPT_PREVIEW_CHARS);
              }
            }
            continue;
          }

          if (itemType === 'function_call') {
            const toolName =
              typeof payload.name === 'string' && payload.name.trim()
                ? payload.name.trim()
                : 'unknown';
            const callId =
              typeof payload.call_id === 'string' && payload.call_id.trim()
                ? payload.call_id.trim()
                : `codex-call-${lineNumber}`;
            const rawArgs =
              typeof payload.arguments === 'string'
                ? payload.arguments
                : payload.arguments !== undefined
                  ? JSON.stringify(payload.arguments)
                  : undefined;
            const parsedArgs = isRecord(payload.arguments)
              ? payload.arguments
              : (() => {
                  const p = tryParseJson(rawArgs);
                  return isRecord(p) ? p : undefined;
                })();

            pendingToolCalls.push({
              id: callId,
              name: toolName,
              normalizedAction: normalizeCodexToolAction(toolName),
              target: extractCodexToolTarget(toolName, parsedArgs, rawArgs, ctx.normalizePath),
              status: 'unknown',
              inputChars: rawArgs !== undefined ? rawArgs.length : undefined,
            });
            continue;
          }

          if (itemType === 'custom_tool_call') {
            const toolName =
              typeof payload.name === 'string' && payload.name.trim()
                ? payload.name.trim()
                : 'unknown';
            const callId =
              typeof payload.call_id === 'string' && payload.call_id.trim()
                ? payload.call_id.trim()
                : `codex-call-${lineNumber}`;
            const rawInput =
              typeof payload.input === 'string'
                ? payload.input
                : payload.input !== undefined
                  ? JSON.stringify(payload.input)
                  : undefined;
            const parsedInput = isRecord(payload.input)
              ? payload.input
              : (() => {
                  const p = tryParseJson(rawInput);
                  return isRecord(p) ? p : undefined;
                })();

            pendingToolCalls.push({
              id: callId,
              name: toolName,
              normalizedAction: normalizeCodexToolAction(toolName),
              target: extractCodexToolTarget(toolName, parsedInput, rawInput, ctx.normalizePath),
              status: 'unknown',
              inputChars: rawInput !== undefined ? rawInput.length : undefined,
            });
            continue;
          }

          if (itemType === 'local_shell_call') {
            const callId =
              typeof payload.call_id === 'string' && payload.call_id.trim()
                ? payload.call_id.trim()
                : `codex-call-${lineNumber}`;
            const action = isRecord(payload.action) ? payload.action : undefined;
            const target = action ? formatShellCommand(action.command) : undefined;
            const inputChars = action ? JSON.stringify(action).length : undefined;

            pendingToolCalls.push({
              id: callId,
              name: 'local_shell_call',
              normalizedAction: 'shell',
              target,
              status: 'unknown',
              inputChars,
            });
            continue;
          }

          if (itemType === 'function_call_output' || itemType === 'custom_tool_call_output') {
            if (typeof payload.call_id === 'string' && payload.call_id.trim()) {
              toolResultByCallId.set(
                payload.call_id.trim(),
                parseCodexToolOutput(payload.output, payload),
              );
            }
            continue;
          }
          continue;
        }

        if (record.type === 'event_msg' && payload.type === 'token_count') {
          const info = isRecord(payload.info) ? payload.info : undefined;
          if (!info) {
            continue;
          }

          const totalRaw = isRecord(info.total_token_usage)
            ? parseRawUsage(info.total_token_usage)
            : undefined;
          const lastRaw = isRecord(info.last_token_usage)
            ? parseRawUsage(info.last_token_usage)
            : undefined;

          // Deduplicate repeated cumulative snapshots emitted by Codex CLI
          if (totalRaw && prevTotalUsage && isSameUsage(totalRaw, prevTotalUsage)) {
            continue;
          }

          let stepRaw: RawTokenUsage | undefined;
          if (lastRaw) {
            stepRaw = lastRaw;
          } else if (totalRaw) {
            stepRaw = {
              inputTokens: Math.max(
                0,
                totalRaw.inputTokens - (prevTotalUsage?.inputTokens ?? 0),
              ),
              cachedInputTokens: Math.max(
                0,
                totalRaw.cachedInputTokens - (prevTotalUsage?.cachedInputTokens ?? 0),
              ),
              outputTokens: Math.max(
                0,
                totalRaw.outputTokens - (prevTotalUsage?.outputTokens ?? 0),
              ),
              reasoningOutputTokens: Math.max(
                0,
                totalRaw.reasoningOutputTokens - (prevTotalUsage?.reasoningOutputTokens ?? 0),
              ),
              totalTokens: Math.max(
                0,
                totalRaw.totalTokens - (prevTotalUsage?.totalTokens ?? 0),
              ),
            };
          }

          if (!stepRaw) {
            continue;
          }

          if (totalRaw) {
            prevTotalUsage = totalRaw;
          }

          if (
            stepRaw.inputTokens === 0 &&
            stepRaw.cachedInputTokens === 0 &&
            stepRaw.outputTokens === 0 &&
            pendingToolCalls.length === 0
          ) {
            continue;
          }

          // In OpenAI Responses API, input_tokens includes cached_input_tokens,
          // and output_tokens already includes reasoning_output_tokens.
          const cacheRead = stepRaw.cachedInputTokens;
          const input = Math.max(0, stepRaw.inputTokens - cacheRead);
          const output = stepRaw.outputTokens;
          const cacheWrite = 0;

          pendingTurns.push({
            id: `${metaSessionId ?? fileStem}-turn-${pendingTurns.length}`,
            promptGroupId: currentPromptGroupId,
            promptPreview: pendingPromptPreview,
            timestamp: isoTs ?? new Date(source.mtimeMs).toISOString(),
            model: activeModel,
            input,
            output,
            cacheRead,
            cacheWrite,
            toolCalls: pendingToolCalls,
          });
          pendingPromptPreview = undefined;
          pendingToolCalls = [];
        }
      }
    } finally {
      rl.close();
      stream.destroy();
    }

    if (pendingToolCalls.length > 0 && pendingTurns.length > 0) {
      pendingTurns[pendingTurns.length - 1]!.toolCalls.push(...pendingToolCalls);
      pendingToolCalls = [];
    }

    if (pendingTurns.length === 0) {
      return { sessions: [], warnings };
    }

    const turns: Turn[] = [];
    const distinctModels = new Set<string>();
    let totalInput = 0;
    let totalOutput = 0;
    let totalCacheRead = 0;
    let totalCacheWrite = 0;

    for (let index = 0; index < pendingTurns.length; index += 1) {
      const pending = pendingTurns[index]!;
      const toolCalls: ToolCall[] = pending.toolCalls.map((tc) => {
        const res = toolResultByCallId.get(tc.id);
        if (!res) {
          return tc;
        }
        return {
          ...tc,
          status: res.status,
          outputChars: res.outputChars,
          errorSnippet: res.errorSnippet,
        };
      });

      const tokens: TokenUsage = {
        input: pending.input,
        output: pending.output,
        cacheRead: pending.cacheRead,
        cacheWrite: pending.cacheWrite,
        total: pending.input + pending.output + pending.cacheRead + pending.cacheWrite,
        accuracy: 'exact',
      };

      totalInput += tokens.input;
      totalOutput += tokens.output;
      totalCacheRead += tokens.cacheRead;
      totalCacheWrite += tokens.cacheWrite;
      distinctModels.add(pending.model);

      turns.push({
        id: pending.id,
        index,
        promptGroupId: pending.promptGroupId,
        timestamp: pending.timestamp,
        model: pending.model,
        ...(pending.promptPreview !== undefined ? { promptPreview: pending.promptPreview } : {}),
        tokens,
        costUsd: 0,
        costSource: 'pricing-table',
        toolCalls,
      });
    }

    const externalId = metaSessionId || fileStem;
    const id = crypto
      .createHash('sha256')
      .update(`codex:${externalId || normSourcePath}`)
      .digest('hex')
      .slice(0, 24);

    const projectPath = firstCwd ? ctx.normalizePath(firstCwd) : 'unknown';
    const projectName = deriveProjectName(projectPath);

    const startedAt =
      turns[0]?.timestamp ??
      (Number.isFinite(minTimestampMs)
        ? new Date(minTimestampMs).toISOString()
        : new Date(source.mtimeMs).toISOString());
    const endedAt =
      turns[turns.length - 1]?.timestamp ??
      (Number.isFinite(maxTimestampMs) ? new Date(maxTimestampMs).toISOString() : startedAt);

    const session: Session = {
      id,
      externalId,
      agent: 'codex',
      projectPath,
      projectName,
      startedAt,
      endedAt,
      models: Array.from(distinctModels),
      turns,
      totals: {
        input: totalInput,
        output: totalOutput,
        cacheRead: totalCacheRead,
        cacheWrite: totalCacheWrite,
        total: totalInput + totalOutput + totalCacheRead + totalCacheWrite,
        accuracy: 'exact',
      },
      costUsd: 0,
      accuracy: 'exact',
      costSource: 'pricing-table',
      sourceFiles: [normSourcePath],
      warnings: [...warnings],
    };

    return {
      sessions: [session],
      warnings,
    };
  },
};
