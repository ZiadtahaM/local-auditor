import { useEffect, useMemo, useState } from 'react';
import type { AuditRuleId, Severity } from '../../../src/core/types.js';
import type { ViewMode } from '../App';
import {
  fetchFindings,
  formatTokens,
  formatUsd,
  getAgentMeta,
  RULE_LABELS,
  SEVERITY_STYLES,
  type DashboardFilters,
  type FindingsResponse,
} from '../api';

interface FindingsPageProps {
  filters: DashboardFilters;
  viewMode: ViewMode;
  refreshKey: number;
  onInspectSession: (sessionId: string, turnIndex?: number) => void;
}

const RULE_OPTIONS: Array<{ value: AuditRuleId | 'all'; label: string }> = [
  { value: 'all', label: 'All Rules' },
  { value: 'repeated-file-read', label: 'Repeated File Read' },
  { value: 'retry-loop', label: 'Retry Loop' },
  { value: 'context-bloat', label: 'Context Bloat' },
  { value: 'expensive-turn', label: 'Expensive Turn' },
];

const SEVERITY_OPTIONS: Array<{ value: Severity | 'all'; label: string }> = [
  { value: 'all', label: 'All Severities' },
  { value: 'critical', label: 'Critical' },
  { value: 'warn', label: 'Warn' },
  { value: 'info', label: 'Info' },
];

