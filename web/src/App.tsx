import { useCallback, useEffect, useRef, useState } from 'react';
import type { OverviewMetrics } from '../../src/core/types.js';
import { fetchOverview, postRescan, type DashboardFilters } from './api';
import { FilterBar, type ActiveRoute } from './components/FilterBar';
import { FindingsPage } from './pages/FindingsPage';
import { OverviewPage } from './pages/OverviewPage';
import { SessionInspectorPage } from './pages/SessionInspectorPage';
import { SessionsPage } from './pages/SessionsPage';

export type ViewMode = 'simple' | 'advanced';

const VIEW_MODE_STORAGE_KEY = 'local-auditor:viewMode';

interface RouteState {
  route: ActiveRoute;
  sessionId: string | null;
  highlightTurn?: number;
}

function getInitialViewMode(): ViewMode {
  const param = new URLSearchParams(window.location.search).get('view')?.trim().toLowerCase();
  if (param === 'advanced' || param === 'simple') {
    return param;
  }
  try {
    const stored = window.localStorage.getItem(VIEW_MODE_STORAGE_KEY);
    if (stored === 'advanced' || stored === 'simple') {
      return stored;
    }
  } catch {
    // Ignore storage errors in restricted contexts
  }
  return 'simple';
}

function parseLocation(): RouteState {
  const pathname = window.location.pathname;
  const params = new URLSearchParams(window.location.search);
  const rawTurn = params.get('turn');
  const parsedTurn = rawTurn !== null && /^\d+$/.test(rawTurn) ? Number(rawTurn) : undefined;

  if (pathname.startsWith('/sessions/')) {
    const id = decodeURIComponent(pathname.slice('/sessions/'.length));
    if (id) {
      return { route: 'inspector', sessionId: id, highlightTurn: parsedTurn };
    }
  }
  if (pathname === '/sessions') {
    return { route: 'sessions', sessionId: null };
  }
  if (pathname === '/findings') {
    return { route: 'findings', sessionId: null };
  }
  return { route: 'overview', sessionId: null };
}

