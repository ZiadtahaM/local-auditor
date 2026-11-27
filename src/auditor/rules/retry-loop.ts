import type { AuditFinding, NormalizedAction, Session, Severity, ToolCall, Turn } from '../../core/types.js';
import {
  canonicalizeTarget,
  makeFindingId,
  resolveTurnsAccuracy,
  sortTurns,
  uniqueTurnIndices,
} from '../utils.js';

interface ToolOccurrence {
  seq: number;
  turnPos: number;
  turn: Turn;
  toolCall: ToolCall;
  action: NormalizedAction;
  targetKey: string;
  targetDisplay: string;
}

function estimateRepeatedTurnsWaste(
  turnsInOrder: Turn[],
  occurrences: number,
): { wastedTokens: number; wastedUsd: number } {
  const uniqueTurns: Turn[] = [];
  const seen = new Set<number>();
  for (const turn of turnsInOrder) {
    if (!seen.has(turn.index)) {
      seen.add(turn.index);
      uniqueTurns.push(turn);
    }
  }
  uniqueTurns.sort((a, b) => a.index - b.index);

  if (uniqueTurns.length > 1) {
    let wastedTokens = 0;
    let wastedUsd = 0;
    for (const turn of uniqueTurns.slice(1)) {
      wastedTokens += turn.tokens.total;
      wastedUsd += turn.costUsd;
    }
    return { wastedTokens, wastedUsd };
  }

  const singleTurn = uniqueTurns[0];
  if (!singleTurn || occurrences <= 1) {
    return { wastedTokens: 0, wastedUsd: 0 };
  }

  const share = Math.min(1, (occurrences - 1) / Math.max(1, singleTurn.toolCalls.length));
  return {
    wastedTokens: Math.round(singleTurn.tokens.total * share),
    wastedUsd: singleTurn.costUsd * share,
  };
}

function pickRepresentativeTarget(streak: Array<{ turn: Turn; toolCall: ToolCall }>): {
  key: string;
  display: string;
} {
  const counts = new Map<string, { count: number; display: string }>();
  for (const item of streak) {
    const canonical = canonicalizeTarget(item.toolCall.target);
    if (!canonical) {
      continue;
    }
    const existing = counts.get(canonical.key);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(canonical.key, { count: 1, display: canonical.display });
    }
  }

  let best: { key: string; display: string; count: number } | null = null;
  for (const [key, info] of counts.entries()) {
    if (!best || info.count > best.count) {
      best = { key, display: info.display, count: info.count };
    }
  }

  if (best) {
    return { key: best.key, display: best.display };
  }

  const fallback = streak[0]!.toolCall.name || 'tool-error';
  return { key: fallback, display: fallback };
}

function buildRetryFinding(
  session: Session,
  turns: Turn[],
  occurrences: number,
  targetKey: string,
  targetDisplay: string,
  reason: string,
): AuditFinding {
  const severity: Severity = occurrences >= 5 ? 'critical' : 'warn';
  const turnIndices = uniqueTurnIndices(turns);
  const { wastedTokens, wastedUsd } = estimateRepeatedTurnsWaste(turns, occurrences);

  return {
    id: makeFindingId(session.id, 'retry-loop', targetKey, turnIndices),
    ruleId: 'retry-loop',
    severity,
    sessionId: session.id,
    agent: session.agent,
    projectName: session.projectName,
    title: `Retry loop (${occurrences}x): ${targetDisplay}`,
    summary: `${reason} across turns ${turnIndices.join(', ')}.`,
    turnIndices,
    target: targetDisplay,
    occurrences,
    estimatedWastedTokens: wastedTokens,
    estimatedWastedUsd: wastedUsd,
    accuracy: resolveTurnsAccuracy(turns),
    recommendation: `Inspect the failing output for ${targetDisplay} and modify code or inputs before retrying.`,
  };
}

/**
 * Rule 2: `retry-loop`
 * Triggers on either:
 * - >= 3 consecutive tool calls with `status === 'error'`, OR
 * - the same `(normalizedAction, normalizedTarget)` repeated >= 3 times within a
 *   5-turn sliding window without intervening edit/write progress.
 */
