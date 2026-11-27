import fs from 'node:fs';
import { applyPricingToSession, type PricingCatalog } from './pricing.js';
import type {
  Accuracy,
  AgentId,
  ParseWarning,
  Session,
  TokenUsage,
  ToolCall,
  Turn,
} from './types.js';

const DEFAULT_DEMO_REFERENCE_DATE = new Date('2026-11-27T12:00:00.000Z');
const PRICING_JSON_URL = new URL('./pricing.json', import.meta.url);

let cachedBundledCatalog: PricingCatalog | null = null;

function getBundledCatalog(): PricingCatalog {
  if (!cachedBundledCatalog) {
    const raw = fs.readFileSync(PRICING_JSON_URL, 'utf8');
    cachedBundledCatalog = JSON.parse(raw) as PricingCatalog;
  }
  return cachedBundledCatalog;
}

function makeUsage(
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
  accuracy: Accuracy,
): TokenUsage {
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total: input + output + cacheRead + cacheWrite,
    accuracy,
  };
}

function sumTurnTokens(turns: Turn[]): TokenUsage {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let accuracy: Accuracy = 'exact';

  for (const turn of turns) {
    input += turn.tokens.input;
    output += turn.tokens.output;
    cacheRead += turn.tokens.cacheRead;
    cacheWrite += turn.tokens.cacheWrite;
    if (turn.tokens.accuracy === 'estimated') {
      accuracy = 'estimated';
    }
  }

  return makeUsage(input, output, cacheRead, cacheWrite, accuracy);
}

function isoAtDayOffset(referenceDate: Date, dayOffset: number, hourUtc: number, minuteUtc = 0): string {
  const baseMs = Date.UTC(
    referenceDate.getUTCFullYear(),
    referenceDate.getUTCMonth(),
    referenceDate.getUTCDate() + dayOffset,
    hourUtc,
    minuteUtc,
    0,
    0,
  );
  return new Date(baseMs).toISOString();
}

interface TurnBlueprint {
  model: string;
  promptGroupId?: string;
  promptPreview?: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  accuracy: Accuracy;
  toolCalls: ToolCall[];
  durationMs?: number;
}

function buildDemoSession(
  opts: {
    id: string;
    externalId: string;
    agent: AgentId;
    projectName: string;
    dayOffset: number;
    startHourUtc: number;
    sourceFile: string;
    turns: TurnBlueprint[];
    warnings?: ParseWarning[];
  },
  referenceDate: Date,
  catalog: PricingCatalog,
): Session {
  const projectPath = `/Users/demo/workspace/${opts.projectName}`;
  const builtTurns: Turn[] = opts.turns.map((t, index) => ({
    id: `${opts.id}-t${index}`,
    index,
    promptGroupId: t.promptGroupId ?? `${opts.id}-pg0`,
    timestamp: isoAtDayOffset(referenceDate, opts.dayOffset, opts.startHourUtc, index * 2),
    model: t.model,
    promptPreview: t.promptPreview,
    tokens: makeUsage(t.input, t.output, t.cacheRead, t.cacheWrite, t.accuracy),
    costUsd: 0,
    costSource: 'unpriced',
    toolCalls: t.toolCalls,
    durationMs: t.durationMs ?? 2400 + index * 300,
  }));

  const totals = sumTurnTokens(builtTurns);
  const startedAt = builtTurns[0]?.timestamp ?? isoAtDayOffset(referenceDate, opts.dayOffset, opts.startHourUtc, 0);
  const endedAt =
    builtTurns[builtTurns.length - 1]?.timestamp ??
    isoAtDayOffset(referenceDate, opts.dayOffset, opts.startHourUtc, 5);

  const baseSession: Session = {
    id: opts.id,
    externalId: opts.externalId,
    agent: opts.agent,
    projectPath,
    projectName: opts.projectName,
    startedAt,
    endedAt,
    models: Array.from(new Set(builtTurns.map((t) => t.model))),
    turns: builtTurns,
    totals,
    costUsd: 0,
    accuracy: totals.accuracy,
    costSource: 'unpriced',
    sourceFiles: [opts.sourceFile],
    warnings: opts.warnings ?? [],
  };

  return applyPricingToSession(baseSession, catalog);
}

