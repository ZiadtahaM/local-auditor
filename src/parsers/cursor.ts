import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  Accuracy,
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

export interface SqliteStatementLike {
  all(...params: unknown[]): unknown[];
}

export interface SqliteDatabaseLike {
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

export interface SqliteModuleLike {
  DatabaseSync: new (
    path: string,
    options?: { readOnly?: boolean },
  ) => SqliteDatabaseLike;
}

export interface CursorSqliteDeps {
  loadSqlite?: () => Promise<SqliteModuleLike>;
}

interface RawHeaderEntry {
  bubbleId?: unknown;
  type?: unknown;
}

interface RawComposerData {
  composerId?: unknown;
  createdAt?: unknown;
  modelConfig?: unknown;
  trackedGitRepos?: unknown;
  fullConversationHeadersOnly?: unknown;
  relevantFiles?: unknown;
  text?: unknown;
}

interface RawBubbleData {
  bubbleId?: unknown;
  type?: unknown;
  createdAt?: unknown;
  modelInfo?: unknown;
  tokenCount?: unknown;
  toolFormerData?: unknown;
  codeBlocks?: unknown;
  relevantFiles?: unknown;
  context?: unknown;
  text?: unknown;
}

interface KvRow {
  key: string;
  value: string;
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
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return new Date(raw).toISOString();
  }
  if (typeof raw !== 'string' || !raw.trim()) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const ms = Number(trimmed);
    if (Number.isFinite(ms)) {
      return new Date(ms).toISOString();
    }
  }
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) {
    return undefined;
  }
  return new Date(ms).toISOString();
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

function valueCharLength(value: unknown): number {
  if (typeof value === 'string') {
    return value.length;
  }
  if (value === undefined || value === null) {
    return 0;
  }
  try {
    return JSON.stringify(value).length;
  } catch {
    return 0;
  }
}

function decodeUriOrPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return '';
  }
  if (/^file:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      let decoded = decodeURIComponent(url.pathname);
      if (/^\/[A-Za-z]:/.test(decoded)) {
        decoded = decoded.slice(1);
      }
      return decoded;
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function deriveProjectName(projectPath: string): string {
  if (!projectPath || projectPath === 'unknown') {
    return 'unknown';
  }
  if (projectPath === 'cursor-workspace') {
    return 'cursor-workspace';
  }
  const base = path.posix.basename(projectPath);
  return base || projectPath;
}

function normalizeCursorToolAction(toolName: string): NormalizedAction {
  switch (toolName.toLowerCase()) {
    case 'read_file_v2':
    case 'read_file':
    case 'read_semsearch_files':
    case 'view_file':
      return 'read';
    case 'edit_file_v2':
    case 'edit_file':
    case 'search_replace':
    case 'apply_patch':
    case 'multi_edit':
      return 'edit';
    case 'write_file':
    case 'create_file':
      return 'write';
    case 'ripgrep_raw_search':
    case 'glob_file_search':
    case 'grep_search':
    case 'codebase_search':
    case 'list_dir':
    case 'file_search':
    case 'find_by_name':
      return 'search';
    case 'run_terminal_command_v2':
    case 'run_terminal_cmd':
    case 'run_terminal_command':
      return 'shell';
    default:
      return 'other';
  }
}

function extractFileArg(argsObj: Record<string, unknown> | undefined): string | undefined {
  if (!argsObj) {
    return undefined;
  }
  const candidates = [
    argsObj.target_file,
    argsObj.relative_workspace_path,
    argsObj.file_path,
    argsObj.path,
    argsObj.file,
    argsObj.targetFile,
    argsObj.relativeWorkspacePath,
    argsObj.filePath,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return undefined;
}

function extractCursorToolTarget(
  action: NormalizedAction,
  argsObj: Record<string, unknown> | undefined,
  normalizePath: (rawPath: string) => string,
): string | undefined {
  if (!argsObj) {
    return undefined;
  }

  if (action === 'shell') {
    const cmd =
      (typeof argsObj.command === 'string' && argsObj.command.trim()) ||
      (typeof argsObj.cmd === 'string' && argsObj.cmd.trim()) ||
      undefined;
    return cmd ? truncateText(cmd, MAX_COMMAND_TARGET_CHARS) : undefined;
  }

  const rawFile = extractFileArg(argsObj);

  if (action === 'read' || action === 'edit' || action === 'write') {
    return rawFile ? normalizePath(rawFile) : undefined;
  }

  if (action === 'search') {
    const query =
      (typeof argsObj.query === 'string' && argsObj.query.trim()) ||
      (typeof argsObj.pattern === 'string' && argsObj.pattern.trim()) ||
      (typeof argsObj.search_pattern === 'string' && argsObj.search_pattern.trim()) ||
      (typeof argsObj.glob_pattern === 'string' && argsObj.glob_pattern.trim()) ||
      (typeof argsObj.regex === 'string' && argsObj.regex.trim()) ||
      undefined;
    if (query) {
      return query;
    }
    const dir =
      (typeof argsObj.target_directory === 'string' && argsObj.target_directory.trim()) ||
      (typeof argsObj.directory === 'string' && argsObj.directory.trim()) ||
      rawFile;
    return dir ? normalizePath(dir) : undefined;
  }

  return rawFile ? normalizePath(rawFile) : undefined;
}

function parseToolCallEntry(
  rawTool: Record<string, unknown>,
  fallbackId: string,
  normalizePath: (rawPath: string) => string,
): { toolCall: ToolCall; argsChars: number; resultChars: number } {
  const id =
    typeof rawTool.toolCallId === 'string' && rawTool.toolCallId.trim()
      ? rawTool.toolCallId.trim()
      : fallbackId;
  const name =
    typeof rawTool.name === 'string' && rawTool.name.trim()
      ? rawTool.name.trim()
      : 'unknown';
  const normalizedAction = normalizeCursorToolAction(name);

  const parsedRawArgs = isRecord(rawTool.rawArgs)
    ? rawTool.rawArgs
    : tryParseJson(rawTool.rawArgs);
  const parsedParams = isRecord(rawTool.params)
    ? rawTool.params
    : tryParseJson(rawTool.params);

  const argsObj = isRecord(parsedRawArgs)
    ? parsedRawArgs
    : isRecord(parsedParams)
      ? parsedParams
      : undefined;

  const target = extractCursorToolTarget(normalizedAction, argsObj, normalizePath);

  const argsChars =
    rawTool.rawArgs !== undefined
      ? valueCharLength(rawTool.rawArgs)
      : valueCharLength(rawTool.params);
  const resultChars = valueCharLength(rawTool.result);

  const rawStatus =
    typeof rawTool.status === 'string' ? rawTool.status.trim().toLowerCase() : '';
  let status: ToolCall['status'] = 'unknown';
  if (rawStatus === 'error' || rawStatus === 'failed') {
    status = 'error';
  } else if (rawStatus === 'completed' || rawStatus === 'success' || rawStatus === 'ok') {
    status = 'ok';
  }

  const parsedResult = isRecord(rawTool.result)
    ? rawTool.result
    : tryParseJson(rawTool.result);
  const resultText =
    typeof rawTool.result === 'string'
      ? rawTool.result
      : rawTool.result !== undefined && rawTool.result !== null
        ? JSON.stringify(rawTool.result)
        : '';

  let errorBody = resultText;
  if (isRecord(parsedResult)) {
    const exitCode =
      typeof parsedResult.exitCode === 'number'
        ? parsedResult.exitCode
        : typeof parsedResult.exit_code === 'number'
          ? parsedResult.exit_code
          : undefined;
    if (
      parsedResult.isError === true ||
      parsedResult.is_error === true ||
      parsedResult.status === 'error' ||
      parsedResult.status === 'failed' ||
      parsedResult.success === false ||
      (exitCode !== undefined && exitCode !== 0)
    ) {
      status = 'error';
    }
    if (typeof parsedResult.error === 'string' && parsedResult.error.trim()) {
      status = 'error';
      errorBody = parsedResult.error;
    } else if (isRecord(parsedResult.error)) {
      status = 'error';
      errorBody = JSON.stringify(parsedResult.error);
    } else if (typeof parsedResult.stderr === 'string' && parsedResult.stderr.trim() && status === 'error') {
      errorBody = parsedResult.stderr;
    } else if (typeof parsedResult.message === 'string' && parsedResult.message.trim() && status === 'error') {
      errorBody = parsedResult.message;
    }
  } else if (resultText) {
    const exitMatch = resultText.match(
      /^(?:exit code|process exited with code)\s*:?\s*(\d+)/im,
    );
    if (exitMatch && Number(exitMatch[1]) !== 0) {
      status = 'error';
    } else if (/^(?:error:|failed to )/i.test(resultText.trim())) {
      status = 'error';
    }
  }

  if (status === 'unknown' && resultText.length > 0) {
    status = 'ok';
  }

  const toolCall: ToolCall = {
    id,
    name,
    normalizedAction,
    ...(target !== undefined ? { target } : {}),
    status,
    ...(argsChars > 0 ? { inputChars: argsChars } : {}),
    ...(resultChars > 0 ? { outputChars: resultChars } : {}),
    ...(status === 'error' && errorBody.trim()
      ? { errorSnippet: truncateText(errorBody, MAX_ERROR_SNIPPET_CHARS) }
      : {}),
  };

  return { toolCall, argsChars, resultChars };
}

function collectRelevantFileStrings(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim());
    } else if (isRecord(item)) {
      const candidate =
        (typeof item.path === 'string' && item.path.trim()) ||
        (typeof item.relativePath === 'string' && item.relativePath.trim()) ||
        (typeof item.fsPath === 'string' && item.fsPath.trim()) ||
        (typeof item.uri === 'string' && decodeUriOrPath(item.uri)) ||
        undefined;
      if (candidate) {
        out.push(candidate);
      }
    }
  }
  return out;
}

