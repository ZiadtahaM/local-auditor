import { useMemo, useState } from 'react';
import type { DailyTrendPoint } from '../../../src/core/types.js';
import { formatTokens, formatUsd, getAgentMeta, KNOWN_AGENTS } from '../api';

interface DailyChartProps {
  data: DailyTrendPoint[];
  simple?: boolean;
}

type MetricMode = 'cost' | 'tokens';

export function DailyChart({ data, simple = false }: DailyChartProps) {
  const [selectedMode, setSelectedMode] = useState<MetricMode>('cost');
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const mode: MetricMode = simple ? 'cost' : selectedMode;

  const agentsPresent = useMemo(() => {
    const found = new Set<string>();
    for (const day of data) {
      for (const agent of Object.keys(day.byAgent)) {
        found.add(agent);
      }
    }
    const ordered = KNOWN_AGENTS.filter((a) => found.has(a));
    for (const extra of found) {
      if (!ordered.includes(extra)) {
        ordered.push(extra);
      }
    }
    return ordered;
  }, [data]);

  const maxValue = useMemo(() => {
    let max = 0;
    for (const day of data) {
      const total = mode === 'cost' ? day.costUsd : day.tokens.total;
      if (total > max) max = total;
    }
    return max > 0 ? max : 1;
  }, [data, mode]);

  if (data.length === 0) {
    return (
      <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/70 p-6">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-zinc-200">Daily Trend</h2>
        </div>
        <p className="mt-6 text-center text-xs text-zinc-500">
          No daily activity matches the active filters.
        </p>
      </div>
    );
  }

  const width = 820;
  const height = 240;
  const padLeft = 58;
  const padRight = 16;
  const padTop = 16;
  const padBottom = 34;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const slotW = plotW / data.length;
  const barW = Math.max(8, Math.min(34, slotW * 0.66));

  const yTicks = [0, 0.25, 0.5, 0.75, 1];
  const hoveredDay = hoveredIdx !== null ? data[hoveredIdx] : null;

  return (
    <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/70 p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-zinc-100">
            {simple ? 'Daily Spend' : 'Daily Spend & Token Trend'}
          </h2>
          {!simple && (
            <p className="text-xs text-zinc-500">
              Stacked by coding agent across {data.length} day{data.length === 1 ? '' : 's'}
            </p>
          )}
        </div>

        <div className="flex items-center gap-4">
          <div className="hidden flex-wrap items-center gap-3 sm:flex">
            {agentsPresent.map((agent) => {
              const meta = getAgentMeta(agent);
              return (
                <span key={agent} className="inline-flex items-center gap-1.5 text-[11px] text-zinc-400">
                  <span
                    className="h-2.5 w-2.5 rounded-sm"
                    style={{ backgroundColor: meta.color }}
                  />
                  {meta.label}
                </span>
              );
            })}
          </div>

          {!simple && (
            <div className="flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-950 p-0.5">
              <button
                type="button"
                onClick={() => setSelectedMode('cost')}
                className={`rounded px-2.5 py-1 text-[11px] font-medium transition ${
                  mode === 'cost' ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                Cost ($)
              </button>
              <button
                type="button"
                onClick={() => setSelectedMode('tokens')}
                className={`rounded px-2.5 py-1 text-[11px] font-medium transition ${
                  mode === 'tokens'
                    ? 'bg-zinc-800 text-zinc-100'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                Tokens
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="relative mt-4">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="h-60 w-full overflow-visible select-none"
          role="img"
          aria-label="Daily stacked cost and token bar chart"
        >
          {/* Y-axis gridlines & labels */}
          {yTicks.map((ratio) => {
            const y = padTop + plotH * (1 - ratio);
            const val = maxValue * ratio;
            return (
              <g key={ratio}>
                <line
                  x1={padLeft}
                  y1={y}
                  x2={width - padRight}
                  y2={y}
                  stroke="#27272a"
                  strokeDasharray={ratio === 0 ? undefined : '3 3'}
                />
                <text
                  x={padLeft - 8}
                  y={y + 3.5}
                  textAnchor="end"
                  className="fill-zinc-500 font-mono text-[10px]"
                >
                  {mode === 'cost' ? formatUsd(val) : formatTokens(val)}
                </text>
              </g>
            );
          })}

          {/* Stacked bars */}
          {data.map((day, idx) => {
            const xCenter = padLeft + idx * slotW + slotW / 2;
            const x = xCenter - barW / 2;
            let currentY = padTop + plotH;

            const showLabel =
              data.length <= 14 || idx === 0 || idx === data.length - 1 || idx % Math.ceil(data.length / 8) === 0;

            return (
              <g
                key={day.date}
                onMouseEnter={() => setHoveredIdx(idx)}
                onMouseLeave={() => setHoveredIdx(null)}
                className="cursor-pointer"
              >
                {/* Hover highlight column */}
                <rect
                  x={padLeft + idx * slotW}
                  y={padTop}
                  width={slotW}
                  height={plotH}
                  fill={hoveredIdx === idx ? 'rgba(255,255,255,0.04)' : 'transparent'}
                />

                {agentsPresent.map((agent) => {
                  const stats = day.byAgent[agent];
                  if (!stats) return null;
                  const val = mode === 'cost' ? stats.costUsd : stats.tokens;
                  if (val <= 0) return null;
                  const segH = Math.max(1.5, (val / maxValue) * plotH);
                  currentY -= segH;
                  const meta = getAgentMeta(agent);
                  return (
                    <rect
                      key={agent}
                      x={x}
                      y={currentY}
                      width={barW}
                      height={segH}
                      rx={1.5}
                      fill={meta.color}
                      opacity={hoveredIdx === null || hoveredIdx === idx ? 0.92 : 0.45}
                    />
                  );
                })}

                {showLabel && (
                  <text
                    x={xCenter}
                    y={height - 10}
                    textAnchor="middle"
                    className="fill-zinc-500 font-mono text-[10px]"
                  >
                    {day.date.slice(5)}
                  </text>
                )}
              </g>
            );
          })}
        </svg>

        {/* Interactive tooltip strip */}
        {hoveredDay && (
          <div className="mt-2 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-800 bg-zinc-950/90 px-3 py-2 text-xs">
            <div className="flex items-center gap-3">
              <span className="font-mono font-semibold text-zinc-100">{hoveredDay.date}</span>
              <span className="font-mono text-zinc-300 tabular-nums">
                {formatUsd(hoveredDay.costUsd)}
              </span>
              <span className="font-mono text-zinc-400 tabular-nums">
                {formatTokens(hoveredDay.tokens.total)} tokens
              </span>
              {hoveredDay.wastedUsd > 0 && (
                <span className="font-mono text-amber-300 tabular-nums">
                  waste: {formatUsd(hoveredDay.wastedUsd)}
                </span>
              )}
              <span className="text-zinc-500 tabular-nums">
                {hoveredDay.sessions} session{hoveredDay.sessions === 1 ? '' : 's'}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              {Object.entries(hoveredDay.byAgent).map(([agent, stats]) => {
                const meta = getAgentMeta(agent);
                return (
                  <span key={agent} className="inline-flex items-center gap-1 font-mono text-[11px] text-zinc-300 tabular-nums">
                    <span className="h-2 w-2 rounded-full" style={{ backgroundColor: meta.color }} />
                    {meta.label}: {mode === 'cost' ? formatUsd(stats.costUsd) : formatTokens(stats.tokens)}
                  </span>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
