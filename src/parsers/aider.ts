import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import type {
  Accuracy,
  CostSource,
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

const MAX_DISCOVERY_DEPTH = 3;
const MAX_PROMPT_PREVIEW_CHARS = 200;

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'target',
  '.venv',
  '.worktrees',
  '.superpowers',
]);

const CHAT_HISTORY_FILENAME = '.aider.chat.history.md';
const ANALYTICS_FILENAME = '.aider.analytics.jsonl';

interface ParsedTokenFooter {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reportedCostUsd?: number;
}

interface RawPromptTurn {
  promptLines: string[];
  responseLines: string[];
  prePromptReads: ToolCall[];
  model?: string;
}

interface AnalyticsTurnSeed {
  timestamp?: string;
  model: string;
  promptPreview?: string;
  tokens: TokenUsage;
  reportedCostUsd?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function truncateText(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) {
    return collapsed;
  }
  return `${collapsed.slice(0, maxChars - 3)}...`;
}

function deriveProjectName(projectPath: string): string {
  if (!projectPath || projectPath === 'unknown') {
    return 'unknown';
  }
  const base = path.posix.basename(projectPath);
  return base || projectPath;
}

function sha256Id(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, 24);
}

function parseAiderTimestamp(raw: unknown): string | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    // Unix seconds vs milliseconds heuristic
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num) && num >= 0) {
      const ms = num < 1e12 ? num * 1000 : num;
      const d = new Date(ms);
      return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
    }
  }

  // Deterministic UTC handling for Aider header timestamps like "2026-11-26 09:30:00"
  const bareMatch = trimmed.match(
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/i,
  );
  if (bareMatch) {
    const datePart = bareMatch[1]!;
    const timePart = bareMatch[2]!;
    const fracPart = bareMatch[3] ? `.${bareMatch[3].slice(0, 3)}` : '';
    const tzPart = bareMatch[4] ?? 'Z';
    const ms = Date.parse(`${datePart}T${timePart}${fracPart}${tzPart}`);
    return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
  }

  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) {
    return undefined;
  }
  return new Date(ms).toISOString();
}

function parseCompactCount(raw: string): number | undefined {
  const cleaned = raw.replace(/,/g, '').trim().toLowerCase();
  const match = cleaned.match(/^(\d+(?:\.\d+)?)\s*([km])?$/);
  if (!match) {
    return undefined;
  }
  const base = Number(match[1]);
  if (!Number.isFinite(base) || base < 0) {
    return undefined;
  }
  const suffix = match[2];
  if (suffix === 'k') {
    return Math.round(base * 1_000);
  }
  if (suffix === 'm') {
    return Math.round(base * 1_000_000);
  }
  return Math.round(base);
}

function stripBlockquotePrefix(line: string): string {
  return line.replace(/^\s*>\s?/, '').trim();
}

function parseTokenFooterLine(line: string): ParsedTokenFooter | undefined {
  const clean = stripBlockquotePrefix(line);
  if (!/^Tokens:\s*/i.test(clean)) {
    return undefined;
  }

  const sentMatch = clean.match(/(\d[\d,]*(?:\.\d+)?\s*[km]?)\s+sent\b/i);
  const receivedMatch = clean.match(/(\d[\d,]*(?:\.\d+)?\s*[km]?)\s+received\b/i);
  const cacheReadMatch = clean.match(/(\d[\d,]*(?:\.\d+)?\s*[km]?)\s+cache[\s_-]*read\b/i);
  const cacheWriteMatch = clean.match(
    /(\d[\d,]*(?:\.\d+)?\s*[km]?)\s+cache[\s_-]*(?:write|creation)\b/i,
  );

  if (!sentMatch && !receivedMatch) {
    return undefined;
  }

  const input = sentMatch ? (parseCompactCount(sentMatch[1]!) ?? 0) : 0;
  const output = receivedMatch ? (parseCompactCount(receivedMatch[1]!) ?? 0) : 0;
  const cacheRead = cacheReadMatch ? (parseCompactCount(cacheReadMatch[1]!) ?? 0) : 0;
  const cacheWrite = cacheWriteMatch ? (parseCompactCount(cacheWriteMatch[1]!) ?? 0) : 0;

  let reportedCostUsd: number | undefined;
  const msgCostMatch = clean.match(/\$\s*(\d[\d,]*(?:\.\d+)?)\s*message\b/i);
  if (msgCostMatch) {
    const parsed = Number(msgCostMatch[1]!.replace(/,/g, ''));
    if (Number.isFinite(parsed) && parsed >= 0) {
      reportedCostUsd = parsed;
    }
  } else {
    const costSection = clean.match(
      /Cost:\s*\$\s*(\d[\d,]*(?:\.\d+)?)(?![\d.,])(?!\s*session\b)/i,
    );
    if (costSection) {
      const parsed = Number(costSection[1]!.replace(/,/g, ''));
      if (Number.isFinite(parsed) && parsed >= 0) {
        reportedCostUsd = parsed;
      }
    }
  }

  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(reportedCostUsd !== undefined ? { reportedCostUsd } : {}),
  };
}

