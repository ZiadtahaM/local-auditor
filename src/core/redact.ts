import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { normalizePath } from './paths.js';
import type {
  AuditFinding,
  NormalizedAction,
  ParseWarning,
  Session,
  ToolCall,
  Turn,
} from './types.js';

const PATH_ALIAS_RE = /^\[project-\d+\]$/;
const SESSION_NAME_PREFIX = '__session__:';
const PROJECT_NAME_PREFIX = '__name__:';

interface RedactionContext {
  redactedPath: string;
  redactedName: string;
  projectPathReplacements: Array<[string, string]>;
  pathReplacements: Array<[string, string]>;
  nameReplacements: Array<[string, string]>;
}

function shortHash(value: string, length: number = 8): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, length);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function countPathAliases(aliasMap: Map<string, string>): number {
  let count = 0;
  for (const val of aliasMap.values()) {
    if (PATH_ALIAS_RE.test(val)) {
      count += 1;
    }
  }
  return count;
}

function buildSortedProjectAliasMap(sessions: Session[]): Map<string, string> {
  const aliasMap = new Map<string, string>();
  const uniquePaths = Array.from(
    new Set(sessions.map((s) => normalizePath(s.projectPath) || 'unknown')),
  ).sort();

  uniquePaths.forEach((normPath, idx) => {
    aliasMap.set(normPath, `[project-${idx + 1}]`);
  });

  return aliasMap;
}

function getOrAssignProjectAliases(
  projectPath: string,
  projectName: string,
  sessionId: string,
  aliasMap: Map<string, string>,
): { redactedPath: string; redactedName: string } {
  const normPath = normalizePath(projectPath) || 'unknown';

  let redactedPath = aliasMap.get(normPath);
  if (!redactedPath) {
    const nextIndex = countPathAliases(aliasMap) + 1;
    redactedPath = `[project-${nextIndex}]`;
    aliasMap.set(normPath, redactedPath);
  }

  const redactedName = `project-${shortHash(normPath, 6)}`;
  aliasMap.set(`${SESSION_NAME_PREFIX}${sessionId}`, redactedName);
  if (projectName) {
    aliasMap.set(`${PROJECT_NAME_PREFIX}${projectName}`, redactedName);
  }

  return { redactedPath, redactedName };
}

function maskEncodedClaudeProjectSegments(text: string): string {
  return text.replace(
    /([/\\]\.claude[/\\]projects[/\\])((?:-|~|[A-Za-z]--)[^/\\\s'"`,;)]+)/gi,
    (_full, prefix: string, encodedDir: string) => `${prefix}project-${shortHash(encodedDir, 6)}`,
  );
}

/**
 * Scrubs API keys, bearer/JWT tokens, PEM private keys, URL credentials, and
 * key=value secret assignments from arbitrary log or error strings.
 */
export function scrubSecrets(text: string): string {
  return text
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      '[redacted-secret]',
    )
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@'"]+:[^/\s@'"]+)@/gi, '$1[redacted-secret]@')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi, '$1[redacted-secret]')
    .replace(/\b(Basic\s+)[A-Za-z0-9+/=]{12,}/gi, '$1[redacted-secret]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted-secret]')
    .replace(/\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-proj-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{20,})\b/g, '[redacted-secret]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[redacted-secret]')
    .replace(/\b(?:AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16,}|ASIA[0-9A-Z]{16,}|xox[baprs]-[0-9A-Za-z-]{12,})\b/g, '[redacted-secret]')
    .replace(
      /((?:--?(?:api[-_]?key|token|secret|password|passwd|auth[-_]?token|private[-_]?key)|[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY))\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;)'"]+)/gi,
      '$1[redacted-secret]',
    );
}

/**
 * Scrubs Windows, macOS, and Linux home-directory prefixes and encoded Claude project
 * directory segments from arbitrary text.
 */
