import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, expect } from 'vitest';
import { SessionCache } from '../../src/core/cache.js';
import {
  redactAll,
  redactFinding,
  redactSession,
  redactSourcePath,
  redactStandaloneWarnings,
} from '../../src/core/redact.js';
import { auditSessions } from '../../src/auditor/engine.js';
import { filterSessions, aggregateOverview } from '../../src/core/aggregator.js';
import { createDemoSessions } from '../../src/core/demo.js';
import type { AuditFinding, ParseWarning, Session } from '../../src/core/types.js';
import { scanLocalSessions } from '../../src/parsers/registry.js';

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

    it('masks non-home paths, shell commands with /, encoded .claude/projects dirs, identifiers, and ParseWarnings across all 4 agents', () => {
      const aiderSession = makeSession({
        id: 'sess-aider-win',
        externalId: 'D:\\work\\secret-repo\\.aider.chat.history.md#0',
        parentExternalId: 'D:\\work\\secret-repo\\.aider.chat.history.md#parent',
        agent: 'aider',
        projectPath: 'd:/work/secret-repo',
        projectName: 'secret-repo',
        turns: [
          {
            id: 'D:\\work\\secret-repo\\.aider.chat.history.md#0-turn-0',
            index: 0,
            promptGroupId: 'D:\\work\\secret-repo\\.aider.chat.history.md#0-pg-0',
            timestamp: '2026-11-20T10:00:00.000Z',
            model: 'claude-sonnet-4-5',
            promptPreview: 'Inspect D:\\work\\secret-repo auth config',
            tokens: {
              input: 1000,
              output: 200,
              cacheRead: 0,
              cacheWrite: 0,
              total: 1200,
              accuracy: 'estimated',
            },
            costUsd: 0.01,
            costSource: 'pricing-table',
            toolCalls: [
              {
                id: 'D:\\work\\secret-repo\\.aider.chat.history.md#0-t0-tc0',
                name: 'read',
                normalizedAction: 'read',
                target: 'D:\\work\\secret-repo\\src\\auth.ts',
                status: 'ok',
              },
            ],
          },
        ],
        sourceFiles: ['D:\\work\\secret-repo\\.aider.chat.history.md'],
        warnings: [
          {
            parserId: 'aider',
            code: 'estimated-tokens',
            message:
              'Aider session in D:\\work\\secret-repo (project secret-repo) had estimated tokens; check application defaults.',
            sourceFile: 'D:\\work\\secret-repo\\.aider.chat.history.md',
          },
        ],
      });

      const claudeSession = makeSession({
        id: 'sess-claude-encoded',
        externalId: 'cc-1',
        agent: 'claude-code',
        projectPath: '/Users/alice/work/client-app',
        projectName: 'client-app',
        turns: [
          {
            id: 'cc-t1',
            index: 0,
            promptGroupId: 'cc-pg-1',
            timestamp: '2026-11-20T10:00:00.000Z',
            model: 'claude-sonnet-4-5',
            promptPreview: 'Inspect client-app routes',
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
                id: 'cc-tc-1',
                name: 'Read',
                normalizedAction: 'read',
                target: '/Users/alice/work/client-app/src/index.ts',
                status: 'ok',
              },
              {
                id: 'cc-tc-2',
                name: 'Bash',
                normalizedAction: 'shell',
                target: 'npm test -- --token=supersecret',
                status: 'error',
                errorSnippet: 'Error in /Users/alice/work/client-app/src/index.ts (client-app)',
              },
            ],
          },
        ],
        sourceFiles: [
          '/Users/alice/.claude/projects/-Users-alice-work-client-app/sess.jsonl',
          'C:\\Users\\alice\\.claude\\projects\\D--work-secret-repo\\sess2.jsonl',
        ],
        warnings: [
          {
            parserId: 'claude-code',
            code: 'malformed-line',
            message:
              'Bad JSON in /Users/alice/.claude/projects/-Users-alice-work-client-app/sess.jsonl for client-app',
            sourceFile: '/Users/alice/.claude/projects/-Users-alice-work-client-app/sess.jsonl',
            line: 4,
          },
        ],
      });

      const codexSession = makeSession({
        id: 'sess-codex-shell',
        externalId: 'codex-1',
        agent: 'codex',
        projectPath: 'd:/work/secret-repo',
        projectName: 'secret-repo',
        turns: [0, 1, 2].map((index) => ({
          id: `codex-t-${index}`,
          index,
          promptGroupId: 'codex-pg-0',
          timestamp: `2026-11-20T10:0${index}:00.000Z`,
          model: 'gpt-5-codex',
          promptPreview: 'Run CLI check on secret-repo',
          tokens: {
            input: 2000,
            output: 200,
            cacheRead: 0,
            cacheWrite: 0,
            total: 2200,
            accuracy: 'exact',
          },
          costUsd: 0.02,
          costSource: 'pricing-table',
          toolCalls: [
            {
              id: `codex-tc-${index}`,
              name: 'shell',
              normalizedAction: 'shell',
              target: 'node dist/cli.js --token=supersecret',
              status: 'error',
              errorSnippet:
                'Command failed inside D:\\work\\secret-repo (secret-repo): node dist/cli.js --token=supersecret',
            },
          ],
        })),
        sourceFiles: ['~/.codex/sessions/rollout-1.jsonl'],
      });

      const cursorSession = makeSession({
        id: 'sess-cursor-search',
        externalId: 'comp-app-1',
        agent: 'cursor',
        projectPath: 'd:/work/app',
        projectName: 'app',
        turns: [0, 1, 2].map((index) => ({
          id: `cur-t-${index}`,
          index,
          promptGroupId: 'cur-pg-0',
          timestamp: `2026-11-20T11:0${index}:00.000Z`,
          model: 'composer-2.5',
          promptPreview: 'Search app routes',
          tokens: {
            input: 1500,
            output: 150,
            cacheRead: 0,
            cacheWrite: 0,
            total: 1650,
            accuracy: 'estimated',
          },
          costUsd: 0.01,
          costSource: 'estimated-model',
          toolCalls: [
            {
              id: `cur-tc-${index}`,
              name: 'ripgrep_raw_search',
              normalizedAction: 'search',
              target: 'pytest tests/foo.py',
              status: 'ok',
            },
          ],
        })),
        sourceFiles: ['C:\\Users\\alice\\AppData\\Roaming\\Cursor\\User\\globalStorage\\state.vscdb'],
      });

      const allSessions = [aiderSession, claudeSession, codexSession, cursorSession];
      const allFindings = auditSessions(allSessions);
      const { sessions, findings } = redactAll(allSessions, allFindings);

      const standaloneWarnings: ParseWarning[] = [
        ...aiderSession.warnings,
        ...claudeSession.warnings,
        {
          parserId: 'cursor',
          code: 'io-error',
          message: 'Locked DB at D:\\work\\orphan-secret\\state.vscdb for secret-repo',
          sourceFile: 'D:\\work\\orphan-secret\\state.vscdb',
        },
      ];
      const redactedWarnings = redactStandaloneWarnings(standaloneWarnings, allSessions, sessions);

      expect(redactSourcePath('~/.claude/projects/-Users-alice-work-client-app/sess.jsonl')).toMatch(
        /^~\/\.claude\/projects\/project-[a-f0-9]{6}\/sess\.jsonl$/,
      );

      // Defense-in-depth scrubbed path-containing identifiers
      const redAider = sessions[0]!;
      expect(redAider.externalId).toMatch(/^id-[a-f0-9]{12}$/);
      expect(redAider.parentExternalId).toMatch(/^id-[a-f0-9]{12}$/);
      expect(redAider.turns[0]!.id).toMatch(/^id-[a-f0-9]{12}$/);
      expect(redAider.turns[0]!.promptGroupId).toMatch(/^id-[a-f0-9]{12}$/);
      expect(redAider.turns[0]!.toolCalls[0]!.id).toMatch(/^id-[a-f0-9]{12}$/);

      // Word boundaries do not mangle "application" when projectName is "app" or "secret-repo"
      expect(redAider.warnings[0]!.message).toContain('application');

      // Shell retry-loop finding hashed as cmd-<hash>
      const shellFinding = findings.find((f) => f.sessionId === 'sess-codex-shell');
      expect(shellFinding).toBeDefined();
      expect(shellFinding!.target).toMatch(/^cmd-[a-f0-9]{8}$/);

      // Standalone redactFinding also hashes multi-token shell commands instead of treating them as paths
      const standaloneShellFinding: AuditFinding = {
        id: 'f-standalone-shell',
        ruleId: 'retry-loop',
        severity: 'warn',
        sessionId: 'unknown-sess',
        agent: 'codex',
        projectName: 'secret-repo',
        title: 'Retry loop (3x): node dist/cli.js --token=supersecret',
        summary: '3 consecutive failing tool calls on node dist/cli.js --token=supersecret in secret-repo.',
        turnIndices: [0, 1, 2],
        target: 'node dist/cli.js --token=supersecret',
        occurrences: 3,
        estimatedWastedTokens: 1000,
        estimatedWastedUsd: 0.01,
        accuracy: 'exact',
        recommendation: 'Inspect node dist/cli.js --token=supersecret in secret-repo.',
      };
      const redStandalone = redactFinding(standaloneShellFinding);
      expect(redStandalone.target).toMatch(/^cmd-[a-f0-9]{8}$/);
      expect(JSON.stringify(redStandalone)).not.toContain('supersecret');
      expect(JSON.stringify(redStandalone)).not.toContain('dist/cli.js');
      expect(JSON.stringify(redStandalone)).not.toContain('secret-repo');

      const standalonePytestFinding: AuditFinding = {
        id: 'f-standalone-pytest',
        ruleId: 'retry-loop',
        severity: 'warn',
        sessionId: 'unknown-sess',
        agent: 'codex',
        projectName: 'secret-repo',
        title: 'Retry loop (3x): pytest tests/foo.py',
        summary: '3 consecutive failing tool calls on pytest tests/foo.py in secret-repo.',
        turnIndices: [0, 1, 2],
        target: 'pytest tests/foo.py',
        occurrences: 3,
        estimatedWastedTokens: 1000,
        estimatedWastedUsd: 0.01,
        accuracy: 'exact',
        recommendation: 'Inspect pytest tests/foo.py in secret-repo.',
      };
      const redPytest = redactFinding(standalonePytestFinding);
      expect(redPytest.target).toMatch(/^cmd-[a-f0-9]{8}$/);
      expect(JSON.stringify(redPytest)).not.toContain('pytest tests/foo.py');
      expect(JSON.stringify(redPytest)).not.toContain('tests/foo.py');
      expect(JSON.stringify(redPytest)).not.toContain('secret-repo');

      const serialized = JSON.stringify({ sessions, findings, redactedWarnings });
      for (const forbidden of [
        'alice',
        'secret-repo',
        'client-app',
        'orphan-secret',
        'D:\\work',
        'd:/work',
        'supersecret',
        'dist/cli.js',
        'pytest tests/foo.py',
        '-Users-alice-work-client-app',
        'D--work-secret-repo',
      ]) {
        expect(serialized).not.toContain(forbidden);
      }
    });

    it('redacts real parsed Aider + Claude + Codex + Cursor sessions and warnings end-to-end with zero raw leakage', async () => {
      const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'la-e2e-redact-'));
      try {
        const homeDir = path.join(tmpRoot, 'home');
        const cacheHome = path.join(tmpRoot, 'cache');
        const configHome = path.join(tmpRoot, 'config');
        const scanRoot = path.join(tmpRoot, 'work');
        const aiderRepo = path.join(scanRoot, 'secret-aider-repo');
        const claudeDir = path.join(homeDir, '.claude', 'projects', '-Users-alice-work-secret-claude');
        const codexDir = path.join(homeDir, '.codex', 'sessions', '2026', '11', '26');
        const cursorStorage = path.join(configHome, 'Cursor', 'User', 'globalStorage');

        await fs.mkdir(aiderRepo, { recursive: true });
        await fs.mkdir(claudeDir, { recursive: true });
        await fs.mkdir(codexDir, { recursive: true });
        await fs.mkdir(cursorStorage, { recursive: true });

        await fs.writeFile(
          path.join(aiderRepo, '.aider.chat.history.md'),
          [
            '# aider chat started at 2026-11-26 09:00:00',
            '',
            '#### Refactor secret-aider-repo token validator',
            '',
            'Updated src/validator.ts.',
            '',
          ].join('\n'),
          'utf8',
        );

        await fs.writeFile(
          path.join(claudeDir, 'sess-cc-e2e.jsonl'),
          [
            JSON.stringify({
              type: 'user',
              uuid: 'u1',
              sessionId: 'sess-cc-e2e',
              cwd: 'D:\\work\\secret-claude-repo',
              timestamp: '2026-11-26T10:00:00.000Z',
              message: { role: 'user', content: 'Audit secret-claude-repo auth' },
            }),
            '{not valid json',
            JSON.stringify({
              type: 'assistant',
              uuid: 'a1',
              sessionId: 'sess-cc-e2e',
              cwd: 'D:\\work\\secret-claude-repo',
              timestamp: '2026-11-26T10:00:02.000Z',
              message: {
                id: 'msg_cc_1',
                role: 'assistant',
                model: 'claude-sonnet-4-5',
                content: [
                  {
                    type: 'tool_use',
                    id: 'tu_1',
                    name: 'Read',
                    input: { file_path: 'D:\\work\\secret-claude-repo\\src\\auth.ts' },
                  },
                ],
                usage: {
                  input_tokens: 500,
                  output_tokens: 50,
                  cache_read_input_tokens: 0,
                  cache_creation_input_tokens: 0,
                },
              },
            }),
          ].join('\n'),
          'utf8',
        );

        const codexLines: string[] = [
          JSON.stringify({
            timestamp: '2026-11-26T11:00:00.000Z',
            type: 'session_meta',
            payload: { id: 'codex-e2e-1', cwd: 'D:\\work\\secret-codex-repo' },
          }),
          JSON.stringify({
            timestamp: '2026-11-26T11:00:01.000Z',
            type: 'event_msg',
            payload: { type: 'user_message', message: 'Run secret-codex-repo tests' },
          }),
          JSON.stringify({
            timestamp: '2026-11-26T11:00:02.000Z',
            type: 'turn_context',
            payload: { model: 'gpt-5-codex' },
          }),
        ];
        for (let i = 0; i < 3; i += 1) {
          const callId = `call_e2e_${i}`;
          codexLines.push(
            JSON.stringify({
              timestamp: `2026-11-26T11:0${i + 1}:00.000Z`,
              type: 'response_item',
              payload: {
                type: 'function_call',
                name: 'shell',
                call_id: callId,
                arguments: JSON.stringify({ command: 'node dist/cli.js --token=supersecret' }),
              },
            }),
            JSON.stringify({
              timestamp: `2026-11-26T11:0${i + 1}:01.000Z`,
              type: 'response_item',
              payload: {
                type: 'function_call_output',
                call_id: callId,
                output: JSON.stringify({
                  exit_code: 1,
                  stderr: 'Failed inside D:\\work\\secret-codex-repo (secret-codex-repo)',
                }),
              },
            }),
            JSON.stringify({
              timestamp: `2026-11-26T11:0${i + 1}:02.000Z`,
              type: 'event_msg',
              payload: {
                type: 'token_count',
                info: {
                  total_token_usage: {
                    input_tokens: (i + 1) * 1000,
                    cached_input_tokens: 0,
                    output_tokens: (i + 1) * 100,
                    reasoning_output_tokens: 0,
                    total_tokens: (i + 1) * 1100,
                  },
                  last_token_usage: {
                    input_tokens: 1000,
                    cached_input_tokens: 0,
                    output_tokens: 100,
                    reasoning_output_tokens: 0,
                    total_tokens: 1100,
                  },
                },
              },
            }),
          );
        }
        await fs.writeFile(path.join(codexDir, 'rollout-e2e.jsonl'), codexLines.join('\n'), 'utf8');

        const dbPath = path.join(cursorStorage, 'state.vscdb');
        const db = new DatabaseSync(dbPath);
        try {
          db.exec('CREATE TABLE IF NOT EXISTS cursorDiskKV (key TEXT PRIMARY KEY, value BLOB);');
          const stmt = db.prepare('INSERT OR REPLACE INTO cursorDiskKV (key, value) VALUES (?, ?)');
          stmt.run(
            'composerData:cur-e2e-1',
            JSON.stringify({
              composerId: 'cur-e2e-1',
              createdAt: '2026-11-26T12:00:00.000Z',
              modelConfig: { modelName: 'composer-2.5' },
              trackedGitRepos: ['D:\\work\\secret-cursor-repo'],
            }),
          );
          stmt.run(
            'bubbleId:cur-e2e-1:b1',
            JSON.stringify({
              type: 1,
              createdAt: '2026-11-26T12:00:01.000Z',
              text: 'Inspect secret-cursor-repo state',
            }),
          );
          stmt.run(
            'bubbleId:cur-e2e-1:b2',
            JSON.stringify({
              type: 2,
              createdAt: '2026-11-26T12:00:02.000Z',
              tokenCount: { inputTokens: 0, outputTokens: 0 },
              text: 'Inspected.',
            }),
          );
        } finally {
          db.close();
        }

        const scan = await scanLocalSessions({
          scanDirs: [scanRoot],
          homeDir,
          platform: 'linux',
          env: {
            XDG_CACHE_HOME: cacheHome,
            XDG_CONFIG_HOME: configHome,
          },
        });
        expect(scan.sessions).toHaveLength(4);

        const rawFindings = auditSessions(scan.sessions);
        const { sessions, findings } = redactAll(scan.sessions, rawFindings);
        const warnings = redactStandaloneWarnings(scan.warnings, scan.sessions, sessions);

        const aiderRedacted = sessions.find((s) => s.agent === 'aider')!;
        expect(aiderRedacted.externalId).toMatch(/^aider-[a-f0-9]{12}#0$/);
        expect(aiderRedacted.externalId).not.toContain('secret-aider-repo');

        const codexFinding = findings.find((f) => f.agent === 'codex' && f.ruleId === 'retry-loop')!;
        expect(codexFinding).toBeDefined();
        expect(codexFinding.target).toMatch(/^cmd-[a-f0-9]{8}$/);

        const serialized = JSON.stringify({ sessions, findings, warnings });
        for (const forbidden of [
          'alice',
          'secret-aider-repo',
          'secret-claude-repo',
          'secret-codex-repo',
          'secret-cursor-repo',
          'secret-claude',
          '-Users-alice-work-secret-claude',
          'supersecret',
          'dist/cli.js',
          'D:\\work',
          'd:/work',
          'Audit secret-claude-repo',
          'Refactor secret-aider-repo',
          'Run secret-codex-repo',
          'Inspect secret-cursor-repo',
        ]) {
          expect(serialized).not.toContain(forbidden);
        }
      } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true });
      }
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
