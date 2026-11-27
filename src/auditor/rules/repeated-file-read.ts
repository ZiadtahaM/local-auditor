import type { AuditFinding, Session, Severity, Turn } from '../../core/types.js';
import {
  canonicalizeFileTarget,
  makeFindingId,
  resolveTurnsAccuracy,
  sortTurns,
  uniqueTurnIndices,
} from '../utils.js';

interface ReadHit {
  turn: Turn;
  toolCallCount: number;
  displayTarget: string;
}

function buildRepeatedReadFinding(
  session: Session,
  targetKey: string,
  streak: ReadHit[],
): AuditFinding {
  const targetDisplay = streak[0]!.displayTarget;
  const redundant = streak.slice(1);

  let wastedTokensRaw = 0;
  let wastedUsd = 0;
  for (const hit of redundant) {
    const share = 1 / hit.toolCallCount;
    wastedTokensRaw += (hit.turn.tokens.input + hit.turn.tokens.cacheRead) * share;
    wastedUsd += hit.turn.costUsd * share;
  }

  const estimatedWastedTokens = Math.round(wastedTokensRaw);
  const severity: Severity =
    streak.length >= 5 || estimatedWastedTokens >= 25_000 ? 'critical' : 'warn';

  const streakTurns = streak.map((hit) => hit.turn);
  const turnIndices = uniqueTurnIndices(streakTurns);

  return {
    id: makeFindingId(session.id, 'repeated-file-read', targetKey, turnIndices),
    ruleId: 'repeated-file-read',
    severity,
    sessionId: session.id,
    agent: session.agent,
    projectName: session.projectName,
    title: `Repeated file read (${streak.length}x): ${targetDisplay}`,
    summary: `Read ${targetDisplay} ${streak.length} times across turns ${turnIndices.join(', ')} without an intervening edit or write.`,
    turnIndices,
    target: targetDisplay,
    occurrences: streak.length,
    estimatedWastedTokens,
    estimatedWastedUsd: wastedUsd,
    accuracy: resolveTurnsAccuracy(streakTurns),
    recommendation: `Keep ${targetDisplay} in context or summarize relevant sections instead of re-reading it before editing.`,
  };
}

/**
 * Rule 1: `repeated-file-read`
 * Triggers when the same normalized file path is read >= 3 times in a session
 * without an intervening edit or write on that file.
 */
export function detectRepeatedFileReads(session: Session): AuditFinding[] {
  const turns = sortTurns(session.turns);
  const activeStreaks = new Map<string, ReadHit[]>();
  const findings: AuditFinding[] = [];

  const flushStreak = (targetKey: string): void => {
    const streak = activeStreaks.get(targetKey);
    if (streak && streak.length >= 3) {
      findings.push(buildRepeatedReadFinding(session, targetKey, streak));
    }
    activeStreaks.delete(targetKey);
  };

  for (const turn of turns) {
    const toolCallCount = Math.max(1, turn.toolCalls.length);
    for (const tc of turn.toolCalls) {
      const canonical = canonicalizeFileTarget(tc.target);
      if (!canonical) {
        continue;
      }

      if (tc.normalizedAction === 'read') {
        const list = activeStreaks.get(canonical.key);
        const hit: ReadHit = {
          turn,
          toolCallCount,
          displayTarget: canonical.display,
        };
        if (list) {
          list.push(hit);
        } else {
          activeStreaks.set(canonical.key, [hit]);
        }
      } else if (
        (tc.normalizedAction === 'edit' || tc.normalizedAction === 'write') &&
        tc.status !== 'error'
      ) {
        flushStreak(canonical.key);
      }
    }
  }

  for (const targetKey of Array.from(activeStreaks.keys())) {
    flushStreak(targetKey);
  }

  return findings;
}
