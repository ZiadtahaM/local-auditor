import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { estimateTokensFromChars, normalizePath } from '../../src/core/paths.js';
import { codexParser } from '../../src/parsers/codex.js';
import {
  getBuiltInParsers,
  getParserById,
  scanLocalSessions,
} from '../../src/parsers/registry.js';
import type { DiscoveredSource, ParseContext } from '../../src/parsers/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, '../../fixtures/codex');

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

describe('codexParser & registry', () => {
  it('registers codex in built-in parser registry', () => {
    const parsers = getBuiltInParsers();
    expect(parsers.map((p) => p.id)).toContain('codex');
    expect(getParserById('codex')).toBe(codexParser);
  });

  it('deduplicates repeated token_count snapshots, subtracts cached_input_tokens, maps tools, and emits malformed-line warnings', async () => {
    const samplePath = path.join(FIXTURES_DIR, 'rollout-sample.jsonl');
    const result = await codexParser.parse(await sourceFor(samplePath), parseCtx);

    expect(result.sessions).toHaveLength(1);
    const session = result.sessions[0]!;

    expect(session.agent).toBe('codex');
    expect(session.externalId).toBe('019a1234-5678-7000-8000-000000000001');
    expect(session.projectPath).toBe('/Users/dev/workspace/checkout-web');
    expect(session.projectName).toBe('checkout-web');
    expect(session.models).toEqual(['gpt-5-codex']);
    expect(session.accuracy).toBe('exact');

    // Deterministic SHA-256 ID
    const repeat = await codexParser.parse(await sourceFor(samplePath), parseCtx);
    expect(repeat.sessions[0]!.id).toBe(session.id);
    expect(session.id).toMatch(/^[a-f0-9]{16,}$/);

    // 4 token_count lines, 1 duplicate -> 3 turns
    expect(session.turns).toHaveLength(3);

    // Turn 0: input_tokens 2000 - cached 1500 = 500 uncached; output_tokens 180 (not + reasoning 60)
    expect(session.turns[0]!.tokens).toEqual({
      input: 500,
      output: 180,
      cacheRead: 1500,
      cacheWrite: 0,
      total: 2180,
      accuracy: 'exact',
    });
    expect(session.turns[0]!.promptPreview).toBe(
      'Search for calculateTax, update pricing, and run npm test',
    );

    // Turn 1: shares promptGroupId with Turn 0, no promptPreview
    expect(session.turns[1]!.promptGroupId).toBe(session.turns[0]!.promptGroupId);
    expect(session.turns[1]!.promptPreview).toBeUndefined();
    expect(session.turns[1]!.tokens).toEqual({
      input: 700,
      output: 150,
      cacheRead: 2500,
      cacheWrite: 0,
      total: 3350,
      accuracy: 'exact',
    });

    // Turn 2: new promptGroupId, delta computed from total_token_usage when last_token_usage is omitted
    expect(session.turns[2]!.promptGroupId).not.toBe(session.turns[0]!.promptGroupId);
    expect(session.turns[2]!.promptPreview).toBe('Fix the test expectation and verify');
    expect(session.turns[2]!.tokens).toEqual({
      input: 500,
      output: 90,
      cacheRead: 3000,
      cacheWrite: 0,
      total: 3590,
      accuracy: 'exact',
    });

    // Totals equal final cumulative snapshot without double-counting cached or duplicate snapshots
    expect(session.totals).toEqual({
      input: 1700,
      output: 420,
      cacheRead: 7000,
      cacheWrite: 0,
      total: 9120,
      accuracy: 'exact',
    });
    expect(session.totals.input + session.totals.cacheRead).toBe(8700);

    // Tool call normalization and output correlation
    const [grepCall, readCall] = session.turns[0]!.toolCalls;
    expect(grepCall).toMatchObject({
      id: 'call_01_grep',
      name: 'grep_files',
      normalizedAction: 'search',
      target: 'calculateTax',
      status: 'ok',
    });
    expect(readCall).toMatchObject({
      id: 'call_02_read',
      name: 'read_file',
      normalizedAction: 'read',
      target: '/Users/dev/workspace/checkout-web/src/tax.ts',
      status: 'ok',
    });

    const [patchCall, failingShellCall] = session.turns[1]!.toolCalls;
    expect(patchCall).toMatchObject({
      id: 'call_03_patch',
      name: 'apply_patch',
      normalizedAction: 'edit',
      target: '/Users/dev/workspace/checkout-web/src/tax.ts',
      status: 'ok',
    });
    expect(failingShellCall).toMatchObject({
      id: 'call_04_shell',
      name: 'shell_command',
      normalizedAction: 'shell',
      target: 'npm test',
      status: 'error',
    });
    expect(failingShellCall?.errorSnippet).toContain('FAIL src/tax.test.ts');

    const [passingShellCall] = session.turns[2]!.toolCalls;
    expect(passingShellCall).toMatchObject({
      id: 'call_05_shell',
      name: 'shell',
      normalizedAction: 'shell',
      target: 'npm test',
      status: 'ok',
    });

    // Malformed line warning at line 10
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatchObject({
      parserId: 'codex',
      code: 'malformed-line',
      line: 10,
    });
    expect(session.warnings).toHaveLength(1);
  });

  it('discovers rollout-*.jsonl under CODEX_HOME/sessions and applies pricing without double-billing cached input', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'la-codex-test-'));
    try {
      const homeDir = path.join(tmpRoot, 'home');
      const codexHome = path.join(tmpRoot, 'custom-codex');
      const cacheHome = path.join(tmpRoot, 'cache');
      const configHome = path.join(tmpRoot, 'config');
      const sessionsDir = path.join(codexHome, 'sessions', '2026', '11', '26');
      await fs.mkdir(sessionsDir, { recursive: true });

      const rolloutFile = path.join(sessionsDir, 'rollout-2026-11-26T11-00-00-019a1234.jsonl');
      await fs.copyFile(path.join(FIXTURES_DIR, 'rollout-sample.jsonl'), rolloutFile);
      // Non-rollout file should be ignored by discovery
      await fs.writeFile(path.join(sessionsDir, 'notes.jsonl'), '{}\n', 'utf8');

      const env: NodeJS.ProcessEnv = {
        CODEX_HOME: codexHome,
        XDG_CACHE_HOME: cacheHome,
        XDG_CONFIG_HOME: configHome,
      };

      const scan = await scanLocalSessions({
        agents: ['codex'],
        homeDir,
        env,
        platform: 'linux',
      });

      expect(scan.sessions).toHaveLength(1);
      expect(scan.parserStatuses[0]).toMatchObject({
        id: 'codex',
        discoveredCount: 1,
        sessionsCount: 1,
      });

      const session = scan.sessions[0]!;
      expect(session.costSource).toBe('pricing-table');
      // gpt-5-codex rates: input $1.25/M, output $10/M, cacheRead $0.125/M
      // (1700 * 1.25 + 420 * 10 + 7000 * 0.125) / 1_000_000 = (2125 + 4200 + 875) / 1_000_000 = 0.0072
      expect(session.costUsd).toBeCloseTo(0.0072, 8);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