function getInitialRedact(): boolean {
  const raw = new URLSearchParams(window.location.search).get('redact')?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

function routeToPath(state: RouteState, redact: boolean): string {
  const params = new URLSearchParams();
  if (state.route === 'inspector' && state.sessionId && state.highlightTurn !== undefined) {
    params.set('turn', String(state.highlightTurn));
  }
  if (redact) {
    params.set('redact', '1');
  }
  const qs = params.toString();
  const suffix = qs ? `?${qs}` : '';
  if (state.route === 'inspector' && state.sessionId) {
    return `/sessions/${encodeURIComponent(state.sessionId)}${suffix}`;
  }
  if (state.route === 'sessions') return `/sessions${suffix}`;
  if (state.route === 'findings') return `/findings${suffix}`;
  return `/${suffix}`;
}

export function App() {
  const [routeState, setRouteState] = useState<RouteState>(() => parseLocation());
  const [returnRoute, setReturnRoute] = useState<'overview' | 'findings' | 'sessions'>('sessions');
  const [viewMode, setViewMode] = useState<ViewMode>(() => getInitialViewMode());
  const [filters, setFilters] = useState<DashboardFilters>(() => ({
    range: 'all',
    agents: [],
    project: '',
    redact: getInitialRedact(),
  }));

  const handleChangeViewMode = useCallback((mode: ViewMode) => {
    setViewMode(mode);
    try {
      window.localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode);
    } catch {
      // Ignore storage errors
    }
  }, []);

  const [overview, setOverview] = useState<OverviewMetrics | null>(null);
  const [knownProjects, setKnownProjects] = useState<string[]>([]);
  const [overviewLoading, setOverviewLoading] = useState(true);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [rescanning, setRescanning] = useState(false);
  const [rescanNotice, setRescanNotice] = useState<string | null>(null);
  const prevRedactRef = useRef(filters.redact);
  const rescanTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (rescanTimerRef.current !== null) {
        window.clearTimeout(rescanTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const onPopState = () => {
      setRouteState(parseLocation());
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = useCallback(
    (next: RouteState) => {
      setRouteState(next);
      const targetUrl = routeToPath(next, filters.redact);
      if (`${window.location.pathname}${window.location.search}` !== targetUrl) {
        window.history.pushState(null, '', targetUrl);
      }
    },
    [filters.redact],
  );

  const handleTabNavigate = useCallback(
    (tab: ActiveRoute) => {
      if (tab === 'inspector') {
        if (routeState.sessionId) {
          navigate({
            route: 'inspector',
            sessionId: routeState.sessionId,
            highlightTurn: routeState.highlightTurn,
          });
        }
        return;
      }
      setReturnRoute(tab);
      navigate({ route: tab, sessionId: null });
    },
    [navigate, routeState.highlightTurn, routeState.sessionId],
  );

  const handleInspectSession = useCallback(
    (sessionId: string, turnIndex?: number) => {
      if (routeState.route !== 'inspector') {
        setReturnRoute(routeState.route);
      }
      navigate({ route: 'inspector', sessionId, highlightTurn: turnIndex });
    },
    [navigate, routeState.route],
  );

  useEffect(() => {
    let cancelled = false;
    const redactChanged = prevRedactRef.current !== filters.redact;
    prevRedactRef.current = filters.redact;
    if (redactChanged) {
      setKnownProjects([]);
    }
    setOverviewLoading(true);
    setOverviewError(null);
    fetchOverview(filters)
      .then((res) => {
        if (cancelled) return;
        setOverview(res);
        setOverviewLoading(false);
        if (res.isRedacted && !filters.redact) {
          setKnownProjects([]);
          setFilters((prev) => ({ ...prev, redact: true, project: '' }));
          return;
        }
        const names = Array.from(
          new Set(res.byProject.map((p) => p.projectName).filter(Boolean)),
        ).sort();
        if (
          redactChanged ||
          (!filters.project && filters.agents.length === 0 && filters.range === 'all')
        ) {
          setKnownProjects(names);
        } else {
          setKnownProjects((prev) => Array.from(new Set([...prev, ...names])).sort());
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setOverviewError(err instanceof Error ? err.message : String(err));
        setOverviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [filters, refreshKey]);

  const handleRescan = useCallback(async () => {
    if (rescanTimerRef.current !== null) {
      window.clearTimeout(rescanTimerRef.current);
      rescanTimerRef.current = null;
    }
    setRescanning(true);
    setRescanNotice(null);
    try {
      const res = await postRescan(false);
      setRefreshKey((k) => k + 1);
      setRescanNotice(
        `Rescanned ${res.sessionsCount} sessions (${res.findingsCount} findings)`,
      );
      rescanTimerRef.current = window.setTimeout(() => {
        rescanTimerRef.current = null;
        setRescanNotice(null);
      }, 4000);
    } catch (err) {
      setRescanNotice(
        `Rescan failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setRescanning(false);
    }
  }, []);

  const handleChangeFilters = useCallback(
    (next: DashboardFilters) => {
      const effectiveRedact = overview?.isRedacted ? true : next.redact;
      const adjustedNext =
        effectiveRedact !== next.redact ? { ...next, redact: effectiveRedact } : next;
      // Reset project list and selected project when Privacy Mode toggles so unredacted names never linger
      if (adjustedNext.redact !== filters.redact) {
        setKnownProjects([]);
        setFilters({ ...adjustedNext, project: '' });
        const syncedUrl = routeToPath(routeState, adjustedNext.redact);
        if (`${window.location.pathname}${window.location.search}` !== syncedUrl) {
          window.history.replaceState(null, '', syncedUrl);
        }
      } else {
        setFilters(adjustedNext);
      }
    },
    [filters.redact, overview?.isRedacted, routeState],
  );

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100">
      <FilterBar
        route={routeState.route}
        onNavigate={handleTabNavigate}
        viewMode={viewMode}
        onChangeViewMode={handleChangeViewMode}
        filters={filters}
        onChangeFilters={handleChangeFilters}
        projects={knownProjects}
        isDemo={overview?.isDemo ?? false}
        redactLocked={Boolean(overview?.isRedacted)}
        rescanning={rescanning}
        onRescan={handleRescan}
        sessionsCount={overview?.totals.sessions}
        findingsCount={overview?.totals.findingsCount}
        inspectorLabel={routeState.sessionId?.slice(0, 12)}
      />

      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6">
        {rescanNotice && (
          <div className="mb-4 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-2 text-xs text-emerald-200">
            {rescanNotice}
          </div>
        )}

        {routeState.route === 'overview' && (
          <OverviewPage
            overview={overview}
            loading={overviewLoading}
            error={overviewError}
            viewMode={viewMode}
            onSwitchToAdvanced={() => handleChangeViewMode('advanced')}
            onInspectSession={handleInspectSession}
            onNavigateFindings={() => handleTabNavigate('findings')}
            onFilterByAgent={(agent) =>
              handleChangeFilters({
                ...filters,
                agents: filters.agents.includes(agent) ? [] : [agent],
              })
            }
            onFilterByProject={(projectName) =>
              handleChangeFilters({
                ...filters,
                project: filters.project === projectName ? '' : projectName,
              })
            }
          />
        )}

        {routeState.route === 'findings' && (
          <FindingsPage
            filters={filters}
            viewMode={viewMode}
            refreshKey={refreshKey}
            onInspectSession={handleInspectSession}
          />
        )}

        {routeState.route === 'sessions' && (
          <SessionsPage
            filters={filters}
            viewMode={viewMode}
            refreshKey={refreshKey}
            onInspectSession={(id) => handleInspectSession(id)}
          />
        )}

        {routeState.route === 'inspector' && routeState.sessionId && (
          <SessionInspectorPage
            sessionId={routeState.sessionId}
            highlightTurn={routeState.highlightTurn}
            redact={filters.redact}
            viewMode={viewMode}
            refreshKey={refreshKey}
            onBack={() => handleTabNavigate(returnRoute)}
          />
        )}
      </main>
    </div>
  );
}
