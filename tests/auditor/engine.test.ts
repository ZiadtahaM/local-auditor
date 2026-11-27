import { describe, it, expect } from 'vitest';
import { auditSession, auditSessions } from '../../src/auditor/engine.js';
import { createDemoSessions } from '../../src/core/demo.js';
import type { Session, ToolCall, Turn } from '../../src/core/types.js';

function makeTurn(
  index: number,
  opts: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    costUsd?: number;
    accuracy?: 'exact' | 'estimated';
    toolCalls?: ToolCall[];
    model?: string;
  } = {},
): Turn {
  const input = opts.input ?? 1_000;
  const output = opts.output ?? 200;
  const cacheRead = opts.cacheRead ?? 0;
  const cacheWrite = opts.cacheWrite ?? 0;
  const accuracy = opts.accuracy ?? 'exact';
  return {
    id: `turn-${index}`,
    index,
    timestamp: `2026-11-27T10:${String(index).padStart(2, '0')}:00.000Z`,
    model: opts.model ?? 'claude-sonnet-4-5',
    tokens: {
      input,
      output,
      cacheRead,
      cacheWrite,
      total: input + output + cacheRead + cacheWrite,
      accuracy,
    },
    costUsd: opts.costUsd ?? 0.01,
    costSource: 'pricing-table',
    toolCalls: opts.toolCalls ?? [],
  };
}

function makeSession(turns: Turn[], overrides: Partial<Session> = {}): Session {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let costUsd = 0;
  let accuracy: 'exact' | 'estimated' = 'exact';

  for (const t of turns) {
    input += t.tokens.input;
    output += t.tokens.output;
    cacheRead += t.tokens.cacheRead;
    cacheWrite += t.tokens.cacheWrite;
    costUsd += t.costUsd;
    if (t.tokens.accuracy === 'estimated') {
      accuracy = 'estimated';
    }
  }

  return {
    id: 'sess-test-1',
    externalId: 'ext-test-1',
    agent: 'claude-code',
    projectPath: '/repo/demo-project',
    projectName: 'demo-project',
    startedAt: '2026-11-27T10:00:00.000Z',
    endedAt: '2026-11-27T10:30:00.000Z',
    models: ['claude-sonnet-4-5'],
    turns,
    totals: {
      input,
      output,
      cacheRead,
      cacheWrite,
      total: input + output + cacheRead + cacheWrite,
      accuracy,
    },
    costUsd,
    accuracy,
    costSource: 'pricing-table',
    sourceFiles: ['/repo/demo-project/session.jsonl'],
    warnings: [],
    ...overrides,
  };
}

function tc(
  id: string,
  normalizedAction: ToolCall['normalizedAction'],
  target: string,
  status: ToolCall['status'] = 'ok',
): ToolCall {
  return {
    id,
    name: normalizedAction,
    normalizedAction,
    target,
    status,
  };
}

