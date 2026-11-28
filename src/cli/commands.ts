import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { parseArgs } from 'node:util';
import { auditSessions } from '../auditor/engine.js';
import { aggregateOverview, filterSessions } from '../core/aggregator.js';
import { createDemoSessions } from '../core/demo.js';
import { normalizePath } from '../core/paths.js';
import { redactAll, redactSourcePath } from '../core/redact.js';
import type {
  AgentId,
  AuditFinding,
  FilterOptions,
  ParserStatus,
  ParseWarning,
  Session,
  SessionSummary,
} from '../core/types.js';
import { getBuiltInParsers, scanLocalSessions } from '../parsers/registry.js';
import { createAuditorServer } from '../server/app.js';
import {
  formatAudit,
  formatParsers,
  formatSessions,
  formatSummary,
} from './formatters.js';

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  openBrowser?: (url: string) => Promise<void>;
  signal?: AbortSignal;
}

type CliCommand = 'summary' | 'audit' | 'sessions' | 'ui' | 'parsers';
type SessionSortField = 'cost' | 'date' | 'tokens' | 'findings';

const VALID_COMMANDS = new Set<CliCommand>(['summary', 'audit', 'sessions', 'ui', 'parsers']);
const VALID_SORT_FIELDS = new Set<SessionSortField>(['cost', 'date', 'tokens', 'findings']);

const DEFAULT_IO: CliIO = {
  stdout: (text: string) => {
    process.stdout.write(text);
  },
  stderr: (text: string) => {
    process.stderr.write(text);
  },
};

