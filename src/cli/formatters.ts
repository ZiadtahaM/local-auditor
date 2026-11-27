import type {
  AuditFinding,
  OverviewMetrics,
  ParserStatus,
  ParseWarning,
  SessionSummary,
  Severity,
} from '../core/types.js';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  green: '\x1b[32m',
  cyan: '\x1b[36m',
};

function defaultUseColor(): boolean {
  return Boolean(process.stdout.isTTY && !process.env.NO_COLOR);
}

function style(text: string, code: string, useColor: boolean): string {
  return useColor ? `${code}${text}${ANSI.reset}` : text;
}

export function formatUsd(amount: number): string {
  if (amount > 0 && amount < 0.01) {
    return `$${amount.toFixed(4)}`;
  }
  return `$${amount.toFixed(2)}`;
}

export function formatTokens(count: number): string {
  return Math.round(count).toLocaleString('en-US');
}

function formatSeverityBadge(severity: Severity, useColor: boolean): string {
  const label = `[${severity.toUpperCase()}]`;
  if (!useColor) {
    return label;
  }
  switch (severity) {
    case 'critical':
      return style(label, `${ANSI.bold}${ANSI.red}`, true);
    case 'warn':
      return style(label, `${ANSI.bold}${ANSI.yellow}`, true);
    case 'info':
    default:
      return style(label, ANSI.cyan, true);
  }
}

export function renderTable(
  headers: string[],
  rows: string[][],
  rightAlignColumns: Set<number> = new Set(),
): string {
  const widths = headers.map((h, colIdx) => {
    let max = h.length;
    for (const row of rows) {
      const cell = row[colIdx] ?? '';
      if (cell.length > max) {
        max = cell.length;
      }
    }
    return max;
  });

  const formatRow = (cells: string[]): string =>
    cells
      .map((cell, colIdx) => {
        const width = widths[colIdx] ?? cell.length;
        return rightAlignColumns.has(colIdx) ? cell.padStart(width) : cell.padEnd(width);
      })
      .join('  ');

  const lines = [
    formatRow(headers),
    widths.map((w) => '-'.repeat(w)).join('  '),
    ...rows.map(formatRow),
  ];

  return lines.join('\n');
}

function formatWarningsBlock(warnings: ParseWarning[], useColor: boolean): string {
  if (warnings.length === 0) {
    return '';
  }
  const lines = ['', style(`Warnings (${warnings.length})`, ANSI.yellow, useColor)];
  for (const w of warnings.slice(0, 10)) {
    const loc = w.sourceFile ? ` (${w.sourceFile}${w.line !== undefined ? `:${w.line}` : ''})` : '';
    lines.push(`  - [${w.parserId}:${w.code}] ${w.message}${loc}`);
  }
  if (warnings.length > 10) {
    lines.push(`  ... and ${warnings.length - 10} more warning(s)`);
  }
  return lines.join('\n');
}

