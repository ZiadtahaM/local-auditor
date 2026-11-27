import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { SessionCache } from '../../src/core/cache.js';
import { redactSession, redactFinding, redactAll } from '../../src/core/redact.js';
import { filterSessions, aggregateOverview } from '../../src/core/aggregator.js';
import { createDemoSessions } from '../../src/core/demo.js';
import type { AuditFinding, ParseWarning, Session } from '../../src/core/types.js';

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-default',
    externalId: 'ext-default',
    agent: 'claude-code',
    projectPath: '/Users/alice/workspace/secret-repo',
    projectName: 'secret-repo',
    startedAt: '2026-11-20T10:00:00.000Z',
    endedAt: '2026-11-20T10:10:00.000Z',
    models: ['claude-sonnet-4-5'],
    turns: [
      {
        id: 't1',
        index: 0,
        promptGroupId: 'pg-1',
        timestamp: '2026-11-20T10:00:00.000Z',
        model: 'claude-sonnet-4-5',
        promptPreview: 'Fix auth token expiry in secret-repo',
        tokens: {
          input: 1000,
          output: 200,
          cacheRead: 500,
          cacheWrite: 0,
          total: 1700,
          accuracy: 'exact',
        },
        costUsd: 0.00615,
        costSource: 'pricing-table',
        toolCalls: [
          {
            id: 'tc-1',
            name: 'Read',
            normalizedAction: 'read',
            target: '/Users/alice/workspace/secret-repo/src/auth.ts',
            status: 'ok',
          },
          {
            id: 'tc-2',
            name: 'Bash',
            normalizedAction: 'shell',
            target: 'npm test -- --token=supersecret',
            status: 'error',
            errorSnippet: 'Error in /Users/alice/workspace/secret-repo/src/auth.ts',
          },
        ],
      },
    ],
    totals: {
      input: 1000,
      output: 200,
      cacheRead: 500,
      cacheWrite: 0,
      total: 1700,
      accuracy: 'exact',
    },
    costUsd: 0.00615,
    accuracy: 'exact',
    costSource: 'pricing-table',
    sourceFiles: [
      'C:\\Users\\alice\\.claude\\projects\\secret-repo\\sess-1.jsonl',
      '/home/alice/.codex/sessions/rollout-1.jsonl',
      '/Users/alice/.claude/projects/secret-repo/sess-1.jsonl',
    ],
    warnings: [],
    ...overrides,
  };
}

