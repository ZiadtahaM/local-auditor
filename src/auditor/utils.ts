import crypto from 'node:crypto';
import { normalizePath } from '../core/paths.js';
import type { Accuracy, AuditFinding, AuditRuleId, Severity, Turn } from '../core/types.js';

export interface CanonicalTarget {
  key: string;
  display: string;
}

/**
 * Normalizes a file path target for cross-platform comparison.
 * Windows drive paths (`c:/...`) and paths originating with backslashes are
 * compared case-insensitively so `C:\repo\src\Auth.ts` and `c:/repo/src/auth.ts` match.
 */
export function canonicalizeFileTarget(rawTarget: string | undefined): CanonicalTarget | null {
  if (!rawTarget) {
    return null;
  }

  const trimmed = rawTarget.trim();
  if (!trimmed) {
    return null;
  }

  const hadBackslash = trimmed.includes('\\');
  const normalized = normalizePath(trimmed);
  if (!normalized) {
    return null;
  }

  const isWindows = hadBackslash || /^[a-z]:\//.test(normalized);
  const canonical = isWindows ? normalized.toLowerCase() : normalized;

  return {
    key: canonical,
    display: canonical,
  };
}

function looksLikePath(target: string): boolean {
  return (
    target.includes('/') ||
    target.includes('\\') ||
    /^[A-Za-z]:(?:\/|\\|$)/.test(target) ||
    target.startsWith('.')
  );
}

/**
 * Canonicalizes any tool target (file path or command/query string) into a
 * stable deduplication key and clean display string.
 */
export function canonicalizeTarget(rawTarget: string | undefined): CanonicalTarget | null {
  if (!rawTarget) {
    return null;
  }

  const trimmed = rawTarget.trim();
  if (!trimmed) {
    return null;
  }

  if (looksLikePath(trimmed)) {
    return canonicalizeFileTarget(trimmed);
  }

  const collapsed = trimmed.replace(/\s+/g, ' ');
  return {
    key: collapsed,
    display: collapsed,
  };
}

export function canonicalizeTargetKey(rawTarget: string | undefined): string {
  return canonicalizeTarget(rawTarget)?.key ?? '';
}

export function sortTurns(turns: Turn[]): Turn[] {
  return [...turns].sort((a, b) => a.index - b.index);
}

export function uniqueTurnIndices(turns: Turn[]): number[] {
  return Array.from(new Set(turns.map((t) => t.index))).sort((a, b) => a - b);
}

export function resolveTurnsAccuracy(turns: Turn[]): Accuracy {
  return turns.some((t) => t.tokens.accuracy === 'estimated') ? 'estimated' : 'exact';
}

export function makeFindingId(
  sessionId: string,
  ruleId: AuditRuleId,
  targetKey: string,
  turnIndices: number[],
): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${sessionId}\0${ruleId}\0${targetKey}\0${turnIndices.join(',')}`)
    .digest('hex')
    .slice(0, 12);
  return `finding-${hash}`;
}

const SEVERITY_RANK: Record<Severity, number> = {
  info: 0,
  warn: 1,
  critical: 2,
};

export function compareFindingsPriority(a: AuditFinding, b: AuditFinding): number {
  return (
    b.estimatedWastedUsd - a.estimatedWastedUsd ||
    b.estimatedWastedTokens - a.estimatedWastedTokens ||
    SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
    b.occurrences - a.occurrences ||
    a.sessionId.localeCompare(b.sessionId) ||
    a.ruleId.localeCompare(b.ruleId) ||
    a.id.localeCompare(b.id)
  );
}
