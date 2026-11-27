import type {
  AgentBreakdownRow,
  AgentId,
  AuditFinding,
  DailyTrendPoint,
  FilterOptions,
  ModelBreakdownRow,
  OverviewMetrics,
  ParseWarning,
  ProjectBreakdownRow,
  Session,
  TokenUsage,
} from './types.js';

function createEmptyTokens(): TokenUsage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    accuracy: 'exact',
  };
}

function addTokens(target: TokenUsage, delta: TokenUsage): void {
  target.input += delta.input;
  target.output += delta.output;
  target.cacheRead += delta.cacheRead;
  target.cacheWrite += delta.cacheWrite;
  target.total += delta.total;
  if (delta.accuracy === 'estimated') {
    target.accuracy = 'estimated';
  }
}

function parseSinceBound(since: string, now: Date): number {
  const trimmed = since.trim();
  const relMatch = trimmed.match(/^(\d+)d$/i);
  if (relMatch) {
    const days = Number(relMatch[1]);
    return now.getTime() - days * 86_400_000;
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return Date.parse(`${trimmed}T00:00:00.000Z`);
  }

  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new Error(`Invalid --since filter: "${since}"`);
  }
  return parsed;
}

function parseUntilBound(until: string): number {
  const trimmed = until.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return Date.parse(`${trimmed}T23:59:59.999Z`);
  }

  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new Error(`Invalid --until filter: "${until}"`);
  }
  return parsed;
}

/**
 * Filters sessions by agent IDs, project substring, and start-date bounds.
 */
export function filterSessions(
  sessions: Session[],
  filters: FilterOptions,
  now: Date = new Date(),
): Session[] {
  const agentSet =
    filters.agents && filters.agents.length > 0
      ? new Set(filters.agents.map((a) => a.trim().toLowerCase()))
      : null;

  const projectNeedle = filters.project?.trim().toLowerCase() ?? '';
  const sinceMs = filters.since ? parseSinceBound(filters.since, now) : null;
  const untilMs = filters.until ? parseUntilBound(filters.until) : null;

  return sessions.filter((session) => {
    if (agentSet && !agentSet.has(session.agent.toLowerCase())) {
      return false;
    }

    if (projectNeedle) {
      const nameMatch = session.projectName.toLowerCase().includes(projectNeedle);
      const pathMatch = session.projectPath.toLowerCase().includes(projectNeedle);
      if (!nameMatch && !pathMatch) {
        return false;
      }
    }

    if (sinceMs !== null || untilMs !== null) {
      const startedMs = Date.parse(session.startedAt);
      if (Number.isNaN(startedMs)) {
        return false;
      }
      if (sinceMs !== null && startedMs < sinceMs) {
        return false;
      }
      if (untilMs !== null && startedMs > untilMs) {
        return false;
      }
    }

    return true;
  });
}

/**
 * Aggregates sessions, audit findings, and warnings into OverviewMetrics.
 * Safe on empty session lists (zeroed totals, 0% accuracy, no NaN).
 */
