import type { AccuracyBreakdown, OverviewTotals } from '../../../src/core/types.js';
import type { ViewMode } from '../App';
import { formatTokens, formatTokensExact, formatUsd } from '../api';

interface KpiCardsProps {
  totals: OverviewTotals;
  accuracy: AccuracyBreakdown;
  viewMode: ViewMode;
  topProject?: { name: string; costUsd: number } | null;
  onNavigateFindings?: () => void;
}

export function KpiCards({
  totals,
  accuracy,
  viewMode,
  topProject,
  onNavigateFindings,
}: KpiCardsProps) {
  const wastePct = totals.costUsd > 0 ? (totals.wastedUsd / totals.costUsd) * 100 : 0;

  if (viewMode === 'simple') {
    return (
      <section aria-label="Key metrics" className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/70 p-5 shadow-sm">
          <div className="text-xs font-medium text-zinc-400">Total Spend</div>
          <div className="mt-2 font-mono text-3xl font-semibold tracking-tight text-zinc-100 tabular-nums">
            {formatUsd(totals.costUsd)}
          </div>
          <div className="mt-2 text-xs text-zinc-500 tabular-nums">
            {totals.sessions.toLocaleString('en-US')} session{totals.sessions === 1 ? '' : 's'} ·{' '}
            {formatTokens(totals.tokens.total)} tokens
          </div>
        </div>

        <button
          type="button"
          onClick={onNavigateFindings}
          className="rounded-xl border border-amber-500/25 bg-zinc-900/70 p-5 text-left shadow-sm transition hover:border-amber-500/45"
        >
          <div className="text-xs font-medium text-amber-200/90">Potential Savings</div>
          <div className="mt-2 font-mono text-3xl font-semibold tracking-tight text-amber-300 tabular-nums">
            {formatUsd(totals.wastedUsd)}
          </div>
          <div className="mt-2 text-xs text-zinc-400 tabular-nums">
            {totals.findingsCount} issue{totals.findingsCount === 1 ? '' : 's'} · {wastePct.toFixed(0)}% of spend
          </div>
        </button>

        <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/70 p-5 shadow-sm">
          <div className="text-xs font-medium text-zinc-400">Top Project</div>
          <div
            className="mt-2 truncate text-2xl font-semibold tracking-tight text-zinc-100"
            title={topProject?.name ?? undefined}
          >
            {topProject ? topProject.name : '—'}
          </div>
          <div className="mt-2 text-xs text-zinc-500 tabular-nums">
            {topProject ? `${formatUsd(topProject.costUsd)} spent` : 'No project activity'}
          </div>
        </div>
      </section>
    );
  }

  const tokenAccuracyLabel =
    totals.tokens.accuracy === 'exact'
      ? 'exact'
      : accuracy.exactTokens === 0 && accuracy.estimatedTokens > 0
        ? 'estimated'
        : 'mixed';

  return (
    <section aria-label="Key metrics" className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
      {/* Total Cost */}
      <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/70 p-4 shadow-sm">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-zinc-400">Total Cost (API Equiv.)</span>
          <span className="rounded border border-zinc-700/70 bg-zinc-800/80 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
            USD
          </span>
        </div>
        <div className="mt-2 font-mono text-2xl font-semibold tracking-tight text-zinc-100 tabular-nums">
          {formatUsd(totals.costUsd)}
        </div>
        <div className="mt-2 flex items-center justify-between text-xs text-zinc-500 tabular-nums">
          <span>{totals.turns.toLocaleString('en-US')} inference turns</span>
          <span>
            {totals.sessions > 0
              ? `${formatUsd(totals.costUsd / totals.sessions)}/session`
              : '$0.00/session'}
          </span>
        </div>
      </div>

      {/* Total Tokens */}
      <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/70 p-4 shadow-sm">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-zinc-400">Total Tokens</span>
          <span
            className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
              totals.tokens.accuracy === 'exact'
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
            }`}
          >
            {tokenAccuracyLabel}
          </span>
        </div>
        <div
          className="mt-2 font-mono text-2xl font-semibold tracking-tight text-zinc-100 tabular-nums"
          title={`${formatTokensExact(totals.tokens.total)} tokens`}
        >
          {formatTokens(totals.tokens.total)}
        </div>
        <div className="mt-2 grid grid-cols-2 gap-x-2 gap-y-0.5 font-mono text-[11px] text-zinc-500 tabular-nums">
          <span>in: {formatTokens(totals.tokens.input)}</span>
          <span>out: {formatTokens(totals.tokens.output)}</span>
          <span>cacheR: {formatTokens(totals.tokens.cacheRead)}</span>
          <span>cacheW: {formatTokens(totals.tokens.cacheWrite)}</span>
        </div>
      </div>

      {/* Potential Waste Saved */}
      <div className="rounded-xl border border-amber-500/25 bg-zinc-900/70 p-4 shadow-sm">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-amber-200/90">Potential Waste Saved</span>
          <span className="rounded border border-amber-500/30 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-300 tabular-nums">
            {totals.findingsCount} finding{totals.findingsCount === 1 ? '' : 's'}
          </span>
        </div>
        <div className="mt-2 font-mono text-2xl font-semibold tracking-tight text-amber-300 tabular-nums">
          {formatUsd(totals.wastedUsd)}
        </div>
        <div className="mt-2 flex items-center justify-between text-xs text-zinc-400 tabular-nums">
          <span>{formatTokens(totals.wastedTokens)} wasted tokens</span>
          <span className="font-mono text-[11px] text-amber-400/90">
            {wastePct.toFixed(1)}% of spend
          </span>
        </div>
      </div>

      {/* Sessions Audited & Accuracy */}
      <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/70 p-4 shadow-sm">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-zinc-400">Sessions Audited</span>
          <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300 tabular-nums">
            {accuracy.exactPct.toFixed(0)}% exact
          </span>
        </div>
        <div className="mt-2 font-mono text-2xl font-semibold tracking-tight text-zinc-100 tabular-nums">
          {totals.sessions.toLocaleString('en-US')}
        </div>
        <div className="mt-2 space-y-1.5">
          <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
            <div
              className="bg-emerald-400"
              style={{ width: `${Math.min(100, Math.max(0, accuracy.exactPct))}%` }}
            />
            <div
              className="bg-amber-400"
              style={{ width: `${Math.min(100, Math.max(0, accuracy.estimatedPct))}%` }}
            />
          </div>
          <div className="flex items-center justify-between text-[11px] text-zinc-400 tabular-nums">
            <span className="text-emerald-300">{accuracy.exactSessions} exact</span>
            <span className="text-amber-300">{accuracy.estimatedSessions} estimated</span>
          </div>
        </div>
      </div>
    </section>
  );
}
