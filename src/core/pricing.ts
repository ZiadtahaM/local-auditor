import fs from 'node:fs/promises';
import path from 'node:path';
import { getConfigDir } from './paths.js';
import type { CostSource, ParseWarning, Session, TokenUsage, Turn } from './types.js';

export interface ModelPricing {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  estimatedModel?: boolean;
}

export type PricingCatalog = Record<string, ModelPricing>;

export interface TurnCostResult {
  costUsd: number;
  normalizedModel: string;
  costSource: CostSource;
  isUnpricedModel: boolean;
}

const BUNDLED_PRICING_URL = new URL('./pricing.json', import.meta.url);

/**
 * Normalizes a raw model identifier by stripping provider prefixes
 * (e.g. "anthropic/", "openai/", "openrouter/") and trailing date stamps
 * ("-20250929", "-2025-04-14").
 */
export function normalizeModelName(rawModel: string): string {
  const trimmed = rawModel.trim().toLowerCase();
  if (!trimmed) {
    return 'unknown';
  }

  const slashIdx = trimmed.lastIndexOf('/');
  const withoutProvider = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  const withoutDate = withoutProvider.replace(/(?:-\d{4}-\d{2}-\d{2}|-\d{8})$/, '');

  return withoutDate || 'unknown';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const FORBIDDEN_PRICING_KEYS = new Set([
  '__proto__',
  'prototype',
  'constructor',
  'tostring',
  'valueof',
  'hasownproperty',
]);

function mergePricingEntries(
  base: PricingCatalog,
  overrides: Record<string, unknown>,
): PricingCatalog {
  const merged = Object.create(null) as PricingCatalog;
  for (const [key, rates] of Object.entries(base)) {
    if (!FORBIDDEN_PRICING_KEYS.has(key)) {
      merged[key] = { ...rates };
    }
  }

  for (const [rawKey, rawValue] of Object.entries(overrides)) {
    if (
      rawKey.startsWith('_') ||
      rawKey.startsWith('$') ||
      FORBIDDEN_PRICING_KEYS.has(rawKey.trim().toLowerCase()) ||
      !isRecord(rawValue)
    ) {
      continue;
    }

    const normalizedKey = normalizeModelName(rawKey);
    if (!normalizedKey || normalizedKey === 'unknown' || FORBIDDEN_PRICING_KEYS.has(normalizedKey)) {
      continue;
    }

    const existing = merged[normalizedKey] ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    };

    const next: ModelPricing = { ...existing };
    if (typeof rawValue.input === 'number' && Number.isFinite(rawValue.input) && rawValue.input >= 0) {
      next.input = rawValue.input;
    }
    if (typeof rawValue.output === 'number' && Number.isFinite(rawValue.output) && rawValue.output >= 0) {
      next.output = rawValue.output;
    }
    if (
      typeof rawValue.cacheRead === 'number' &&
      Number.isFinite(rawValue.cacheRead) &&
      rawValue.cacheRead >= 0
    ) {
      next.cacheRead = rawValue.cacheRead;
    }
    if (
      typeof rawValue.cacheWrite === 'number' &&
      Number.isFinite(rawValue.cacheWrite) &&
      rawValue.cacheWrite >= 0
    ) {
      next.cacheWrite = rawValue.cacheWrite;
    }
    if (typeof rawValue.estimatedModel === 'boolean') {
      next.estimatedModel = rawValue.estimatedModel;
    }

    merged[normalizedKey] = next;
  }

  return merged;
}

/**
 * Loads the bundled offline pricing catalog and deep-merges any user override
 * JSON (either an explicit `overridePath` or `<configDir>/pricing.json`).
 */