export function formatSummary(overview: OverviewMetrics, useColor = defaultUseColor()): string {
  const lines: string[] = [];
  const demoBadge = overview.isDemo ? style(' [DEMO MODE]', ANSI.cyan, useColor) : '';
  lines.push(`${style('Local Auditor Summary', ANSI.bold, useColor)}${demoBadge}`);
  lines.push('');

  const { totals, accuracyBreakdown } = overview;
  lines.push(`Sessions:            ${totals.sessions}`);
  lines.push(`Turns:               ${totals.turns}`);
  lines.push(
    `Total Tokens:        ${formatTokens(totals.tokens.total)} (in: ${formatTokens(totals.tokens.input)}, cache-read: ${formatTokens(totals.tokens.cacheRead)}, cache-write: ${formatTokens(totals.tokens.cacheWrite)}, out: ${formatTokens(totals.tokens.output)})`,
  );
  lines.push(`Total Cost:          ${formatUsd(totals.costUsd)}`);
  lines.push(
    `Potential Waste:     ${formatUsd(totals.wastedUsd)} (${formatTokens(totals.wastedTokens)} tokens across ${totals.findingsCount} finding(s))`,
  );
  lines.push(
    `Exact vs Estimated:  ${accuracyBreakdown.exactSessions} exact / ${accuracyBreakdown.estimatedSessions} estimated sessions (${accuracyBreakdown.exactPct.toFixed(1)}% exact, ${accuracyBreakdown.estimatedPct.toFixed(1)}% estimated tokens)`,
  );

  lines.push('');
  lines.push(style('By Agent', ANSI.bold, useColor));
  if (overview.byAgent.length === 0) {
    lines.push('  (no sessions)');
  } else {
    lines.push(
      renderTable(
        ['Agent', 'Sessions', 'Turns', 'Tokens', 'Cost', 'Wasted'],
        overview.byAgent.map((row) => [
          row.agent,
          String(row.sessions),
          String(row.turns),
          formatTokens(row.tokens.total),
          formatUsd(row.costUsd),
          formatUsd(row.wastedUsd),
        ]),
        new Set([1, 2, 3, 4, 5]),
      ),
    );
  }

  lines.push('');
  lines.push(style('By Project', ANSI.bold, useColor));
  if (overview.byProject.length === 0) {
    lines.push('  (no projects)');
  } else {
    lines.push(
      renderTable(
        ['Project', 'Sessions', 'Turns', 'Tokens', 'Cost', 'Wasted'],
        overview.byProject.map((row) => [
          row.projectName,
          String(row.sessions),
          String(row.turns),
          formatTokens(row.tokens.total),
          formatUsd(row.costUsd),
          formatUsd(row.wastedUsd),
        ]),
        new Set([1, 2, 3, 4, 5]),
      ),
    );
  }

  lines.push('');
  lines.push(style('By Model', ANSI.bold, useColor));
  if (overview.byModel.length === 0) {
    lines.push('  (no models)');
  } else {
    lines.push(
      renderTable(
        ['Model', 'Sessions', 'Turns', 'Tokens', 'Cost'],
        overview.byModel.map((row) => [
          row.model,
          String(row.sessions),
          String(row.turns),
          formatTokens(row.tokens.total),
          formatUsd(row.costUsd),
        ]),
        new Set([1, 2, 3, 4]),
      ),
    );
  }

  lines.push('');
  lines.push(style('Daily Trend', ANSI.bold, useColor));
  if (overview.dailyTrend.length === 0) {
    lines.push('  (no daily data)');
  } else {
    lines.push(
      renderTable(
        ['Date', 'Sessions', 'Turns', 'Tokens', 'Cost', 'Wasted'],
        overview.dailyTrend.map((day) => [
          day.date,
          String(day.sessions),
          String(day.turns),
          formatTokens(day.tokens.total),
          formatUsd(day.costUsd),
          formatUsd(day.wastedUsd),
        ]),
        new Set([1, 2, 3, 4, 5]),
      ),
    );
  }

  lines.push('');
  lines.push(style('Top Findings', ANSI.bold, useColor));
  const top3 = overview.topFindings.slice(0, 3);
  if (top3.length === 0) {
    lines.push('  No waste or loop findings detected.');
  } else {
    for (const finding of top3) {
      const badge = formatSeverityBadge(finding.severity, useColor);
      lines.push(
        `  ${badge} ${finding.ruleId} | ${finding.agent} | ${finding.projectName} | wasted ${formatUsd(finding.estimatedWastedUsd)} (${formatTokens(finding.estimatedWastedTokens)} tok)`,
      );
      lines.push(`    ${finding.title} (turns: ${finding.turnIndices.join(', ')})`);
      lines.push(`    Fix: ${finding.recommendation}`);
    }
  }

  const warnBlock = formatWarningsBlock(overview.warnings, useColor);
  if (warnBlock) {
    lines.push(warnBlock);
  }

  return `${lines.join('\n')}\n`;
}