export function aggregateOverview(
  sessions: Session[],
  findings: AuditFinding[],
  warnings: ParseWarning[],
  isDemo: boolean,
): OverviewMetrics {
  const sessionIds = new Set(sessions.map((s) => s.id));
  const matchingFindings = findings.filter((f) => sessionIds.has(f.sessionId));

  const wastedTokensBySession = new Map<string, number>();
  const wastedUsdBySession = new Map<string, number>();
  let totalWastedTokens = 0;
  let totalWastedUsd = 0;

  for (const finding of matchingFindings) {
    totalWastedTokens += finding.estimatedWastedTokens;
    totalWastedUsd += finding.estimatedWastedUsd;
    wastedTokensBySession.set(
      finding.sessionId,
      (wastedTokensBySession.get(finding.sessionId) ?? 0) + finding.estimatedWastedTokens,
    );
    wastedUsdBySession.set(
      finding.sessionId,
      (wastedUsdBySession.get(finding.sessionId) ?? 0) + finding.estimatedWastedUsd,
    );
  }

  const totalTokens = createEmptyTokens();
  let totalTurns = 0;
  let totalCostUsd = 0;
  let exactSessions = 0;
  let estimatedSessions = 0;
  let exactTokens = 0;
  let estimatedTokens = 0;

  const agentMap = new Map<AgentId, AgentBreakdownRow>();
  const projectMap = new Map<string, ProjectBreakdownRow>();
  const modelMap = new Map<string, ModelBreakdownRow & { sessionIds: Set<string> }>();
  const dailyMap = new Map<string, DailyTrendPoint>();

  for (const session of sessions) {
    const turnCount = session.turns.length;
    const sessionWastedUsd = wastedUsdBySession.get(session.id) ?? 0;

    totalTurns += turnCount;
    totalCostUsd += session.costUsd;
    addTokens(totalTokens, session.totals);

    if (session.accuracy === 'exact') {
      exactSessions += 1;
    } else {
      estimatedSessions += 1;
    }

    if (session.turns.length > 0) {
      for (const turn of session.turns) {
        if (turn.tokens.accuracy === 'exact') {
          exactTokens += turn.tokens.total;
        } else {
          estimatedTokens += turn.tokens.total;
        }
      }
    } else if (session.accuracy === 'exact') {
      exactTokens += session.totals.total;
    } else {
      estimatedTokens += session.totals.total;
    }

    // By Agent
    let agentRow = agentMap.get(session.agent);
    if (!agentRow) {
      agentRow = {
        agent: session.agent,
        sessions: 0,
        turns: 0,
        tokens: createEmptyTokens(),
        costUsd: 0,
        wastedUsd: 0,
      };
      agentMap.set(session.agent, agentRow);
    }
    agentRow.sessions += 1;
    agentRow.turns += turnCount;
    addTokens(agentRow.tokens, session.totals);
    agentRow.costUsd += session.costUsd;
    agentRow.wastedUsd += sessionWastedUsd;

    // By Project
    let projectRow = projectMap.get(session.projectPath);
    if (!projectRow) {
      projectRow = {
        projectPath: session.projectPath,
        projectName: session.projectName,
        sessions: 0,
        turns: 0,
        tokens: createEmptyTokens(),
        costUsd: 0,
        wastedUsd: 0,
      };
      projectMap.set(session.projectPath, projectRow);
    }
    projectRow.sessions += 1;
    projectRow.turns += turnCount;
    addTokens(projectRow.tokens, session.totals);
    projectRow.costUsd += session.costUsd;
    projectRow.wastedUsd += sessionWastedUsd;

    // By Model
    for (const turn of session.turns) {
      const modelKey = turn.model || 'unknown';
      let modelRow = modelMap.get(modelKey);
      if (!modelRow) {
        modelRow = {
          model: modelKey,
          sessions: 0,
          turns: 0,
          tokens: createEmptyTokens(),
          costUsd: 0,
          sessionIds: new Set<string>(),
        };
        modelMap.set(modelKey, modelRow);
      }
      if (!modelRow.sessionIds.has(session.id)) {
        modelRow.sessionIds.add(session.id);
        modelRow.sessions += 1;
      }
      modelRow.turns += 1;
      addTokens(modelRow.tokens, turn.tokens);
      modelRow.costUsd += turn.costUsd;
    }

    // Daily Trend (grouped by UTC YYYY-MM-DD of session.startedAt)
    const dateKey = session.startedAt.slice(0, 10);
    let dayRow = dailyMap.get(dateKey);
    if (!dayRow) {
      dayRow = {
        date: dateKey,
        sessions: 0,
        turns: 0,
        tokens: createEmptyTokens(),
        costUsd: 0,
        wastedUsd: 0,
        byAgent: {},
      };
      dailyMap.set(dateKey, dayRow);
    }
    dayRow.sessions += 1;
    dayRow.turns += turnCount;
    addTokens(dayRow.tokens, session.totals);
    dayRow.costUsd += session.costUsd;
    dayRow.wastedUsd += sessionWastedUsd;

    const existingDayAgent = dayRow.byAgent[session.agent] ?? { costUsd: 0, tokens: 0 };
    existingDayAgent.costUsd += session.costUsd;
    existingDayAgent.tokens += session.totals.total;
    dayRow.byAgent[session.agent] = existingDayAgent;
  }

  let exactPct = 0;
  let estimatedPct = 0;
  if (totalTokens.total > 0) {
    exactPct = (exactTokens / totalTokens.total) * 100;
    estimatedPct = (estimatedTokens / totalTokens.total) * 100;
  } else if (sessions.length > 0) {
    exactPct = (exactSessions / sessions.length) * 100;
    estimatedPct = (estimatedSessions / sessions.length) * 100;
  }

  const byAgent = Array.from(agentMap.values()).sort(
    (a, b) => b.costUsd - a.costUsd || b.tokens.total - a.tokens.total || a.agent.localeCompare(b.agent),
  );

  const byProject = Array.from(projectMap.values()).sort(
    (a, b) =>
      b.costUsd - a.costUsd ||
      b.tokens.total - a.tokens.total ||
      a.projectPath.localeCompare(b.projectPath),
  );

  const byModel: ModelBreakdownRow[] = Array.from(modelMap.values())
    .map(({ sessionIds: _ids, ...row }) => row)
    .sort(
      (a, b) =>
        b.costUsd - a.costUsd || b.tokens.total - a.tokens.total || a.model.localeCompare(b.model),
    );

  const dailyTrend = Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date));

  const topFindings = [...matchingFindings]
    .sort(
      (a, b) =>
        b.estimatedWastedUsd - a.estimatedWastedUsd ||
        b.estimatedWastedTokens - a.estimatedWastedTokens,
    )
    .slice(0, 10);

  return {
    totals: {
      sessions: sessions.length,
      turns: totalTurns,
      tokens: totalTokens,
      costUsd: totalCostUsd,
      wastedTokens: totalWastedTokens,
      wastedUsd: totalWastedUsd,
      findingsCount: matchingFindings.length,
    },
    accuracyBreakdown: {
      exactSessions,
      estimatedSessions,
      exactTokens,
      estimatedTokens,
      exactPct,
      estimatedPct,
    },
    byAgent,
    byProject,
    byModel,
    dailyTrend,
    topFindings,
    warnings: [...warnings],
    isDemo,
  };
}
