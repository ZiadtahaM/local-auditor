import type { AuditFinding, Session } from '../core/types.js';
import { detectContextBloat } from './rules/context-bloat.js';
import { detectExpensiveTurns } from './rules/expensive-turn.js';
import { detectRepeatedFileReads } from './rules/repeated-file-read.js';
import { detectRetryLoops } from './rules/retry-loop.js';
import { canonicalizeTargetKey, compareFindingsPriority } from './utils.js';

function deduplicateFindings(findings: AuditFinding[]): AuditFinding[] {
  const bestByKey = new Map<string, AuditFinding>();

  for (const finding of findings) {
    const targetKey = canonicalizeTargetKey(finding.target);
    const dedupeKey = `${finding.sessionId}\0${finding.ruleId}\0${targetKey}`;
    const existing = bestByKey.get(dedupeKey);
    if (!existing || compareFindingsPriority(finding, existing) < 0) {
      bestByKey.set(dedupeKey, finding);
    }
  }

  return Array.from(bestByKey.values()).sort(compareFindingsPriority);
}

/**
 * Evaluates a single session against all 4 deterministic waste & loop rules,
 * deduplicates per `(sessionId, ruleId, target)`, and sorts descending by
 * `estimatedWastedUsd`, then `estimatedWastedTokens`.
 */
export function auditSession(session: Session): AuditFinding[] {
  const rawFindings: AuditFinding[] = [
    ...detectRepeatedFileReads(session),
    ...detectRetryLoops(session),
    ...detectContextBloat(session),
    ...detectExpensiveTurns(session),
  ];

  return deduplicateFindings(rawFindings);
}

/**
 * Evaluates multiple sessions, deduplicating findings per `(sessionId, ruleId, target)`
 * and sorting descending by `estimatedWastedUsd`, then `estimatedWastedTokens`.
 */
export function auditSessions(sessions: Session[]): AuditFinding[] {
  const allFindings: AuditFinding[] = [];
  for (const session of sessions) {
    allFindings.push(...auditSession(session));
  }

  return deduplicateFindings(allFindings);
}
