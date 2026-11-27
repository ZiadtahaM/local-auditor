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

function shortHash(value: string, length: number = 8): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, length);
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

/**
 * Replaces home directory and username segments in file paths with `~`.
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

  return redacted.replace(/\/(?:[A-Za-z]--Users-|-(?:Users|home)-)[^-/]+/gi, '/~');
}

function looksLikePath(target: string): boolean {
  return (
    target.includes('/') ||
    target.includes('\\') ||
    /^[A-Za-z]:/.test(target) ||
    target.startsWith('.')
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

function scrubEmbeddedPaths(
  text: string,
  replacements: Array<[string, string]>,
): string {
  let result = text;

  const sorted = [...replacements]
    .filter(([from]) => from.length > 0)
    .sort((a, b) => b[0].length - a[0].length);

  for (const [from, to] of sorted) {
    if (result.includes(from)) {
      result = result.split(from).join(to);
    }
  }

  // Scrub any remaining Windows/macOS/Linux home directory prefixes.
  result = result
    .replace(/[A-Za-z]:\\Users\\[^\\/\s'"`,;)]+/gi, '~')
    .replace(/[A-Za-z]:\/Users\/[^/\s'"`,;)]+/gi, '~')
    .replace(/\/Users\/[^/\s'"`,;)]+/g, '~')
    .replace(/\/home\/[^/\s'"`,;)]+/g, '~');

  return result;
}

function redactToolCall(
  toolCall: ToolCall,
  replacements: Array<[string, string]>,
): ToolCall {
  const nextTarget =
    toolCall.target !== undefined
      ? redactTarget(toolCall.target, toolCall.normalizedAction)
      : undefined;

  const toolReplacements = [...replacements];
  if (toolCall.target && nextTarget) {
    toolReplacements.push([toolCall.target, nextTarget]);
    toolReplacements.push([normalizePath(toolCall.target), nextTarget]);
  }

  return {
    ...toolCall,
    target: nextTarget,
    errorSnippet:
      toolCall.errorSnippet !== undefined
        ? scrubEmbeddedPaths(toolCall.errorSnippet, toolReplacements)
        : undefined,
  };
}

function redactTurn(turn: Turn, replacements: Array<[string, string]>): Turn {
  return {
    ...turn,
    promptPreview: turn.promptPreview !== undefined ? '[redacted]' : undefined,
    toolCalls: turn.toolCalls.map((tc) => redactToolCall(tc, replacements)),
  };
}

function redactWarning(
  warning: ParseWarning,
  replacements: Array<[string, string]>,
): ParseWarning {
  return {
    ...warning,
    sourceFile:
      warning.sourceFile !== undefined ? redactSourcePath(warning.sourceFile) : undefined,
    message: scrubEmbeddedPaths(warning.message, replacements),
  };
}

/**
 * Redacts sensitive local paths, project identifiers, prompt previews, and tool targets
 * from a single Session while preserving deterministic project aliases across sessions.
 */
export function redactSession(
  session: Session,
  aliasMap: Map<string, string> = new Map(),
): Session {
  const { redactedPath, redactedName } = getOrAssignProjectAliases(
    session.projectPath,
    session.projectName,
    session.id,
    aliasMap,
  );

  const replacements: Array<[string, string]> = [];
  if (session.projectPath && session.projectPath !== 'unknown') {
    replacements.push([session.projectPath, redactedPath]);
    const normProjectPath = normalizePath(session.projectPath);
    if (normProjectPath) {
      replacements.push([normProjectPath, redactedPath]);
    }
  }
  for (const sourceFile of session.sourceFiles) {
    const redactedSource = redactSourcePath(sourceFile);
    replacements.push([sourceFile, redactedSource]);
    replacements.push([normalizePath(sourceFile), redactedSource]);
  }

  return {
    ...session,
    projectPath: redactedPath,
    projectName: redactedName,
    turns: session.turns.map((turn) => redactTurn(turn, replacements)),
    sourceFiles: session.sourceFiles.map((file) => {
      const homeRedacted = redactSourcePath(file);
      const sourceReplacements: Array<[string, string]> = [...replacements];
      if (session.projectPath && session.projectPath !== 'unknown') {
        sourceReplacements.push([redactSourcePath(session.projectPath), redactedPath]);
      }
      if (session.projectName && session.projectName !== 'unknown' && session.projectName.length >= 2) {
        sourceReplacements.push([session.projectName, redactedName]);
      }
      return scrubEmbeddedPaths(homeRedacted, sourceReplacements);
    }),
    warnings: session.warnings.map((w) => redactWarning(w, replacements)),
  };
}

/**
 * Redacts project names, targets, and embedded file paths from an AuditFinding.
 */
export function redactFinding(
  finding: AuditFinding,
  aliasMap: Map<string, string> = new Map(),
  extraReplacements: Array<[string, string]> = [],
): AuditFinding {
  const mappedName =
    aliasMap.get(`${SESSION_NAME_PREFIX}${finding.sessionId}`) ??
    aliasMap.get(`${PROJECT_NAME_PREFIX}${finding.projectName}`) ??
    `project-${shortHash(finding.projectName, 6)}`;

  const actionHint: NormalizedAction | 'auto' =
    finding.ruleId === 'repeated-file-read' ? 'read' : 'auto';
  const redactedTarget =
    finding.target !== undefined ? redactTarget(finding.target, actionHint) : undefined;

  const replacements: Array<[string, string]> = [...extraReplacements];
  if (finding.target && redactedTarget) {
    replacements.push([finding.target, redactedTarget]);
    replacements.push([normalizePath(finding.target), redactedTarget]);
  }

  return {
    ...finding,
    projectName: mappedName,
    target: redactedTarget,
    title: scrubEmbeddedPaths(finding.title, replacements),
    summary: scrubEmbeddedPaths(finding.summary, replacements),
    recommendation: scrubEmbeddedPaths(finding.recommendation, replacements),
  };
}

/**
 * Redacts all sessions and findings together using deterministic sorted project aliases
 * so cross-session grouping stays intact without leaking raw paths or usernames.
 */
export function redactAll(
  sessions: Session[],
  findings: AuditFinding[],
): { sessions: Session[]; findings: AuditFinding[] } {
  const aliasMap = new Map<string, string>();
  const uniquePaths = Array.from(
    new Set(sessions.map((s) => normalizePath(s.projectPath) || 'unknown')),
  ).sort();

  uniquePaths.forEach((normPath, idx) => {
    aliasMap.set(normPath, `[project-${idx + 1}]`);
  });

  const sessionReplacements = new Map<string, Array<[string, string]>>();
  const redactedSessions = sessions.map((session) => {
    const normProjectPath = normalizePath(session.projectPath) || 'unknown';
    const pathAlias = aliasMap.get(normProjectPath) ?? '[project-1]';
    const perSessionReplacements: Array<[string, string]> = [];
    if (session.projectPath && session.projectPath !== 'unknown') {
      perSessionReplacements.push([session.projectPath, pathAlias]);
      if (normProjectPath !== session.projectPath) {
        perSessionReplacements.push([normProjectPath, pathAlias]);
      }
    }
    sessionReplacements.set(session.id, perSessionReplacements);
    return redactSession(session, aliasMap);
  });

  const redactedFindings = findings.map((finding) =>
    redactFinding(finding, aliasMap, sessionReplacements.get(finding.sessionId) ?? []),
  );

  return {
    sessions: redactedSessions,
    findings: redactedFindings,
  };
}