export async function loadPricingCatalog(
  overridePath?: string,
  defaultConfigDir?: string,
): Promise<PricingCatalog> {
  const bundledRaw = await fs.readFile(BUNDLED_PRICING_URL, 'utf8');
  const bundledParsed = JSON.parse(bundledRaw) as Record<string, unknown>;
  let catalog = mergePricingEntries({}, bundledParsed);

  const resolvedOverridePath =
    overridePath ?? path.join(defaultConfigDir ?? getConfigDir(), 'pricing.json');

  try {
    const overrideRaw = await fs.readFile(resolvedOverridePath, 'utf8');
    const overrideParsed = JSON.parse(overrideRaw) as unknown;
    if (isRecord(overrideParsed)) {
      catalog = mergePricingEntries(catalog, overrideParsed);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (overridePath !== undefined || code !== 'ENOENT') {
      throw err;
    }
  }

  return catalog;
}

function findPricingEntry(
  normalizedModel: string,
  catalog: PricingCatalog,
): ModelPricing | undefined {
  if (normalizedModel === 'unknown' || FORBIDDEN_PRICING_KEYS.has(normalizedModel)) {
    return undefined;
  }

  if (Object.hasOwn(catalog, normalizedModel)) {
    return catalog[normalizedModel];
  }

  let bestKey: string | undefined;
  for (const key of Object.keys(catalog)) {
    if (key === 'default') {
      continue;
    }
    if (normalizedModel.startsWith(`${key}-`)) {
      if (!bestKey || key.length > bestKey.length) {
        bestKey = key;
      }
    }
  }

  return bestKey ? catalog[bestKey] : undefined;
}

/**
 * Computes USD cost and cost provenance for a single assistant turn.
 */
export function calculateTurnCost(
  tokens: TokenUsage,
  rawModel: string,
  catalog: PricingCatalog,
  reportedCostUsd?: number,
): TurnCostResult {
  const normalizedModel = normalizeModelName(rawModel);
  const entry = findPricingEntry(normalizedModel, catalog);

  if (entry) {
    const costUsd =
      (tokens.input * entry.input +
        tokens.output * entry.output +
        tokens.cacheRead * entry.cacheRead +
        tokens.cacheWrite * entry.cacheWrite) /
      1_000_000;

    return {
      costUsd,
      normalizedModel,
      costSource: entry.estimatedModel ? 'estimated-model' : 'pricing-table',
      isUnpricedModel: false,
    };
  }

  if (reportedCostUsd !== undefined && Number.isFinite(reportedCostUsd) && reportedCostUsd >= 0) {
    return {
      costUsd: reportedCostUsd,
      normalizedModel,
      costSource: 'reported',
      isUnpricedModel: false,
    };
  }

  return {
    costUsd: 0,
    normalizedModel,
    costSource: 'unpriced',
    isUnpricedModel: true,
  };
}

function resolveSessionCostSource(turns: Turn[], fallback: CostSource): CostSource {
  if (turns.length === 0) {
    return fallback;
  }
  if (turns.some((turn) => turn.costSource === 'unpriced')) {
    return 'unpriced';
  }
  if (turns.some((turn) => turn.costSource === 'estimated-model')) {
    return 'estimated-model';
  }
  if (turns.some((turn) => turn.costSource === 'reported')) {
    return 'reported';
  }
  return 'pricing-table';
}

/**
 * Re-prices all turns in a session using the given catalog, updating session
 * totals, distinct model list, costSource, and emitting `unpriced-model`
 * warnings for unknown models without reported costs.
 */
export function applyPricingToSession(session: Session, catalog: PricingCatalog): Session {
  const seenModels = new Set<string>();
  const unpricedModels = new Set<string>();
  const existingUnpricedMessages = new Set(
    session.warnings.filter((w) => w.code === 'unpriced-model').map((w) => w.message),
  );

  let totalCostUsd = 0;
  const pricedTurns: Turn[] = session.turns.map((turn) => {
    const res = calculateTurnCost(turn.tokens, turn.model, catalog, turn.reportedCostUsd);
    seenModels.add(res.normalizedModel);
    totalCostUsd += res.costUsd;

    if (res.isUnpricedModel) {
      unpricedModels.add(res.normalizedModel);
    }

    return {
      ...turn,
      model: res.normalizedModel,
      costUsd: res.costUsd,
      costSource: res.costSource,
      isUnpricedModel: res.isUnpricedModel,
    };
  });

  const extraWarnings: ParseWarning[] = [];
  for (const model of unpricedModels) {
    const message = `Unpriced model "${model}" has no bundled/override rate and no reported cost; counted as $0.00.`;
    if (!existingUnpricedMessages.has(message)) {
      extraWarnings.push({
        parserId: session.agent,
        code: 'unpriced-model',
        message,
        sourceFile: session.sourceFiles[0],
      });
    }
  }

  return {
    ...session,
    models: pricedTurns.length > 0 ? Array.from(seenModels) : session.models,
    turns: pricedTurns,
    costUsd: totalCostUsd,
    costSource: resolveSessionCostSource(pricedTurns, session.costSource),
    warnings: [...session.warnings, ...extraWarnings],
  };
}
