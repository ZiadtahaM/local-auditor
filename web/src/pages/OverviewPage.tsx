import { useState } from 'react';
import type { OverviewMetrics } from '../../../src/core/types.js';
import type { ViewMode } from '../App';
import {
  formatTokens,
  formatUsd,
  getAgentMeta,
  RULE_LABELS,
  SEVERITY_STYLES,
} from '../api';
import { DailyChart } from '../components/DailyChart';
import { KpiCards } from '../components/KpiCards';

interface OverviewPageProps {
  overview: OverviewMetrics | null;
  loading: boolean;
  error: string | null;
  viewMode: ViewMode;
  onSwitchToAdvanced: () => void;
  onInspectSession: (sessionId: string, turnIndex?: number) => void;
  onNavigateFindings: () => void;
  onFilterByAgent: (agent: string) => void;
  onFilterByProject: (projectName: string) => void;
}

export function OverviewPage({
  overview,
  loading,
  error,
  viewMode,
  onSwitchToAdvanced,
  onInspectSession,
  onNavigateFindings,
  onFilterByAgent,
  onFilterByProject,
}: OverviewPageProps) {
  const [warningsOpen, setWarningsOpen] = useState(false);

  if (error) {
    return (
      <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-6 text-sm text-rose-200">
        Failed to load overview: {error}
      </div>
    );
  }

  if (loading && !overview) {
    return (
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="h-32 animate-pulse rounded-xl border border-zinc-800 bg-zinc-900/50" />
          ))}
        </div>
        <div className="h-72 animate-pulse rounded-xl border border-zinc-800 bg-zinc-900/50" />
      </div>
    );
  }

  if (!overview) {
    return null;
  }

  const maxAgentCost = Math.max(0.0001, ...overview.byAgent.map((a) => a.costUsd));
  const maxProjectCost = Math.max(0.0001, ...overview.byProject.map((p) => p.costUsd));
  const maxModelCost = Math.max(0.0001, ...overview.byModel.map((m) => m.costUsd));
  const topProject =
    overview.byProject.length > 0
      ? { name: overview.byProject[0]!.projectName, costUsd: overview.byProject[0]!.costUsd }
      : null;

  if (viewMode === 'simple') {
    return (
      <div className="space-y-6">
        <KpiCards
          totals={overview.totals}
          accuracy={overview.accuracyBreakdown}
          viewMode="simple"
          topProject={topProject}
          onNavigateFindings={onNavigateFindings}
        />

        <DailyChart data={overview.dailyTrend} simple />

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          {/* Simple Spend by Project */}
          <section className="rounded-xl border border-zinc-800/90 bg-zinc-900/70 p-5">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-zinc-100">Spend by Project</h2>
              <span className="text-[11px] text-zinc-500">Click to filter</span>
            </div>
            {overview.byProject.length === 0 ? (
              <p className="py-6 text-center text-xs text-zinc-500">No project data.</p>
            ) : (
              <div className="space-y-3">
                {overview.byProject.map((row) => {
                  const pct = (row.costUsd / maxProjectCost) * 100;
                  return (
                    <button
                      key={row.projectPath}
                      type="button"
                      onClick={() => onFilterByProject(row.projectName)}
                      className="block w-full rounded-lg p-1.5 text-left transition hover:bg-zinc-800/40"
                    >
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-medium text-zinc-100">{row.projectName}</span>
                        <span className="font-mono font-medium text-zinc-200 tabular-nums">
                          {formatUsd(row.costUsd)}
                        </span>
                      </div>
                      <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                        <div className="h-full rounded-full bg-sky-400/85" style={{ width: `${pct}%` }} />
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {/* Simple Top Issues */}
          <section className="rounded-xl border border-zinc-800/90 bg-zinc-900/70 p-5">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-zinc-100">Top Issues</h2>
              <button
                type="button"
                onClick={onNavigateFindings}
                className="text-xs font-medium text-amber-300 hover:text-amber-200"
              >
                View all ({overview.totals.findingsCount}) →
              </button>
            </div>
            {overview.topFindings.length === 0 ? (
              <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/5 p-6 text-center text-xs text-emerald-300">
                No waste or loop issues found.
              </div>
            ) : (
              <div className="space-y-2.5">
                {overview.topFindings.slice(0, 3).map((finding) => {
                  const agentMeta = getAgentMeta(finding.agent);
                  const dotClass =
                    finding.severity === 'critical'
                      ? 'bg-rose-400'
                      : finding.severity === 'warn'
                        ? 'bg-amber-400'
                        : 'bg-sky-400';
                  return (
                    <div
                      key={finding.id}
                      className="flex items-center justify-between gap-3 rounded-lg border border-zinc-800 bg-zinc-950/70 px-3.5 py-3 transition hover:border-zinc-700"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} />
                          <p className="truncate text-xs font-medium text-zinc-100">
                            {finding.title}
                          </p>
                        </div>
                        <p className="mt-1 pl-4 text-[11px] text-zinc-500">
                          {agentMeta.label} · {finding.projectName}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-2.5">
                        <span className="font-mono text-xs font-semibold text-amber-300 tabular-nums">
                          {formatUsd(finding.estimatedWastedUsd)}
                        </span>
                        <button
                          type="button"
                          onClick={() => onInspectSession(finding.sessionId, finding.turnIndices[0])}
                          className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-200 hover:border-amber-500/40 hover:text-amber-200"
                        >
                          Inspect →
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        {/* Simple Spend by Agent */}
        <section className="rounded-xl border border-zinc-800/90 bg-zinc-900/70 p-5">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-zinc-100">Spend by Tool</h2>
            <span className="text-[11px] text-zinc-500">Click to filter</span>
          </div>
          {overview.byAgent.length === 0 ? (
            <p className="py-4 text-center text-xs text-zinc-500">No tool data.</p>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {overview.byAgent.map((row) => {
                const meta = getAgentMeta(row.agent);
                const pct = (row.costUsd / maxAgentCost) * 100;
                return (
                  <button
                    key={row.agent}
                    type="button"
                    onClick={() => onFilterByAgent(row.agent)}
                    className="rounded-lg border border-zinc-800/80 bg-zinc-950/60 p-3 text-left transition hover:border-zinc-700"
                  >
                    <div className="flex items-center justify-between text-xs">
                      <span className="inline-flex items-center gap-1.5 font-medium text-zinc-200">
                        <span
                          className="h-2 w-2 rounded-full"
                          style={{ backgroundColor: meta.color }}
                        />
                        {meta.label}
                      </span>
                      <span className="font-mono font-semibold text-zinc-100 tabular-nums">
                        {formatUsd(row.costUsd)}
                      </span>
                    </div>
                    <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                      <div
                        className="h-full rounded-full"
                        style={{ width: `${pct}%`, backgroundColor: meta.color }}
                      />
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800/70 bg-zinc-900/40 px-4 py-3 text-xs text-zinc-400">
          <span>Want token splits, model breakdown &amp; parser diagnostics?</span>
          <button
            type="button"
            onClick={onSwitchToAdvanced}
            className="font-medium text-amber-300 hover:text-amber-200"
          >
            Switch to Advanced view →
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <KpiCards
        totals={overview.totals}
        accuracy={overview.accuracyBreakdown}
        viewMode="advanced"
      />

      {/* Honest Metrics Accuracy Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800/80 bg-zinc-900/50 px-4 py-2.5 text-xs text-zinc-400">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-zinc-200">Token Accounting Integrity:</span>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 font-mono text-[11px] text-emerald-300 tabular-nums">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
            {overview.accuracyBreakdown.exactPct.toFixed(1)}% exact (
            {formatTokens(overview.accuracyBreakdown.exactTokens)} tok)
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 font-mono text-[11px] text-amber-300 tabular-nums">
            <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
            {overview.accuracyBreakdown.estimatedPct.toFixed(1)}% estimated (
            {formatTokens(overview.accuracyBreakdown.estimatedTokens)} tok)
          </span>
        </div>
        <span className="text-[11px] text-zinc-500">
          Estimated turns occur when an agent omits raw token metadata (e.g. Cursor zeroed counts or Aider text logs).
        </span>
      </div>

      {/* Daily Stacked Chart */}
      <DailyChart data={overview.dailyTrend} />

      {/* Breakdown Grid: By Agent, By Project, By Model */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* By Agent */}
        <section className="rounded-xl border border-zinc-800/90 bg-zinc-900/70 p-4 sm:p-5">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-zinc-100">Spend by Agent</h2>
            <span className="text-[11px] text-zinc-500">Click row to filter</span>
          </div>
          {overview.byAgent.length === 0 ? (
            <p className="py-6 text-center text-xs text-zinc-500">No agent data.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-zinc-800 text-[11px] text-zinc-500">
                    <th className="pb-2 font-medium">Agent</th>
                    <th className="pb-2 text-right font-medium">Sessions</th>
                    <th className="pb-2 text-right font-medium">Tokens</th>
                    <th className="pb-2 text-right font-medium">Waste</th>
                    <th className="pb-2 text-right font-medium">Cost</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800/60">
                  {overview.byAgent.map((row) => {
                    const meta = getAgentMeta(row.agent);
                    const pct = (row.costUsd / maxAgentCost) * 100;
                    return (
                      <tr
                        key={row.agent}
                        onClick={() => onFilterByAgent(row.agent)}
                        className="cursor-pointer transition hover:bg-zinc-800/40"
                      >
                        <td className="py-2.5 pr-3">
                          <div className="flex items-center gap-2">
                            <span
                              className="h-2 w-2 rounded-full"
                              style={{ backgroundColor: meta.color }}
                            />
                            <span className="font-medium text-zinc-200">{meta.label}</span>
                          </div>
                          <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-zinc-800">
                            <div
                              className="h-full rounded-full"
                              style={{ width: `${pct}%`, backgroundColor: meta.color }}
                            />
                          </div>
                        </td>
                        <td className="py-2.5 text-right font-mono text-zinc-400 tabular-nums">
                          {row.sessions}
                        </td>
                        <td className="py-2.5 text-right font-mono text-zinc-300 tabular-nums">
                          {formatTokens(row.tokens.total)}
                        </td>
                        <td className="py-2.5 text-right font-mono text-amber-300/90 tabular-nums">
                          {row.wastedUsd > 0 ? formatUsd(row.wastedUsd) : '—'}
                        </td>
                        <td className="py-2.5 text-right font-mono font-medium text-zinc-100 tabular-nums">
                          {formatUsd(row.costUsd)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* By Project */}
        <section className="rounded-xl border border-zinc-800/90 bg-zinc-900/70 p-4 sm:p-5">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-zinc-100">Spend by Project</h2>
            <span className="text-[11px] text-zinc-500">Click row to filter</span>
          </div>
          {overview.byProject.length === 0 ? (
            <p className="py-6 text-center text-xs text-zinc-500">No project data.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-zinc-800 text-[11px] text-zinc-500">
                    <th className="pb-2 font-medium">Project</th>
                    <th className="pb-2 text-right font-medium">Sessions</th>
                    <th className="pb-2 text-right font-medium">Tokens</th>
                    <th className="pb-2 text-right font-medium">Waste</th>
                    <th className="pb-2 text-right font-medium">Cost</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800/60">
                  {overview.byProject.map((row) => {
                    const pct = (row.costUsd / maxProjectCost) * 100;
                    return (
                      <tr
                        key={row.projectPath}
                        onClick={() => onFilterByProject(row.projectName)}
                        className="cursor-pointer transition hover:bg-zinc-800/40"
                      >
                        <td className="py-2.5 pr-3">
                          <div className="font-medium text-zinc-200">{row.projectName}</div>
                          <div
                            className="max-w-[220px] truncate font-mono text-[10px] text-zinc-500"
                            title={row.projectPath}
                          >
                            {row.projectPath}
                          </div>
                          <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-zinc-800">
                            <div
                              className="h-full rounded-full bg-sky-400/80"
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        </td>
                        <td className="py-2.5 text-right font-mono text-zinc-400 tabular-nums">
                          {row.sessions}
                        </td>
                        <td className="py-2.5 text-right font-mono text-zinc-300 tabular-nums">
                          {formatTokens(row.tokens.total)}
                        </td>
                        <td className="py-2.5 text-right font-mono text-amber-300/90 tabular-nums">
                          {row.wastedUsd > 0 ? formatUsd(row.wastedUsd) : '—'}
                        </td>
                        <td className="py-2.5 text-right font-mono font-medium text-zinc-100 tabular-nums">
                          {formatUsd(row.costUsd)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      {/* Spend by Model + Top Waste Findings */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* By Model */}
        <section className="rounded-xl border border-zinc-800/90 bg-zinc-900/70 p-4 sm:p-5">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-zinc-100">Spend by Model</h2>
            <span className="font-mono text-[11px] text-zinc-500">
              {overview.byModel.length} model{overview.byModel.length === 1 ? '' : 's'}
            </span>
          </div>
          {overview.byModel.length === 0 ? (
            <p className="py-6 text-center text-xs text-zinc-500">No model usage recorded.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-zinc-800 text-[11px] text-zinc-500">
                    <th className="pb-2 font-medium">Model</th>
                    <th className="pb-2 text-right font-medium">Turns</th>
                    <th className="pb-2 text-right font-medium">Tokens</th>
                    <th className="pb-2 text-right font-medium">Cost</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800/60">
                  {overview.byModel.map((row) => {
                    const pct = (row.costUsd / maxModelCost) * 100;
                    return (
                      <tr key={row.model} className="hover:bg-zinc-800/20">
                        <td className="py-2.5 pr-3">
                          <span className="font-mono text-zinc-200">{row.model}</span>
                          <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-zinc-800">
                            <div
                              className="h-full rounded-full bg-emerald-400/80"
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        </td>
                        <td className="py-2.5 text-right font-mono text-zinc-400 tabular-nums">
                          {row.turns}
                        </td>
                        <td className="py-2.5 text-right font-mono text-zinc-300 tabular-nums">
                          {formatTokens(row.tokens.total)}
                        </td>
                        <td className="py-2.5 text-right font-mono font-medium text-zinc-100 tabular-nums">
                          {formatUsd(row.costUsd)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Top Findings Preview */}
        <section className="rounded-xl border border-zinc-800/90 bg-zinc-900/70 p-4 sm:p-5">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-zinc-100">Top Waste &amp; Loop Findings</h2>
            <button
              type="button"
              onClick={onNavigateFindings}
              className="text-xs font-medium text-amber-300 hover:text-amber-200"
            >
              View all ({overview.totals.findingsCount}) →
            </button>
          </div>
          {overview.topFindings.length === 0 ? (
            <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/5 p-6 text-center text-xs text-emerald-300">
              No waste or loop incidents detected for the current filters.
            </div>
          ) : (
            <div className="space-y-2.5">
              {overview.topFindings.slice(0, 4).map((finding) => {
                const agentMeta = getAgentMeta(finding.agent);
                return (
                  <div
                    key={finding.id}
                    className="rounded-lg border border-zinc-800 bg-zinc-950/70 p-3 transition hover:border-zinc-700"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${SEVERITY_STYLES[finding.severity]}`}
                        >
                          {finding.severity}
                        </span>
                        <span className="rounded border border-zinc-700 bg-zinc-800/80 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                          {RULE_LABELS[finding.ruleId] ?? finding.ruleId}
                        </span>
                        <span className={`rounded border px-1.5 py-0.5 text-[10px] ${agentMeta.badgeClass}`}>
                          {agentMeta.label}
                        </span>
                      </div>
                      <span className="font-mono text-xs font-semibold text-amber-300 tabular-nums">
                        {formatUsd(finding.estimatedWastedUsd)}
                      </span>
                    </div>
                    <p className="mt-1.5 text-xs font-medium text-zinc-200">{finding.title}</p>
                    <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-zinc-500">
                      <span className="truncate font-mono">{finding.projectName}</span>
                      <button
                        type="button"
                        onClick={() => onInspectSession(finding.sessionId, finding.turnIndices[0])}
                        className="shrink-0 rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[11px] font-medium text-zinc-200 hover:border-amber-500/40 hover:text-amber-200"
                      >
                        Inspect Turn →
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {/* Collapsible Parse Warnings */}
      {overview.warnings.length > 0 && (
        <section className="rounded-xl border border-amber-500/20 bg-zinc-900/60 p-4">
          <button
            type="button"
            onClick={() => setWarningsOpen((v) => !v)}
            className="flex w-full items-center justify-between text-left text-xs font-medium text-amber-200"
          >
            <span>
              {overview.warnings.length} Non-Fatal Parser Warning
              {overview.warnings.length === 1 ? '' : 's'}
            </span>
            <span className="font-mono text-[11px] text-zinc-400">
              {warningsOpen ? 'Hide' : 'Show details'}
            </span>
          </button>
          {warningsOpen && (
            <ul className="mt-3 space-y-1.5 border-t border-zinc-800 pt-3 font-mono text-[11px] text-zinc-400">
              {overview.warnings.map((w, idx) => (
                <li key={`${w.parserId}-${w.code}-${idx}`} className="flex flex-wrap gap-2">
                  <span className="text-amber-300">[{w.parserId}]</span>
                  <span className="text-zinc-300">{w.code}:</span>
                  <span>{w.message}</span>
                  {w.sourceFile && <span className="text-zinc-500">({w.sourceFile})</span>}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
