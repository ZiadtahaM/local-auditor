import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { estimateTokensFromChars, normalizePath } from '../../src/core/paths.js';
import { aiderParser } from '../../src/parsers/aider.js';
import {
  getBuiltInParsers,
  getParserById,
  scanLocalSessions,
} from '../../src/parsers/registry.js';
import type { DiscoveredSource, ParseContext } from '../../src/parsers/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, '../../fixtures/aider');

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

describe('aiderParser & registry', () => {
  it('registers aider in built-in parser registry', () => {
    const parsers = getBuiltInParsers();
    expect(parsers.map((p) => p.id)).toContain('aider');
    expect(getParserById('aider')).toBe(aiderParser);
  });

  it('discovers ONLY .aider.chat.history.md when both history and analytics exist in the same dir, respects depth <= 3, and ignores skipped dirs & .aider.llm.history', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'la-aider-disc-'));
    try {
      const repoBoth = path.join(tmpRoot, 'repo-both');
      const repoAnalyticsOnly = path.join(tmpRoot, 'sub1', 'sub2', 'repo-analytics');
      const repoTooDeep = path.join(tmpRoot, 'd1', 'd2', 'd3', 'd4-too-deep');
      const repoNodeModules = path.join(tmpRoot, 'node_modules', 'pkg');

      await fs.mkdir(repoBoth, { recursive: true });
      await fs.mkdir(repoAnalyticsOnly, { recursive: true });
      await fs.mkdir(repoTooDeep, { recursive: true });
      await fs.mkdir(repoNodeModules, { recursive: true });

      await fs.copyFile(
        path.join(FIXTURES_DIR, '.aider.chat.history.md'),
        path.join(repoBoth, '.aider.chat.history.md'),
      );
      await fs.copyFile(
        path.join(FIXTURES_DIR, '.aider.analytics.jsonl'),
        path.join(repoBoth, '.aider.analytics.jsonl'),
      );
      await fs.writeFile(path.join(repoBoth, '.aider.llm.history'), 'RAW PROMPT TEXT\n', 'utf8');

      await fs.copyFile(
        path.join(FIXTURES_DIR, '.aider.analytics.jsonl'),
        path.join(repoAnalyticsOnly, '.aider.analytics.jsonl'),
      );

      await fs.copyFile(
        path.join(FIXTURES_DIR, '.aider.chat.history.md'),
        path.join(repoTooDeep, '.aider.chat.history.md'),
      );
      await fs.copyFile(
        path.join(FIXTURES_DIR, '.aider.chat.history.md'),
        path.join(repoNodeModules, '.aider.chat.history.md'),
      );

      const sources = await aiderParser.discover({
        platform: process.platform,
        env: process.env,
        homeDir: tmpRoot,
        scanDirs: [tmpRoot],
      });

      const discoveredPaths = sources.map((s) => normalizePath(s.path));
      expect(discoveredPaths).toEqual([
        normalizePath(path.join(repoBoth, '.aider.chat.history.md')),
        normalizePath(path.join(repoAnalyticsOnly, '.aider.analytics.jsonl')),
      ].sort());
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('parses .aider.chat.history.md into separate sessions with exact tokens/reportedCostUsd, estimated fallback, and read/edit tool calls', async () => {
    const historyPath = path.join(FIXTURES_DIR, '.aider.chat.history.md');
    const result = await aiderParser.parse(await sourceFor(historyPath), parseCtx);

    expect(result.sessions).toHaveLength(2);

    const [session1, session2] = result.sessions;
    expect(session1).toBeDefined();
    expect(session2).toBeDefined();

    // Deterministic unique IDs across sessions in the same history file, without raw sourcePath leaks
    expect(session1!.id).not.toBe(session2!.id);
    expect(session1!.externalId).toMatch(/^aider-[a-f0-9]{12}#0$/);
    expect(session2!.externalId).toMatch(/^aider-[a-f0-9]{12}#1$/);
    expect(session1!.externalId).not.toContain('fixtures');
    expect(session1!.turns[0]!.id).not.toContain('fixtures');
    expect(session1!.turns[0]!.promptGroupId).not.toContain('fixtures');
    expect(session1!.turns[0]!.toolCalls[0]!.id).not.toContain('fixtures');
    const repeat = await aiderParser.parse(await sourceFor(historyPath), parseCtx);
    expect(repeat.sessions[0]!.id).toBe(session1!.id);
    expect(repeat.sessions[1]!.id).toBe(session2!.id);

    expect(session1!.agent).toBe('aider');
    expect(session1!.projectPath).toBe(normalizePath(FIXTURES_DIR));
    expect(session1!.projectName).toBe('aider');
    expect(session1!.accuracy).toBe('exact');
    expect(session1!.turns).toHaveLength(2);

    const t0 = session1!.turns[0]!;
    expect(t0.promptPreview).toBe('Fix token expiry check in auth.ts');
    expect(t0.tokens).toEqual({
      input: 12000,
      output: 1500,
      cacheRead: 0,
      cacheWrite: 0,
      total: 13500,
      accuracy: 'exact',
    });
    expect(t0.reportedCostUsd).toBeCloseTo(0.04, 6);

    // Tool calls on Turn 0: /add src/auth.ts (deduped with Added src/auth.ts), /read-only docs/security.md, SEARCH/REPLACE src/auth.ts
    expect(t0.toolCalls.some((tc) => tc.normalizedAction === 'read' && tc.target === 'src/auth.ts')).toBe(
      true,
    );
    expect(
      t0.toolCalls.some((tc) => tc.normalizedAction === 'read' && tc.target === 'docs/security.md'),
    ).toBe(true);
    expect(t0.toolCalls.some((tc) => tc.normalizedAction === 'edit' && tc.target === 'src/auth.ts')).toBe(
      true,
    );

    const t1 = session1!.turns[1]!;
    expect(t1.promptPreview).toBe('Add unit test coverage for expired tokens');
    expect(t1.promptGroupId).not.toBe(t0.promptGroupId);
    expect(t1.tokens).toEqual({
      input: 12000,
      output: 350,
      cacheRead: 1200,
      cacheWrite: 0,
      total: 13550,
      accuracy: 'exact',
    });
    expect(t1.reportedCostUsd).toBeCloseTo(0.03, 6);
    expect(
      t1.toolCalls.some((tc) => tc.normalizedAction === 'read' && tc.target === 'src/auth.test.ts'),
    ).toBe(true);
    expect(
      t1.toolCalls.some((tc) => tc.normalizedAction === 'edit' && tc.target === 'src/auth.test.ts'),
    ).toBe(true);

    expect(session1!.totals).toEqual({
      input: 24000,
      output: 1850,
      cacheRead: 1200,
      cacheWrite: 0,
      total: 27050,
      accuracy: 'exact',
    });

    // Session 2 has no Tokens: footer -> estimated accuracy + estimated-tokens warning
    expect(session2!.accuracy).toBe('estimated');
    expect(session2!.totals.accuracy).toBe('estimated');
    expect(session2!.totals.total).toBeGreaterThan(0);
    expect(session2!.turns).toHaveLength(1);
    expect(session2!.turns[0]!.tokens.accuracy).toBe('estimated');
    expect(
      session2!.turns[0]!.toolCalls.some(
        (tc) => tc.normalizedAction === 'read' && tc.target === 'src/config.ts',
      ),
    ).toBe(true);
    expect(session2!.warnings.some((w) => w.code === 'estimated-tokens')).toBe(true);
    expect(result.warnings.some((w) => w.code === 'estimated-tokens')).toBe(true);
  });

  it('parses .aider.analytics.jsonl fallback into sessions and emits malformed-line warnings', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'la-aider-ana-'));
    try {
      const repoDir = path.join(tmpRoot, 'my-aider-app');
      const cacheHome = path.join(tmpRoot, 'cache');
      const configHome = path.join(tmpRoot, 'config');
      await fs.mkdir(repoDir, { recursive: true });
      await fs.copyFile(
        path.join(FIXTURES_DIR, '.aider.analytics.jsonl'),
        path.join(repoDir, '.aider.analytics.jsonl'),
      );

      const scan = await scanLocalSessions({
        agents: ['aider'],
        scanDirs: [tmpRoot],
        homeDir: tmpRoot,
        platform: 'linux',
        env: {
          XDG_CACHE_HOME: cacheHome,
          XDG_CONFIG_HOME: configHome,
        },
      });

      expect(scan.parserStatuses[0]).toMatchObject({
        id: 'aider',
        discoveredCount: 1,
        sessionsCount: 1,
      });
      expect(scan.sessions).toHaveLength(1);

      const session = scan.sessions[0]!;
      expect(session.agent).toBe('aider');
      expect(session.projectPath).toBe(normalizePath(repoDir));
      expect(session.projectName).toBe('my-aider-app');
      expect(session.models).toEqual(['claude-3-5-sonnet']);
      expect(session.accuracy).toBe('exact');
      expect(session.turns).toHaveLength(2);
      expect(session.totals).toEqual({
        input: 4200,
        output: 730,
        cacheRead: 800,
        cacheWrite: 0,
        total: 5730,
        accuracy: 'exact',
      });
      expect(session.costSource).toBe('pricing-table');
      expect(session.costUsd).toBeGreaterThan(0);

      expect(scan.warnings.some((w) => w.code === 'malformed-line' && w.line === 3)).toBe(true);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('does not backtrack session-only Cost footers into bogus partial reportedCostUsd values', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'la-aider-cost-'));
    try {
      const historyPath = path.join(tmpRoot, '.aider.chat.history.md');
      await fs.writeFile(
        historyPath,
        [
          '# aider chat started at 2026-11-26 10:00:00',
          '',
          '#### Check session-only cost 1.25',
          '',
          'Done.',
          '',
          '> Tokens: 10k sent, 500 received. Cost: $1.25 session.',
          '',
          '#### Check session-only cost 0.05',
          '',
          'Done again.',
          '',
          '> Tokens: 10k sent, 500 received. Cost: $0.05 session.',
          '',
          '#### Check explicit message cost alongside session cost',
          '',
          'Done with message cost.',
          '',
          '> Tokens: 10k sent, 500 received. Cost: $0.04 message, $1.29 session.',
          '',
        ].join('\n'),
        'utf8',
      );

      const result = await aiderParser.parse(await sourceFor(historyPath), parseCtx);
      expect(result.sessions).toHaveLength(1);
      const turns = result.sessions[0]!.turns;
      expect(turns).toHaveLength(3);

      expect(turns[0]!.reportedCostUsd).toBeUndefined();
      expect(turns[0]!.costSource).toBe('unpriced');
      expect(turns[1]!.reportedCostUsd).toBeUndefined();
      expect(turns[1]!.costSource).toBe('unpriced');
      expect(turns[2]!.reportedCostUsd).toBeCloseTo(0.04, 6);
      expect(turns[2]!.costSource).toBe('reported');
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