export function formatAudit(
  findings: AuditFinding[],
  totalWastedUsd: number,
  totalWastedTokens: number,
  warnings: ParseWarning[],
  useColor = defaultUseColor(),
): string {
  const lines: string[] = [
    style(
      `Audit Findings (${findings.length} total, wasted ${formatUsd(totalWastedUsd)} / ${formatTokens(totalWastedTokens)} tokens)`,
      ANSI.bold,
      useColor,
    ),
  ];

  if (findings.length === 0) {
    lines.push('');
    lines.push('No waste or loop findings detected.');
  } else {
    for (const [idx, finding] of findings.entries()) {
      lines.push('');
      const badge = formatSeverityBadge(finding.severity, useColor);
      const targetPart = finding.target ? ` | target: ${finding.target}` : '';
      lines.push(
        `${idx + 1}. ${badge} ${finding.ruleId} — ${finding.title}`,
      );
      lines.push(
        `   Agent: ${finding.agent} | Project: ${finding.projectName}${targetPart} | Turns: [${finding.turnIndices.join(', ')}] | Occurrences: ${finding.occurrences}`,
      );
      lines.push(
        `   Estimated Waste: ${formatUsd(finding.estimatedWastedUsd)} (${formatTokens(finding.estimatedWastedTokens)} tokens, ${finding.accuracy})`,
      );
      lines.push(`   Evidence: ${finding.summary}`);
      lines.push(`   Recommendation: ${finding.recommendation}`);
    }
  }

  const warnBlock = formatWarningsBlock(warnings, useColor);
  if (warnBlock) {
    lines.push(warnBlock);
  }

  return `${lines.join('\n')}\n`;
}

export function formatSessions(
  sessions: SessionSummary[],
  totalCount: number,
  warnings: ParseWarning[],
  useColor = defaultUseColor(),
): string {
  const lines: string[] = [
    style(`Sessions (showing ${sessions.length} of ${totalCount})`, ANSI.bold, useColor),
    '',
  ];

  if (sessions.length === 0) {
    lines.push('No matching sessions found.');
  } else {
    lines.push(
      renderTable(
        ['Date', 'Agent', 'Project', 'Models', 'Turns', 'Tokens', 'Cost', 'Accuracy', 'Findings', 'Wasted'],
        sessions.map((s) => [
          s.startedAt.slice(0, 10),
          s.agent,
          s.projectName,
          s.models.join(', ') || 'unknown',
          String(s.turnCount),
          formatTokens(s.totals.total),
          formatUsd(s.costUsd),
          s.accuracy,
          String(s.findingsCount),
          formatUsd(s.wastedUsd),
        ]),
        new Set([4, 5, 6, 8, 9]),
      ),
    );
  }

  const warnBlock = formatWarningsBlock(warnings, useColor);
  if (warnBlock) {
    lines.push(warnBlock);
  }

  return `${lines.join('\n')}\n`;
}

export function formatParsers(parsers: ParserStatus[], useColor = defaultUseColor()): string {
  const lines: string[] = [
    style(`Registered Parsers (${parsers.length})`, ANSI.bold, useColor),
    '',
  ];

  lines.push(
    renderTable(
      ['ID', 'Name', 'Discovered', 'Sessions', 'Warnings', 'Default Paths'],
      parsers.map((p) => [
        p.id,
        p.displayName,
        String(p.discoveredCount),
        String(p.sessionsCount),
        String(p.warnings.length),
        p.defaultPaths.join(', '),
      ]),
      new Set([2, 3, 4]),
    ),
  );

  const allWarnings = parsers.flatMap((p) => p.warnings);
  const warnBlock = formatWarningsBlock(allWarnings, useColor);
  if (warnBlock) {
    lines.push(warnBlock);
  }

  return `${lines.join('\n')}\n`;
}