describe('core utilities', () => {
  describe('SessionCache', () => {
    it('hits on matching (parserId, path, mtimeMs, size, parserVersion) and misses on mtimeMs/size/version change', async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-auditor-cache-'));
      try {
        const source = {
          path: '/Users/alice/.claude/projects/app/session-1.jsonl',
          mtimeMs: 1700000000123,
          size: 4096,
        };
        const session = makeSession();

        const cache1 = new SessionCache(tmpDir, '1.0.0');
        await cache1.load();
        expect(cache1.get('claude-code', source)).toBeNull();

        cache1.set('claude-code', source, [session]);
        await cache1.save();

        // Reload from disk with matching metadata -> HIT
        const cache2 = new SessionCache(tmpDir, '1.0.0');
        await cache2.load();
        const hit = cache2.get('claude-code', source);
        expect(hit).not.toBeNull();
        expect(hit).toHaveLength(1);
        expect(hit![0]!.id).toBe(session.id);

        // Different mtimeMs -> MISS
        expect(cache2.get('claude-code', { ...source, mtimeMs: source.mtimeMs + 1 })).toBeNull();

        // Different size -> MISS
        expect(cache2.get('claude-code', { ...source, size: source.size + 10 })).toBeNull();

        // Different parserId -> MISS
        expect(cache2.get('codex', source)).toBeNull();

        // Different parserVersion -> MISS
        const cache3 = new SessionCache(tmpDir, '2.0.0');
        await cache3.load();
        expect(cache3.get('claude-code', source)).toBeNull();
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    });

    it('silently ignores a corrupt cache file', async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-auditor-cache-corrupt-'));
      try {
        await fs.writeFile(path.join(tmpDir, 'cache-v1.json'), '{not valid json!!!', 'utf8');
        const cache = new SessionCache(tmpDir, '1.0.0');
        await expect(cache.load()).resolves.toBeUndefined();
        expect(cache.get('claude-code', { path: '/a.jsonl', mtimeMs: 1, size: 1 })).toBeNull();
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('redact', () => {
    it('masks projectPath, projectName, promptPreview, tool targets, sourceFiles, and finding text with zero raw leakage', () => {
      const s1 = makeSession({
        id: 's1',
        projectPath: '/Users/alice/workspace/secret-repo',
        projectName: 'secret-repo',
      });
      const s2 = makeSession({
        id: 's2',
        projectPath: '/Users/alice/workspace/secret-repo',
        projectName: 'secret-repo',
      });
      const s3 = makeSession({
        id: 's3',
        projectPath: '/Users/alice/workspace/other-secret',
        projectName: 'other-secret',
        turns: [
          {
            id: 't3',
            index: 0,
            timestamp: '2026-11-20T10:00:00.000Z',
            model: 'claude-sonnet-4-5',
            promptPreview: 'Inspect other-secret handler',
            tokens: {
              input: 1000,
              output: 200,
              cacheRead: 500,
              cacheWrite: 0,
              total: 1700,
              accuracy: 'exact',
            },
            costUsd: 0.00615,
            costSource: 'pricing-table',
            toolCalls: [
              {
                id: 'tc-3',
                name: 'Read',
                normalizedAction: 'read',
                target: '/Users/alice/workspace/other-secret/src/index.ts',
                status: 'ok',
              },
            ],
          },
        ],
        sourceFiles: ['/Users/alice/workspace/other-secret/.aider.chat.history.md'],
      });

      const finding: AuditFinding = {
        id: 'f1',
        ruleId: 'repeated-file-read',
        severity: 'critical',
        sessionId: 's1',
        agent: 'claude-code',
        projectName: 'secret-repo',
        title: 'Repeated file read: /Users/alice/workspace/secret-repo/src/auth.ts',
        summary:
          'Read /Users/alice/workspace/secret-repo/src/auth.ts 6 times in /Users/alice/workspace/secret-repo without editing.',
        turnIndices: [0, 1, 2, 3, 4, 5],
        target: '/Users/alice/workspace/secret-repo/src/auth.ts',
        occurrences: 6,
        estimatedWastedTokens: 15000,
        estimatedWastedUsd: 0.25,
        accuracy: 'exact',
        recommendation: 'Avoid re-reading /Users/alice/workspace/secret-repo/src/auth.ts.',
      };

      const { sessions, findings } = redactAll([s1, s2, s3], [finding]);

      expect(sessions[0]!.projectPath).toMatch(/^\[project-\d+\]$/);
      expect(sessions[0]!.projectName).toMatch(/^project-[a-f0-9]+$/);
      // Cross-session grouping stays intact for identical project paths
      expect(sessions[1]!.projectPath).toBe(sessions[0]!.projectPath);
      expect(sessions[1]!.projectName).toBe(sessions[0]!.projectName);
      // Distinct project gets distinct alias
      expect(sessions[2]!.projectPath).not.toBe(sessions[0]!.projectPath);
      expect(sessions[2]!.projectName).not.toBe(sessions[0]!.projectName);

      expect(sessions[0]!.turns[0]!.promptPreview).toBe('[redacted]');
      expect(sessions[0]!.turns[0]!.toolCalls[0]!.target).toBe('<repo>/.../auth.ts');
      expect(sessions[0]!.turns[0]!.toolCalls[1]!.target).toMatch(/^cmd-[a-f0-9]+$/);

      expect(sessions[0]!.sourceFiles).toEqual([
        `~/.claude/projects/${sessions[0]!.projectName}/sess-1.jsonl`,
        '~/.codex/sessions/rollout-1.jsonl',
        `~/.claude/projects/${sessions[0]!.projectName}/sess-1.jsonl`,
      ]);
      expect(sessions[2]!.sourceFiles).toEqual([
        `${sessions[2]!.projectPath}/.aider.chat.history.md`,
      ]);

      expect(findings[0]!.projectName).toBe(sessions[0]!.projectName);
      expect(findings[0]!.target).toBe('<repo>/.../auth.ts');

      const serialized = JSON.stringify({ sessions, findings });
      expect(serialized).not.toContain('alice');
      expect(serialized).not.toContain('secret-repo');
      expect(serialized).not.toContain('other-secret');
      expect(serialized).not.toContain('supersecret');
      expect(serialized).not.toContain('Fix auth token expiry');

      // Standalone helpers also work
      const standaloneMap = new Map<string, string>();
      const rs = redactSession(s1, standaloneMap);
      const rf = redactFinding(finding, standaloneMap);
      expect(rf.projectName).toBe(rs.projectName);
    });
  });

  describe('aggregator', () => {
    it('returns zeroed totals and 0% accuracy on empty sessions without NaN', () => {
      const result = aggregateOverview([], [], [], false);

      expect(result.totals).toEqual({
        sessions: 0,
        turns: 0,
        tokens: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          total: 0,
          accuracy: 'exact',
        },
        costUsd: 0,
        wastedTokens: 0,
        wastedUsd: 0,
        findingsCount: 0,
      });
      expect(result.accuracyBreakdown).toEqual({
        exactSessions: 0,
        estimatedSessions: 0,
        exactTokens: 0,
        estimatedTokens: 0,
        exactPct: 0,
        estimatedPct: 0,
      });
      expect(Number.isNaN(result.accuracyBreakdown.exactPct)).toBe(false);
      expect(Number.isNaN(result.accuracyBreakdown.estimatedPct)).toBe(false);
      expect(result.byAgent).toEqual([]);
      expect(result.byProject).toEqual([]);
      expect(result.byModel).toEqual([]);
      expect(result.dailyTrend).toEqual([]);
      expect(result.topFindings).toEqual([]);
      expect(result.isDemo).toBe(false);
    });

    it('filters sessions by agent, project, since, and until, and aggregates breakdowns cleanly', () => {
      const now = new Date('2026-11-27T12:00:00.000Z');
      const s1 = makeSession({
        id: 's1',
        agent: 'claude-code',
        projectPath: '/repo/api-gateway',
        projectName: 'api-gateway',
        startedAt: '2026-11-25T10:00:00.000Z',
        endedAt: '2026-11-25T10:15:00.000Z',
        costUsd: 1.2,
      });
      const s2 = makeSession({
        id: 's2',
        agent: 'cursor',
        projectPath: '/repo/checkout-web',
        projectName: 'checkout-web',
        startedAt: '2026-11-22T10:00:00.000Z',
        endedAt: '2026-11-22T10:15:00.000Z',
        accuracy: 'estimated',
        totals: {
          input: 500,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
          total: 600,
          accuracy: 'estimated',
        },
        turns: [
          {
            id: 't2',
            index: 0,
            timestamp: '2026-11-22T10:00:00.000Z',
            model: 'composer-2.5',
            tokens: {
              input: 500,
              output: 100,
              cacheRead: 0,
              cacheWrite: 0,
              total: 600,
              accuracy: 'estimated',
            },
            costUsd: 0.4,
            costSource: 'estimated-model',
            toolCalls: [],
          },
        ],
        models: ['composer-2.5'],
        costUsd: 0.4,
        costSource: 'estimated-model',
      });
      const oldSession = makeSession({
        id: 's-old',
        agent: 'codex',
        projectPath: '/repo/api-gateway',
        projectName: 'api-gateway',
        startedAt: '2026-11-01T10:00:00.000Z',
        endedAt: '2026-11-01T10:10:00.000Z',
      });

      expect(filterSessions([s1, s2, oldSession], { since: '7d' }, now).map((s) => s.id)).toEqual([
        's1',
        's2',
      ]);
      expect(
        filterSessions([s1, s2, oldSession], { agents: ['cursor'], project: 'CHECKOUT' }, now).map(
          (s) => s.id,
        ),
      ).toEqual(['s2']);
      expect(
        filterSessions(
          [s1, s2, oldSession],
          { since: '2026-11-20', until: '2026-11-23' },
          now,
        ).map((s) => s.id),
      ).toEqual(['s2']);

      const warnings: ParseWarning[] = [
        { parserId: 'cursor', code: 'estimated-tokens', message: 'Estimated tokens' },
      ];
      const findings: AuditFinding[] = [
        {
          id: 'f1',
          ruleId: 'expensive-turn',
          severity: 'warn',
          sessionId: 's1',
          agent: 'claude-code',
          projectName: 'api-gateway',
          title: 'Expensive turn',
          summary: 'High cost',
          turnIndices: [0],
          occurrences: 1,
          estimatedWastedTokens: 800,
          estimatedWastedUsd: 0.9,
          accuracy: 'exact',
          recommendation: 'Split turn',
        },
      ];

      const overview = aggregateOverview([s1, s2], findings, warnings, true);
      expect(overview.totals.sessions).toBe(2);
      expect(overview.totals.costUsd).toBeCloseTo(1.6, 6);
      expect(overview.totals.wastedUsd).toBeCloseTo(0.9, 6);
      expect(overview.accuracyBreakdown.exactSessions).toBe(1);
      expect(overview.accuracyBreakdown.estimatedSessions).toBe(1);
      expect(overview.accuracyBreakdown.exactTokens).toBe(1700);
      expect(overview.accuracyBreakdown.estimatedTokens).toBe(600);
      expect(overview.dailyTrend.map((d) => d.date)).toEqual(['2026-11-22', '2026-11-25']);
      expect(overview.byAgent).toHaveLength(2);
      expect(overview.byProject).toHaveLength(2);
      expect(overview.byModel).toHaveLength(2);
      expect(overview.isDemo).toBe(true);
    });
  });

  describe('demo dataset', () => {
    it('is deterministic, spans 14 days, covers all 4 agents and 3 projects, and includes exact & estimated accuracy', () => {
      const ref = new Date('2026-11-27T12:00:00.000Z');
      const run1 = createDemoSessions(ref);
      const run2 = createDemoSessions(ref);

      expect(run1).toEqual(run2);
      expect(run1.length).toBeGreaterThanOrEqual(8);

      const agents = new Set(run1.map((s) => s.agent));
      expect(agents).toEqual(new Set(['claude-code', 'codex', 'cursor', 'aider']));

      const projects = new Set(run1.map((s) => s.projectName));
      expect(projects).toEqual(new Set(['api-gateway', 'checkout-web', 'ml-pipeline']));

      const accuracies = new Set(run1.map((s) => s.accuracy));
      expect(accuracies).toEqual(new Set(['exact', 'estimated']));

      const dates = run1.map((s) => s.startedAt.slice(0, 10)).sort();
      const firstDate = new Date(`${dates[0]}T00:00:00.000Z`);
      const lastDate = new Date(`${dates[dates.length - 1]}T00:00:00.000Z`);
      const spanDays = Math.round((lastDate.getTime() - firstDate.getTime()) / 86_400_000) + 1;
      expect(spanDays).toBe(14);

      for (const s of run1) {
        expect(s.costUsd).toBeGreaterThan(0);
        expect(s.totals.total).toBe(
          s.totals.input + s.totals.output + s.totals.cacheRead + s.totals.cacheWrite,
        );
      }
    });
  });
});
