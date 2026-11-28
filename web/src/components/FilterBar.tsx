import type { AgentId } from '../../../src/core/types.js';
import type { ViewMode } from '../App';
import {
  getAgentMeta,
  KNOWN_AGENTS,
  type DashboardFilters,
  type DateRangePreset,
} from '../api';

export type ActiveRoute = 'overview' | 'findings' | 'sessions' | 'inspector';

interface FilterBarProps {
  route: ActiveRoute;
  onNavigate: (route: ActiveRoute) => void;
  viewMode: ViewMode;
  onChangeViewMode: (mode: ViewMode) => void;
  filters: DashboardFilters;
  onChangeFilters: (next: DashboardFilters) => void;
  projects: string[];
  isDemo: boolean;
  redactLocked?: boolean;
  rescanning: boolean;
  onRescan: () => void;
  sessionsCount?: number;
  findingsCount?: number;
  inspectorLabel?: string;
}

const DATE_RANGES: Array<{ value: DateRangePreset; label: string }> = [
  { value: '7d', label: '7d' },
  { value: '30d', label: '30d' },
  { value: 'all', label: 'All' },
];

export function FilterBar({
  route,
  onNavigate,
  viewMode,
  onChangeViewMode,
  filters,
  onChangeFilters,
  projects,
  isDemo,
  redactLocked = false,
  rescanning,
  onRescan,
  sessionsCount,
  findingsCount,
  inspectorLabel,
}: FilterBarProps) {
  const isSimple = viewMode === 'simple';

  const toggleAgent = (agent: AgentId) => {
    const exists = filters.agents.includes(agent);
    const nextAgents = exists
      ? filters.agents.filter((a) => a !== agent)
      : [...filters.agents, agent];
    onChangeFilters({ ...filters, agents: nextAgents });
  };

  const hasActiveFilters =
    filters.range !== 'all' || filters.agents.length > 0 || filters.project !== '';

  return (
    <header className="sticky top-0 z-30 border-b border-zinc-800/80 bg-zinc-950/95 backdrop-blur-md">
      {isDemo && (
        <div className="border-b border-amber-500/30 bg-amber-500/10 px-4 py-1.5 text-center text-xs font-medium text-amber-200">
          <span className="mr-2 inline-flex items-center rounded border border-amber-400/40 bg-amber-400/20 px-1.5 py-0.5 font-mono text-[10px] font-bold tracking-wider text-amber-200 uppercase">
            DEMO MODE
          </span>
          {isSimple
            ? 'Sample 14-day dataset'
            : 'Viewing deterministic 14-day synthetic dataset across Claude Code, Codex CLI, Cursor, and Aider.'}
        </div>
      )}

      <div className="mx-auto max-w-7xl px-4 sm:px-6">
        {/* Top Row: Brand, Navigation Tabs, View Switch, Global Actions */}
        <div className="flex flex-wrap items-center justify-between gap-3 py-3">
          <div className="flex items-center gap-6">
            <button
              type="button"
              onClick={() => onNavigate('overview')}
              className="flex items-center gap-2.5 text-left focus:outline-none"
            >
              <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-900 text-amber-400 shadow-inner">
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  className="h-4 w-4"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M3 13.125C3 12.504 3.504 12 4.125 12h2.25c.621 0 1.125.504 1.125 1.125v6.75C7.5 20.496 6.996 21 6.375 21h-2.25A1.125 1.125 0 0 1 3 19.875v-6.75ZM9.75 8.625c0-.621.504-1.125 1.125-1.125h2.25c.621 0 1.125.504 1.125 1.125v11.25c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 0 1-1.125-1.125V8.625ZM16.5 4.125c0-.621.504-1.125 1.125-1.125h2.25C20.496 3 21 3.504 21 4.125v15.75c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 0 1-1.125-1.125V4.125Z"
                  />
                </svg>
              </span>
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold tracking-tight text-zinc-100">
                    Local Auditor
                  </span>
                  {!isSimple && (
                    <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
                      100% OFFLINE
                    </span>
                  )}
                </div>
                {!isSimple && (
                  <p className="text-[11px] text-zinc-500">127.0.0.1 local transcript &amp; cost audit</p>
                )}
              </div>
            </button>

            <nav className="flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900/70 p-1">
              <TabButton
                active={route === 'overview'}
                onClick={() => onNavigate('overview')}
                label="Overview"
              />
              <TabButton
                active={route === 'findings'}
                onClick={() => onNavigate('findings')}
                label="Waste & Loops"
                badge={findingsCount}
                badgeTone="amber"
              />
              <TabButton
                active={route === 'sessions'}
                onClick={() => onNavigate('sessions')}
                label="Sessions"
                badge={sessionsCount}
              />
              {route === 'inspector' && (
                <TabButton
                  active
                  onClick={() => onNavigate('inspector')}
                  label={
                    isSimple
                      ? 'Session'
                      : inspectorLabel
                        ? `Inspector: ${inspectorLabel}`
                        : 'Session Inspector'
                  }
                />
              )}
            </nav>
          </div>

          <div className="flex items-center gap-2">
            {/* Simple / Advanced Switch */}
            <div
              role="group"
              aria-label="Dashboard view mode"
              className="flex items-center gap-0.5 rounded-lg border border-zinc-800 bg-zinc-900/80 p-0.5"
            >
              <button
                type="button"
                onClick={() => onChangeViewMode('simple')}
                aria-pressed={isSimple}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                  isSimple
                    ? 'bg-zinc-800 text-zinc-100 shadow-sm'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                Simple
              </button>
              <button
                type="button"
                onClick={() => onChangeViewMode('advanced')}
                aria-pressed={!isSimple}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                  !isSimple
                    ? 'bg-zinc-800 text-zinc-100 shadow-sm'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                Advanced
              </button>
            </div>

            <button
              type="button"
              onClick={() => {
                if (!redactLocked) {
                  onChangeFilters({ ...filters, redact: !filters.redact });
                }
              }}
              disabled={redactLocked}
              aria-pressed={filters.redact}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                filters.redact
                  ? 'border-violet-500/50 bg-violet-500/15 text-violet-200 shadow-sm'
                  : 'border-zinc-800 bg-zinc-900 text-zinc-300 hover:border-zinc-700 hover:text-zinc-100'
              } ${redactLocked ? 'cursor-not-allowed opacity-90' : ''}`}
              title={
                redactLocked
                  ? 'Privacy Mode locked ON by --redact flag'
                  : 'Mask project names, file paths, and prompt previews (?redact=1)'
              }
            >
              <svg
                viewBox="0 0 20 20"
                fill="currentColor"
                className="h-3.5 w-3.5"
                aria-hidden="true"
              >
                <path
                  fillRule="evenodd"
                  d="M10 1a4.5 4.5 0 0 0-4.5 4.5V9H5a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6a2 2 0 0 0-2-2h-.5V5.5A4.5 4.5 0 0 0 10 1Zm3 8V5.5a3 3 0 1 0-6 0V9h6Z"
                  clipRule="evenodd"
                />
              </svg>
              {isSimple
                ? filters.redact
                  ? 'Private'
                  : 'Privacy'
                : `Privacy Mode: ${filters.redact ? 'ON' : 'OFF'}`}
            </button>

            {!isSimple && (
              <button
                type="button"
                onClick={onRescan}
                disabled={rescanning}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-zinc-700 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <svg
                  viewBox="0 0 20 20"
                  fill="currentColor"
                  className={`h-3.5 w-3.5 ${rescanning ? 'animate-spin text-amber-400' : 'text-zinc-400'}`}
                  aria-hidden="true"
                >
                  <path
                    fillRule="evenodd"
                    d="M15.312 11.424a5.5 5.5 0 0 1-9.201 2.466l-.312-.311h2.433a.75.75 0 0 0 0-1.5H3.989a.75.75 0 0 0-.75.75v4.242a.75.75 0 0 0 1.5 0v-2.43l.31.31a7 7 0 0 0 11.712-3.138.75.75 0 0 0-1.449-.39Zm1.23-3.723a.75.75 0 0 0 .219-.53V2.929a.75.75 0 0 0-1.5 0V5.36l-.31-.31A7 7 0 0 0 3.239 8.188a.75.75 0 1 0 1.448.389A5.5 5.5 0 0 1 13.89 6.11l.311.31h-2.432a.75.75 0 0 0 0 1.5h4.243a.75.75 0 0 0 .53-.219Z"
                    clipRule="evenodd"
                  />
                </svg>
                {rescanning ? 'Rescanning…' : 'Rescan'}
              </button>
            )}
          </div>
        </div>

        {/* Bottom Row: Date Range, Agent Multi-Select (Advanced or active chips), Project Selector */}
        {route !== 'inspector' && (
          <div className="flex flex-wrap items-center gap-3 border-t border-zinc-800/70 py-2.5 text-xs">
            {/* Date range pills */}
            <div className="flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900/70 p-0.5">
              {DATE_RANGES.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => onChangeFilters({ ...filters, range: opt.value })}
                  className={`rounded px-2.5 py-1 font-mono text-[11px] font-medium transition ${
                    filters.range === opt.value
                      ? 'bg-zinc-800 text-zinc-100 shadow-sm'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {!isSimple && (
              <>
                <div className="h-4 w-px bg-zinc-800" aria-hidden="true" />

                {/* Agent multi-select toggles */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-medium text-zinc-500">Agents:</span>
                  {KNOWN_AGENTS.map((agent) => {
                    const meta = getAgentMeta(agent);
                    const selected = filters.agents.includes(agent);
                    return (
                      <button
                        key={agent}
                        type="button"
                        onClick={() => toggleAgent(agent)}
                        aria-pressed={selected}
                        className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-medium transition ${
                          selected
                            ? meta.badgeClass
                            : 'border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200'
                        }`}
                      >
                        <span className={`h-1.5 w-1.5 rounded-full ${meta.dotClass}`} />
                        {meta.label}
                      </button>
                    );
                  })}
                </div>
              </>
            )}

            <div className="h-4 w-px bg-zinc-800" aria-hidden="true" />

            {/* Project selector */}
            <div className="flex items-center gap-2">
              <label htmlFor="project-filter" className="text-[11px] font-medium text-zinc-500">
                Project:
              </label>
              <select
                id="project-filter"
                value={filters.project}
                onChange={(e) => onChangeFilters({ ...filters, project: e.target.value })}
                className="rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-200 focus:border-zinc-600 focus:outline-none"
              >
                <option value="">All projects</option>
                {projects.map((p, index) => (
                  <option key={`${p}-${index}`} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </div>

            {isSimple && filters.agents.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                {filters.agents.map((agent) => {
                  const meta = getAgentMeta(agent);
                  return (
                    <button
                      key={agent}
                      type="button"
                      onClick={() => toggleAgent(agent)}
                      className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-medium ${meta.badgeClass}`}
                      title="Click to remove agent filter"
                    >
                      <span className={`h-1.5 w-1.5 rounded-full ${meta.dotClass}`} />
                      {meta.label} ×
                    </button>
                  );
                })}
              </div>
            )}

            {hasActiveFilters && (
              <button
                type="button"
                onClick={() =>
                  onChangeFilters({
                    ...filters,
                    range: 'all',
                    agents: [],
                    project: '',
                  })
                }
                className="ml-auto text-[11px] text-zinc-400 underline decoration-zinc-700 underline-offset-2 hover:text-zinc-200"
              >
                Clear filters
              </button>
            )}
          </div>
        )}
      </div>
    </header>
  );
}

function TabButton({
  active,
  onClick,
  label,
  badge,
  badgeTone = 'zinc',
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  badge?: number;
  badgeTone?: 'zinc' | 'amber';
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition ${
        active
          ? 'bg-zinc-800 text-zinc-100 shadow-sm'
          : 'text-zinc-400 hover:bg-zinc-800/40 hover:text-zinc-200'
      }`}
    >
      <span>{label}</span>
      {badge !== undefined && (
        <span
          className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] tabular-nums ${
            badgeTone === 'amber' && badge > 0
              ? 'bg-amber-500/20 text-amber-300'
              : 'bg-zinc-800 text-zinc-400'
          }`}
        >
          {badge}
        </span>
      )}
    </button>
  );
}