export function scrubHomePrefixes(text: string): string {
  const scrubbedHomes = text
    .replace(/[A-Za-z]:\\Users\\[^\\/\s'"`,;)]+/gi, '~')
    .replace(/[A-Za-z]:\/Users\/[^/\s'"`,;)]+/gi, '~')
    .replace(/\/Users\/[^/\s'"`,;)]+/g, '~')
    .replace(/\/home\/[^/\s'"`,;)]+/g, '~');

  return maskEncodedClaudeProjectSegments(scrubbedHomes);
}

/**
 * Replaces home directory, username, and encoded `.claude/projects/<encoded-dir>` segments
 * in file paths with `~` and deterministic `project-<hash>` aliases.
 */
export function redactSourcePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return '';
  }

  let redacted: string;
  const winHomeMatch = trimmed.match(/^[A-Za-z]:[\\/]Users[\\/][^\\/]+(.*)$/i);
  const macHomeMatch = trimmed.match(/^\/Users\/[^/]+(.*)$/);
  const linuxHomeMatch = trimmed.match(/^\/home\/[^/]+(.*)$/);

  if (winHomeMatch) {
    redacted = `~${(winHomeMatch[1] ?? '').replace(/\\/g, '/')}`;
  } else if (macHomeMatch) {
    redacted = `~${macHomeMatch[1] ?? ''}`;
  } else if (linuxHomeMatch) {
    redacted = `~${linuxHomeMatch[1] ?? ''}`;
  } else {
    const normalized = normalizePath(trimmed);
    const currentHome = normalizePath(os.homedir());
    if (currentHome && normalized.toLowerCase().startsWith(currentHome.toLowerCase())) {
      const suffix = normalized.slice(currentHome.length);
      redacted = suffix === '' || suffix.startsWith('/') ? `~${suffix}` : normalized;
    } else {
      redacted = normalized;
    }
  }

  redacted = maskEncodedClaudeProjectSegments(redacted);
  return redacted.replace(/\/(?:[A-Za-z]--Users-|-(?:Users|home)-)[^-/]+/gi, '/~');
}

function isMultiTokenShellCommand(trimmed: string): boolean {
  if (!/\s/.test(trimmed)) {
    return false;
  }

  // CLI flags (e.g. "--token=secret", "-f", "--")
  if (/(?:^|\s)(?:-[A-Za-z0-9_]|--[A-Za-z0-9_-]|--(?:\s|$))/.test(trimmed)) {
    return true;
  }

  // Shell operators, subshells, redirections, or quotes
  if (/[|;&`<>]|[$][(]|["']/.test(trimmed)) {
    return true;
  }

  // Inline env/argument key=value tokens
  if (/(?:^|\s)[^\s/\\]*=\S*/.test(trimmed)) {
    return true;
  }

  const firstToken = trimmed.split(/\s+/, 1)[0] ?? '';
  if (
    !firstToken.includes('/') &&
    !firstToken.includes('\\') &&
    !/^[A-Za-z]:/.test(firstToken) &&
    !firstToken.startsWith('.')
  ) {
    return true;
  }

  // Script or binary path invoked with arguments
  if (
    /\.(?:exe|sh|bash|zsh|bat|cmd|ps1|py|js|mjs|cjs|ts)$/i.test(firstToken) ||
    /(?:^|\/)(?:s?bin)\/[^/]+$/i.test(firstToken.replace(/\\/g, '/'))
  ) {
    return true;
  }

  return false;
}

function looksLikePath(target: string): boolean {
  const trimmed = target.trim();
  if (!trimmed) {
    return false;
  }
  if (isMultiTokenShellCommand(trimmed)) {
    return false;
  }
  return (
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    /^[A-Za-z]:/.test(trimmed) ||
    trimmed.startsWith('.')
  );
}

function redactTarget(rawTarget: string, action?: NormalizedAction | 'auto'): string {
  const trimmed = rawTarget.trim();
  if (!trimmed) {
    return trimmed;
  }

  if (action === 'shell') {
    return `cmd-${shortHash(trimmed, 8)}`;
  }

  if (action === 'search' && !looksLikePath(trimmed)) {
    return `search-${shortHash(trimmed, 8)}`;
  }

  if (action === 'auto' && !looksLikePath(trimmed)) {
    return `cmd-${shortHash(trimmed, 8)}`;
  }

  const normalized = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
  const base = path.posix.basename(normalized);
  if (!base || base === '.' || base === '..') {
    return '<repo>/.../[path]';
  }
  return `<repo>/.../${base}`;
}

function addPathVariants(
  pairs: Array<[string, string]>,
  rawPath: string,
  replacement: string,
): void {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === 'unknown') {
    return;
  }

  pairs.push([trimmed, replacement]);
  const collapsed = trimmed.replace(/\s+/g, ' ');
  if (collapsed !== trimmed) {
    pairs.push([collapsed, replacement]);
  }

  const norm = normalizePath(trimmed);
  if (norm) {
    pairs.push([norm, replacement]);
    if (/^[a-z]:\//.test(norm)) {
      const upperDrive = norm[0]!.toUpperCase() + norm.slice(1);
      pairs.push([upperDrive, replacement]);
      pairs.push([norm.replace(/\//g, '\\'), replacement]);
      pairs.push([upperDrive.replace(/\//g, '\\'), replacement]);
    }
  }
}

function addBoundaryNameReplacement(
  pairs: Array<[string, string]>,
  projectName: string,
  redactedName: string,
): void {
  const trimmed = projectName.trim();
  if (
    trimmed.length >= 3 &&
    trimmed !== 'unknown' &&
    trimmed !== redactedName &&
    !/^project-[a-f0-9]+$/i.test(trimmed)
  ) {
    pairs.push([trimmed, redactedName]);
  }
}

function dedupeAndSortReplacements(pairs: Array<[string, string]>): Array<[string, string]> {
  const byFrom = new Map<string, string>();
  for (const [from, to] of pairs) {
    if (from.length > 0 && from !== to && !byFrom.has(from)) {
      byFrom.set(from, to);
    }
  }
  return Array.from(byFrom.entries()).sort((a, b) => b[0].length - a[0].length);
}

function scrubEmbeddedPaths(
  text: string,
  pathReplacements: Array<[string, string]>,
  nameReplacements: Array<[string, string]> = [],
): string {
  let result = text;

  for (const [from, to] of dedupeAndSortReplacements(pathReplacements)) {
    if (result.includes(from)) {
      result = result.split(from).join(to);
    }
  }

  result = scrubHomePrefixes(result);

  // Scrub any remaining Windows drive paths outside home directories that were not matched above.
  result = result.replace(/[A-Za-z]:(?:\\|\/)[^\s'"`,;)]+/g, (rawDrivePath) => {
    const norm = rawDrivePath.replace(/\\/g, '/').replace(/\/+$/, '');
    const base = path.posix.basename(norm);
    return base && base !== '.' && base !== '..' ? `<path>/.../${base}` : '<path>';
  });

  for (const [from, to] of dedupeAndSortReplacements(nameReplacements)) {
    if (from.length < 3) {
      continue;
    }
    const re = new RegExp(
      `(?<![A-Za-z0-9_-])${escapeRegExp(from)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9]{1,8}(?![A-Za-z0-9]))`,
      'g',
    );
    result = result.replace(re, to);
  }

  result = scrubSecrets(result);

  return result;
}

function redactIdentifier(
  rawId: string,
  pathReplacements: Array<[string, string]>,
  nameReplacements: Array<[string, string]>,
): string {
  const scrubbed = scrubEmbeddedPaths(rawId, pathReplacements, nameReplacements);
  if (
    rawId.includes('/') ||
    rawId.includes('\\') ||
    /^[A-Za-z]:/.test(rawId) ||
    scrubbed.includes('/') ||
    scrubbed.includes('\\')
  ) {
    return `id-${shortHash(rawId, 12)}`;
  }
  return scrubbed;
}

function redactFileLocation(
  rawFilePath: string,
  pathReplacements: Array<[string, string]>,
  nameReplacements: Array<[string, string]>,
): string {
  const homeRedacted = redactSourcePath(rawFilePath);
  const scrubbed = scrubEmbeddedPaths(homeRedacted, pathReplacements, nameReplacements);
  if (/^(?:[A-Za-z]:\/|\/)/.test(scrubbed)) {
    const norm = normalizePath(scrubbed);
    const dir = path.posix.dirname(norm);
    const base = path.posix.basename(norm);
    return `[path-${shortHash(dir, 6)}]/${base || '[file]'}`;
  }
  return scrubbed;
}

function buildSessionRedactionContext(
  session: Session,
  aliasMap: Map<string, string>,
): RedactionContext {
  const { redactedPath, redactedName } = getOrAssignProjectAliases(
    session.projectPath,
    session.projectName,
    session.id,
    aliasMap,
  );

  const projectPathReplacements: Array<[string, string]> = [];
  if (session.projectPath && session.projectPath !== 'unknown') {
    addPathVariants(projectPathReplacements, session.projectPath, redactedPath);
    const homeRedactedProj = redactSourcePath(session.projectPath);
    if (homeRedactedProj && homeRedactedProj !== session.projectPath) {
      addPathVariants(projectPathReplacements, homeRedactedProj, redactedPath);
    }
  }

  const nameReplacements: Array<[string, string]> = [];
  addBoundaryNameReplacement(nameReplacements, session.projectName, redactedName);

  const pathReplacements: Array<[string, string]> = [...projectPathReplacements];
  for (const sourceFile of session.sourceFiles) {
    const redactedSource = redactFileLocation(sourceFile, projectPathReplacements, nameReplacements);
    addPathVariants(pathReplacements, sourceFile, redactedSource);
  }

  return {
    redactedPath,
    redactedName,
    projectPathReplacements,
    pathReplacements,
    nameReplacements,
  };
}

function redactToolCall(
  toolCall: ToolCall,
  pathReplacements: Array<[string, string]>,
  nameReplacements: Array<[string, string]>,
): ToolCall {
  const nextTarget =
    toolCall.target !== undefined
      ? redactTarget(toolCall.target, toolCall.normalizedAction)
      : undefined;

  const toolReplacements = [...pathReplacements];
  if (toolCall.target && nextTarget) {
    addPathVariants(toolReplacements, toolCall.target, nextTarget);
  }

  return {
    ...toolCall,
    id: redactIdentifier(toolCall.id, pathReplacements, nameReplacements),
    target: nextTarget,
    errorSnippet:
      toolCall.errorSnippet !== undefined
        ? scrubEmbeddedPaths(toolCall.errorSnippet, toolReplacements, nameReplacements)
        : undefined,
  };
}

function redactTurn(
  turn: Turn,
  pathReplacements: Array<[string, string]>,
  nameReplacements: Array<[string, string]>,
): Turn {
  return {
    ...turn,
    id: redactIdentifier(turn.id, pathReplacements, nameReplacements),
    ...(turn.promptGroupId !== undefined
      ? {
          promptGroupId: redactIdentifier(turn.promptGroupId, pathReplacements, nameReplacements),
        }
      : {}),
    promptPreview: turn.promptPreview !== undefined ? '[redacted]' : undefined,
    toolCalls: turn.toolCalls.map((tc) => redactToolCall(tc, pathReplacements, nameReplacements)),
  };
}

function redactWarning(
  warning: ParseWarning,
  pathReplacements: Array<[string, string]>,
  nameReplacements: Array<[string, string]>,
): ParseWarning {
  const messageReplacements = [...pathReplacements];
  let redactedSourceFile: string | undefined;

  if (warning.sourceFile !== undefined) {
    redactedSourceFile = redactFileLocation(warning.sourceFile, pathReplacements, nameReplacements);
    addPathVariants(messageReplacements, warning.sourceFile, redactedSourceFile);
  }

  return {
    ...warning,
    sourceFile: redactedSourceFile,
    message: scrubEmbeddedPaths(warning.message, messageReplacements, nameReplacements),
  };
}

function buildTargetActionLookup(sessions: Session[]): Map<string, NormalizedAction> {
  const lookup = new Map<string, NormalizedAction>();
  for (const session of sessions) {
    for (const turn of session.turns) {
      for (const tc of turn.toolCalls) {
        if (!tc.target) {
          continue;
        }
        const candidates = [
          tc.target.trim(),
          tc.target.trim().replace(/\s+/g, ' '),
          normalizePath(tc.target),
          normalizePath(tc.target).toLowerCase(),
        ];
        for (const candidate of candidates) {
          if (!candidate) {
            continue;
          }
          const perTurnKey = `${session.id}\0${turn.index}\0${candidate}`;
          if (!lookup.has(perTurnKey)) {
            lookup.set(perTurnKey, tc.normalizedAction);
          }
          const sessionKey = `${session.id}\0*\0${candidate}`;
          if (!lookup.has(sessionKey)) {
            lookup.set(sessionKey, tc.normalizedAction);
          }
        }
      }
    }
  }
  return lookup;
}

function resolveFindingActionHint(
  finding: AuditFinding,
  lookup: Map<string, NormalizedAction>,
): NormalizedAction | 'auto' {
  if (finding.ruleId === 'repeated-file-read') {
    return 'read';
  }
  if (!finding.target) {
    return 'auto';
  }

  const trimmed = finding.target.trim();
  const candidates = [
    trimmed,
    trimmed.replace(/\s+/g, ' '),
    normalizePath(trimmed),
    normalizePath(trimmed).toLowerCase(),
  ];

  for (const turnIndex of finding.turnIndices) {
    for (const candidate of candidates) {
      const hit = lookup.get(`${finding.sessionId}\0${turnIndex}\0${candidate}`);
      if (hit) {
        return hit;
      }
    }
  }

  for (const candidate of candidates) {
    const hit = lookup.get(`${finding.sessionId}\0*\0${candidate}`);
    if (hit) {
      return hit;
    }
  }

  return 'auto';
}

/**
 * Redacts sensitive local paths, project identifiers, prompt previews, tool targets,
 * warnings, and path-like identifiers from a single Session while preserving
 * deterministic project aliases across sessions.
 */
export function redactSession(
  session: Session,
  aliasMap: Map<string, string> = new Map(),
): Session {
  const ctx = buildSessionRedactionContext(session, aliasMap);

  return {
    ...session,
    externalId: redactIdentifier(session.externalId, ctx.pathReplacements, ctx.nameReplacements),
    ...(session.parentExternalId !== undefined
      ? {
          parentExternalId: redactIdentifier(
            session.parentExternalId,
            ctx.pathReplacements,
            ctx.nameReplacements,
          ),
        }
      : {}),
    projectPath: ctx.redactedPath,
    projectName: ctx.redactedName,
    turns: session.turns.map((turn) =>
      redactTurn(turn, ctx.pathReplacements, ctx.nameReplacements),
    ),
    sourceFiles: session.sourceFiles.map((file) =>
      redactFileLocation(file, ctx.projectPathReplacements, ctx.nameReplacements),
    ),
    warnings: session.warnings.map((w) =>
      redactWarning(w, ctx.pathReplacements, ctx.nameReplacements),
    ),
  };
}

/**
 * Redacts project names, targets, and embedded file paths from an AuditFinding.
 */
export function redactFinding(
  finding: AuditFinding,
  aliasMap: Map<string, string> = new Map(),
  extraReplacements: Array<[string, string]> = [],
  actionHint?: NormalizedAction | 'auto',
  extraNameReplacements: Array<[string, string]> = [],
): AuditFinding {
  const mappedName =
    aliasMap.get(`${SESSION_NAME_PREFIX}${finding.sessionId}`) ??
    aliasMap.get(`${PROJECT_NAME_PREFIX}${finding.projectName}`) ??
    `project-${shortHash(finding.projectName, 6)}`;

  const resolvedAction: NormalizedAction | 'auto' =
    actionHint ?? (finding.ruleId === 'repeated-file-read' ? 'read' : 'auto');
  const redactedTarget =
    finding.target !== undefined ? redactTarget(finding.target, resolvedAction) : undefined;

  const pathReplacements: Array<[string, string]> = [...extraReplacements];
  if (finding.target && redactedTarget) {
    addPathVariants(pathReplacements, finding.target, redactedTarget);
  }

  const nameReplacements: Array<[string, string]> = [...extraNameReplacements];
  addBoundaryNameReplacement(nameReplacements, finding.projectName, mappedName);

  return {
    ...finding,
    projectName: mappedName,
    target: redactedTarget,
    title: scrubEmbeddedPaths(finding.title, pathReplacements, nameReplacements),
    summary: scrubEmbeddedPaths(finding.summary, pathReplacements, nameReplacements),
    recommendation: scrubEmbeddedPaths(finding.recommendation, pathReplacements, nameReplacements),
  };
}

/**
 * Redacts standalone ParseWarnings using project path/name context derived from sessions
 * alongside home-directory and non-home absolute path scrubbing.
 */
export function redactStandaloneWarnings(
  warnings: ParseWarning[],
  rawSessions: Session[],
  redactedSessions?: Session[],
): ParseWarning[] {
  const pathReplacements: Array<[string, string]> = [];
  const nameReplacements: Array<[string, string]> = [];

  if (redactedSessions && redactedSessions.length === rawSessions.length) {
    for (let i = 0; i < rawSessions.length; i += 1) {
      const raw = rawSessions[i]!;
      const redacted = redactedSessions[i]!;
      const perSessionPaths: Array<[string, string]> = [];
      const perSessionNames: Array<[string, string]> = [];

      if (raw.projectPath && raw.projectPath !== 'unknown') {
        addPathVariants(perSessionPaths, raw.projectPath, redacted.projectPath);
        const homeProj = redactSourcePath(raw.projectPath);
        if (homeProj && homeProj !== raw.projectPath) {
          addPathVariants(perSessionPaths, homeProj, redacted.projectPath);
        }
      }
      addBoundaryNameReplacement(perSessionNames, raw.projectName, redacted.projectName);

      pathReplacements.push(...perSessionPaths);
      nameReplacements.push(...perSessionNames);

      for (let fIdx = 0; fIdx < raw.sourceFiles.length; fIdx += 1) {
        const rawSource = raw.sourceFiles[fIdx]!;
        const redSource =
          redacted.sourceFiles[fIdx] ??
          redactFileLocation(rawSource, perSessionPaths, perSessionNames);
        addPathVariants(pathReplacements, rawSource, redSource);
      }
    }
  } else {
    const aliasMap = buildSortedProjectAliasMap(rawSessions);
    for (const session of rawSessions) {
      const ctx = buildSessionRedactionContext(session, aliasMap);
      pathReplacements.push(...ctx.pathReplacements);
      nameReplacements.push(...ctx.nameReplacements);
    }
  }

  return warnings.map((w) => redactWarning(w, pathReplacements, nameReplacements));
}

/**
 * Redacts all sessions and findings together using deterministic sorted project aliases
 * so cross-session grouping stays intact without leaking raw paths or usernames.
 */
export function redactAll(
  sessions: Session[],
  findings: AuditFinding[],
): { sessions: Session[]; findings: AuditFinding[] } {
  const aliasMap = buildSortedProjectAliasMap(sessions);
  const actionLookup = buildTargetActionLookup(sessions);
  const contextBySessionId = new Map<string, RedactionContext>();

  const redactedSessions = sessions.map((session) => {
    const ctx = buildSessionRedactionContext(session, aliasMap);
    contextBySessionId.set(session.id, ctx);
    return {
      ...session,
      externalId: redactIdentifier(session.externalId, ctx.pathReplacements, ctx.nameReplacements),
      ...(session.parentExternalId !== undefined
        ? {
            parentExternalId: redactIdentifier(
              session.parentExternalId,
              ctx.pathReplacements,
              ctx.nameReplacements,
            ),
          }
        : {}),
      projectPath: ctx.redactedPath,
      projectName: ctx.redactedName,
      turns: session.turns.map((turn) =>
        redactTurn(turn, ctx.pathReplacements, ctx.nameReplacements),
      ),
      sourceFiles: session.sourceFiles.map((file) =>
        redactFileLocation(file, ctx.projectPathReplacements, ctx.nameReplacements),
      ),
      warnings: session.warnings.map((w) =>
        redactWarning(w, ctx.pathReplacements, ctx.nameReplacements),
      ),
    };
  });

  const redactedFindings = findings.map((finding) => {
    const ctx = contextBySessionId.get(finding.sessionId);
    const actionHint = resolveFindingActionHint(finding, actionLookup);
    return redactFinding(
      finding,
      aliasMap,
      ctx?.pathReplacements ?? [],
      actionHint,
      ctx?.nameReplacements ?? [],
    );
  });

  return {
    sessions: redactedSessions,
    findings: redactedFindings,
  };
}