function extractTrackedRepoPath(
  trackedGitRepos: unknown,
  normalizePath: (rawPath: string) => string,
): string | undefined {
  const candidates: string[] = [];
  const pushItem = (item: unknown): void => {
    if (typeof item === 'string' && item.trim()) {
      candidates.push(decodeUriOrPath(item));
    } else if (isRecord(item)) {
      const raw =
        (typeof item.repoRootPath === 'string' && item.repoRootPath) ||
        (typeof item.rootPath === 'string' && item.rootPath) ||
        (typeof item.path === 'string' && item.path) ||
        (typeof item.fsPath === 'string' && item.fsPath) ||
        (typeof item.uri === 'string' && decodeUriOrPath(item.uri)) ||
        undefined;
      if (raw && raw.trim()) {
        candidates.push(raw.trim());
      }
    }
  };

  if (Array.isArray(trackedGitRepos)) {
    for (const item of trackedGitRepos) {
      pushItem(item);
    }
  } else if (isRecord(trackedGitRepos)) {
    for (const [key, value] of Object.entries(trackedGitRepos)) {
      pushItem(value);
      if (key.includes('/') || key.includes('\\')) {
        candidates.push(decodeUriOrPath(key));
      }
    }
  }

  for (const rawPath of candidates) {
    const norm = normalizePath(rawPath);
    if (norm) {
      return norm;
    }
  }
  return undefined;
}

function isAbsoluteNormalizedPath(normPath: string): boolean {
  return normPath.startsWith('/') || /^[a-z]:\//i.test(normPath);
}

function commonAncestorDir(absFilePaths: string[]): string | undefined {
  if (absFilePaths.length === 0) {
    return undefined;
  }

  const dirs = absFilePaths.map((p) => path.posix.dirname(p));
  const splitParts = dirs.map((d) => {
    const winMatch = d.match(/^([a-z]:)\/(.*)$/i);
    if (winMatch) {
      const rest = winMatch[2] ? winMatch[2].split('/').filter(Boolean) : [];
      return [winMatch[1]!.toLowerCase(), ...rest];
    }
    return ['/', ...d.split('/').filter(Boolean)];
  });

  const first = splitParts[0]!;
  let commonLen = first.length;
  for (let i = 1; i < splitParts.length; i += 1) {
    const parts = splitParts[i]!;
    commonLen = Math.min(commonLen, parts.length);
    for (let j = 0; j < commonLen; j += 1) {
      if (parts[j] !== first[j]) {
        commonLen = j;
        break;
      }
    }
  }

  // Require at least one segment beyond root ('/' or 'c:/')
  if (commonLen <= 1) {
    return undefined;
  }

  const prefix = first.slice(0, commonLen);
  if (prefix[0] === '/') {
    return `/${prefix.slice(1).join('/')}`;
  }
  return `${prefix[0]}/${prefix.slice(1).join('/')}`;
}

