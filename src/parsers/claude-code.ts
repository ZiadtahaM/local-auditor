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
  toolCallsById: Map<string, ToolCall>;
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

function extractTextFromContent(content: unknown): string {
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
    } else if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function extractToolResultText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    const text = extractTextFromContent(content);
    if (text) {
      return text;
    }
    return JSON.stringify(content);
  }
  if (isRecord(content)) {
    return JSON.stringify(content);
  }
  return '';
}

function normalizeClaudeToolAction(toolName: string): NormalizedAction {
  switch (toolName.toLowerCase()) {
    case 'read':
    case 'notebookread':
      return 'read';
    case 'edit':
    case 'multiedit':
    case 'notebookedit':
      return 'edit';
    case 'write':
      return 'write';
    case 'grep':
    case 'glob':
    case 'websearch':
    case 'ls':
    case 'find':
      return 'search';
    case 'bash':
    case 'shell':
      return 'shell';
    default:
      return 'other';
  }
}

function extractClaudeToolTarget(
  toolName: string,
  input: Record<string, unknown> | undefined,
  normalizePath: (rawPath: string) => string,
): string | undefined {
  if (!input) {
    return undefined;
  }

  const action = normalizeClaudeToolAction(toolName);
  const rawFile =
    (typeof input.file_path === 'string' && input.file_path) ||
    (typeof input.notebook_path === 'string' && input.notebook_path) ||
    (typeof input.path === 'string' && input.path) ||
    undefined;

  if (action === 'read' || action === 'edit' || action === 'write') {
    return rawFile ? normalizePath(rawFile) : undefined;
  }

  if (action === 'search') {
    if (typeof input.pattern === 'string' && input.pattern.trim()) {
      return input.pattern.trim();
    }
    return rawFile ? normalizePath(rawFile) : undefined;
  }

  if (action === 'shell') {
    if (typeof input.command === 'string' && input.command.trim()) {
      return truncateText(input.command, MAX_COMMAND_TARGET_CHARS);
    }
    return undefined;
  }

  if (rawFile) {
    return normalizePath(rawFile);
  }
  if (typeof input.url === 'string' && input.url.trim()) {
    return input.url.trim();
  }
  if (typeof input.description === 'string' && input.description.trim()) {
    return truncateText(input.description, MAX_COMMAND_TARGET_CHARS);
  }
  return undefined;
}

function decodeEncodedProjectDir(
  normSourcePath: string,
  isSubagentDir: boolean,
  normalizePath: (rawPath: string) => string,
): string {
  const dir = path.posix.dirname(normSourcePath);
  const projectDir = isSubagentDir ? path.posix.dirname(path.posix.dirname(dir)) : dir;
  const encoded = path.posix.basename(projectDir);

  if (!encoded || encoded === '.' || encoded === '/') {
    return 'unknown';
  }

  // Windows encoded dir: e.g. "C--Users-dev-repo"
  const winMatch = encoded.match(/^([A-Za-z])--(.*)$/);
  if (winMatch) {
    const drive = winMatch[1]!.toLowerCase();
    const rest = winMatch[2]!.replace(/-/g, '/');
    return normalizePath(`${drive}:/${rest}`);
  }

  // POSIX encoded dir: e.g. "-Users-dev-my-app"
  if (encoded.startsWith('-')) {
    return normalizePath(encoded.replace(/-/g, '/'));
  }

  return 'unknown';
}

