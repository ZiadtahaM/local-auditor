import type { AuditFinding, Session, Severity, Turn } from '../../core/types.js';
import {
  makeFindingId,
  resolveTurnsAccuracy,
  sortTurns,
  uniqueTurnIndices,
} from '../utils.js';

function getContextTokens(turn: Turn): number {
  return turn.tokens.input + turn.tokens.cacheRead;
}

function computeMedian(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Rule 3: `context-bloat`
 * Triggers when a turn has `(input + cacheRead) >= 100_000` AND either:
 * - `(input + cacheRead) >= 3 * sessionMedianContext` (for sessions with >= 4 turns), OR
 * - >= 5 consecutive turns have `cacheRead / (input + cacheRead) > 0.85` while `output < 500`.
 */
export function detectContextBloat(session: Session): AuditFinding[] {
  const turns = sortTurns(session.turns);
  if (turns.length === 0) {
    return [];
  }

  const findings: AuditFinding[] = [];

  // 3A: High-context spike relative to session median (>= 4 turns)
  if (turns.length >= 4) {
    const medianContext = computeMedian(turns.map(getContextTokens));
    const spikeTurns = turns.filter((turn) => {
      const ctx = getContextTokens(turn);
      return ctx >= 100_000 && ctx >= 3 * medianContext;
    });

    if (spikeTurns.length > 0) {
      let maxCtx = 0;
      let wastedTokensRaw = 0;
      let wastedUsd = 0;

      for (const turn of spikeTurns) {
        const ctx = getContextTokens(turn);
        if (ctx > maxCtx) {
          maxCtx = ctx;
        }
        const excess = Math.max(0, ctx - 2 * medianContext);
        wastedTokensRaw += excess;
        if (turn.tokens.total > 0) {
          wastedUsd += Math.min(turn.costUsd, (excess / turn.tokens.total) * turn.costUsd);
        }
      }

      const severity: Severity = maxCtx >= 200_000 ? 'critical' : 'warn';
      const turnIndices = uniqueTurnIndices(spikeTurns);

      findings.push({
        id: makeFindingId(session.id, 'context-bloat', 'spike', turnIndices),
        ruleId: 'context-bloat',
        severity,
        sessionId: session.id,
        agent: session.agent,
        projectName: session.projectName,
        title: `Context bloat spike (${Math.round(maxCtx / 1_000)}k context tokens)`,
        summary: `${spikeTurns.length} turn(s) reached up to ${maxCtx.toLocaleString('en-US')} context tokens (>= 3x session median of ${Math.round(medianContext).toLocaleString('en-US')}).`,
        turnIndices,
        occurrences: spikeTurns.length,
        estimatedWastedTokens: Math.round(wastedTokensRaw),
        estimatedWastedUsd: wastedUsd,
        accuracy: resolveTurnsAccuracy(spikeTurns),
        recommendation:
          'Avoid attaching large generated files or lockfiles; start a fresh session or scope file context tightly.',
      });
    }
  }

  // 3B: Stalled high-context cache-read streak (>= 5 consecutive turns)
  let currentStreak: Turn[] = [];
  const streaks: Turn[][] = [];
  const flushStreak = (): void => {
    if (currentStreak.length >= 5) {
      streaks.push(currentStreak);
    }
    currentStreak = [];
  };

  for (const turn of turns) {
    const ctx = getContextTokens(turn);
    const isStalledHighContext =
      ctx >= 100_000 &&
      turn.tokens.cacheRead / ctx > 0.85 &&
      turn.tokens.output < 500;

    if (isStalledHighContext) {
      currentStreak.push(turn);
    } else {
      flushStreak();
    }
  }
  flushStreak();

  for (const streak of streaks) {
    let maxCtx = 0;
    let totalCtx = 0;
    let totalContextCostUsd = 0;

    for (const turn of streak) {
      const ctx = getContextTokens(turn);
      if (ctx > maxCtx) {
        maxCtx = ctx;
      }
      totalCtx += ctx;
      if (turn.tokens.total > 0) {
        totalContextCostUsd += Math.min(turn.costUsd, (ctx / turn.tokens.total) * turn.costUsd);
      }
    }

    const severity: Severity = streak.length >= 8 || maxCtx >= 200_000 ? 'critical' : 'warn';
    const turnIndices = uniqueTurnIndices(streak);

    findings.push({
      id: makeFindingId(session.id, 'context-bloat', 'stalled-streak', turnIndices),
      ruleId: 'context-bloat',
      severity,
      sessionId: session.id,
      agent: session.agent,
      projectName: session.projectName,
      title: `Stalled high-context loop (${streak.length} turns)`,
      summary: `${streak.length} consecutive turns held >= 100k context with > 85% cache reads and < 500 output tokens.`,
      turnIndices,
      occurrences: streak.length,
      estimatedWastedTokens: Math.round(totalCtx * 0.5),
      estimatedWastedUsd: totalContextCostUsd * 0.5,
      accuracy: resolveTurnsAccuracy(streak),
      recommendation:
        'Compact or reset the conversation context when the agent stalls across repeated high-cache turns.',
    });
  }

  return findings;
}