async function discoverWorkspaceFolders(
  dbPath: string,
  normalizePath: (rawPath: string) => string,
): Promise<string[]> {
  const userDir = path.dirname(path.dirname(dbPath));
  const wsStorageDir = path.join(userDir, 'workspaceStorage');
  let entries;
  try {
    entries = await fsp.readdir(wsStorageDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const folders: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const wsJsonPath = path.join(wsStorageDir, entry.name, 'workspace.json');
    try {
      const raw = await fsp.readFile(wsJsonPath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (isRecord(parsed) && typeof parsed.folder === 'string' && parsed.folder.trim()) {
        const norm = normalizePath(decodeUriOrPath(parsed.folder));
        if (norm) {
          folders.push(norm);
        }
      }
    } catch {
      // Ignore missing or unreadable workspace.json
    }
  }
  return folders;
}

function resolveProjectPath(
  composer: RawComposerData,
  fileCandidates: string[],
  workspaceFolders: string[],
  normalizePath: (rawPath: string) => string,
): string {
  const fromGit = extractTrackedRepoPath(composer.trackedGitRepos, normalizePath);
  if (fromGit) {
    return fromGit;
  }

  const normalizedCandidates = fileCandidates.map((p) => normalizePath(p)).filter(Boolean);
  const absPaths = normalizedCandidates.filter(isAbsoluteNormalizedPath);

  for (const absPath of absPaths) {
    const matchedFolder = workspaceFolders.find(
      (folder) => absPath === folder || absPath.startsWith(`${folder}/`),
    );
    if (matchedFolder) {
      return matchedFolder;
    }
  }

  const ancestor = commonAncestorDir(absPaths);
  if (ancestor) {
    return ancestor;
  }

  if (workspaceFolders.length === 1) {
    return workspaceFolders[0]!;
  }

  return 'cursor-workspace';
}

function isSqliteLockError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const record = err as { code?: unknown; errcode?: unknown; message?: unknown };
  const code = typeof record.code === 'string' ? record.code.toUpperCase() : '';
  const msg =
    err instanceof Error
      ? err.message.toLowerCase()
      : typeof record.message === 'string'
        ? record.message.toLowerCase()
        : String(err).toLowerCase();

  return (
    code.includes('SQLITE_BUSY') ||
    code.includes('SQLITE_LOCKED') ||
    msg.includes('sqlite_busy') ||
    msg.includes('sqlite_locked') ||
    msg.includes('database is locked') ||
    msg.includes('database table is locked')
  );
}

function decodeRowValue(rawValue: unknown): string | undefined {
  if (typeof rawValue === 'string') {
    return rawValue;
  }
  if (rawValue instanceof Uint8Array) {
    return Buffer.from(rawValue).toString('utf8');
  }
  return undefined;
}

function readCursorKvRows(db: SqliteDatabaseLike): KvRow[] {
  const tableCheck = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cursorDiskKV'",
    )
    .all();
  if (tableCheck.length === 0) {
    return [];
  }

  const rawRows = db
    .prepare(
      "SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%' OR key LIKE 'bubbleId:%'",
    )
    .all();

  const rows: KvRow[] = [];
  for (const row of rawRows) {
    if (!isRecord(row) || typeof row.key !== 'string') {
      continue;
    }
    const decoded = decodeRowValue(row.value);
    if (decoded === undefined) {
      continue;
    }
    rows.push({ key: row.key, value: decoded });
  }
  return rows;
}