describe('Waste & Loop Audit Engine', () => {
  describe('repeated-file-read', () => {
    it('flags 4 reads across mixed Windows backslash/case and POSIX paths as warn', () => {
      const session = makeSession([
        makeTurn(0, {
          input: 2_000,
          cacheRead: 1_000,
          costUsd: 0.04,
          toolCalls: [tc('r0', 'read', 'C:\\repo\\src\\Auth.ts')],
        }),
        makeTurn(1, {
          input: 2_000,
          cacheRead: 2_000,
          costUsd: 0.06,
          toolCalls: [tc('r1', 'read', 'c:/repo/src/auth.ts')],
        }),
        makeTurn(2, {
          input: 3_000,
          cacheRead: 2_000,
          costUsd: 0.08,
          toolCalls: [
            tc('r2', 'read', 'C:\\Repo\\src\\auth.ts'),
            tc('s2', 'search', 'verifyJwt'),
          ],
        }),
        makeTurn(3, {
          input: 2_000,
          cacheRead: 1_000,
          costUsd: 0.05,
          toolCalls: [tc('r3', 'read', 'c:/repo/src/Auth.ts')],
        }),
      ]);

      const findings = auditSession(session).filter((f) => f.ruleId === 'repeated-file-read');
      expect(findings).toHaveLength(1);
      const finding = findings[0]!;
      expect(finding.severity).toBe('warn');
      expect(finding.occurrences).toBe(4);
      expect(finding.turnIndices).toEqual([0, 1, 2, 3]);
      // Turn 0 (first read) excluded; Turn 1 (4000 * 1) + Turn 2 (5000 * 0.5) + Turn 3 (3000 * 1) = 9500
      expect(finding.estimatedWastedTokens).toBe(9_500);
      // 0.06 + 0.08 * 0.5 + 0.05 = 0.15
      expect(finding.estimatedWastedUsd).toBeCloseTo(0.15, 6);
    });

    it('escalates to critical at >= 5 reads or >= 25,000 wasted tokens', () => {
      const fiveReads = makeSession(
        Array.from({ length: 5 }, (_, idx) =>
          makeTurn(idx, {
            input: 1_000,
            cacheRead: 500,
            costUsd: 0.02,
            toolCalls: [tc(`r${idx}`, 'read', '/repo/src/index.ts')],
          }),
        ),
      );
      const f5 = auditSession(fiveReads).find((f) => f.ruleId === 'repeated-file-read');
      expect(f5).toBeDefined();
      expect(f5!.severity).toBe('critical');
      expect(f5!.occurrences).toBe(5);

      const threeHugeReads = makeSession(
        Array.from({ length: 3 }, (_, idx) =>
          makeTurn(idx, {
            input: 10_000,
            cacheRead: 5_000,
            costUsd: 0.1,
            toolCalls: [tc(`hr${idx}`, 'read', '/repo/src/large.ts')],
          }),
        ),
      );
      const fHuge = auditSession(threeHugeReads).find((f) => f.ruleId === 'repeated-file-read');
      expect(fHuge).toBeDefined();
      expect(fHuge!.severity).toBe('critical');
      expect(fHuge!.estimatedWastedTokens).toBe(30_000);
    });

    it('resets streak on intervening edit or write (2 reads + edit + 2 reads does not trigger)', () => {
      const session = makeSession([
        makeTurn(0, { toolCalls: [tc('r0', 'read', 'C:\\repo\\src\\Auth.ts')] }),
        makeTurn(1, { toolCalls: [tc('r1', 'read', 'c:/repo/src/auth.ts')] }),
        makeTurn(2, { toolCalls: [tc('e2', 'edit', 'c:/repo/src/auth.ts')] }),
        makeTurn(3, { toolCalls: [tc('r3', 'read', 'c:/repo/src/auth.ts')] }),
        makeTurn(4, { toolCalls: [tc('r4', 'read', 'C:\\repo\\src\\Auth.ts')] }),
      ]);

      const findings = auditSession(session).filter((f) => f.ruleId === 'repeated-file-read');
      expect(findings).toHaveLength(0);
    });
  });

  describe('retry-loop', () => {
    it('flags >= 3 consecutive error tool calls as warn and >= 5 as critical', () => {
      const warnSession = makeSession([
        makeTurn(0, {
          input: 2_000,
          output: 350,
          costUsd: 0.04,
          toolCalls: [tc('e0', 'shell', 'npm run lint', 'error')],
        }),
        makeTurn(1, {
          input: 2_500,
          output: 350,
          costUsd: 0.05,
          toolCalls: [tc('e1', 'shell', 'npm run lint -- --fix', 'error')],
        }),
        makeTurn(2, {
          input: 3_000,
          output: 350,
          costUsd: 0.06,
          toolCalls: [tc('e2', 'shell', 'npm test', 'error')],
        }),
      ]);

      const warnFindings = auditSession(warnSession).filter((f) => f.ruleId === 'retry-loop');
      expect(warnFindings).toHaveLength(1);
      expect(warnFindings[0]!.severity).toBe('warn');
      expect(warnFindings[0]!.occurrences).toBe(3);
      // Repeated turns after first attempt: turns 1 and 2
      expect(warnFindings[0]!.estimatedWastedTokens).toBe(2_850 + 3_350);
      expect(warnFindings[0]!.estimatedWastedUsd).toBeCloseTo(0.11, 6);

      const critSession = makeSession(
        Array.from({ length: 5 }, (_, idx) =>
          makeTurn(idx, {
            input: 2_000,
            output: 350,
            costUsd: 0.05,
            toolCalls: [tc(`c${idx}`, 'shell', 'pytest', 'error')],
          }),
        ),
      );
      const critFindings = auditSession(critSession).filter((f) => f.ruleId === 'retry-loop');
      expect(critFindings).toHaveLength(1);
      expect(critFindings[0]!.severity).toBe('critical');
      expect(critFindings[0]!.occurrences).toBe(5);
      expect(critFindings[0]!.estimatedWastedUsd).toBeCloseTo(0.2, 6);
    });

    it('flags 3 identical (normalizedAction, target) calls within a 5-turn sliding window without progress', () => {
      const session = makeSession([
        makeTurn(0, {
          input: 2_000,
          output: 350,
          costUsd: 0.05,
          toolCalls: [tc('s0', 'shell', 'npm test', 'ok')],
        }),
        makeTurn(1, {
          input: 1_500,
          output: 350,
          costUsd: 0.03,
          toolCalls: [tc('r1', 'read', '/repo/a.ts', 'ok')],
        }),
        makeTurn(2, {
          input: 2_500,
          output: 350,
          costUsd: 0.06,
          toolCalls: [tc('s2', 'shell', 'npm test', 'ok')],
        }),
        makeTurn(3, {
          input: 3_000,
          output: 350,
          costUsd: 0.07,
          toolCalls: [tc('s3', 'shell', 'npm test', 'ok')],
        }),
      ]);

      const findings = auditSession(session).filter((f) => f.ruleId === 'retry-loop');
      expect(findings).toHaveLength(1);
      expect(findings[0]!.severity).toBe('warn');
      expect(findings[0]!.occurrences).toBe(3);
      expect(findings[0]!.target).toBe('npm test');
      expect(findings[0]!.turnIndices).toEqual([0, 2, 3]);
      expect(findings[0]!.estimatedWastedUsd).toBeCloseTo(0.13, 6);
    });

    it('does not trigger when repeats are outside a 5-turn window or separated by successful edits', () => {
      const spacedOut = makeSession([
        makeTurn(0, { toolCalls: [tc('s0', 'shell', 'npm test', 'ok')] }),
        makeTurn(1, { toolCalls: [tc('r1', 'read', '/repo/a.ts', 'ok')] }),
        makeTurn(2, { toolCalls: [tc('r2', 'read', '/repo/b.ts', 'ok')] }),
        makeTurn(3, { toolCalls: [tc('s3', 'shell', 'npm test', 'ok')] }),
        makeTurn(4, { toolCalls: [tc('r4', 'read', '/repo/c.ts', 'ok')] }),
        makeTurn(5, { toolCalls: [tc('r5', 'read', '/repo/d.ts', 'ok')] }),
        makeTurn(6, { toolCalls: [tc('s6', 'shell', 'npm test', 'ok')] }),
      ]);
      expect(auditSession(spacedOut).filter((f) => f.ruleId === 'retry-loop')).toHaveLength(0);

      const withProgress = makeSession([
        makeTurn(0, { toolCalls: [tc('s0', 'shell', 'npm test', 'ok')] }),
        makeTurn(1, { toolCalls: [tc('e1', 'edit', '/repo/a.ts', 'ok')] }),
        makeTurn(2, { toolCalls: [tc('s2', 'shell', 'npm test', 'ok')] }),
        makeTurn(3, { toolCalls: [tc('e3', 'edit', '/repo/a.ts', 'ok')] }),
        makeTurn(4, { toolCalls: [tc('s4', 'shell', 'npm test', 'ok')] }),
      ]);
      expect(auditSession(withProgress).filter((f) => f.ruleId === 'retry-loop')).toHaveLength(0);
    });
  });

  describe('context-bloat', () => {
    it('triggers on high-context spike >= 100k and >= 3 * sessionMedianContext (for >= 4 turns)', () => {
      const session = makeSession([
        makeTurn(0, { input: 8_000, cacheRead: 2_000, output: 400, costUsd: 0.04 }),
        makeTurn(1, { input: 9_000, cacheRead: 3_000, output: 400, costUsd: 0.05 }),
        makeTurn(2, { input: 10_000, cacheRead: 2_000, output: 400, costUsd: 0.05 }),
        makeTurn(3, { input: 90_000, cacheRead: 60_000, output: 400, costUsd: 0.45 }),
        makeTurn(4, { input: 10_000, cacheRead: 2_000, output: 400, costUsd: 0.05 }),
      ]);
      // Contexts sorted: [10k, 12k, 12k, 12k, 150k] -> median = 12k. 150k >= 100k && >= 36k
      const findings = auditSession(session).filter((f) => f.ruleId === 'context-bloat');
      expect(findings).toHaveLength(1);
      expect(findings[0]!.severity).toBe('warn');
      expect(findings[0]!.turnIndices).toEqual([3]);
      // Excess above 2 * 12k = 150k - 24k = 126k
      expect(findings[0]!.estimatedWastedTokens).toBe(126_000);
      expect(findings[0]!.estimatedWastedUsd).toBeGreaterThan(0.3);

      // Escalates to critical when context >= 200_000
      const critSession = makeSession([
        makeTurn(0, { input: 10_000, cacheRead: 0, output: 400, costUsd: 0.04 }),
        makeTurn(1, { input: 10_000, cacheRead: 0, output: 400, costUsd: 0.04 }),
        makeTurn(2, { input: 10_000, cacheRead: 0, output: 400, costUsd: 0.04 }),
        makeTurn(3, { input: 120_000, cacheRead: 90_000, output: 400, costUsd: 0.6 }),
      ]);
      const crit = auditSession(critSession).find((f) => f.ruleId === 'context-bloat');
      expect(crit).toBeDefined();
      expect(crit!.severity).toBe('critical');
    });

    it('does not trigger median spike for sessions with < 4 turns', () => {
      const shortSession = makeSession([
        makeTurn(0, { input: 5_000, cacheRead: 0, output: 400, costUsd: 0.02 }),
        makeTurn(1, { input: 5_000, cacheRead: 0, output: 400, costUsd: 0.02 }),
        makeTurn(2, { input: 120_000, cacheRead: 0, output: 400, costUsd: 0.4 }),
      ]);
      expect(auditSession(shortSession).filter((f) => f.ruleId === 'context-bloat')).toHaveLength(0);
    });

    it('triggers on >= 5 consecutive stalled high-cache turns (warn) and >= 8 (critical)', () => {
      const stalled5 = makeSession(
        Array.from({ length: 5 }, (_, idx) =>
          makeTurn(idx, {
            input: 10_000,
            cacheRead: 110_000, // 110k / 120k = 0.9167 > 0.85
            output: 200, // < 500
            costUsd: 0.2,
          }),
        ),
      );
      const f5 = auditSession(stalled5).find((f) => f.ruleId === 'context-bloat');
      expect(f5).toBeDefined();
      expect(f5!.severity).toBe('warn');
      expect(f5!.occurrences).toBe(5);
      // 50% of 5 * 120_000 = 300_000
      expect(f5!.estimatedWastedTokens).toBe(300_000);

      const stalled8 = makeSession(
        Array.from({ length: 8 }, (_, idx) =>
          makeTurn(idx, {
            input: 10_000,
            cacheRead: 110_000,
            output: 200,
            costUsd: 0.2,
          }),
        ),
      );
      const f8 = auditSession(stalled8).find((f) => f.ruleId === 'context-bloat');
      expect(f8).toBeDefined();
      expect(f8!.severity).toBe('critical');
      expect(f8!.occurrences).toBe(8);
    });
  });

  describe('expensive-turn', () => {
    it('flags zero-edit low-output turns >= $0.50 (warn) and >= $1.50 (critical) with 75% waste', () => {
      const session = makeSession([
        makeTurn(0, {
          input: 40_000,
          output: 150,
          cacheRead: 5_000,
          costUsd: 0.8,
          toolCalls: [tc('s0', 'search', 'AuthService')],
        }),
        makeTurn(1, {
          input: 40_000,
          output: 150,
          cacheRead: 5_000,
          costUsd: 0.8,
          // Has an edit -> must NOT trigger
          toolCalls: [tc('e1', 'edit', '/repo/src/auth.ts')],
        }),
        makeTurn(2, {
          input: 40_000,
          output: 320, // >= 300 -> must NOT trigger
          cacheRead: 5_000,
          costUsd: 0.8,
          toolCalls: [tc('r2', 'read', '/repo/src/auth.ts')],
        }),
      ]);

      const warnFindings = auditSession(session).filter((f) => f.ruleId === 'expensive-turn');
      expect(warnFindings).toHaveLength(1);
      expect(warnFindings[0]!.severity).toBe('warn');
      expect(warnFindings[0]!.turnIndices).toEqual([0]);
      expect(warnFindings[0]!.estimatedWastedTokens).toBe(Math.round(45_150 * 0.75));
      expect(warnFindings[0]!.estimatedWastedUsd).toBeCloseTo(0.6, 6);

      const critSession = makeSession([
        makeTurn(0, {
          input: 90_000,
          output: 120,
          costUsd: 1.6,
          toolCalls: [tc('r0', 'read', '/repo/src/huge.ts')],
        }),
      ]);
      const crit = auditSession(critSession).find((f) => f.ruleId === 'expensive-turn');
      expect(crit).toBeDefined();
      expect(crit!.severity).toBe('critical');
      expect(crit!.estimatedWastedUsd).toBeCloseTo(1.2, 6);
    });

    it('also triggers when tokens.total >= 50,000 even if costUsd < $0.50', () => {
      const session = makeSession([
        makeTurn(0, {
          input: 52_000,
          output: 100,
          costUsd: 0.12,
          model: 'gemini-2.5-flash',
          toolCalls: [tc('r0', 'read', '/repo/src/big.ts')],
        }),
      ]);
      const finding = auditSession(session).find((f) => f.ruleId === 'expensive-turn');
      expect(finding).toBeDefined();
      expect(finding!.severity).toBe('warn');
      expect(finding!.estimatedWastedTokens).toBe(Math.round(52_100 * 0.75));
      expect(finding!.estimatedWastedUsd).toBeCloseTo(0.09, 6);
    });
  });

  describe('engine deduplication, sorting, and demo dataset', () => {
    it('deduplicates per (sessionId, ruleId, target) and sorts descending by wastedUsd then wastedTokens', () => {
      // Session with two separate repeated-file-read streaks on the same file (via edit in between)
      // plus a higher-cost expensive-turn.
      const session = makeSession([
        // Streak 1 on auth.ts (3 reads, smaller waste)
        makeTurn(0, { input: 1_000, output: 350, costUsd: 0.02, toolCalls: [tc('a0', 'read', 'C:\\repo\\Auth.ts')] }),
        makeTurn(1, { input: 1_000, output: 350, costUsd: 0.02, toolCalls: [tc('a1', 'read', 'c:/repo/auth.ts')] }),
        makeTurn(2, { input: 1_000, output: 350, costUsd: 0.02, toolCalls: [tc('a2', 'read', 'c:/repo/auth.ts')] }),
        // Intervening edit resets streak
        makeTurn(3, { input: 1_000, output: 350, costUsd: 0.02, toolCalls: [tc('e3', 'edit', 'c:/repo/auth.ts')] }),
        // Streak 2 on auth.ts (4 reads, larger waste)
        makeTurn(4, { input: 3_000, output: 350, costUsd: 0.08, toolCalls: [tc('b4', 'read', 'c:/repo/auth.ts')] }),
        makeTurn(5, { input: 3_000, output: 350, costUsd: 0.08, toolCalls: [tc('b5', 'read', 'C:\\repo\\auth.ts')] }),
        makeTurn(6, { input: 3_000, output: 350, costUsd: 0.08, toolCalls: [tc('b6', 'read', 'c:/repo/auth.ts')] }),
        makeTurn(7, { input: 3_000, output: 350, costUsd: 0.08, toolCalls: [tc('b7', 'read', 'c:/repo/auth.ts')] }),
        // Expensive turn with higher USD
        makeTurn(8, { input: 60_000, output: 100, costUsd: 1.0, toolCalls: [tc('s8', 'search', 'foo')] }),
      ]);

      const findings = auditSessions([session]);
      const repeatedReads = findings.filter((f) => f.ruleId === 'repeated-file-read');
      // Deduplicated to the higher-waste streak (4 reads) for (sess-test-1, repeated-file-read, c:/repo/auth.ts)
      expect(repeatedReads).toHaveLength(1);
      expect(repeatedReads[0]!.occurrences).toBe(4);
      expect(repeatedReads[0]!.estimatedWastedUsd).toBeCloseTo(0.24, 6);

      // Sorted descending by estimatedWastedUsd
      expect(findings[0]!.ruleId).toBe('expensive-turn');
      expect(findings[0]!.estimatedWastedUsd).toBeCloseTo(0.75, 6);
      expect(findings[1]!.ruleId).toBe('repeated-file-read');
      expect(findings[0]!.estimatedWastedUsd).toBeGreaterThanOrEqual(findings[1]!.estimatedWastedUsd);
    });

    it('detects all 4 audit rules on createDemoSessions()', () => {
      const demoSessions = createDemoSessions();
      const findings = auditSessions(demoSessions);

      const rules = new Set(findings.map((f) => f.ruleId));
      expect(rules).toEqual(
        new Set(['repeated-file-read', 'retry-loop', 'context-bloat', 'expensive-turn']),
      );

      expect(
        findings.find(
          (f) => f.sessionId === 'demo-claude-repeated-read' && f.ruleId === 'repeated-file-read',
        )?.severity,
      ).toBe('critical');
      expect(
        findings.find(
          (f) => f.sessionId === 'demo-codex-retry-loop' && f.ruleId === 'retry-loop',
        )?.severity,
      ).toBe('critical');
      expect(
        findings.find(
          (f) => f.sessionId === 'demo-cursor-context-bloat' && f.ruleId === 'context-bloat',
        )?.severity,
      ).toBe('critical');
      expect(
        findings.find(
          (f) => f.sessionId === 'demo-claude-expensive-turn' && f.ruleId === 'expensive-turn',
        )?.severity,
      ).toBe('warn');
    });
  });
});