function readPackageVersion(): string {
  try {
    const pkgUrl = new URL('../../package.json', import.meta.url);
    const raw = fs.readFileSync(pkgUrl, 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.trim()
      ? parsed.version.trim()
      : '0.1.0';
  } catch {
    return '0.1.0';
  }
}

function getHelpText(): string {
  return [
    'local-auditor — 100% offline AI coding agent cost & waste auditor',
    '',
    'Usage:',
    '  local-auditor [command] [options]',
    '',
    'Commands:',
    '  summary                  Overview of spend, tokens, accuracy, and top findings (default)',
    '  audit                    Ranked waste and loop findings with recommendations',
    '  sessions                 List audited sessions',
    '  ui                       Start the local web dashboard on 127.0.0.1',
    '  parsers                  List registered parsers, paths, and warnings',
    '',
    'Options:',
    '  --demo                   Use built-in deterministic demo dataset',
    '  --agent <csv>            Filter by agent IDs (repeatable or comma-separated)',
    '  --project <substr>       Case-insensitive substring filter on project name/path',
    '  --since <7d|30d|YYYY-MM-DD>  Lower bound on session start date',
    '  --until <YYYY-MM-DD>     Upper bound on session start date',
    '  --scan-dir <path>        Extra root directory to scan (repeatable)',
    '  --pricing <file>         Path to custom pricing JSON override',
    '  --json                   Output machine-readable JSON only',
    '  --redact                 Mask local paths, project names, and prompt previews',
    '  --no-cache               Ignore and skip updating local parse cache',
    '  --port <port>            Port for ui command (default: 4747)',
    '  --no-open                Do not open browser automatically for ui command',
    '  --sort <field>           Sort sessions by: cost | date | tokens | findings',
    '  --limit <n>              Maximum number of sessions to return',
    '  -h, --help               Show this help message',
    '  -v, --version            Show version',
    '',
  ].join('\n');
}

function deduplicateWarnings(warnings: ParseWarning[]): ParseWarning[] {
  const seen = new Set<string>();
  const unique: ParseWarning[] = [];
  for (const w of warnings) {
    const key = `${w.parserId}|${w.code}|${w.sourceFile ?? ''}|${w.line ?? ''}|${w.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(w);
    }
  }
  return unique;
}

function scrubHomePrefixes(text: string): string {
  return text
    .replace(/[A-Za-z]:\\Users\\[^\\/\s'"`,;)]+/gi, '~')
    .replace(/[A-Za-z]:\/Users\/[^/\s'"`,;)]+/gi, '~')
    .replace(/\/Users\/[^/\s'"`,;)]+/g, '~')
    .replace(/\/home\/[^/\s'"`,;)]+/g, '~');
}

function buildProjectReplacements(
  rawSessions: Session[],
  redactedSessions: Session[],
): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (let i = 0; i < rawSessions.length; i += 1) {
    const raw = rawSessions[i];
    const redacted = redactedSessions[i];
    if (!raw || !redacted) {
      continue;
    }
    if (raw.projectPath && raw.projectPath !== 'unknown') {
      pairs.push([raw.projectPath, redacted.projectPath]);
      pairs.push([normalizePath(raw.projectPath), redacted.projectPath]);
      pairs.push([redactSourcePath(raw.projectPath), redacted.projectPath]);
    }
    if (raw.projectName && raw.projectName !== 'unknown' && raw.projectName.length >= 2) {
      pairs.push([raw.projectName, redacted.projectName]);
    }
  }
  return pairs.filter(([from]) => from.length > 0).sort((a, b) => b[0].length - a[0].length);
}

function applyStringReplacements(text: string, replacements: Array<[string, string]>): string {
  let result = text;
  for (const [from, to] of replacements) {
    if (result.includes(from)) {
      result = result.split(from).join(to);
    }
  }
  return scrubHomePrefixes(result);
}

function redactStandaloneWarning(
  warning: ParseWarning,
  replacements: Array<[string, string]> = [],
): ParseWarning {
  const redactedSource =
    warning.sourceFile !== undefined
      ? applyStringReplacements(redactSourcePath(warning.sourceFile), replacements)
      : undefined;
  return {
    ...warning,
    sourceFile: redactedSource,
    message: applyStringReplacements(warning.message, replacements),
  };
}

function buildDemoParserStatuses(sessions: Session[]): ParserStatus[] {
  const parsers = getBuiltInParsers();
  return parsers.map((parser) => {
    const agentSessions = sessions.filter((s) => s.agent === parser.id);
    const distinctFiles = new Set(agentSessions.flatMap((s) => s.sourceFiles));
    return {
      id: parser.id,
      displayName: parser.displayName,
      description: parser.description,
      defaultPaths: parser.defaultLocations(process.platform, process.env, os.homedir()),
      discoveredCount: distinctFiles.size,
      sessionsCount: agentSessions.length,
      warnings: deduplicateWarnings(agentSessions.flatMap((s) => s.warnings)),
    };
  });
}

function toSessionSummaries(sessions: Session[], findings: AuditFinding[]): SessionSummary[] {
  const statsBySession = new Map<string, { count: number; wastedUsd: number }>();
  for (const finding of findings) {
    const prev = statsBySession.get(finding.sessionId) ?? { count: 0, wastedUsd: 0 };
    prev.count += 1;
    prev.wastedUsd += finding.estimatedWastedUsd;
    statsBySession.set(finding.sessionId, prev);
  }

  return sessions.map((session) => {
    const stats = statsBySession.get(session.id);
    return {
      id: session.id,
      externalId: session.externalId,
      ...(session.parentExternalId !== undefined
        ? { parentExternalId: session.parentExternalId }
        : {}),
      ...(session.isSubagent !== undefined ? { isSubagent: session.isSubagent } : {}),
      agent: session.agent,
      projectPath: session.projectPath,
      projectName: session.projectName,
      startedAt: session.startedAt,
      endedAt: session.endedAt,
      models: session.models,
      turnCount: session.turns.length,
      totals: session.totals,
      costUsd: session.costUsd,
      accuracy: session.accuracy,
      costSource: session.costSource,
      findingsCount: stats?.count ?? 0,
      wastedUsd: stats?.wastedUsd ?? 0,
    };
  });
}

function sortSessionSummaries(
  summaries: SessionSummary[],
  sortField: SessionSortField,
): SessionSummary[] {
  return [...summaries].sort((a, b) => {
    let cmp = 0;
    switch (sortField) {
      case 'cost':
        cmp = b.costUsd - a.costUsd;
        break;
      case 'tokens':
        cmp = b.totals.total - a.totals.total;
        break;
      case 'findings':
        cmp = b.findingsCount - a.findingsCount || b.wastedUsd - a.wastedUsd;
        break;
      case 'date':
      default:
        cmp = b.startedAt.localeCompare(a.startedAt);
        break;
    }
    return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
  });
}

function parseAgentFlags(rawAgents: string[] | undefined): AgentId[] | undefined {
  if (!rawAgents || rawAgents.length === 0) {
    return undefined;
  }
  const agents = rawAgents
    .flatMap((entry) => entry.split(','))
    .map((s) => s.trim())
    .filter(Boolean);
  return agents.length > 0 ? agents : undefined;
}

function parsePortFlag(rawPort: string | undefined): number {
  if (rawPort === undefined) {
    return 4747;
  }
  const trimmed = rawPort.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid --port value: "${rawPort}". Expected integer between 0 and 65535.`);
  }
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid --port value: "${rawPort}". Expected integer between 0 and 65535.`);
  }
  return port;
}

function parseSortFlag(rawSort: string | undefined): SessionSortField {
  if (rawSort === undefined) {
    return 'date';
  }
  const trimmed = rawSort.trim() as SessionSortField;
  if (!VALID_SORT_FIELDS.has(trimmed)) {
    throw new Error(
      `Invalid --sort value: "${rawSort}". Expected one of: cost, date, tokens, findings.`,
    );
  }
  return trimmed;
}

function parseLimitFlag(rawLimit: string | undefined): number | undefined {
  if (rawLimit === undefined) {
    return undefined;
  }
  const trimmed = rawLimit.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid --limit value: "${rawLimit}". Expected a non-negative integer.`);
  }
  const limit = Number(trimmed);
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new Error(`Invalid --limit value: "${rawLimit}". Expected a non-negative integer.`);
  }
  return limit;
}

async function openDefaultBrowser(url: string): Promise<void> {
  const child =
    process.platform === 'win32'
      ? spawn('cmd', ['/c', 'start', '', url], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        })
      : spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], {
          detached: true,
          stdio: 'ignore',
        });

  child.on('error', () => {
    // Non-fatal: missing browser launcher (e.g., headless Linux) must not crash the UI server.
  });
  child.unref();
}

function waitForShutdownSignal(externalSignal?: AbortSignal): Promise<void> {
  if (externalSignal?.aborted) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      process.off('SIGINT', finish);
      process.off('SIGTERM', finish);
      externalSignal?.removeEventListener('abort', finish);
      resolve();
    };

    process.once('SIGINT', finish);
    process.once('SIGTERM', finish);
    externalSignal?.addEventListener('abort', finish, { once: true });
  });
}

function selectFilteredWarnings(
  allWarnings: ParseWarning[],
  filteredSessions: Session[],
  filters: FilterOptions,
): ParseWarning[] {
  const hasAgentFilter = Boolean(filters.agents && filters.agents.length > 0);
  const hasNarrowingFilter = Boolean(filters.project || filters.since || filters.until);

  if (!hasAgentFilter && !hasNarrowingFilter) {
    return allWarnings;
  }
  if (hasAgentFilter && !hasNarrowingFilter) {
    const allowedAgents = new Set(filters.agents!.map((a) => a.toLowerCase()));
    return allWarnings.filter((w) => allowedAgents.has(w.parserId.toLowerCase()));
  }
  return deduplicateWarnings(filteredSessions.flatMap((s) => s.warnings));
}

/**
 * Testable CLI entrypoint returning a numeric exit code without terminating the process.
 */
export async function runCli(argv: string[], io: CliIO = DEFAULT_IO): Promise<number> {
  let values: {
    demo: boolean;
    agent?: string[];
    project?: string;
    since?: string;
    until?: string;
    'scan-dir'?: string[];
    pricing?: string;
    json: boolean;
    redact: boolean;
    'no-cache': boolean;
    port?: string;
    'no-open': boolean;
    sort?: string;
    limit?: string;
    help: boolean;
    version: boolean;
  };
  let positionals: string[];

  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        demo: { type: 'boolean', default: false },
        agent: { type: 'string', multiple: true },
        project: { type: 'string' },
        since: { type: 'string' },
        until: { type: 'string' },
        'scan-dir': { type: 'string', multiple: true },
        pricing: { type: 'string' },
        json: { type: 'boolean', default: false },
        redact: { type: 'boolean', default: false },
        'no-cache': { type: 'boolean', default: false },
        port: { type: 'string' },
        'no-open': { type: 'boolean', default: false },
        sort: { type: 'string' },
        limit: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
    });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch (err) {
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (values.help) {
    io.stdout(getHelpText());
    return 0;
  }

  if (values.version) {
    io.stdout(`${readPackageVersion()}\n`);
    return 0;
  }

  if (positionals.length > 1) {
    io.stderr(`Error: Unexpected arguments: ${positionals.slice(1).join(' ')}\n`);
    return 1;
  }

  const rawCommand = positionals[0] ?? 'summary';
  if (!VALID_COMMANDS.has(rawCommand as CliCommand)) {
    io.stderr(`Error: Unknown command "${rawCommand}". Run with --help for usage.\n`);
    return 1;
  }
  const command = rawCommand as CliCommand;

  let port: number;
  let sortField: SessionSortField;
  let limit: number | undefined;
  let filters: FilterOptions;

  try {
    port = parsePortFlag(values.port);
    sortField = parseSortFlag(values.sort);
    limit = parseLimitFlag(values.limit);

    const agents = parseAgentFlags(values.agent);
    filters = {
      ...(agents ? { agents } : {}),
      ...(values.project?.trim() ? { project: values.project.trim() } : {}),
      ...(values.since?.trim() ? { since: values.since.trim() } : {}),
      ...(values.until?.trim() ? { until: values.until.trim() } : {}),
    };

    // Validate --since / --until upfront regardless of command or dataset emptiness.
    filterSessions([], filters);
  } catch (err) {
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  const isDemo = values.demo;
  const scanDirs = values['scan-dir'];
  const pricingPath = values.pricing;
  const noCache = values['no-cache'];

  if (command === 'ui') {
    const server = createAuditorServer({
      port,
      isDemo,
      scanDirs,
      pricingPath,
      noCache,
    });

    try {
      const { url } = await server.start();
      io.stdout(`Local Auditor UI running at ${url}\n`);

      if (!values['no-open']) {
        try {
          if (io.openBrowser) {
            await io.openBrowser(url);
          } else {
            await openDefaultBrowser(url);
          }
        } catch (err) {
          io.stderr(
            `Warning: Could not open browser automatically: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      }

      await waitForShutdownSignal(io.signal);
      await server.stop();
      return 0;
    } catch (err) {
      await server.stop().catch(() => undefined);
      io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  let allSessions: Session[];
  let allWarnings: ParseWarning[];
  let parserStatuses: ParserStatus[];

  if (isDemo) {
    allSessions = createDemoSessions();
    allWarnings = deduplicateWarnings(allSessions.flatMap((s) => s.warnings));
    parserStatuses = buildDemoParserStatuses(allSessions);
  } else {
    try {
      const scanResult = await scanLocalSessions({
        agents: filters.agents,
        scanDirs,
        pricingPath,
        noCache,
      });
      allSessions = scanResult.sessions;
      allWarnings = scanResult.warnings;
      parserStatuses = scanResult.parserStatuses;
    } catch (err) {
      io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  if (command === 'parsers') {
    const allowedAgents =
      filters.agents && filters.agents.length > 0
        ? new Set(filters.agents.map((a) => a.toLowerCase()))
        : null;
    const filteredParsers = allowedAgents
      ? parserStatuses.filter((p) => allowedAgents.has(p.id.toLowerCase()))
      : parserStatuses;

    let parserReplacements: Array<[string, string]> = [];
    if (values.redact && allSessions.length > 0) {
      const redactedAll = redactAll(allSessions, []);
      parserReplacements = buildProjectReplacements(allSessions, redactedAll.sessions);
    }

    const finalParsers = values.redact
      ? filteredParsers.map((p) => ({
          ...p,
          defaultPaths: p.defaultPaths.map(redactSourcePath),
          warnings: p.warnings.map((w) => redactStandaloneWarning(w, parserReplacements)),
        }))
      : filteredParsers;

    if (values.json) {
      io.stdout(`${JSON.stringify({ parsers: finalParsers }, null, 2)}\n`);
    } else {
      io.stdout(formatParsers(finalParsers));
    }
    return 0;
  }

  let filteredSessions: Session[];
  try {
    filteredSessions = filterSessions(allSessions, filters);
  } catch (err) {
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  const rawFindings = auditSessions(filteredSessions);
  const rawWarnings = selectFilteredWarnings(allWarnings, filteredSessions, filters);

  let sessions = filteredSessions;
  let findings = rawFindings;
  let warnings = rawWarnings;

  if (values.redact) {
    const redacted = redactAll(filteredSessions, rawFindings);
    const replacements = buildProjectReplacements(filteredSessions, redacted.sessions);
    sessions = redacted.sessions;
    findings = redacted.findings;
    warnings = rawWarnings.map((w) => redactStandaloneWarning(w, replacements));
  }

  if (command === 'summary') {
    const overview = aggregateOverview(sessions, findings, warnings, isDemo);
    if (values.json) {
      io.stdout(`${JSON.stringify(overview, null, 2)}\n`);
    } else {
      io.stdout(formatSummary(overview));
    }
    return 0;
  }

  if (command === 'audit') {
    let totalWastedUsd = 0;
    let totalWastedTokens = 0;
    for (const f of findings) {
      totalWastedUsd += f.estimatedWastedUsd;
      totalWastedTokens += f.estimatedWastedTokens;
    }

    if (values.json) {
      io.stdout(
        `${JSON.stringify({ findings, totalWastedUsd, totalWastedTokens, warnings }, null, 2)}\n`,
      );
    } else {
      io.stdout(formatAudit(findings, totalWastedUsd, totalWastedTokens, warnings));
    }
    return 0;
  }

  // command === 'sessions'
  const sortedSummaries = sortSessionSummaries(toSessionSummaries(sessions, findings), sortField);
  const limitedSummaries =
    limit !== undefined ? sortedSummaries.slice(0, limit) : sortedSummaries;

  if (values.json) {
    io.stdout(
      `${JSON.stringify(
        {
          sessions: limitedSummaries,
          totalCount: sortedSummaries.length,
          warnings,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    io.stdout(formatSessions(limitedSummaries, sortedSummaries.length, warnings));
  }
  return 0;
}
