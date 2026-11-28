import { useEffect, useMemo, useState } from 'react';
import type { ViewMode } from '../App';
import {
  fetchSessions,
  formatDateTime,
  formatTokens,
  formatUsd,
  getAgentMeta,
  type DashboardFilters,
  type SessionSortField,
  type SessionsResponse,
  type SortOrder,
} from '../api';

interface SessionsPageProps {
  filters: DashboardFilters;
  viewMode: ViewMode;
  refreshKey: number;
  onInspectSession: (sessionId: string) => void;
}

export function SessionsPage({ filters, viewMode, refreshKey, onInspectSession }: SessionsPageProps) {
  const isSimple = viewMode === 'simple';
  const [sort, setSort] = useState<SessionSortField>('date');
  const [order, setOrder] = useState<SortOrder>('desc');
  const [search, setSearch] = useState('');
  const [data, setData] = useState<SessionsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetchSessions(filters, { sort, order })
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
  }, [filters, sort, order, refreshKey]);

  const toggleSort = (field: SessionSortField) => {
    if (sort === field) {
      setOrder((prev) => (prev === 'desc' ? 'asc' : 'desc'));
    } else {
      setSort(field);
      setOrder('desc');
    }
  };

  const filteredRows = useMemo(() => {
    const list = data?.sessions ?? [];
    const q = search.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (s) =>
        s.projectName.toLowerCase().includes(q) ||
        s.projectPath.toLowerCase().includes(q) ||
        s.agent.toLowerCase().includes(q) ||
        s.externalId.toLowerCase().includes(q) ||
        s.models.some((m) => m.toLowerCase().includes(q)),
    );
  }, [data, search]);

  const sortArrow = (field: SessionSortField) => {
    if (sort !== field) return '';
    return order === 'desc' ? ' ↓' : ' ↑';
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800/90 bg-zinc-900/70 p-4">
        <div>
          <h1 className="text-base font-semibold text-zinc-100">Audited Sessions</h1>
          <p className="text-xs text-zinc-400">
            {data
              ? `Showing ${filteredRows.length} of ${data.totalCount} sessions. Click any row to inspect turns and tool calls.`
              : 'Loading sessions…'}
          </p>
        </div>

        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search project, model, agent, or ID…"
          className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 focus:border-zinc-600 focus:outline-none sm:w-72"
        />
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-xs text-rose-200">
          Failed to load sessions: {error}
        </div>
      )}

      <div className="overflow-hidden rounded-xl border border-zinc-800/90 bg-zinc-900/70">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-zinc-800 bg-zinc-950/60 text-[11px] text-zinc-400">
                <th className="px-4 py-3 font-medium">Agent</th>
                <th className="px-4 py-3 font-medium">Project</th>
                <th className="px-4 py-3 font-medium">
                  <button
                    type="button"
                    onClick={() => toggleSort('date')}
                    className="font-medium hover:text-zinc-100"
                  >
                    Started{sortArrow('date')}
                  </button>
                </th>
                {!isSimple && <th className="px-4 py-3 font-medium">Models</th>}
                {!isSimple && <th className="px-4 py-3 text-right font-medium">Turns</th>}
                {!isSimple && (
                  <th className="px-4 py-3 text-right font-medium">
                    <button
                      type="button"
                      onClick={() => toggleSort('tokens')}
                      className="font-medium hover:text-zinc-100"
                    >
                      Tokens{sortArrow('tokens')}
                    </button>
                  </th>
                )}
                <th className="px-4 py-3 text-right font-medium">
                  <button
                    type="button"
                    onClick={() => toggleSort('cost')}
                    className="font-medium hover:text-zinc-100"
                  >
                    Cost{sortArrow('cost')}
                  </button>
                </th>
                {!isSimple && <th className="px-4 py-3 text-center font-medium">Accuracy</th>}
                <th className="px-4 py-3 text-right font-medium">
                  <button
                    type="button"
                    onClick={() => toggleSort('findings')}
                    className="font-medium hover:text-zinc-100"
                  >
                    {isSimple ? 'Issues' : 'Findings'}
                    {sortArrow('findings')}
                  </button>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/70">
              {loading && !data && (
                <tr>
                  <td colSpan={isSimple ? 5 : 9} className="px-4 py-8 text-center text-zinc-500">
                    Loading sessions…
                  </td>
                </tr>
              )}
              {!loading && filteredRows.length === 0 && (
                <tr>
                  <td colSpan={isSimple ? 5 : 9} className="px-4 py-8 text-center text-zinc-500">
                    No sessions match the current filters.
                  </td>
                </tr>
              )}
              {filteredRows.map((session) => {
                const agentMeta = getAgentMeta(session.agent);
                return (
                  <tr
                    key={session.id}
                    onClick={() => onInspectSession(session.id)}
                    className="cursor-pointer transition hover:bg-zinc-800/50"
                  >
                    <td className="px-4 py-3 whitespace-nowrap">
                      <span
                        className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 text-[11px] font-medium ${agentMeta.badgeClass}`}
                      >
                        <span className={`h-1.5 w-1.5 rounded-full ${agentMeta.dotClass}`} />
                        {agentMeta.label}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1.5">
                        <span className="font-medium text-zinc-100">{session.projectName}</span>
                        {!isSimple && session.isSubagent && (
                          <span className="rounded border border-violet-500/30 bg-violet-500/15 px-1.5 py-0.5 font-mono text-[9px] text-violet-300 uppercase">
                            subagent
                          </span>
                        )}
                      </div>
                      {!isSimple && (
                        <div className="max-w-[210px] truncate font-mono text-[10px] text-zinc-500">
                          {session.externalId}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 font-mono text-[11px] whitespace-nowrap text-zinc-400 tabular-nums">
                      {formatDateTime(session.startedAt)}
                    </td>
                    {!isSimple && (
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap gap-1">
                          {session.models.slice(0, 2).map((model) => (
                            <span
                              key={model}
                              className="rounded border border-zinc-800 bg-zinc-950 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300"
                            >
                              {model}
                            </span>
                          ))}
                          {session.models.length > 2 && (
                            <span className="font-mono text-[10px] text-zinc-500">
                              +{session.models.length - 2}
                            </span>
                          )}
                        </div>
                      </td>
                    )}
                    {!isSimple && (
                      <td className="px-4 py-3 text-right font-mono text-zinc-300 tabular-nums">
                        {session.turnCount}
                      </td>
                    )}
                    {!isSimple && (
                      <td className="px-4 py-3 text-right font-mono text-zinc-300 tabular-nums">
                        {formatTokens(session.totals.total)}
                      </td>
                    )}
                    <td className="px-4 py-3 text-right font-mono whitespace-nowrap tabular-nums">
                      <span className="font-medium text-zinc-100">{formatUsd(session.costUsd)}</span>
                      {!isSimple && session.costSource !== 'pricing-table' && (
                        <span
                          className="ml-1.5 rounded bg-zinc-800 px-1 py-0.5 text-[9px] text-zinc-400"
                          title={`Cost source: ${session.costSource}`}
                        >
                          {session.costSource}
                        </span>
                      )}
                    </td>
                    {!isSimple && (
                      <td className="px-4 py-3 text-center whitespace-nowrap">
                        <span
                          className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
                            session.accuracy === 'exact'
                              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                              : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                          }`}
                        >
                          {session.accuracy}
                        </span>
                      </td>
                    )}
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      {session.findingsCount > 0 ? (
                        <span className="inline-flex items-center gap-1.5 rounded border border-amber-500/30 bg-amber-500/15 px-2 py-0.5 font-mono text-[11px] text-amber-300 tabular-nums">
                          {session.findingsCount} ({formatUsd(session.wastedUsd)})
                        </span>
                      ) : (
                        <span className="font-mono text-[11px] text-zinc-600">0</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