async function copyFileIfExists(src: string, dest: string): Promise<void> {
  try {
    await fsp.copyFile(src, dest);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      throw err;
    }
  }
}

async function queryWithLockFallback(
  dbPath: string,
  normSourcePath: string,
  sqliteMod: SqliteModuleLike,
  warnings: ParseWarning[],
): Promise<KvRow[]> {
  let directDb: SqliteDatabaseLike | undefined;
  try {
    directDb = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
    return readCursorKvRows(directDb);
  } catch (err) {
    if (!isSqliteLockError(err)) {
      throw err;
    }
  } finally {
    if (directDb) {
      try {
        directDb.close();
      } catch {
        // Ignore close errors on failed direct handle
      }
    }
  }

  warnings.push({
    parserId: 'cursor',
    code: 'db-locked-fallback',
    message: `Cursor database "${normSourcePath}" is locked; read from a temporary copy.`,
    sourceFile: normSourcePath,
  });

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'local-auditor-cursor-'));
  await fsp.chmod(tmpDir, 0o700).catch(() => undefined);
  const cleanupSync = () => {
    try {
      fsSync.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on unexpected exit
    }
  };
  process.once('exit', cleanupSync);

  const tempDbPath = path.join(tmpDir, 'state.vscdb');
  try {
    await fsp.copyFile(dbPath, tempDbPath);
    await fsp.chmod(tempDbPath, 0o600).catch(() => undefined);
    await copyFileIfExists(`${dbPath}-wal`, `${tempDbPath}-wal`);
    await fsp.chmod(`${tempDbPath}-wal`, 0o600).catch(() => undefined);
    await copyFileIfExists(`${dbPath}-shm`, `${tempDbPath}-shm`);
    await fsp.chmod(`${tempDbPath}-shm`, 0o600).catch(() => undefined);

    let tempDb: SqliteDatabaseLike | undefined;
    try {
      tempDb = new sqliteMod.DatabaseSync(tempDbPath, { readOnly: true });
      return readCursorKvRows(tempDb);
    } finally {
      if (tempDb) {
        try {
          tempDb.close();
        } catch {
          // Ignore close errors on temp copy
        }
      }
    }
  } finally {
    process.off('exit', cleanupSync);
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
}

function buildOrderedBubbles(
  composer: RawComposerData,
  bubbleMap: Map<string, RawBubbleData>,
): Array<{ bubbleId: string; bubble: RawBubbleData }> {
  const ordered: Array<{ bubbleId: string; bubble: RawBubbleData }> = [];
  const seen = new Set<string>();

  if (Array.isArray(composer.fullConversationHeadersOnly)) {
    for (const rawHeader of composer.fullConversationHeadersOnly) {
      if (!isRecord(rawHeader)) {
        continue;
      }
      const header = rawHeader as RawHeaderEntry;
      if (typeof header.bubbleId !== 'string' || !header.bubbleId) {
        continue;
      }
      const bubble = bubbleMap.get(header.bubbleId);
      if (bubble && !seen.has(header.bubbleId)) {
        seen.add(header.bubbleId);
        ordered.push({ bubbleId: header.bubbleId, bubble });
      }
    }
  }

  const remaining: Array<{ bubbleId: string; bubble: RawBubbleData; tsMs: number }> = [];
  for (const [bubbleId, bubble] of bubbleMap.entries()) {
    if (seen.has(bubbleId)) {
      continue;
    }
    const iso = toIsoTimestamp(bubble.createdAt);
    const tsMs = iso ? Date.parse(iso) : Number.POSITIVE_INFINITY;
    remaining.push({ bubbleId, bubble, tsMs });
  }

  remaining.sort((a, b) => {
    if (a.tsMs !== b.tsMs) {
      return a.tsMs - b.tsMs;
    }
    return a.bubbleId.localeCompare(b.bubbleId);
  });

  for (const entry of remaining) {
    ordered.push({ bubbleId: entry.bubbleId, bubble: entry.bubble });
  }

  return ordered;
}