export function FindingsPage({
  filters,
  viewMode,
  refreshKey,
  onInspectSession,
}: FindingsPageProps) {
  const isSimple = viewMode === 'simple';
  const [ruleId, setRuleId] = useState<AuditRuleId | 'all'>('all');
  const [severity, setSeverity] = useState<Severity | 'all'>('all');
  const [search, setSearch] = useState('');
  const [data, setData] = useState<FindingsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetchFindings(filters, isSimple ? {} : { ruleId, severity })
      .then((res) => {
        if (!cancelled) {
          setData(res);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [filters, isSimple, ruleId, severity, refreshKey]);

  const visibleFindings = useMemo(() => {
    const list = data?.findings ?? [];
    const q = search.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (f) =>
        f.title.toLowerCase().includes(q) ||
        f.summary.toLowerCase().includes(q) ||
        f.projectName.toLowerCase().includes(q) ||
        (f.target ?? '').toLowerCase().includes(q),
    );
  }, [data, search]);

  return (
    <div className="space-y-5">
      {/* Header & Totals Banner */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-zinc-800/90 bg-zinc-900/70 p-4 sm:p-5">
        <div>
          <h1 className="text-base font-semibold text-zinc-100">
            {isSimple ? 'Waste & Loops' : 'Waste & Loop Audit Findings'}
          </h1>
          <p className="mt-0.5 text-xs text-zinc-400">
            {isSimple
              ? 'Sessions with repeated reads, retry loops, or extra spend.'
              : 'Deterministic findings ranked by estimated wasted USD. Jump directly to offending turns in the Session Inspector.'}
          </p>
        </div>
        {data && (
          <div className="flex items-center gap-4">
            <div className="text-right">
              <div className="text-[11px] text-zinc-500">
                {isSimple ? 'Potential Savings' : 'Estimated Waste'}
              </div>
              <div className="font-mono text-lg font-semibold text-amber-300 tabular-nums">
                {formatUsd(data.totalWastedUsd)}
              </div>
            </div>
            {!isSimple && (
              <>
                <div className="h-8 w-px bg-zinc-800" />
                <div className="text-right">
                  <div className="text-[11px] text-zinc-500">Wasted Tokens</div>
                  <div className="font-mono text-lg font-semibold text-zinc-200 tabular-nums">
                    {formatTokens(data.totalWastedTokens)}
                  </div>
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* Rule & Severity Filter Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-3">
        {!isSimple ? (
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex flex-wrap items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-950 p-0.5">
              {RULE_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setRuleId(opt.value)}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                    ruleId === opt.value
                      ? 'bg-zinc-800 text-zinc-100'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-950 p-0.5">
              {SEVERITY_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setSeverity(opt.value)}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                    severity === opt.value
                      ? 'bg-zinc-800 text-zinc-100'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <span className="text-xs text-zinc-500">
            {visibleFindings.length} issue{visibleFindings.length === 1 ? '' : 's'}
          </span>
        )}

        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={isSimple ? 'Search issues or projects…' : 'Filter by target file, command, project…'}
          className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 focus:border-zinc-600 focus:outline-none sm:w-64"
        />
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-xs text-rose-200">
          Failed to load findings: {error}
        </div>
      )}

      {loading && !data && (
        <div className="space-y-3">
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-36 animate-pulse rounded-xl border border-zinc-800 bg-zinc-900/50" />
          ))}
        </div>
      )}

      {!loading && visibleFindings.length === 0 && (
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-10 text-center">
          <p className="text-sm font-medium text-zinc-300">No findings match your filters</p>
          <p className="mt-1 text-xs text-zinc-500">
            Try clearing rule, severity, or date range filters to inspect all sessions.
          </p>
        </div>
      )}

      {/* Ranked Finding Cards */}
      <div className="space-y-3">
        {visibleFindings.map((finding) => {
          const agentMeta = getAgentMeta(finding.agent);
          if (isSimple) {
            const dotClass =
              finding.severity === 'critical'
                ? 'bg-rose-400'
                : finding.severity === 'warn'
                  ? 'bg-amber-400'
                  : 'bg-sky-400';
            return (
              <article
                key={finding.id}
                className="rounded-xl border border-zinc-800/90 bg-zinc-900/70 p-4 transition hover:border-zinc-700 sm:p-5"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2">
                      <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${dotClass}`} />
                      <h2 className="text-sm font-semibold text-zinc-100">{finding.title}</h2>
                    </div>
                    <p className="pl-4.5 text-xs text-zinc-400">
                      {agentMeta.label} · {finding.projectName}
                    </p>
                  </div>

                  <div className="flex items-center gap-3">
                    <span className="font-mono text-base font-semibold text-amber-300 tabular-nums">
                      {formatUsd(finding.estimatedWastedUsd)}
                    </span>
                    <button
                      type="button"
                      onClick={() => onInspectSession(finding.sessionId, finding.turnIndices[0])}
                      className="rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-semibold text-amber-200 transition hover:bg-amber-500/25"
                    >
                      Inspect →
                    </button>
                  </div>
                </div>

                <div className="mt-3 rounded-lg border border-zinc-800/80 bg-zinc-950/70 px-3 py-2 text-xs text-zinc-300">
                  <span className="font-semibold text-emerald-300">Tip: </span>
                  {finding.recommendation}
                </div>
              </article>
            );
          }

          return (
            <article
              key={finding.id}
              className="rounded-xl border border-zinc-800/90 bg-zinc-900/70 p-4 transition hover:border-zinc-700 sm:p-5"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`rounded border px-2 py-0.5 font-mono text-[10px] font-bold uppercase ${SEVERITY_STYLES[finding.severity]}`}
                    >
                      {finding.severity}
                    </span>
                    <span className="rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 font-mono text-[11px] text-zinc-200">
                      {RULE_LABELS[finding.ruleId] ?? finding.ruleId}
                    </span>
                    <span className={`rounded border px-2 py-0.5 text-[11px] ${agentMeta.badgeClass}`}>
                      {agentMeta.label}
                    </span>
                    <span className="rounded border border-zinc-800 bg-zinc-950 px-2 py-0.5 font-mono text-[11px] text-zinc-300">
                      {finding.projectName}
                    </span>
                    <span className="font-mono text-[11px] text-zinc-500 tabular-nums">
                      {finding.occurrences}× occurrences
                    </span>
                  </div>
                  <h2 className="text-sm font-semibold text-zinc-100">{finding.title}</h2>
                </div>

                <div className="flex items-center gap-3">
                  <div className="text-right">
                    <div className="font-mono text-base font-semibold text-amber-300 tabular-nums">
                      {formatUsd(finding.estimatedWastedUsd)}
                    </div>
                    <div className="flex items-center justify-end gap-1.5 font-mono text-[11px] text-zinc-400 tabular-nums">
                      <span>{formatTokens(finding.estimatedWastedTokens)} tok</span>
                      <span
                        className={`rounded px-1 py-0.5 text-[9px] uppercase ${
                          finding.accuracy === 'exact'
                            ? 'bg-emerald-500/15 text-emerald-300'
                            : 'bg-amber-500/15 text-amber-300'
                        }`}
                      >
                        {finding.accuracy}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onInspectSession(finding.sessionId, finding.turnIndices[0])}
                    className="rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-semibold text-amber-200 transition hover:bg-amber-500/25"
                  >
                    Inspect Turn →
                  </button>
                </div>
              </div>

              {finding.target && (
                <div className="mt-2.5 inline-flex max-w-full items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-950 px-2.5 py-1 font-mono text-xs text-sky-300">
                  <span className="text-zinc-500">target:</span>
                  <span className="truncate">{finding.target}</span>
                </div>
              )}

              <p className="mt-2.5 text-xs leading-relaxed text-zinc-300">{finding.summary}</p>

              <div className="mt-3 rounded-lg border border-zinc-800/80 bg-zinc-950/70 px-3 py-2 text-xs text-zinc-300">
                <span className="font-semibold text-emerald-300">Recommendation: </span>
                {finding.recommendation}
              </div>

              {finding.turnIndices.length > 0 && (
                <div className="mt-3 flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-zinc-500">Flagged turns:</span>
                  {finding.turnIndices.map((idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => onInspectSession(finding.sessionId, idx)}
                      className="rounded border border-zinc-800 bg-zinc-950 px-2 py-0.5 font-mono text-[11px] text-zinc-300 transition hover:border-amber-500/40 hover:text-amber-200"
                    >
                      Turn #{idx}
                    </button>
                  ))}
                </div>
              )}
            </article>
          );
        })}
      </div>
    </div>
  );
}