export function detectRetryLoops(session: Session): AuditFinding[] {
  const turns = sortTurns(session.turns);
  const findings: AuditFinding[] = [];

  // 2A: Consecutive error tool calls (>= 3)
  let errorStreak: Array<{ turn: Turn; toolCall: ToolCall }> = [];
  const flushErrorStreak = (): void => {
    if (errorStreak.length >= 3) {
      const target = pickRepresentativeTarget(errorStreak);
      findings.push(
        buildRetryFinding(
          session,
          errorStreak.map((item) => item.turn),
          errorStreak.length,
          target.key,
          target.display,
          `${errorStreak.length} consecutive failing tool calls on ${target.display}`,
        ),
      );
    }
    errorStreak = [];
  };

  // Collect sequence events for 2B sliding-window check
  let seq = 0;
  const progressSeqs: number[] = [];
  const groupedOccurrences = new Map<string, ToolOccurrence[]>();

  for (let turnPos = 0; turnPos < turns.length; turnPos += 1) {
    const turn = turns[turnPos]!;
    for (const tc of turn.toolCalls) {
      const currentSeq = seq;
      seq += 1;

      if (tc.status === 'error') {
        errorStreak.push({ turn, toolCall: tc });
      } else {
        flushErrorStreak();
      }

      if (
        (tc.normalizedAction === 'edit' || tc.normalizedAction === 'write') &&
        tc.status !== 'error'
      ) {
        progressSeqs.push(currentSeq);
      }

      const canonical = canonicalizeTarget(tc.target);
      if (!canonical) {
        continue;
      }

      // Non-error reads are handled by `repeated-file-read`; successful edits/writes are progress.
      const isRetryCandidate =
        tc.status === 'error' ||
        (tc.normalizedAction !== 'read' &&
          tc.normalizedAction !== 'edit' &&
          tc.normalizedAction !== 'write');

      if (!isRetryCandidate) {
        continue;
      }

      const groupKey = `${tc.normalizedAction}\0${canonical.key}`;
      const occ: ToolOccurrence = {
        seq: currentSeq,
        turnPos,
        turn,
        toolCall: tc,
        action: tc.normalizedAction,
        targetKey: canonical.key,
        targetDisplay: canonical.display,
      };
      const existing = groupedOccurrences.get(groupKey);
      if (existing) {
        existing.push(occ);
      } else {
        groupedOccurrences.set(groupKey, [occ]);
      }
    }
  }
  flushErrorStreak();

  // 2B: Same (normalizedAction, normalizedTarget) >= 3 times within a 5-turn sliding window without progress
  for (const occurrences of groupedOccurrences.values()) {
    if (occurrences.length < 3) {
      continue;
    }

    // Split into contiguous no-progress segments broken by any successful edit/write
    const segments: ToolOccurrence[][] = [];
    let currentSegment: ToolOccurrence[] = [occurrences[0]!];
    let progressIdx = 0;

    for (let i = 1; i < occurrences.length; i += 1) {
      const prev = occurrences[i - 1]!;
      const curr = occurrences[i]!;
      while (progressIdx < progressSeqs.length && progressSeqs[progressIdx]! <= prev.seq) {
        progressIdx += 1;
      }
      const hasInterveningProgress =
        progressIdx < progressSeqs.length && progressSeqs[progressIdx]! < curr.seq;

      if (hasInterveningProgress) {
        segments.push(currentSegment);
        currentSegment = [curr];
      } else {
        currentSegment.push(curr);
      }
    }
    segments.push(currentSegment);

    for (const segment of segments) {
      if (segment.length < 3) {
        continue;
      }

      const qualifyingIntervals: Array<[number, number]> = [];
      let right = 0;
      for (let left = 0; left < segment.length; left += 1) {
        while (
          right + 1 < segment.length &&
          segment[right + 1]!.turnPos - segment[left]!.turnPos < 5
        ) {
          right += 1;
        }
        if (right - left + 1 >= 3) {
          const prevInterval = qualifyingIntervals[qualifyingIntervals.length - 1];
          if (prevInterval && left <= prevInterval[1]) {
            prevInterval[1] = Math.max(prevInterval[1], right);
          } else {
            qualifyingIntervals.push([left, right]);
          }
        }
      }

      for (const [start, end] of qualifyingIntervals) {
        const episode = segment.slice(start, end + 1);
        const first = episode[0]!;
        findings.push(
          buildRetryFinding(
            session,
            episode.map((occ) => occ.turn),
            episode.length,
            first.targetKey,
            first.targetDisplay,
            `Repeated (${first.action}) on ${first.targetDisplay} ${episode.length} times within a 5-turn window without progress`,
          ),
        );
      }
    }
  }

  return findings;
}