export async function parseCursorDatabase(
  source: DiscoveredSource,
  ctx: ParseContext,
  deps?: CursorSqliteDeps,
): Promise<ParseResult> {
  const normSourcePath = ctx.normalizePath(source.path);
  const warnings: ParseWarning[] = [];

  let sqliteMod: SqliteModuleLike;
  try {
    const loader = deps?.loadSqlite ?? (async () => (await import('node:sqlite')) as unknown as SqliteModuleLike);
    sqliteMod = await loader();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    warnings.push({
      parserId: 'cursor',
      code: 'missing-sqlite',
      message: `Cursor parser requires Node.js >=22.5.0 with node:sqlite support (${detail}); skipping Cursor database.`,
      sourceFile: normSourcePath,
    });
    return { sessions: [], warnings };
  }

  let kvRows: KvRow[];
  try {
    kvRows = await queryWithLockFallback(source.path, normSourcePath, sqliteMod, warnings);
  } catch (err) {
    warnings.push({
      parserId: 'cursor',
      code: 'io-error',
      message: err instanceof Error ? err.message : String(err),
      sourceFile: normSourcePath,
    });
    return { sessions: [], warnings };
  }

  const composers = new Map<string, RawComposerData>();
  const bubblesByComposer = new Map<string, Map<string, RawBubbleData>>();

  for (const row of kvRows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.value);
    } catch {
      warnings.push({
        parserId: 'cursor',
        code: 'malformed-line',
        message: `Malformed JSON payload for Cursor key "${row.key}".`,
        sourceFile: normSourcePath,
      });
      continue;
    }

    if (!isRecord(parsed)) {
      continue;
    }

    if (row.key.startsWith('composerData:')) {
      const composerId = row.key.slice('composerData:'.length);
      if (composerId) {
        composers.set(composerId, parsed as RawComposerData);
      }
      continue;
    }

    if (row.key.startsWith('bubbleId:')) {
      const rest = row.key.slice('bubbleId:'.length);
      const sep = rest.indexOf(':');
      if (sep <= 0) {
        continue;
      }
      const composerId = rest.slice(0, sep);
      const bubbleId = rest.slice(sep + 1);
      if (!composerId || !bubbleId) {
        continue;
      }
      let map = bubblesByComposer.get(composerId);
      if (!map) {
        map = new Map<string, RawBubbleData>();
        bubblesByComposer.set(composerId, map);
      }
      map.set(bubbleId, parsed as RawBubbleData);
    }
  }

  const allComposerIds = new Set<string>([
    ...composers.keys(),
    ...bubblesByComposer.keys(),
  ]);
  if (allComposerIds.size === 0) {
    return { sessions: [], warnings };
  }

  const workspaceFolders = await discoverWorkspaceFolders(source.path, ctx.normalizePath);
  const sessions: Session[] = [];

  for (const composerId of Array.from(allComposerIds).sort()) {
    const composer = composers.get(composerId) ?? {};
    const bubbleMap = bubblesByComposer.get(composerId) ?? new Map<string, RawBubbleData>();
    const orderedBubbles = buildOrderedBubbles(composer, bubbleMap);

    const composerModel =
      isRecord(composer.modelConfig) && typeof composer.modelConfig.modelName === 'string' && composer.modelConfig.modelName.trim()
        ? composer.modelConfig.modelName.trim()
        : 'unknown';
    const composerTs = toIsoTimestamp(composer.createdAt);
    const fallbackComposerText =
      typeof composer.text === 'string' && composer.text.trim() ? composer.text : '';

    const turns: Turn[] = [];
    const distinctModels = new Set<string>();
    const fileCandidates: string[] = [...collectRelevantFileStrings(composer.relevantFiles)];

    let promptSeq = 0;
    let currentPromptGroupId = `${composerId}-pg-0`;
    let pendingPromptPreview: string | undefined = fallbackComposerText
      ? truncateText(fallbackComposerText, MAX_PROMPT_PREVIEW_CHARS)
      : undefined;
    let pendingPromptChars = fallbackComposerText.length;
    let pendingUserContextChars = 0;

    let totalInput = 0;
    let totalOutput = 0;
    let totalCacheRead = 0;
    let totalCacheWrite = 0;
    let hasEstimatedTurn = false;

    for (const { bubbleId, bubble } of orderedBubbles) {
      fileCandidates.push(...collectRelevantFileStrings(bubble.relevantFiles));

      const bubbleType = typeof bubble.type === 'number' ? bubble.type : undefined;
      if (bubbleType === 1) {
        promptSeq += 1;
        currentPromptGroupId = `${composerId}-pg-${promptSeq}`;
        const userText = typeof bubble.text === 'string' ? bubble.text : '';
        pendingPromptPreview = userText.trim()
          ? truncateText(userText, MAX_PROMPT_PREVIEW_CHARS)
          : undefined;
        pendingPromptChars = userText.length;
        pendingUserContextChars =
          valueCharLength(bubble.relevantFiles) +
          valueCharLength(bubble.codeBlocks) +
          valueCharLength(bubble.context);
        continue;
      }

      if (bubbleType !== 2) {
        continue;
      }

      const model =
        isRecord(bubble.modelInfo) &&
        typeof bubble.modelInfo.modelName === 'string' &&
        bubble.modelInfo.modelName.trim()
          ? bubble.modelInfo.modelName.trim()
          : composerModel;
      distinctModels.add(model);

      const timestamp =
        toIsoTimestamp(bubble.createdAt) ??
        composerTs ??
        new Date(source.mtimeMs).toISOString();

      const toolEntries: Record<string, unknown>[] = [];
      if (Array.isArray(bubble.toolFormerData)) {
        for (const item of bubble.toolFormerData) {
          if (isRecord(item)) {
            toolEntries.push(item);
          }
        }
      } else if (isRecord(bubble.toolFormerData)) {
        toolEntries.push(bubble.toolFormerData);
      }

      const toolCalls: ToolCall[] = [];
      let totalToolArgsChars = 0;
      let totalToolResultChars = 0;
      for (let tIdx = 0; tIdx < toolEntries.length; tIdx += 1) {
        const { toolCall, argsChars, resultChars } = parseToolCallEntry(
          toolEntries[tIdx]!,
          `${bubbleId}-tool-${tIdx}`,
          ctx.normalizePath,
        );
        toolCalls.push(toolCall);
        totalToolArgsChars += argsChars;
        totalToolResultChars += resultChars;
        if (
          toolCall.target &&
          (toolCall.normalizedAction === 'read' ||
            toolCall.normalizedAction === 'edit' ||
            toolCall.normalizedAction === 'write')
        ) {
          fileCandidates.push(toolCall.target);
        }
      }

      const rawTokens = isRecord(bubble.tokenCount) ? bubble.tokenCount : undefined;
      const reportedInput = nonNegInt(rawTokens?.inputTokens);
      const reportedOutput = nonNegInt(rawTokens?.outputTokens);
      const reportedCacheRead = nonNegInt(rawTokens?.cacheReadTokens ?? rawTokens?.cacheRead);
      const reportedCacheWrite = nonNegInt(rawTokens?.cacheCreationTokens ?? rawTokens?.cacheWrite);

      let tokens: TokenUsage;
      if (reportedInput > 0 || reportedOutput > 0) {
        tokens = {
          input: reportedInput,
          output: reportedOutput,
          cacheRead: reportedCacheRead,
          cacheWrite: reportedCacheWrite,
          total: reportedInput + reportedOutput + reportedCacheRead + reportedCacheWrite,
          accuracy: 'exact',
        };
      } else {
        hasEstimatedTurn = true;
        const assistantTextChars = typeof bubble.text === 'string' ? bubble.text.length : 0;
        const assistantContextChars =
          valueCharLength(bubble.relevantFiles) + valueCharLength(bubble.context);
        const codeBlockChars = valueCharLength(bubble.codeBlocks);

        const inputChars =
          pendingPromptChars +
          pendingUserContextChars +
          assistantContextChars +
          totalToolResultChars;
        const outputChars = assistantTextChars + codeBlockChars + totalToolArgsChars;

        const estInput = ctx.estimateTokensFromChars(inputChars);
        const estOutput = ctx.estimateTokensFromChars(outputChars);
        tokens = {
          input: estInput,
          output: estOutput,
          cacheRead: 0,
          cacheWrite: 0,
          total: estInput + estOutput,
          accuracy: 'estimated',
        };
      }

      totalInput += tokens.input;
      totalOutput += tokens.output;
      totalCacheRead += tokens.cacheRead;
      totalCacheWrite += tokens.cacheWrite;

      turns.push({
        id: `${composerId}-${bubbleId}`,
        index: turns.length,
        promptGroupId: currentPromptGroupId,
        timestamp,
        model,
        ...(pendingPromptPreview !== undefined ? { promptPreview: pendingPromptPreview } : {}),
        tokens,
        costUsd: 0,
        costSource: 'pricing-table',
        toolCalls,
      });

      pendingPromptPreview = undefined;
      pendingPromptChars = 0;
      pendingUserContextChars = 0;
    }

    if (turns.length === 0) {
      continue;
    }

    const sessionAccuracy: Accuracy = hasEstimatedTurn ? 'estimated' : 'exact';
    const sessionWarnings: ParseWarning[] = [];
    if (hasEstimatedTurn) {
      const estWarning: ParseWarning = {
        parserId: 'cursor',
        code: 'estimated-tokens',
        message: `Cursor composer "${composerId}" contains turns with zeroed/missing tokenCount; tokens were estimated deterministically from character counts.`,
        sourceFile: normSourcePath,
      };
      sessionWarnings.push(estWarning);
      warnings.push(estWarning);
    }

    const projectPath = resolveProjectPath(
      composer,
      fileCandidates,
      workspaceFolders,
      ctx.normalizePath,
    );
    const projectName = deriveProjectName(projectPath);

    const startedAt = composerTs ?? turns[0]!.timestamp;
    const endedAt = turns[turns.length - 1]!.timestamp;

    const id = crypto
      .createHash('sha256')
      .update(`cursor:${composerId}`)
      .digest('hex')
      .slice(0, 24);

    sessions.push({
      id,
      externalId: composerId,
      agent: 'cursor',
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
        accuracy: sessionAccuracy,
      },
      costUsd: 0,
      accuracy: sessionAccuracy,
      costSource: 'pricing-table',
      sourceFiles: [normSourcePath],
      warnings: sessionWarnings,
    });
  }

  return { sessions, warnings };
}

