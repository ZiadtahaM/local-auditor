import { useEffect, useMemo, useState } from 'react';
import type { AuditFinding, ToolCall, Turn } from '../../../src/core/types.js';
import type { ViewMode } from '../App';
import {
  fetchSessionDetail,
  formatDateTime,
  formatDuration,
  formatTokens,
  formatTokensExact,
  formatUsd,
  getAgentMeta,
  RULE_LABELS,
  SEVERITY_STYLES,
  type SessionDetailResponse,
} from '../api';

interface SessionInspectorPageProps {
  sessionId: string;
  highlightTurn?: number;
  redact: boolean;
  viewMode: ViewMode;
  refreshKey: number;
  onBack: () => void;
}

const ACTION_BADGES: Record<string, string> = {
  read: 'border-sky-500/30 bg-sky-500/10 text-sky-300',
  edit: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
  write: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
  search: 'border-violet-500/30 bg-violet-500/10 text-violet-300',
  shell: 'border-amber-500/30 bg-amber-500/10 text-amber-300',
  other: 'border-zinc-700 bg-zinc-800 text-zinc-300',
};

export function SessionInspectorPage({
  sessionId,
  highlightTurn,
  redact,
  viewMode,
  refreshKey,
  onBack,
}: SessionInspectorPageProps) {
  const isSimple = viewMode === 'simple';
  const [data, setData] = useState<SessionDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [focusedTurn, setFocusedTurn] = useState<number | undefined>(highlightTurn);
  const [warningsOpen, setWarningsOpen] = useState(false);

  useEffect(() => {
    setFocusedTurn(highlightTurn);
  }, [highlightTurn, sessionId]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetchSessionDetail(sessionId, redact)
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
  }, [sessionId, redact, refreshKey]);

  useEffect(() => {
    if (!data || focusedTurn === undefined) return;
    const el = document.getElementById(`turn-${focusedTurn}`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [data, focusedTurn]);

  const findingsByTurn = useMemo(() => {
    const map = new Map<number, AuditFinding[]>();
    if (!data) return map;
    for (const f of data.findings) {
      for (const idx of f.turnIndices) {
        const list = map.get(idx) ?? [];
        list.push(f);
        map.set(idx, list);
      }
    }
    return map;
  }, [data]);

  const maxTurnTokens = useMemo(() => {
    if (!data) return 1;
    return Math.max(1, ...data.session.turns.map((t) => t.tokens.total));
  }, [data]);

  if (loading && !data) {
    return (
      <div className="space-y-4">
        <div className="h-36 animate-pulse rounded-xl border border-zinc-800 bg-zinc-900/50" />
        <div className="h-64 animate-pulse rounded-xl border border-zinc-800 bg-zinc-900/50" />
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="space-y-3">
        <button
          type="button"
          onClick={onBack}
          className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
        >
          ← Back
        </button>
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-6 text-sm text-rose-200">
          {error ?? 'Session not found'}
        </div>
      </div>
    );
  }

  const { session, findings } = data;
  const agentMeta = getAgentMeta(session.agent);

  return (
    <div className="space-y-5">
      {/* Top breadcrumb */}
      <div className="flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-zinc-700 hover:bg-zinc-800"
        >
          ← Back
        </button>
        {!isSimple && (
          <span className="font-mono text-[11px] text-zinc-500">
            session: {session.id}
          </span>
        )}
      </div>

      {/* Session Header */}
      <section className="rounded-xl border border-zinc-800/90 bg-zinc-900/70 p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className={`rounded border px-2 py-0.5 text-xs font-medium ${agentMeta.badgeClass}`}>
                {agentMeta.label}
              </span>
              <span className="text-base font-semibold text-zinc-100">{session.projectName}</span>
              {!isSimple && session.isSubagent && (
                <span
                  className="rounded border border-violet-500/30 bg-violet-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-violet-300 uppercase"
                  title={session.parentExternalId ? `Parent: ${session.parentExternalId}` : undefined}
                >
                  Subagent{session.parentExternalId ? ` · parent ${session.parentExternalId.slice(0, 12)}` : ''}
                </span>
              )}
              {!isSimple && (
                <span
                  className={`rounded border px-2 py-0.5 font-mono text-[10px] ${
                    session.accuracy === 'exact'
                      ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                      : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                  }`}
                >
                  accuracy: {session.accuracy}
                </span>
              )}
              {!isSimple && (
                <span className="rounded border border-zinc-700 bg-zinc-800/80 px-2 py-0.5 font-mono text-[10px] text-zinc-300">
                  cost: {session.costSource}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-zinc-400">
              {!isSimple && <span>path: {session.projectPath}</span>}
              <span>{isSimple ? formatDateTime(session.startedAt) : `started: ${formatDateTime(session.startedAt)}`}</span>
              <span>{session.turns.length} steps</span>
            </div>

            {!isSimple && session.sourceFiles.length > 0 && (
              <div className="font-mono text-[11px] text-zinc-500">
                source: {session.sourceFiles.join(', ')}
              </div>
            )}
          </div>

          <div className="flex items-center gap-5">
            <div className="text-right">
              <div className="text-[11px] text-zinc-500">Session Cost</div>
              <div className="font-mono text-xl font-semibold text-zinc-100 tabular-nums">
                {formatUsd(session.costUsd)}
              </div>
            </div>
            <div className="h-9 w-px bg-zinc-800" />
            <div className="text-right">
              <div className="text-[11px] text-zinc-500">Total Tokens</div>
              <div
                className="font-mono text-xl font-semibold text-zinc-100 tabular-nums"
                title={formatTokensExact(session.totals.total)}
              >
                {formatTokens(session.totals.total)}
              </div>
            </div>
          </div>
        </div>

        {/* Session Warnings */}
        {!isSimple && session.warnings.length > 0 && (
          <div className="mt-4 rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2">
            <button
              type="button"
              onClick={() => setWarningsOpen((v) => !v)}
              className="flex w-full items-center justify-between text-xs font-medium text-amber-200"
            >
              <span>
                {session.warnings.length} session warning{session.warnings.length === 1 ? '' : 's'}
              </span>
              <span className="font-mono text-[11px] text-zinc-400">
                {warningsOpen ? 'Hide' : 'Show'}
              </span>
            </button>
            {warningsOpen && (
              <ul className="mt-2 space-y-1 border-t border-amber-500/15 pt-2 font-mono text-[11px] text-zinc-300">
                {session.warnings.map((w, i) => (
                  <li key={`${w.code}-${i}`}>
                    <span className="text-amber-300">{w.code}:</span> {w.message}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>

      {/* Findings Strip */}
      {findings.length > 0 && (
        <section className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-4">
          <div className="mb-2 text-xs font-semibold text-amber-200">
            {findings.length} Audit Finding{findings.length === 1 ? '' : 's'} in this Session
          </div>
          <div className="space-y-2">
            {findings.map((f) => (
              <div
                key={f.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-950/80 px-3 py-2 text-xs"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase ${SEVERITY_STYLES[f.severity]}`}
                  >
                    {f.severity}
                  </span>
                  <span className="font-mono text-[11px] text-zinc-300">
                    {RULE_LABELS[f.ruleId] ?? f.ruleId}
                  </span>
                  <span className="text-zinc-200">{f.title}</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-amber-300 tabular-nums">
                    {formatUsd(f.estimatedWastedUsd)}
                  </span>
                  {f.turnIndices.map((idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => setFocusedTurn(idx)}
                      className={`rounded border px-2 py-0.5 font-mono text-[11px] transition ${
                        focusedTurn === idx
                          ? 'border-amber-400 bg-amber-500/25 text-amber-100'
                          : 'border-zinc-700 bg-zinc-900 text-zinc-300 hover:border-amber-500/40'
                      }`}
                    >
                      #{idx}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Turn-by-turn Token Waterfall Legend */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs">
        <h2 className="font-semibold text-zinc-200">
          {isSimple ? `Steps (${session.turns.length})` : `Turn-by-Turn Token Waterfall (${session.turns.length} turns)`}
        </h2>
        {!isSimple && (
          <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-zinc-400">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-sm bg-indigo-400" />
              input
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-sm bg-sky-400" />
              cacheRead
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-sm bg-amber-400" />
              cacheWrite
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-sm bg-emerald-400" />
              output
            </span>
          </div>
        )}
      </div>

      {/* Turns */}
      <div className="space-y-3">
        {session.turns.map((turn) => (
          <TurnCard
            key={turn.id}
            turn={turn}
            maxTurnTokens={maxTurnTokens}
            turnFindings={findingsByTurn.get(turn.index) ?? []}
            isHighlighted={focusedTurn === turn.index}
            simple={isSimple}
          />
        ))}
      </div>
    </div>
  );
}

function TurnCard({
  turn,
  maxTurnTokens,
  turnFindings,
  isHighlighted,
  simple,
}: {
  turn: Turn;
  maxTurnTokens: number;
  turnFindings: AuditFinding[];
  isHighlighted: boolean;
  simple: boolean;
}) {
  const hasErrors = turn.toolCalls.some((tc) => tc.status === 'error');
  const [toolsExpanded, setToolsExpanded] = useState(
    hasErrors || turnFindings.length > 0 || (!simple && turn.toolCalls.length <= 4),
  );

  const totalBarPct = Math.max(2, (turn.tokens.total / maxTurnTokens) * 100);
  const safeTotal = Math.max(1, turn.tokens.total);
  const inputPct = (turn.tokens.input / safeTotal) * 100;
  const cacheReadPct = (turn.tokens.cacheRead / safeTotal) * 100;
  const cacheWritePct = (turn.tokens.cacheWrite / safeTotal) * 100;
  const outputPct = (turn.tokens.output / safeTotal) * 100;

  return (
    <article
      id={`turn-${turn.index}`}
      className={`rounded-xl border p-4 transition ${
        isHighlighted
          ? 'border-amber-400/70 bg-amber-500/5 ring-2 ring-amber-400/25'
          : turnFindings.length > 0
            ? 'border-amber-500/35 bg-zinc-900/80'
            : 'border-zinc-800/90 bg-zinc-900/70'
      }`}
    >
      {/* Turn Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded bg-zinc-800 px-2 py-0.5 font-mono text-xs font-semibold text-zinc-100">
            {simple ? `Step #${turn.index}` : `Turn #${turn.index}`}
          </span>
          <span className="rounded border border-zinc-800 bg-zinc-950 px-2 py-0.5 font-mono text-[11px] text-zinc-300">
            {turn.model}
          </span>
          <span className="font-mono text-[11px] text-zinc-500">
            {formatDateTime(turn.timestamp)}
          </span>
          {!simple && turn.durationMs !== undefined && (
            <span className="font-mono text-[11px] text-zinc-500">
              · {formatDuration(turn.durationMs)}
            </span>
          )}
          {!simple && (
            <span
              className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
                turn.tokens.accuracy === 'exact'
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                  : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
              }`}
            >
              {turn.tokens.accuracy}
            </span>
          )}
        </div>

        <div className="flex items-center gap-3 font-mono text-xs tabular-nums">
          <span className="text-zinc-400">
            {simple ? `${formatTokens(turn.tokens.total)} tok` : `${formatTokensExact(turn.tokens.total)} tok`}
          </span>
          <span className="font-semibold text-zinc-100">{formatUsd(turn.costUsd)}</span>
        </div>
      </div>

      {/* Inline Finding Badges */}
      {turnFindings.length > 0 && (
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {turnFindings.map((f) => (
            <span
              key={f.id}
              className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 text-[11px] ${SEVERITY_STYLES[f.severity]}`}
            >
              {!simple && <span className="font-mono font-bold uppercase">{f.severity}</span>}
              {!simple && <span>· {RULE_LABELS[f.ruleId] ?? f.ruleId}:</span>}
              <span className="font-medium">{f.title}</span>
            </span>
          ))}
        </div>
      )}

      {/* Prompt Preview */}
      {turn.promptPreview && (
        <div className="mt-2.5 rounded-lg border border-zinc-800/80 bg-zinc-950/75 px-3 py-2 text-xs text-zinc-300">
          <span className="mr-2 font-mono text-[10px] font-semibold tracking-wide text-zinc-500 uppercase">
            Prompt
          </span>
          <span className={turn.promptPreview === '[redacted]' ? 'font-mono text-violet-300' : ''}>
            {turn.promptPreview}
          </span>
        </div>
      )}

      {/* Token Waterfall Bar */}
      <div className="mt-3 space-y-1.5">
        <div className="h-2.5 w-full overflow-hidden rounded-full bg-zinc-950">
          {simple ? (
            <div
              className={`h-full rounded-full ${turnFindings.length > 0 ? 'bg-amber-400/90' : 'bg-sky-400/80'}`}
              style={{ width: `${totalBarPct}%` }}
            />
          ) : (
            <div className="flex h-full overflow-hidden rounded-full" style={{ width: `${totalBarPct}%` }}>
              {inputPct > 0 && (
                <div
                  className="bg-indigo-400"
                  style={{ width: `${inputPct}%` }}
                  title={`input: ${formatTokensExact(turn.tokens.input)}`}
                />
              )}
              {cacheReadPct > 0 && (
                <div
                  className="bg-sky-400"
                  style={{ width: `${cacheReadPct}%` }}
                  title={`cacheRead: ${formatTokensExact(turn.tokens.cacheRead)}`}
                />
              )}
              {cacheWritePct > 0 && (
                <div
                  className="bg-amber-400"
                  style={{ width: `${cacheWritePct}%` }}
                  title={`cacheWrite: ${formatTokensExact(turn.tokens.cacheWrite)}`}
                />
              )}
              {outputPct > 0 && (
                <div
                  className="bg-emerald-400"
                  style={{ width: `${outputPct}%` }}
                  title={`output: ${formatTokensExact(turn.tokens.output)}`}
                />
              )}
            </div>
          )}
        </div>
        {!simple && (
          <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-[11px] text-zinc-400 tabular-nums">
            <span>in: {formatTokensExact(turn.tokens.input)}</span>
            <span>cacheR: {formatTokensExact(turn.tokens.cacheRead)}</span>
            <span>cacheW: {formatTokensExact(turn.tokens.cacheWrite)}</span>
            <span>out: {formatTokensExact(turn.tokens.output)}</span>
          </div>
        )}
      </div>

      {/* Expandable Tool-Call Timeline */}
      {turn.toolCalls.length > 0 && (
        <div className="mt-3 border-t border-zinc-800/80 pt-2.5">
          <button
            type="button"
            onClick={() => setToolsExpanded((v) => !v)}
            className="flex items-center gap-2 text-xs font-medium text-zinc-300 hover:text-zinc-100"
          >
            <span className="font-mono text-[10px] text-zinc-500">
              {toolsExpanded ? '▼' : '▶'}
            </span>
            <span>
              {turn.toolCalls.length} {simple ? 'Action' : 'Tool Call'}
              {turn.toolCalls.length === 1 ? '' : 's'}
            </span>
            {hasErrors && (
              <span className="rounded border border-rose-500/35 bg-rose-500/15 px-1.5 py-0.5 font-mono text-[10px] text-rose-300">
                has errors
              </span>
            )}
          </button>

          {toolsExpanded && (
            <div className="mt-2 space-y-1.5 pl-3">
              {turn.toolCalls.map((tc) => (
                <ToolCallRow key={tc.id} tc={tc} simple={simple} />
              ))}
            </div>
          )}
        </div>
      )}
    </article>
  );
}

function ToolCallRow({ tc, simple }: { tc: ToolCall; simple: boolean }) {
  const isError = tc.status === 'error';
  return (
    <div
      className={`rounded-lg border px-3 py-2 text-xs ${
        isError
          ? 'border-rose-500/35 bg-rose-500/10'
          : 'border-zinc-800/80 bg-zinc-950/60'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase ${
              ACTION_BADGES[tc.normalizedAction] ?? ACTION_BADGES.other
            }`}
          >
            {tc.normalizedAction}
          </span>
          {!simple && <span className="font-mono font-medium text-zinc-200">{tc.name}</span>}
          {tc.target && (
            <span className="max-w-md truncate font-mono text-[11px] text-sky-300" title={tc.target}>
              {tc.target}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 font-mono text-[10px]">
          {!simple && (tc.inputChars !== undefined || tc.outputChars !== undefined) && (
            <span className="text-zinc-500 tabular-nums">
              {tc.inputChars !== undefined ? `in:${tc.inputChars}c ` : ''}
              {tc.outputChars !== undefined ? `out:${tc.outputChars}c` : ''}
            </span>
          )}
          <span
            className={`rounded border px-1.5 py-0.5 uppercase ${
              isError
                ? 'border-rose-500/40 bg-rose-500/20 text-rose-200'
                : tc.status === 'ok'
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                  : 'border-zinc-700 bg-zinc-800 text-zinc-400'
            }`}
          >
            {tc.status}
          </span>
        </div>
      </div>

      {tc.errorSnippet && (
        <pre className="mt-1.5 overflow-x-auto rounded border border-rose-500/25 bg-zinc-950/90 p-2 font-mono text-[11px] whitespace-pre-wrap text-rose-200">
          {tc.errorSnippet}
        </pre>
      )}
    </div>
  );
}