/**
 * Generates a 100% deterministic 14-day synthetic dataset covering 3 projects,
 * all 4 v1 agents, exact & estimated accuracy, and all 4 audit rule triggers.
 */
export function createDemoSessions(referenceDate: Date = DEFAULT_DEMO_REFERENCE_DATE): Session[] {
  const catalog = getBundledCatalog();
  const ref = new Date(referenceDate.getTime());

  return [
    // Day -13: Clean Aider session on api-gateway (estimated)
    buildDemoSession(
      {
        id: 'demo-aider-01',
        externalId: 'aider-chat-01',
        agent: 'aider',
        projectName: 'api-gateway',
        dayOffset: -13,
        startHourUtc: 9,
        sourceFile: '/Users/demo/workspace/api-gateway/.aider.chat.history.md',
        warnings: [
          {
            parserId: 'aider',
            code: 'estimated-tokens',
            message: 'Aider history omitted inline token metadata; estimated from character length.',
            sourceFile: '/Users/demo/workspace/api-gateway/.aider.chat.history.md',
          },
        ],
        turns: [
          {
            model: 'claude-3-7-sonnet',
            promptPreview: 'Add rate limiter burst window config to gateway config',
            input: 6200,
            output: 950,
            cacheRead: 0,
            cacheWrite: 0,
            accuracy: 'estimated',
            toolCalls: [
              {
                id: 'demo-a01-tc1',
                name: 'add',
                normalizedAction: 'read',
                target: '/Users/demo/workspace/api-gateway/src/config/rate-limit.ts',
                status: 'ok',
              },
              {
                id: 'demo-a01-tc2',
                name: 'SEARCH/REPLACE',
                normalizedAction: 'edit',
                target: '/Users/demo/workspace/api-gateway/src/config/rate-limit.ts',
                status: 'ok',
              },
            ],
          },
          {
            model: 'claude-3-7-sonnet',
            input: 7100,
            output: 620,
            cacheRead: 0,
            cacheWrite: 0,
            accuracy: 'estimated',
            toolCalls: [
              {
                id: 'demo-a01-tc3',
                name: 'SEARCH/REPLACE',
                normalizedAction: 'edit',
                target: '/Users/demo/workspace/api-gateway/tests/rate-limit.test.ts',
                status: 'ok',
              },
            ],
          },
        ],
      },
      ref,
      catalog,
    ),

    // Day -11: Clean Codex session on ml-pipeline (exact)
    buildDemoSession(
      {
        id: 'demo-codex-02',
        externalId: 'rollout-20261116-01',
        agent: 'codex',
        projectName: 'ml-pipeline',
        dayOffset: -11,
        startHourUtc: 14,
        sourceFile: '/Users/demo/.codex/sessions/2026/11/rollout-20261116-01.jsonl',
        turns: [
          {
            model: 'gpt-5-codex',
            promptPreview: 'Vectorize feature normalization batch step',
            input: 12000,
            output: 1450,
            cacheRead: 8000,
            cacheWrite: 0,
            accuracy: 'exact',
            toolCalls: [
              {
                id: 'demo-c02-tc1',
                name: 'shell',
                normalizedAction: 'shell',
                target: 'pytest tests/test_features.py',
                status: 'ok',
              },
              {
                id: 'demo-c02-tc2',
                name: 'apply_patch',
                normalizedAction: 'edit',
                target: '/Users/demo/workspace/ml-pipeline/src/features/normalize.py',
                status: 'ok',
              },
            ],
          },
        ],
      },
      ref,
      catalog,
    ),

    // Day -9: Showcase Incident #1 — repeated-file-read (critical): Claude Code reads src/middleware/auth.ts 7 times
    buildDemoSession(
      {
        id: 'demo-claude-repeated-read',
        externalId: 'cc-session-auth-loop',
        agent: 'claude-code',
        projectName: 'api-gateway',
        dayOffset: -9,
        startHourUtc: 11,
        sourceFile: '/Users/demo/.claude/projects/-Users-demo-workspace-api-gateway/cc-session-auth-loop.jsonl',
        turns: Array.from({ length: 7 }, (_, idx) => ({
          model: 'claude-sonnet-4-5',
          promptPreview: idx === 0 ? 'Audit JWT verification middleware edge cases' : undefined,
          input: 4500 + idx * 400,
          output: 380,
          cacheRead: 12000 + idx * 1500,
          cacheWrite: idx === 0 ? 4000 : 0,
          accuracy: 'exact' as const,
          toolCalls: [
            {
              id: `demo-rr-tc-${idx}`,
              name: 'Read',
              normalizedAction: 'read' as const,
              target: '/Users/demo/workspace/api-gateway/src/middleware/auth.ts',
              status: 'ok' as const,
            },
          ],
        })),
      },
      ref,
      catalog,
    ),

    // Day -7: Clean Cursor session on checkout-web (estimated)
    buildDemoSession(
      {
        id: 'demo-cursor-04',
        externalId: 'cursor-comp-04',
        agent: 'cursor',
        projectName: 'checkout-web',
        dayOffset: -7,
        startHourUtc: 16,
        sourceFile: '/Users/demo/Library/Application Support/Cursor/User/globalStorage/state.vscdb',
        warnings: [
          {
            parserId: 'cursor',
            code: 'estimated-tokens',
            message: 'Cursor bubble tokenCount was zeroed; estimated from character length.',
          },
        ],
        turns: [
          {
            model: 'composer-2.5',
            promptPreview: 'Update Stripe checkout error banner accessibility attributes',
            input: 9500,
            output: 780,
            cacheRead: 3200,
            cacheWrite: 0,
            accuracy: 'estimated',
            toolCalls: [
              {
                id: 'demo-cu04-tc1',
                name: 'read_file_v2',
                normalizedAction: 'read',
                target: '/Users/demo/workspace/checkout-web/src/components/ErrorBanner.tsx',
                status: 'ok',
              },
              {
                id: 'demo-cu04-tc2',
                name: 'edit_file_v2',
                normalizedAction: 'edit',
                target: '/Users/demo/workspace/checkout-web/src/components/ErrorBanner.tsx',
                status: 'ok',
              },
            ],
          },
        ],
      },
      ref,
      catalog,
    ),

    // Day -5: Showcase Incident #2 — retry-loop (critical): Codex stuck failing `npm test` 5 times
    buildDemoSession(
      {
        id: 'demo-codex-retry-loop',
        externalId: 'rollout-20261122-retry',
        agent: 'codex',
        projectName: 'checkout-web',
        dayOffset: -5,
        startHourUtc: 15,
        sourceFile: '/Users/demo/.codex/sessions/2026/11/rollout-20261122-retry.jsonl',
        turns: [
          ...Array.from({ length: 5 }, (_, idx) => ({
            model: 'gpt-5-codex',
            promptPreview: idx === 0 ? 'Fix currency rounding regression in cart totals' : undefined,
            input: 16000 + idx * 1200,
            output: 520,
            cacheRead: 14000,
            cacheWrite: 0,
            accuracy: 'exact' as const,
            toolCalls: [
              {
                id: `demo-rl-tc-${idx}`,
                name: 'shell',
                normalizedAction: 'shell' as const,
                target: 'npm test',
                status: 'error' as const,
                errorSnippet: 'AssertionError: expected 19.99 to equal 20.00 in cart.test.ts',
              },
            ],
          })),
          {
            model: 'gpt-5-codex',
            input: 18000,
            output: 840,
            cacheRead: 16000,
            cacheWrite: 0,
            accuracy: 'exact',
            toolCalls: [
              {
                id: 'demo-rl-tc-fix',
                name: 'apply_patch',
                normalizedAction: 'edit',
                target: '/Users/demo/workspace/checkout-web/src/pricing/cart.ts',
                status: 'ok',
              },
              {
                id: 'demo-rl-tc-pass',
                name: 'shell',
                normalizedAction: 'shell',
                target: 'npm test',
                status: 'ok',
              },
            ],
          },
        ],
      },
      ref,
      catalog,
    ),

    // Day -3: Showcase Incident #3 — context-bloat (critical): Cursor session with huge context spike
    buildDemoSession(
      {
        id: 'demo-cursor-context-bloat',
        externalId: 'cursor-comp-bloat',
        agent: 'cursor',
        projectName: 'checkout-web',
        dayOffset: -3,
        startHourUtc: 13,
        sourceFile: '/Users/demo/Library/Application Support/Cursor/User/globalStorage/state.vscdb',
        warnings: [
          {
            parserId: 'cursor',
            code: 'estimated-tokens',
            message: 'Cursor bubble tokenCount was zeroed; estimated from character length.',
          },
        ],
        turns: [
          {
            model: 'composer-2.5',
            promptPreview: 'Inspect checkout state machine transitions',
            input: 9000,
            output: 420,
            cacheRead: 3000,
            cacheWrite: 0,
            accuracy: 'estimated',
            toolCalls: [
              {
                id: 'demo-cb-tc0',
                name: 'read_file_v2',
                normalizedAction: 'read',
                target: '/Users/demo/workspace/checkout-web/src/state/machine.ts',
                status: 'ok',
              },
            ],
          },
          {
            model: 'composer-2.5',
            input: 10000,
            output: 380,
            cacheRead: 4000,
            cacheWrite: 0,
            accuracy: 'estimated',
            toolCalls: [
              {
                id: 'demo-cb-tc1',
                name: 'ripgrep_raw_search',
                normalizedAction: 'search',
                target: 'checkoutReducer',
                status: 'ok',
              },
            ],
          },
          {
            model: 'composer-2.5',
            input: 11000,
            output: 410,
            cacheRead: 5000,
            cacheWrite: 0,
            accuracy: 'estimated',
            toolCalls: [
              {
                id: 'demo-cb-tc2',
                name: 'read_file_v2',
                normalizedAction: 'read',
                target: '/Users/demo/workspace/checkout-web/src/state/actions.ts',
                status: 'ok',
              },
            ],
          },
          {
            model: 'composer-2.5',
            input: 12000,
            output: 460,
            cacheRead: 4000,
            cacheWrite: 0,
            accuracy: 'estimated',
            toolCalls: [
              {
                id: 'demo-cb-tc3',
                name: 'edit_file_v2',
                normalizedAction: 'edit',
                target: '/Users/demo/workspace/checkout-web/src/state/machine.ts',
                status: 'ok',
              },
            ],
          },
          {
            model: 'composer-2.5',
            input: 135000,
            output: 310,
            cacheRead: 85000,
            cacheWrite: 0,
            accuracy: 'estimated',
            toolCalls: [
              {
                id: 'demo-cb-tc4',
                name: 'read_file_v2',
                normalizedAction: 'read',
                target: '/Users/demo/workspace/checkout-web/package-lock.json',
                status: 'ok',
              },
            ],
          },
          {
            model: 'composer-2.5',
            input: 14000,
            output: 520,
            cacheRead: 6000,
            cacheWrite: 0,
            accuracy: 'estimated',
            toolCalls: [
              {
                id: 'demo-cb-tc5',
                name: 'edit_file_v2',
                normalizedAction: 'edit',
                target: '/Users/demo/workspace/checkout-web/src/state/actions.ts',
                status: 'ok',
              },
            ],
          },
        ],
      },
      ref,
      catalog,
    ),

    // Day -1: Showcase Incident #4 — expensive-turn (warn, ~$0.85): Claude Opus zero-edit high-cost turn on ml-pipeline
    buildDemoSession(
      {
        id: 'demo-claude-expensive-turn',
        externalId: 'cc-session-ml-expensive',
        agent: 'claude-code',
        projectName: 'ml-pipeline',
        dayOffset: -1,
        startHourUtc: 17,
        sourceFile: '/Users/demo/.claude/projects/-Users-demo-workspace-ml-pipeline/cc-session-ml-expensive.jsonl',
        turns: [
          {
            model: 'claude-opus-4-1',
            promptPreview: 'Analyze full embedding training pipeline bottlenecks across modules',
            input: 55000,
            output: 160,
            cacheRead: 10000,
            cacheWrite: 0,
            accuracy: 'exact',
            toolCalls: [
              {
                id: 'demo-et-tc1',
                name: 'Grep',
                normalizedAction: 'search',
                target: 'DataLoader',
                status: 'ok',
              },
              {
                id: 'demo-et-tc2',
                name: 'Read',
                normalizedAction: 'read',
                target: '/Users/demo/workspace/ml-pipeline/src/train/loop.py',
                status: 'ok',
              },
            ],
          },
          {
            model: 'claude-sonnet-4-5',
            promptGroupId: 'demo-claude-expensive-turn-pg1',
            promptPreview: 'Apply batch prefetch optimization',
            input: 9000,
            output: 820,
            cacheRead: 12000,
            cacheWrite: 0,
            accuracy: 'exact',
            toolCalls: [
              {
                id: 'demo-et-tc3',
                name: 'Edit',
                normalizedAction: 'edit',
                target: '/Users/demo/workspace/ml-pipeline/src/train/loop.py',
                status: 'ok',
              },
            ],
          },
        ],
      },
      ref,
      catalog,
    ),

    // Day 0: Clean Aider session on ml-pipeline + clean Claude Code session on api-gateway
    buildDemoSession(
      {
        id: 'demo-aider-08',
        externalId: 'aider-chat-08',
        agent: 'aider',
        projectName: 'ml-pipeline',
        dayOffset: 0,
        startHourUtc: 8,
        sourceFile: '/Users/demo/workspace/ml-pipeline/.aider.chat.history.md',
        warnings: [
          {
            parserId: 'aider',
            code: 'estimated-tokens',
            message: 'Aider history omitted inline token metadata; estimated from character length.',
            sourceFile: '/Users/demo/workspace/ml-pipeline/.aider.chat.history.md',
          },
        ],
        turns: [
          {
            model: 'deepseek-chat',
            promptPreview: 'Add cosine warmup scheduler unit tests',
            input: 4800,
            output: 760,
            cacheRead: 0,
            cacheWrite: 0,
            accuracy: 'estimated',
            toolCalls: [
              {
                id: 'demo-a08-tc1',
                name: 'write',
                normalizedAction: 'write',
                target: '/Users/demo/workspace/ml-pipeline/tests/test_scheduler.py',
                status: 'ok',
              },
            ],
          },
        ],
      },
      ref,
      catalog,
    ),
    buildDemoSession(
      {
        id: 'demo-claude-09',
        externalId: 'cc-session-09',
        agent: 'claude-code',
        projectName: 'api-gateway',
        dayOffset: 0,
        startHourUtc: 10,
        sourceFile: '/Users/demo/.claude/projects/-Users-demo-workspace-api-gateway/cc-session-09.jsonl',
        turns: [
          {
            model: 'claude-haiku-4-5',
            promptPreview: 'Add healthcheck readiness probe endpoint',
            input: 5200,
            output: 640,
            cacheRead: 9500,
            cacheWrite: 1200,
            accuracy: 'exact',
            toolCalls: [
              {
                id: 'demo-c09-tc1',
                name: 'Edit',
                normalizedAction: 'edit',
                target: '/Users/demo/workspace/api-gateway/src/routes/health.ts',
                status: 'ok',
              },
            ],
          },
        ],
      },
      ref,
      catalog,
    ),
  ];
}