export const cursorParser: AgentParser = {
  id: 'cursor',
  displayName: 'Cursor',
  description: 'Cursor IDE composer transcripts from globalStorage/state.vscdb',

  defaultLocations(
    platform: NodeJS.Platform,
    env: NodeJS.ProcessEnv,
    homeDir: string,
  ): string[] {
    if (platform === 'win32') {
      const appData = env.APPDATA?.trim() || path.win32.join(homeDir, 'AppData', 'Roaming');
      return [path.win32.join(appData, 'Cursor', 'User', 'globalStorage', 'state.vscdb')];
    }

    if (platform === 'darwin') {
      return [
        path.posix.join(
          homeDir,
          'Library',
          'Application Support',
          'Cursor',
          'User',
          'globalStorage',
          'state.vscdb',
        ),
      ];
    }

    const xdgConfig = env.XDG_CONFIG_HOME?.trim() || path.posix.join(homeDir, '.config');
    return [path.posix.join(xdgConfig, 'Cursor', 'User', 'globalStorage', 'state.vscdb')];
  },

  async discover(opts: DiscoverOptions): Promise<DiscoveredSource[]> {
    const candidates = this.defaultLocations(opts.platform, opts.env, opts.homeDir);
    const sources: DiscoveredSource[] = [];

    for (const candidate of candidates) {
      try {
        const stat = await fsp.stat(candidate);
        if (stat.isFile()) {
          sources.push({
            path: candidate,
            kind: 'sqlite',
            mtimeMs: stat.mtimeMs,
            size: stat.size,
          });
        }
      } catch {
        // Ignore missing or inaccessible state.vscdb
      }
    }

    return sources;
  },

  async parse(source: DiscoveredSource, ctx: ParseContext): Promise<ParseResult> {
    return parseCursorDatabase(source, ctx);
  },
};