function splitFileTokens(rawArgs: string): string[] {
  const tokens: string[] = [];
  const regex = /"([^"]+)"|'([^']+)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(rawArgs)) !== null) {
    const val = match[1] ?? match[2] ?? match[3];
    if (val) {
      tokens.push(val);
    }
  }
  return tokens;
}

function extractFileReadSignals(
  line: string,
  normalizePath: (rawPath: string) => string,
): Array<{ name: string; target: string; fromAddedNotice: boolean }> {
  const clean = stripBlockquotePrefix(line);
  if (!clean) {
    return [];
  }

  const addMatch = clean.match(/^\/add\s+(.+)$/i);
  if (addMatch) {
    return splitFileTokens(addMatch[1]!)
      .map((t) => normalizePath(t))
      .filter(Boolean)
      .map((target) => ({ name: '/add', target, fromAddedNotice: false }));
  }

  const roMatch = clean.match(/^\/read-only\s+(.+)$/i);
  if (roMatch) {
    return splitFileTokens(roMatch[1]!)
      .map((t) => normalizePath(t))
      .filter(Boolean)
      .map((target) => ({ name: '/read-only', target, fromAddedNotice: false }));
  }

  const addedMatch = clean.match(/^Added\s+(.+?)\s+to the chat(?:\s+as\s+read-only)?\.?$/i);
  if (addedMatch) {
    const rawTarget = addedMatch[1]!.replace(/^["'`]|["'`]$/g, '').trim();
    const target = normalizePath(rawTarget);
    if (target) {
      return [{ name: 'Added to chat', target, fromAddedNotice: true }];
    }
  }

  return [];
}

function looksLikeFilePath(candidate: string): string | undefined {
  const cleaned = candidate
    .trim()
    .replace(/^[*`_#>\s]+/, '')
    .replace(/[*`_:\s]+$/, '');
  if (!cleaned || cleaned.includes(' ')) {
    return undefined;
  }
  if (/^```/.test(cleaned) || /^<{5,}/.test(cleaned) || /^={5,}$/.test(cleaned)) {
    return undefined;
  }
  if (/[\\/]/.test(cleaned) || /\.[a-z0-9]{1,10}$/i.test(cleaned)) {
    return cleaned;
  }
  return undefined;
}

function inferEditTarget(
  lines: string[],
  searchLineIdx: number,
  fenceOpenIdx: number | null,
  normalizePath: (rawPath: string) => string,
): string | undefined {
  // Check lines inside the fence just before <<<<<<< SEARCH
  if (fenceOpenIdx !== null) {
    for (let i = searchLineIdx - 1; i > fenceOpenIdx; i -= 1) {
      const trimmed = lines[i]!.trim();
      if (!trimmed) continue;
      const candidate = looksLikeFilePath(trimmed);
      if (candidate) {
        return normalizePath(candidate);
      }
      break;
    }
  }

  // Check up to 3 non-empty lines before the opening fence (or before <<<<<<< SEARCH)
  const startIdx = fenceOpenIdx !== null ? fenceOpenIdx - 1 : searchLineIdx - 1;
  let checked = 0;
  for (let i = startIdx; i >= 0 && checked < 3; i -= 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    checked += 1;
    const candidate = looksLikeFilePath(trimmed);
    if (candidate) {
      return normalizePath(candidate);
    }
  }

  return undefined;
}

function parseModelLine(line: string): string | undefined {
  const clean = stripBlockquotePrefix(line);
  const match = clean.match(/^(?:Main\s+model|Model):\s*([^\s,(]+)/i);
  if (match && match[1]?.trim()) {
    return match[1].trim();
  }
  return undefined;
}

function appendReadSignals(
  signals: Array<{ name: string; target: string; fromAddedNotice: boolean }>,
  dest: ToolCall[],
  idPrefix: string,
  explicitReadTargets: Set<string>,
): void {
  for (const sig of signals) {
    if (sig.fromAddedNotice && explicitReadTargets.has(sig.target)) {
      continue;
    }
    if (!sig.fromAddedNotice) {
      explicitReadTargets.add(sig.target);
    }
    dest.push({
      id: `${idPrefix}-r${dest.length}`,
      name: sig.name,
      normalizedAction: 'read',
      target: sig.target,
      status: 'ok',
    });
  }
}

function buildTurnFromRaw(
  rawTurn: RawPromptTurn,
  turnIndex: number,
  sessionExternalId: string,
  sessionStartMs: number,
  fallbackModel: string,
  ctx: ParseContext,
): { turn: Turn; isEstimated: boolean; nextModel: string } {
  const promptText = rawTurn.promptLines.join('\n').trim();
  const promptPreview = promptText ? truncateText(promptText, MAX_PROMPT_PREVIEW_CHARS) : undefined;
  const promptGroupId = `${sessionExternalId}-pg-${turnIndex}`;

  const toolCalls: ToolCall[] = rawTurn.prePromptReads.map((tc, idx) => ({
    ...tc,
    id: `${sessionExternalId}-t${turnIndex}-tc${idx}`,
  }));
  const explicitReadTargets = new Set<string>(
    toolCalls
      .filter((tc) => tc.normalizedAction === 'read' && tc.target && tc.name !== 'Added to chat')
      .map((tc) => tc.target!),
  );

  let model = rawTurn.model ?? fallbackModel;
  let hasExactFooter = false;
  let footerInput = 0;
  let footerOutput = 0;
  let footerCacheRead = 0;
  let footerCacheWrite = 0;
  let footerCostUsd = 0;
  let hasReportedCost = false;

  const lines = rawTurn.responseLines;
  let fenceOpenIdx: number | null = null;
  let inSearchReplace = false;
  let searchStartIdx = -1;
  let currentEditTarget: string | undefined;
  let editBodyChars = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (/^```/.test(trimmed)) {
      if (fenceOpenIdx === null) {
        fenceOpenIdx = i;
      } else {
        fenceOpenIdx = null;
      }
      continue;
    }

    if (!inSearchReplace && /^<{7}\s+SEARCH\b/.test(trimmed)) {
      inSearchReplace = true;
      searchStartIdx = i;
      currentEditTarget = inferEditTarget(lines, i, fenceOpenIdx, ctx.normalizePath);
      editBodyChars = 0;
      continue;
    }

    if (inSearchReplace) {
      if (/^>{7}\s+REPLACE\b/.test(trimmed)) {
        toolCalls.push({
          id: `${sessionExternalId}-t${turnIndex}-tc${toolCalls.length}`,
          name: 'SEARCH/REPLACE',
          normalizedAction: 'edit',
          ...(currentEditTarget ? { target: currentEditTarget } : {}),
          status: 'ok',
          ...(editBodyChars > 0 ? { inputChars: editBodyChars } : {}),
        });
        inSearchReplace = false;
        searchStartIdx = -1;
        currentEditTarget = undefined;
        editBodyChars = 0;
      } else {
        editBodyChars += line.length;
      }
      continue;
    }

    const detectedModel = parseModelLine(line);
    if (detectedModel) {
      model = detectedModel;
    }

    const reads = extractFileReadSignals(line, ctx.normalizePath);
    if (reads.length > 0) {
      appendReadSignals(
        reads,
        toolCalls,
        `${sessionExternalId}-t${turnIndex}`,
        explicitReadTargets,
      );
    }

    const footer = parseTokenFooterLine(line);
    if (footer) {
      hasExactFooter = true;
      footerInput += footer.input;
      footerOutput += footer.output;
      footerCacheRead += footer.cacheRead;
      footerCacheWrite += footer.cacheWrite;
      if (footer.reportedCostUsd !== undefined) {
        footerCostUsd += footer.reportedCostUsd;
        hasReportedCost = true;
      }
    }
  }

  // Unclosed search block fallback (if truncated log)
  if (inSearchReplace && searchStartIdx >= 0) {
    toolCalls.push({
      id: `${sessionExternalId}-t${turnIndex}-tc${toolCalls.length}`,
      name: 'SEARCH/REPLACE',
      normalizedAction: 'edit',
      ...(currentEditTarget ? { target: currentEditTarget } : {}),
      status: 'unknown',
      ...(editBodyChars > 0 ? { inputChars: editBodyChars } : {}),
    });
  }

  let tokens: TokenUsage;
  let isEstimated = false;
  if (hasExactFooter) {
    tokens = {
      input: footerInput,
      output: footerOutput,
      cacheRead: footerCacheRead,
      cacheWrite: footerCacheWrite,
      total: footerInput + footerOutput + footerCacheRead + footerCacheWrite,
      accuracy: 'exact',
    };
  } else {
    isEstimated = true;
    const responseBody = lines.join('\n').trim();
    const estInput = ctx.estimateTokensFromChars(promptText.length);
    const estOutput = ctx.estimateTokensFromChars(responseBody.length);
    tokens = {
      input: estInput,
      output: estOutput,
      cacheRead: 0,
      cacheWrite: 0,
      total: estInput + estOutput,
      accuracy: 'estimated',
    };
  }

  const reportedCostUsd = hasReportedCost ? footerCostUsd : undefined;
  const costSource: CostSource = reportedCostUsd !== undefined ? 'reported' : 'unpriced';

  return {
    turn: {
      id: `${sessionExternalId}-turn-${turnIndex}`,
      index: turnIndex,
      promptGroupId,
      timestamp: new Date(sessionStartMs + turnIndex * 1000).toISOString(),
      model,
      ...(promptPreview !== undefined ? { promptPreview } : {}),
      tokens,
      ...(reportedCostUsd !== undefined ? { reportedCostUsd } : {}),
      costUsd: reportedCostUsd ?? 0,
      costSource,
      toolCalls,
    },
    isEstimated,
    nextModel: model,
  };
}

function finalizeSession(
  externalId: string,
  projectPath: string,
  normSourcePath: string,
  startedAt: string,
  turns: Turn[],
  baseWarnings: ParseWarning[],
  resultWarnings: ParseWarning[],
): Session {
  const distinctModels = new Set<string>();
  let totalInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalCostUsd = 0;
  let hasEstimatedTurn = false;
  let hasReportedCost = false;

  for (const turn of turns) {
    distinctModels.add(turn.model);
    totalInput += turn.tokens.input;
    totalOutput += turn.tokens.output;
    totalCacheRead += turn.tokens.cacheRead;
    totalCacheWrite += turn.tokens.cacheWrite;
    totalCostUsd += turn.costUsd;
    if (turn.tokens.accuracy === 'estimated') {
      hasEstimatedTurn = true;
    }
    if (turn.costSource === 'reported') {
      hasReportedCost = true;
    }
  }

  const accuracy: Accuracy = hasEstimatedTurn ? 'estimated' : 'exact';
  const sessionWarnings = [...baseWarnings];
  if (hasEstimatedTurn) {
    const estWarning: ParseWarning = {
      parserId: 'aider',
      code: 'estimated-tokens',
      message: `Aider session "${externalId}" contains turns without token footers; tokens were estimated from character counts.`,
      sourceFile: normSourcePath,
    };
    sessionWarnings.push(estWarning);
    resultWarnings.push(estWarning);
  }

  const endedAt = turns[turns.length - 1]?.timestamp ?? startedAt;
  const costSource: CostSource = hasReportedCost ? 'reported' : 'unpriced';

  return {
    id: sha256Id(`aider:${externalId}`),
    externalId,
    agent: 'aider',
    projectPath,
    projectName: deriveProjectName(projectPath),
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
      accuracy,
    },
    costUsd: totalCostUsd,
    accuracy,
    costSource,
    sourceFiles: [normSourcePath],
    warnings: sessionWarnings,
  };
}

