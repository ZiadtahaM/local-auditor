import type { AuditFinding, Session, Severity, Turn } from '../../core/types.js';
import {
  makeFindingId,
  resolveTurnsAccuracy,
  sortTurns,
  uniqueTurnIndices,
} from '../utils.js';

function hasMutationCall(turn: Turn): boolean {
  return turn.toolCalls.some(
    (tc) => tc.normalizedAction === 'edit' || tc.normalizedAction === 'write',
  );
}

/**
 * Rule 4: `expensive-turn`
 * Triggers when a single turn has `(costUsd >= 0.50 || tokens.total >= 50_000)`,
 * zero `'edit' | 'write'` tool calls, and `tokens.output < 300`.
 */
export function detectExpensiveTurns(session: Session): AuditFinding[] {
  const turns = sortTurns(session.turns);
  const offending = turns.filter(
    (turn) =>
      (turn.costUsd >= 0.5 || turn.tokens.total >= 50_000) &&
      !hasMutationCall(turn) &&
      turn.tokens.output < 300,
  );

  if (offending.length === 0) {
    return [];
  }

  let totalTokens = 0;
  let totalCostUsd = 0;
  let maxCostUsd = 0;

  for (const turn of offending) {
    totalTokens += turn.tokens.total;
    totalCostUsd += turn.costUsd;
    if (turn.costUsd > maxCostUsd) {
      maxCostUsd = turn.costUsd;
    }
  }

  const severity: Severity = maxCostUsd >= 1.5 ? 'critical' : 'warn';
  const turnIndices = uniqueTurnIndices(offending);

  return [
    {
      id: makeFindingId(session.id, 'expensive-turn', '', turnIndices),
      ruleId: 'expensive-turn',
      severity,
      sessionId: session.id,
      agent: session.agent,
      projectName: session.projectName,
      title:
        offending.length === 1
          ? `Expensive zero-edit turn ($${totalCostUsd.toFixed(2)})`
          : `${offending.length} expensive zero-edit turns ($${totalCostUsd.toFixed(2)})`,
      summary: `${offending.length} turn(s) spent $${totalCostUsd.toFixed(2)} (${totalTokens.toLocaleString('en-US')} tokens) with zero file edits/writes and < 300 output tokens.`,
      turnIndices,
      occurrences: offending.length,
      estimatedWastedTokens: Math.round(totalTokens * 0.75),
      estimatedWastedUsd: totalCostUsd * 0.75,
      accuracy: resolveTurnsAccuracy(offending),
      recommendation:
        'Use a lighter model or narrower search/read scope for exploratory steps that do not edit code.',
    },
  ];
}