function deriveProjectName(projectPath: string): string {
  if (!projectPath || projectPath === 'unknown') {
    return 'unknown';
  }
  const base = path.posix.basename(projectPath);
  return base || projectPath;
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

const MAX_DISCOVERY_DEPTH = 10;

async function collectJsonlFiles(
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
      await collectJsonlFiles(fullPath, out, depth + 1, visitedDirs);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl')) {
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

export const claudeCodeParser: AgentParser = {
  id: 'claude-code',
  displayName: 'Claude Code',
  description: 'Anthropic Claude Code CLI transcripts (~/.claude/projects)',

  defaultLocations(
    platform: NodeJS.Platform,
    env: NodeJS.ProcessEnv,
    homeDir: string,
  ): string[] {
    const pathMod = platform === 'win32' ? path.win32 : path.posix;
    const configDir = env.CLAUDE_CONFIG_DIR?.trim();
    if (configDir) {
      return [pathMod.join(configDir, 'projects')];
    }
    return [pathMod.join(homeDir, '.claude', 'projects')];
  },

  async discover(opts: DiscoverOptions): Promise<DiscoveredSource[]> {
    const roots = this.defaultLocations(opts.platform, opts.env, opts.homeDir);
    const sources: DiscoveredSource[] = [];
    for (const root of roots) {
      await collectJsonlFiles(root, sources);
    }
    sources.sort((a, b) => a.path.localeCompare(b.path));
    return sources;
  },

  async parse(source: DiscoveredSource, ctx: ParseContext): Promise<ParseResult> {
    const normSourcePath = ctx.normalizePath(source.path);
    const subagentMatch = normSourcePath.match(/(?:^|\/)([^/]+)\/subagents\/([^/]+)\.jsonl$/i);
    const isSubagentDir = subagentMatch !== null;
    const dirParentSessionId = subagentMatch?.[1];
    const fileStem = subagentMatch?.[2] ?? path.posix.basename(normSourcePath, '.jsonl');

    const warnings: ParseWarning[] = [];
    const toolResultByUseId = new Map<string, ToolResultInfo>();
    const turnsByMsgId = new Map<string, PendingTurn>();
    const turnOrder: string[] = [];

    let firstCwd: string | undefined;
    let recordSessionId: string | undefined;
    let recordParentSessionId: string | undefined;
    let recordAgentId: string | undefined;
    let hasSidechainFlag = false;
    let minTimestampMs = Number.POSITIVE_INFINITY;
    let maxTimestampMs = Number.NEGATIVE_INFINITY;

    let promptSeq = 0;
    let currentPromptGroupId = 'pg-0';
    let pendingPromptPreview: string | undefined;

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
            parserId: 'claude-code',
            code: 'malformed-line',
            message: `Malformed JSON at line ${lineNumber}`,
            sourceFile: normSourcePath,
            line: lineNumber,
          });
          continue;
        }

        if (!isRecord(record)) {
          warnings.push({
            parserId: 'claude-code',
            code: 'malformed-line',
            message: `Expected JSON object at line ${lineNumber}`,
            sourceFile: normSourcePath,
            line: lineNumber,
          });
          continue;
        }

        if (!firstCwd && typeof record.cwd === 'string' && record.cwd.trim()) {
          firstCwd = record.cwd.trim();
        }
        if (!recordSessionId && typeof record.sessionId === 'string' && record.sessionId.trim()) {
          recordSessionId = record.sessionId.trim();
        }
        if (
          !recordParentSessionId &&
          typeof record.parentSessionId === 'string' &&
          record.parentSessionId.trim()
        ) {
          recordParentSessionId = record.parentSessionId.trim();
        }
        if (!recordAgentId && typeof record.agentId === 'string' && record.agentId.trim()) {
          recordAgentId = record.agentId.trim();
        }
        if (record.isSidechain === true) {
          hasSidechainFlag = true;
        }

        const isoTs = toIsoTimestamp(record.timestamp);
        if (isoTs) {
          const ms = Date.parse(isoTs);
          if (ms < minTimestampMs) minTimestampMs = ms;
          if (ms > maxTimestampMs) maxTimestampMs = ms;
        }

        const message = isRecord(record.message) ? record.message : undefined;
        if (!message) {
          continue;
        }

        if (record.type === 'user') {
          const content = message.content;
          if (Array.isArray(content)) {
            const toolResults = content.filter(
              (b): b is Record<string, unknown> => isRecord(b) && b.type === 'tool_result',
            );
            if (toolResults.length > 0) {
              for (const tr of toolResults) {
                if (typeof tr.tool_use_id === 'string' && tr.tool_use_id) {
                  const isError = tr.is_error === true;
                  const resultText = extractToolResultText(tr.content);
                  toolResultByUseId.set(tr.tool_use_id, {
                    status: isError ? 'error' : 'ok',
                    outputChars: resultText.length,
                    errorSnippet:
                      isError && resultText
                        ? truncateText(resultText, MAX_ERROR_SNIPPET_CHARS)
                        : undefined,
                  });
                }
              }
              continue;
            }
          }

          if (record.isMeta === true) {
            continue;
          }

          const promptText = extractTextFromContent(content).trim();
          if (promptText) {
            promptSeq += 1;
            currentPromptGroupId =
              typeof record.uuid === 'string' && record.uuid.trim()
                ? record.uuid.trim()
                : `pg-${promptSeq}`;
            pendingPromptPreview = truncateText(promptText, MAX_PROMPT_PREVIEW_CHARS);
          }
          continue;
        }

        if (record.type === 'assistant') {
          const msgId =
            (typeof message.id === 'string' && message.id.trim()) ||
            (typeof record.requestId === 'string' && record.requestId.trim()) ||
            (typeof record.uuid === 'string' && record.uuid.trim()) ||
            `anon-${lineNumber}`;

          let turn = turnsByMsgId.get(msgId);
          if (!turn) {
            turn = {
              id: msgId,
              promptGroupId: currentPromptGroupId,
              promptPreview: pendingPromptPreview,
              timestamp: isoTs ?? new Date(source.mtimeMs).toISOString(),
              model:
                typeof message.model === 'string' && message.model.trim()
                  ? message.model.trim()
                  : 'unknown',
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              toolCallsById: new Map(),
            };
            pendingPromptPreview = undefined;
            turnsByMsgId.set(msgId, turn);
            turnOrder.push(msgId);
          } else {
            if (isoTs) {
              turn.timestamp = isoTs;
            }
            if (typeof message.model === 'string' && message.model.trim()) {
              turn.model = message.model.trim();
            }
          }

          if (isRecord(message.usage)) {
            turn.input = nonNegInt(message.usage.input_tokens);
            turn.output = nonNegInt(message.usage.output_tokens);
            turn.cacheRead = nonNegInt(message.usage.cache_read_input_tokens);
            turn.cacheWrite = nonNegInt(message.usage.cache_creation_input_tokens);
          }

          if (Array.isArray(message.content)) {
            for (const block of message.content) {
              if (!isRecord(block) || block.type !== 'tool_use') {
                continue;
              }
              const toolId =
                typeof block.id === 'string' && block.id.trim()
                  ? block.id.trim()
                  : `${msgId}-tc-${turn.toolCallsById.size}`;
              const toolName =
                typeof block.name === 'string' && block.name.trim() ? block.name.trim() : 'unknown';
              const toolInput = isRecord(block.input) ? block.input : undefined;
              const inputChars =
                block.input !== undefined ? JSON.stringify(block.input).length : undefined;

              turn.toolCallsById.set(toolId, {
                id: toolId,
                name: toolName,
                normalizedAction: normalizeClaudeToolAction(toolName),
                target: extractClaudeToolTarget(toolName, toolInput, ctx.normalizePath),
                status: 'unknown',
                inputChars,
              });
            }
          }
        }
      }
    } finally {
      rl.close();
      stream.destroy();
    }

    if (turnOrder.length === 0) {
      return { sessions: [], warnings };
    }

    const turns: Turn[] = [];
    const distinctModels = new Set<string>();
    let totalInput = 0;
    let totalOutput = 0;
    let totalCacheRead = 0;
    let totalCacheWrite = 0;

    for (let index = 0; index < turnOrder.length; index += 1) {
      const pending = turnsByMsgId.get(turnOrder[index]!)!;
      const toolCalls: ToolCall[] = [];
      for (const tc of pending.toolCallsById.values()) {
        const res = toolResultByUseId.get(tc.id);
        if (res) {
          toolCalls.push({
            ...tc,
            status: res.status,
            outputChars: res.outputChars,
            errorSnippet: res.errorSnippet,
          });
        } else {
          toolCalls.push(tc);
        }
      }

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
        costSource: 'unpriced',
        toolCalls,
      });
    }

    const isSubagent = isSubagentDir || hasSidechainFlag;
    const parentExternalId = isSubagent
      ? recordParentSessionId ||
        dirParentSessionId ||
        (recordSessionId && recordSessionId !== fileStem ? recordSessionId : undefined)
      : undefined;

    const externalId = isSubagent
      ? `${parentExternalId ?? 'subagent'}:${recordAgentId ?? fileStem}`
      : recordSessionId || fileStem;

    const id = crypto
      .createHash('sha256')
      .update(`claude-code:${externalId || normSourcePath}`)
      .digest('hex')
      .slice(0, 24);

    const projectPath = firstCwd
      ? ctx.normalizePath(firstCwd)
      : decodeEncodedProjectDir(normSourcePath, isSubagentDir, ctx.normalizePath);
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
      ...(parentExternalId ? { parentExternalId } : {}),
      ...(isSubagent ? { isSubagent: true } : {}),
      agent: 'claude-code',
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
      costSource: 'unpriced',
      sourceFiles: [normSourcePath],
      warnings: [...warnings],
    };

    return {
      sessions: [session],
      warnings,
    };
  },
};
