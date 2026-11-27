import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  normalizePath,
  estimateTokensFromChars,
  getCacheDir,
  getConfigDir,
} from '../../src/core/paths.js';
import {
  normalizeModelName,
  loadPricingCatalog,
  calculateTurnCost,
  applyPricingToSession,
} from '../../src/core/pricing.js';
import type { Session } from '../../src/core/types.js';

describe('paths & pricing', () => {
  it('normalizes Windows and POSIX paths consistently', () => {
    expect(normalizePath('C:\\Repo\\src\\Auth.ts\\')).toBe('c:/Repo/src/Auth.ts');
    expect(normalizePath('/home/dev/repo//src/app.ts')).toBe('/home/dev/repo/src/app.ts');
    expect(normalizePath('C:\\')).toBe('c:/');
    expect(normalizePath('/')).toBe('/');
    expect(estimateTokensFromChars(0)).toBe(0);
    expect(estimateTokensFromChars(-5)).toBe(0);
    expect(estimateTokensFromChars(10)).toBe(3);
    expect(getCacheDir('win32', { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' }, 'C:\\Users\\dev')).toBe(
      'C:\\Users\\dev\\AppData\\Local\\local-auditor\\cache',
    );
    expect(getConfigDir('linux', {}, '/home/dev')).toBe('/home/dev/.config/local-auditor');
  });

  it('strips provider prefixes and date suffixes during model normalization', () => {
    expect(normalizeModelName('anthropic/claude-sonnet-4-5-20250929')).toBe('claude-sonnet-4-5');
    expect(normalizeModelName('openai/gpt-5-codex-2025-04-14')).toBe('gpt-5-codex');
  });

  it('calculates exact pricing-table USD and marks estimated-model separately', async () => {
    const catalog = await loadPricingCatalog();
    const claude = calculateTurnCost(
      { input: 1_000_000, output: 100_000, cacheRead: 500_000, cacheWrite: 0, total: 1_600_000, accuracy: 'exact' },
      'claude-sonnet-4-5',
      catalog,
    );
    expect(claude.costSource).toBe('pricing-table');
    expect(claude.costUsd).toBeGreaterThan(0);

    const cursor = calculateTurnCost(
      { input: 10_000, output: 1_000, cacheRead: 0, cacheWrite: 0, total: 11_000, accuracy: 'estimated' },
      'composer-2.5',
      catalog,
    );
    expect(cursor.costSource).toBe('estimated-model');
    expect(cursor.isUnpricedModel).toBe(false);
  });

  it('uses reportedCostUsd fallback when model is unknown, otherwise returns $0 unpriced', async () => {
    const catalog = await loadPricingCatalog();
    const reported = calculateTurnCost(
      { input: 5000, output: 500, cacheRead: 0, cacheWrite: 0, total: 5500, accuracy: 'exact' },
      'unknown',
      catalog,
      0.042,
    );
    expect(reported).toMatchObject({ costUsd: 0.042, costSource: 'reported', isUnpricedModel: false });

    const unpriced = calculateTurnCost(
      { input: 5000, output: 500, cacheRead: 0, cacheWrite: 0, total: 5500, accuracy: 'exact' },
      'mystery-local-7b',
      catalog,
    );
    expect(unpriced).toMatchObject({ costUsd: 0, costSource: 'unpriced', isUnpricedModel: true });
  });

  it('deep-merges user pricing override JSON over bundled rates', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-auditor-pricing-'));
    const overrideFile = path.join(tmpDir, 'pricing.json');
    try {
      await fs.writeFile(
        overrideFile,
        JSON.stringify({
          'mystery-local-7b': { input: 2, output: 8, cacheRead: 0, cacheWrite: 0 },
          'claude-sonnet-4-5': { input: 4 },
        }),
        'utf8',
      );

      const catalog = await loadPricingCatalog(overrideFile);
      const custom = calculateTurnCost(
        { input: 1_000_000, output: 500_000, cacheRead: 0, cacheWrite: 0, total: 1_500_000, accuracy: 'exact' },
        'mystery-local-7b',
        catalog,
      );
      expect(custom).toMatchObject({
        costUsd: 6,
        normalizedModel: 'mystery-local-7b',
        costSource: 'pricing-table',
        isUnpricedModel: false,
      });

      const mergedClaude = calculateTurnCost(
        { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0, total: 2_000_000, accuracy: 'exact' },
        'claude-sonnet-4-5',
        catalog,
      );
      // Overridden input ($4) + preserved bundled output ($15) = $19
      expect(mergedClaude.costUsd).toBe(19);
      expect(mergedClaude.costSource).toBe('pricing-table');
      expect(catalog['gpt-4o']).toBeDefined();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('applies pricing to sessions and emits unpriced-model warnings', async () => {
    const catalog = await loadPricingCatalog();
    const session: Session = {
      id: 'sess-1',
      externalId: 'ext-1',
      agent: 'claude-code',
      projectPath: 'c:/repo/app',
      projectName: 'app',
      startedAt: '2026-11-20T10:00:00.000Z',
      endedAt: '2026-11-20T10:05:00.000Z',
      models: ['anthropic/claude-sonnet-4-5-20250929', 'mystery-local-7b'],
      turns: [
        {
          id: 't1',
          index: 0,
          timestamp: '2026-11-20T10:00:00.000Z',
          model: 'anthropic/claude-sonnet-4-5-20250929',
          tokens: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, total: 1_000_000, accuracy: 'exact' },
          costUsd: 0,
          costSource: 'unpriced',
          toolCalls: [],
        },
        {
          id: 't2',
          index: 1,
          timestamp: '2026-11-20T10:02:00.000Z',
          model: 'mystery-local-7b',
          tokens: { input: 5000, output: 500, cacheRead: 0, cacheWrite: 0, total: 5500, accuracy: 'exact' },
          costUsd: 0,
          costSource: 'unpriced',
          toolCalls: [],
        },
      ],
      totals: { input: 1_005_000, output: 500, cacheRead: 0, cacheWrite: 0, total: 1_005_500, accuracy: 'exact' },
      costUsd: 0,
      accuracy: 'exact',
      costSource: 'unpriced',
      sourceFiles: ['/tmp/sess-1.jsonl'],
      warnings: [],
    };

    const priced = applyPricingToSession(session, catalog);
    expect(priced.turns[0]!.model).toBe('claude-sonnet-4-5');
    expect(priced.turns[0]!.costUsd).toBe(3);
    expect(priced.turns[0]!.costSource).toBe('pricing-table');
    expect(priced.turns[1]!.isUnpricedModel).toBe(true);
    expect(priced.costUsd).toBe(3);
    expect(priced.costSource).toBe('unpriced');
    expect(priced.models).toEqual(['claude-sonnet-4-5', 'mystery-local-7b']);
    expect(priced.warnings).toHaveLength(1);
    expect(priced.warnings[0]!.code).toBe('unpriced-model');
  });
});
