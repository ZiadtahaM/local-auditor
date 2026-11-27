import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { estimateTokensFromChars, normalizePath } from '../../src/core/paths.js';
import { claudeCodeParser } from '../../src/parsers/claude-code.js';
import {
  getBuiltInParsers,
  getParserById,
  scanLocalSessions,
} from '../../src/parsers/registry.js';
import type { DiscoveredSource, ParseContext } from '../../src/parsers/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, '../../fixtures/claude-code');

const parseCtx: ParseContext = {
  estimateTokensFromChars,
  normalizePath,
};

async function sourceFor(filePath: string): Promise<DiscoveredSource> {
  const stat = await fs.stat(filePath);
  return {
    path: filePath,
    kind: 'file',
    mtimeMs: stat.mtimeMs,
    size: stat.size,
  };
}

describe('claudeCodeParser & registry', () => {
  it('registers claude-code in built-in parser registry', () => {
    const parsers = getBuiltInParsers();
    expect(parsers.map((p) => p.id)).toContain('claude-code');
    expect(getParserById('claude-code')).toBe(claudeCodeParser);
    expect(getParserById('non-existent')).toBeUndefined();
  });

  it('deduplicates streamed chunks, preserves promptGroups, maps tools, and emits malformed-line warning', async () => {
    const mainPath = path.join(FIXTURES_DIR, 'main-session.jsonl');
    const result = await claudeCodeParser.parse(await sourceFor(mainPath), parseCtx);

    expect(result.sessions).toHaveLength(1);
    const session = result.sessions[0]!;

    expect(session.agent).toBe('claude-code');
    expect(session.externalId).toBe('sess-claude-main-001');
    expect(session.isSubagent).toBeFalsy();
    expect(session.projectPath).toBe('/Users/dev/workspace/api-gateway');
    expect(session.projectName).toBe('api-gateway');
    expect(session.accuracy).toBe('exact');

    // Deterministic SHA-256 based ID
    const repeat = await claudeCodeParser.parse(await sourceFor(mainPath), parseCtx);
    expect(repeat.sessions[0]!.id).toBe(session.id);
    expect(session.id).toMatch(/^[a-f0-9]{16,}$/);

    // 6 assistant turns (msg_01 deduplicated from 2 chunks)
    expect(session.turns).toHaveLength(6);
    expect(session.turns[0]!.tokens).toEqual({
      input: 1200,
      output: 85,
      cacheRead: 4000,
      cacheWrite: 500,
      total: 5785,
      accuracy: 'exact',
    });

    // Session totals do not double-count streamed chunk
    expect(session.totals).toEqual({
      input: 12250,
      output: 535,
      cacheRead: 38400,
      cacheWrite: 500,
      total: 51685,
      accuracy: 'exact',
    });

    // promptGroupId & promptPreview: tool_result user records do NOT start new promptGroup
    const pg1 = session.turns[0]!.promptGroupId;
    const pg2 = session.turns[4]!.promptGroupId;
    expect(pg1).toBeTruthy();
    expect(pg2).toBeTruthy();
    expect(pg2).not.toBe(pg1);

    expect(session.turns[0]!.promptPreview).toBe(
      'Fix token validation bug in auth.ts and run tests',
    );
    expect(session.turns[1]!.promptGroupId).toBe(pg1);
    expect(session.turns[1]!.promptPreview).toBeUndefined();
    expect(session.turns[2]!.promptGroupId).toBe(pg1);
    expect(session.turns[2]!.promptPreview).toBeUndefined();
    expect(session.turns[3]!.promptGroupId).toBe(pg1);
    expect(session.turns[3]!.promptPreview).toBeUndefined();

    expect(session.turns[4]!.promptPreview).toBe(
      'Add a brief comment explaining the grace period',
    );
    expect(session.turns[5]!.promptGroupId).toBe(pg2);
    expect(session.turns[5]!.promptPreview).toBeUndefined();

    // Tool normalization & tool_result error correlation
    const readCall = session.turns[0]!.toolCalls[0]!;
    expect(readCall.name).toBe('Read');
    expect(readCall.normalizedAction).toBe('read');
    expect(readCall.target).toBe('/Users/dev/workspace/api-gateway/src/auth.ts');
    expect(readCall.status).toBe('ok');

    const [grepCall, globCall, editCall] = session.turns[1]!.toolCalls;
    expect(grepCall?.normalizedAction).toBe('search');
    expect(grepCall?.status).toBe('ok');
    expect(globCall?.normalizedAction).toBe('search');
    expect(globCall?.status).toBe('ok');
    expect(editCall?.normalizedAction).toBe('edit');
    expect(editCall?.target).toBe('/Users/dev/workspace/api-gateway/src/auth.ts');
    expect(editCall?.status).toBe('ok');

    const [writeCall, bashCall] = session.turns[2]!.toolCalls;
    expect(writeCall?.normalizedAction).toBe('write');
    expect(writeCall?.target).toBe('/Users/dev/workspace/api-gateway/src/auth.test.ts');
    expect(writeCall?.status).toBe('ok');
    expect(bashCall?.normalizedAction).toBe('shell');
    expect(bashCall?.target).toBe('npm test');
    expect(bashCall?.status).toBe('error');
    expect(bashCall?.errorSnippet).toContain('FAIL src/auth.test.ts');

    // Malformed line warning at line 7 while preserving valid turns
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatchObject({
      parserId: 'claude-code',
      code: 'malformed-line',
      line: 7,
    });
    expect(session.warnings).toHaveLength(1);
  });

  it('discovers and parses subagent transcripts under <sessionId>/subagents/agent-1.jsonl via scanLocalSessions', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'la-claude-test-'));
    try {
      const homeDir = path.join(tmpRoot, 'home');
      const cacheHome = path.join(tmpRoot, 'cache');
      const configHome = path.join(tmpRoot, 'config');
      const projectDir = path.join(
        homeDir,
        '.claude',
        'projects',
        '-Users-dev-workspace-api-gateway',
      );
      const subagentsDir = path.join(projectDir, 'sess-claude-main-001', 'subagents');
      await fs.mkdir(subagentsDir, { recursive: true });

      const mainTarget = path.join(projectDir, 'sess-claude-main-001.jsonl');
      const subTarget = path.join(subagentsDir, 'agent-1.jsonl');
      await fs.copyFile(path.join(FIXTURES_DIR, 'main-session.jsonl'), mainTarget);
      await fs.copyFile(path.join(FIXTURES_DIR, 'subagent-session.jsonl'), subTarget);

      // Also test encoded project dir fallback when cwd is omitted
      const noCwdProjectDir = path.join(homeDir, '.claude', 'projects', '-home-alice-repo');
      await fs.mkdir(noCwdProjectDir, { recursive: true });
      await fs.writeFile(
        path.join(noCwdProjectDir, 'sess-nocwd.jsonl'),
        [
          JSON.stringify({
            type: 'user',
            uuid: 'u-1',
            sessionId: 'sess-nocwd',
            timestamp: '2026-11-26T12:00:00.000Z',
            message: { role: 'user', content: 'Hello' },
          }),
          JSON.stringify({
            type: 'assistant',
            uuid: 'a-1',
            sessionId: 'sess-nocwd',
            timestamp: '2026-11-26T12:00:02.000Z',
            message: {
              id: 'msg_nc_1',
              role: 'assistant',
              model: 'claude-sonnet-4-5',
              content: [{ type: 'text', text: 'Hi' }],
              usage: { input_tokens: 100, output_tokens: 10 },
            },
          }),
        ].join('\n'),
        'utf8',
      );

      const env: NodeJS.ProcessEnv = {
        XDG_CACHE_HOME: cacheHome,
        XDG_CONFIG_HOME: configHome,
      };

      const scan = await scanLocalSessions({
        agents: ['claude-code'],
        homeDir,
        env,
        platform: 'linux',
      });

      expect(scan.sessions).toHaveLength(3);
      expect(scan.parserStatuses).toHaveLength(1);
      expect(scan.parserStatuses[0]).toMatchObject({
        id: 'claude-code',
        discoveredCount: 3,
        sessionsCount: 3,
      });

      const main = scan.sessions.find((s) => s.externalId === 'sess-claude-main-001');
      const sub = scan.sessions.find((s) => s.isSubagent === true);
      const nocwd = scan.sessions.find((s) => s.externalId === 'sess-nocwd');

      expect(main).toBeDefined();
      expect(main!.costUsd).toBeGreaterThan(0);
      expect(main!.costSource).toBe('pricing-table');
      expect(main!.models).toEqual(['claude-sonnet-4-5']);

      expect(sub).toBeDefined();
      expect(sub!.isSubagent).toBe(true);
      expect(sub!.parentExternalId).toBe('sess-claude-main-001');
      expect(sub!.id).not.toBe(main!.id);
      expect(sub!.turns).toHaveLength(2);
      expect(sub!.models).toEqual(['claude-haiku-4-5']);
      expect(sub!.costUsd).toBeGreaterThan(0);
      expect(sub!.costSource).toBe('pricing-table');

      expect(nocwd).toBeDefined();
      expect(nocwd!.projectPath).toBe('/home/alice/repo');
      expect(nocwd!.projectName).toBe('repo');

      // Second scan uses SessionCache and returns identical sessions
      const cachedScan = await scanLocalSessions({
        agents: ['claude-code'],
        homeDir,
        env,
        platform: 'linux',
      });
      expect(cachedScan.sessions).toEqual(scan.sessions);
      expect(cachedScan.warnings).toEqual(scan.warnings);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