async function parseChatHistoryMarkdown(
  source: DiscoveredSource,
  ctx: ParseContext,
): Promise<ParseResult> {
  const normSourcePath = ctx.normalizePath(source.path);
  const projectPath = ctx.normalizePath(path.dirname(source.path));
  const warnings: ParseWarning[] = [];

  let content: string;
  try {
    content = await fsp.readFile(source.path, 'utf8');
  } catch (err) {
    warnings.push({
      parserId: 'aider',
      code: 'io-error',
      message: err instanceof Error ? err.message : String(err),
      sourceFile: normSourcePath,
    });
    return { sessions: [], warnings };
  }

  if (!content.trim()) {
    return { sessions: [], warnings };
  }

  const lines = content.split(/\r?\n/);

  interface RawSessionBlock {
    startedAt: string;
    lines: string[];
  }

  const rawSessions: RawSessionBlock[] = [];
  let currentBlock: RawSessionBlock | null = null;

  for (const line of lines) {
    const headerMatch = line.match(/^#\s*aider\s+chat\s+started\s+at\s+(.+?)\s*$/i);
    if (headerMatch) {
      const startedAt =
        parseAiderTimestamp(headerMatch[1]) ?? new Date(source.mtimeMs).toISOString();
      currentBlock = { startedAt, lines: [] };
      rawSessions.push(currentBlock);
      continue;
    }

    if (currentBlock) {
      currentBlock.lines.push(line);
    }
  }

  if (rawSessions.length === 0) {
    return { sessions: [], warnings };
  }

  const sessions: Session[] = [];

  for (let sIdx = 0; sIdx < rawSessions.length; sIdx += 1) {
    const block = rawSessions[sIdx]!;
    const rawTurns: RawPromptTurn[] = [];

    let activeModel: string | undefined;
    let pendingReads: ToolCall[] = [];
    const pendingReadTargets = new Set<string>();
    let currentTurn: RawPromptTurn | null = null;
    let collectingPromptHeader = false;
    let sawTokenFooterForCurrentTurn = false;

    for (const line of block.lines) {
      const promptMatch = line.match(/^####\s+(.*)$/);
      if (promptMatch) {
        const promptChunk = promptMatch[1]!.trim();
        if (currentTurn && collectingPromptHeader) {
          if (promptChunk) {
            currentTurn.promptLines.push(promptChunk);
          }
        } else {
          currentTurn = {
            promptLines: promptChunk ? [promptChunk] : [],
            responseLines: [],
            prePromptReads: pendingReads,
            model: activeModel,
          };
          pendingReads = [];
          pendingReadTargets.clear();
          rawTurns.push(currentTurn);
          collectingPromptHeader = true;
          sawTokenFooterForCurrentTurn = false;
        }
        continue;
      }

      if (currentTurn) {
        if (collectingPromptHeader && !line.trim()) {
          // Blank line separates #### prompt header from assistant response
          collectingPromptHeader = false;
          continue;
        }
        collectingPromptHeader = false;

        if (sawTokenFooterForCurrentTurn) {
          const detectedModel = parseModelLine(line);
          if (detectedModel) {
            activeModel = detectedModel;
          }
          const preReads = extractFileReadSignals(line, ctx.normalizePath);
          if (preReads.length > 0) {
            appendReadSignals(preReads, pendingReads, `pending-${sIdx}`, pendingReadTargets);
          }
          continue;
        }

        currentTurn.responseLines.push(line);
        if (parseTokenFooterLine(line)) {
          sawTokenFooterForCurrentTurn = true;
        }
      } else {
        const detectedModel = parseModelLine(line);
        if (detectedModel) {
          activeModel = detectedModel;
        }
        const preReads = extractFileReadSignals(line, ctx.normalizePath);
        if (preReads.length > 0) {
          appendReadSignals(preReads, pendingReads, `pending-${sIdx}`, pendingReadTargets);
        }
      }
    }

    if (rawTurns.length === 0) {
      continue;
    }

    const sourceHash = sha256Id(normSourcePath).slice(0, 12);
    const externalId = `aider-${sourceHash}#${sIdx}`;
    const sessionStartMs = Date.parse(block.startedAt);
    const turns: Turn[] = [];
    let runningModel = activeModel ?? 'unknown';

    for (let tIdx = 0; tIdx < rawTurns.length; tIdx += 1) {
      const built = buildTurnFromRaw(
        rawTurns[tIdx]!,
        tIdx,
        externalId,
        sessionStartMs,
        runningModel,
        ctx,
      );
      runningModel = built.nextModel;
      turns.push(built.turn);
    }

    const session = finalizeSession(
      externalId,
      projectPath,
      normSourcePath,
      block.startedAt,
      turns,
      [],
      warnings,
    );
    sessions.push(session);
  }

  return { sessions, warnings };
}

function pickString(
  objs: Array<Record<string, unknown>>,
  keys: string[],
): string | undefined {
  for (const obj of objs) {
    for (const key of keys) {
      const val = obj[key];
      if (typeof val === 'string' && val.trim()) {
        return val.trim();
      }
    }
  }
  return undefined;
}

function pickFiniteNumber(
  objs: Array<Record<string, unknown>>,
  keys: string[],
): number | undefined {
  for (const obj of objs) {
    for (const key of keys) {
      const val = obj[key];
      if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
        return val;
      }
    }
  }
  return undefined;
}

async function parseAnalyticsJsonl(
  source: DiscoveredSource,
  ctx: ParseContext,
): Promise<ParseResult> {
  const normSourcePath = ctx.normalizePath(source.path);
  const projectPath = ctx.normalizePath(path.dirname(source.path));
  const warnings: ParseWarning[] = [];

  const seedsBySession = new Map<string, AnalyticsTurnSeed[]>();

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
          parserId: 'aider',
          code: 'malformed-line',
          message: `Malformed JSON at line ${lineNumber}`,
          sourceFile: normSourcePath,
          line: lineNumber,
        });
        continue;
      }

      if (!isRecord(record)) {
        warnings.push({
          parserId: 'aider',
          code: 'malformed-line',
          message: `Expected JSON object at line ${lineNumber}`,
          sourceFile: normSourcePath,
          line: lineNumber,
        });
        continue;
      }

      const props = isRecord(record.properties) ? record.properties : undefined;
      const searchObjs = props ? [props, record] : [record];

      const rawInput = pickFiniteNumber(searchObjs, [
        'prompt_tokens',
        'input_tokens',
        'sent_tokens',
        'tokens_sent',
      ]);
      const rawOutput = pickFiniteNumber(searchObjs, [
        'completion_tokens',
        'output_tokens',
        'received_tokens',
        'tokens_received',
      ]);
      const rawCacheRead = pickFiniteNumber(searchObjs, [
        'cache_read_tokens',
        'cache_read_input_tokens',
        'cached_tokens',
      ]);
      const rawCacheWrite = pickFiniteNumber(searchObjs, [
        'cache_creation_tokens',
        'cache_write_tokens',
        'cache_creation_input_tokens',
      ]);
      const reportedCostUsd = pickFiniteNumber(searchObjs, [
        'message_cost',
        'total_cost',
        'cost_usd',
        'cost',
      ]);
      const promptText = pickString(searchObjs, ['prompt', 'user_message', 'message']);
      const responseText = pickString(searchObjs, ['response', 'assistant_message', 'completion']);

      const hasTokenFields = rawInput !== undefined || rawOutput !== undefined;
      const isMessageEvent =
        hasTokenFields ||
        reportedCostUsd !== undefined ||
        (record.event === 'message_send' && (promptText !== undefined || responseText !== undefined));

      if (!isMessageEvent) {
        continue;
      }

      let tokens: TokenUsage;
      if (hasTokenFields) {
        const input = Math.floor(rawInput ?? 0);
        const output = Math.floor(rawOutput ?? 0);
        const cacheRead = Math.floor(rawCacheRead ?? 0);
        const cacheWrite = Math.floor(rawCacheWrite ?? 0);
        tokens = {
          input,
          output,
          cacheRead,
          cacheWrite,
          total: input + output + cacheRead + cacheWrite,
          accuracy: 'exact',
        };
      } else {
        const estInput = ctx.estimateTokensFromChars(promptText?.length ?? 0);
        const estOutput = ctx.estimateTokensFromChars(responseText?.length ?? 0);
        tokens = {
          input: estInput,
          output: estOutput,
          cacheRead: 0,
          cacheWrite: 0,
          total: estInput + estOutput,
          accuracy: 'estimated',
        };
      }

      const sessionKey =
        pickString(searchObjs, ['session_id', 'sessionId', 'run_id']) ?? 'default';
      const model =
        pickString(searchObjs, ['main_model', 'model', 'edit_format_model']) ?? 'unknown';
      const timestamp =
        parseAiderTimestamp(props?.timestamp ?? record.timestamp ?? record.time ?? record.created_at);

      let list = seedsBySession.get(sessionKey);
      if (!list) {
        list = [];
        seedsBySession.set(sessionKey, list);
      }
      list.push({
        timestamp,
        model,
        ...(promptText ? { promptPreview: truncateText(promptText, MAX_PROMPT_PREVIEW_CHARS) } : {}),
        tokens,
        ...(reportedCostUsd !== undefined ? { reportedCostUsd } : {}),
      });
    }
  } catch (err) {
    warnings.push({
      parserId: 'aider',
      code: 'io-error',
      message: err instanceof Error ? err.message : String(err),
      sourceFile: normSourcePath,
    });
    return { sessions: [], warnings };
  } finally {
    rl.close();
    stream.destroy();
  }

  if (seedsBySession.size === 0) {
    return { sessions: [], warnings };
  }

  const sessions: Session[] = [];
  const fallbackIso = new Date(source.mtimeMs).toISOString();
  const baseWarnings = [...warnings];

  const sourceHash = sha256Id(normSourcePath).slice(0, 12);
  for (const [sessionKey, seeds] of seedsBySession.entries()) {
    const externalId = `aider-${sourceHash}#${sessionKey}`;
    const firstTs = seeds.find((s) => s.timestamp)?.timestamp ?? fallbackIso;
    const baseMs = Date.parse(firstTs);

    const turns: Turn[] = seeds.map((seed, idx) => {
      const ts = seed.timestamp ?? new Date(baseMs + idx * 1000).toISOString();
      const costSource: CostSource = seed.reportedCostUsd !== undefined ? 'reported' : 'unpriced';
      return {
        id: `${externalId}-turn-${idx}`,
        index: idx,
        promptGroupId: `${externalId}-pg-${idx}`,
        timestamp: ts,
        model: seed.model,
        ...(seed.promptPreview !== undefined ? { promptPreview: seed.promptPreview } : {}),
        tokens: seed.tokens,
        ...(seed.reportedCostUsd !== undefined ? { reportedCostUsd: seed.reportedCostUsd } : {}),
        costUsd: seed.reportedCostUsd ?? 0,
        costSource,
        toolCalls: [],
      };
    });

    const session = finalizeSession(
      externalId,
      projectPath,
      normSourcePath,
      turns[0]!.timestamp,
      turns,
      baseWarnings,
      warnings,
    );
    sessions.push(session);
  }

  return { sessions, warnings };
}

async function scanDirForAiderSources(
  dir: string,
  depth: number,
  visitedDirs: Set<string>,
  out: DiscoveredSource[],
): Promise<void> {
  let canonicalDir: string;
  try {
    canonicalDir = await fsp.realpath(dir);
  } catch {
    canonicalDir = path.resolve(dir);
  }

  const visitKey = canonicalDir.toLowerCase();
  if (visitedDirs.has(visitKey)) {
    return;
  }
  visitedDirs.add(visitKey);

  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  let hasHistory = false;
  let hasAnalytics = false;
  const subdirs: string[] = [];

  for (const entry of entries) {
    if (entry.isFile()) {
      if (entry.name === CHAT_HISTORY_FILENAME) {
        hasHistory = true;
      } else if (entry.name === ANALYTICS_FILENAME) {
        hasAnalytics = true;
      }
    } else if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) {
      subdirs.push(path.join(dir, entry.name));
    }
  }

  // Per directory, discover at most one primary source to prevent double-counting.
  const primaryFile = hasHistory ? CHAT_HISTORY_FILENAME : hasAnalytics ? ANALYTICS_FILENAME : null;
  if (primaryFile) {
    const fullPath = path.join(dir, primaryFile);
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

  if (depth < MAX_DISCOVERY_DEPTH) {
    for (const subdir of subdirs) {
      await scanDirForAiderSources(subdir, depth + 1, visitedDirs, out);
    }
  }
}

export const aiderParser: AgentParser = {
  id: 'aider',
  displayName: 'Aider',
  description: 'Aider repo-local chat history (.aider.chat.history.md / .aider.analytics.jsonl)',

  defaultLocations(): string[] {
    return [CHAT_HISTORY_FILENAME, ANALYTICS_FILENAME];
  },

  async discover(opts: DiscoverOptions): Promise<DiscoveredSource[]> {
    const roots = opts.scanDirs.length > 0 ? opts.scanDirs : [process.cwd()];
    const visitedDirs = new Set<string>();
    const sources: DiscoveredSource[] = [];

    for (const root of roots) {
      await scanDirForAiderSources(root, 0, visitedDirs, sources);
    }

    sources.sort((a, b) => a.path.localeCompare(b.path));
    return sources;
  },

  async parse(source: DiscoveredSource, ctx: ParseContext): Promise<ParseResult> {
    if (path.basename(source.path).toLowerCase() === ANALYTICS_FILENAME) {
      return parseAnalyticsJsonl(source, ctx);
    }
    return parseChatHistoryMarkdown(source, ctx);
  },
};
