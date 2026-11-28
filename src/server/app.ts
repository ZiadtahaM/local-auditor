import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditSessions } from '../auditor/engine.js';
import { aggregateOverview, filterSessions } from '../core/aggregator.js';
import { createDemoSessions, DEMO_REFERENCE_DATE } from '../core/demo.js';
import { redactAll, redactSourcePath, redactStandaloneWarnings } from '../core/redact.js';
import type {
  AuditFinding,
  FilterOptions,
  ParserStatus,
  ParseWarning,
  Session,
  SessionSummary,
} from '../core/types.js';
import { getBuiltInParsers, scanLocalSessions } from '../parsers/registry.js';

export interface ServerOptions {
  port?: number;
  isDemo?: boolean;
  scanDirs?: string[];
  pricingPath?: string;
  noCache?: boolean;
  redact?: boolean;
  staticDir?: string;
}

export interface AuditorServer {
  server: http.Server;
  start(): Promise<{ url: string; port: number }>;
  stop(): Promise<void>;
}

interface AuditSnapshot {
  sessions: Session[];
  findings: AuditFinding[];
  warnings: ParseWarning[];
  parserStatuses: ParserStatus[];
}

interface ParsedQuery {
  filters: FilterOptions;
  redact: boolean;
}

type SessionSortField = 'cost' | 'date' | 'tokens' | 'findings';
type SortOrder = 'asc' | 'desc';

const HOST_HEADER_RE = /^(?:127\.0\.0\.1|localhost)(?::(\d{1,5}))?$/i;
const LOCAL_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::(\d{1,5}))?$/i;
const MAX_URL_LENGTH = 4096;

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const ASSET_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.css',
  '.svg',
  '.json',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.map',
  '.woff',
  '.woff2',
  '.ttf',
]);

function resolveDefaultStaticDir(): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const runningFromDist = path.basename(path.dirname(moduleDir)) === 'dist';
  if (runningFromDist) {
    const siblingWeb = path.resolve(moduleDir, '../web');
    if (fsSync.existsSync(siblingWeb)) {
      return siblingWeb;
    }
  }
  const distWebFromSrc = path.resolve(moduleDir, '../../dist/web');
  if (fsSync.existsSync(distWebFromSrc)) {
    return distWebFromSrc;
  }
  return path.resolve(process.cwd(), 'dist/web');
}

function isValidLocalPort(rawPort: string | undefined): boolean {
  if (rawPort === undefined) {
    return true;
  }
  const port = Number(rawPort);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function isValidLocalHost(hostHeader: string | string[] | undefined): boolean {
  if (typeof hostHeader !== 'string') {
    return false;
  }
  const match = HOST_HEADER_RE.exec(hostHeader.trim());
  return Boolean(match && isValidLocalPort(match[1]));
}

function isAllowedCrossOriginRequest(req: http.IncomingMessage): boolean {
  const secFetchSite = req.headers['sec-fetch-site'];
  if (typeof secFetchSite === 'string' && secFetchSite.trim().toLowerCase() === 'cross-site') {
    return false;
  }

  const originHeader = req.headers.origin;
  if (Array.isArray(originHeader)) {
    return false;
  }
  if (typeof originHeader === 'string') {
    const match = LOCAL_ORIGIN_RE.exec(originHeader.trim());
    if (!match || !isValidLocalPort(match[1])) {
      return false;
    }
  }

  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    const refererHeader = req.headers.referer;
    if (Array.isArray(refererHeader)) {
      return false;
    }
    if (typeof refererHeader === 'string') {
      try {
        const refUrl = new URL(refererHeader.trim());
        const match = LOCAL_ORIGIN_RE.exec(refUrl.origin);
        if (!match || !isValidLocalPort(match[1])) {
          return false;
        }
      } catch {
        return false;
      }
    }
  }

  return true;
}

function inspectRawPath(rawUrl: string): { ok: true; pathname: string } | { ok: false; status: 400 | 403 } {
  const queryIdx = rawUrl.search(/[?#]/);
  const rawPathname = queryIdx === -1 ? rawUrl : rawUrl.slice(0, queryIdx);

  if (/[\x00-\x1f\x7f]/.test(rawUrl)) {
    return { ok: false, status: rawPathname.includes('\0') ? 403 : 400 };
  }

  if (!rawPathname.startsWith('/') || rawPathname.includes('\\')) {
    return { ok: false, status: rawPathname.startsWith('/') ? 403 : 400 };
  }

  const lowerRaw = rawPathname.toLowerCase();
  if (lowerRaw.includes('%5c') || lowerRaw.includes('%00')) {
    return { ok: false, status: 403 };
  }

  const rawSegments = rawPathname.split('/');
  const decodedSegments: string[] = [];

  for (const seg of rawSegments) {
    if (seg === '..') {
      return { ok: false, status: 403 };
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return { ok: false, status: 400 };
    }
    if (decoded === '..' || decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) {
      return { ok: false, status: 403 };
    }
    decodedSegments.push(decoded);
  }

  return { ok: true, pathname: decodedSegments.join('/') || '/' };
}

function isPathInsideRoot(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

function sendJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(
  res: http.ServerResponse,
  statusCode: number,
  contentType: string,
  body: string | Buffer,
  headOnly = false,
): void {
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'Content-Type': contentType,
  });
  res.end(headOnly ? undefined : body);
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

function parseCsvParam(params: URLSearchParams, name: string): string[] {
  return params
    .getAll(name)
    .flatMap((v) => v.split(','))
    .map((s) => s.trim())
    .filter(Boolean);
}

function isTruthyParam(value: string | null): boolean {
  if (!value) {
    return false;
  }
  const lower = value.trim().toLowerCase();
  return lower === '1' || lower === 'true';
}

function parseQuery(params: URLSearchParams, forceRedact: boolean): ParsedQuery {
  const agents = parseCsvParam(params, 'agent');
  const project = params.get('project')?.trim() || undefined;
  const since = params.get('since')?.trim() || undefined;
  const until = params.get('until')?.trim() || undefined;

  return {
    filters: {
      ...(agents.length > 0 ? { agents } : {}),
      ...(project ? { project } : {}),
      ...(since ? { since } : {}),
      ...(until ? { until } : {}),
    },
    redact: forceRedact || isTruthyParam(params.get('redact')),
  };
}

function parseSortField(raw: string | null): SessionSortField {
  switch (raw) {
    case 'cost':
    case 'date':
    case 'tokens':
    case 'findings':
      return raw;
    default:
      return 'date';
  }
}

function parseSortOrder(raw: string | null): SortOrder {
  return raw === 'asc' ? 'asc' : 'desc';
}

function parseNonNegativeInt(raw: string | null, fallback: number): number {
  if (raw === null || raw.trim() === '') {
    return fallback;
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    return fallback;
  }
  return Math.floor(num);
}

function parseOptionalLimit(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === '') {
    return undefined;
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    return undefined;
  }
  return Math.floor(num);
}

function toSessionSummaries(
  sessions: Session[],
  findings: AuditFinding[],
): SessionSummary[] {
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
  order: SortOrder,
): SessionSummary[] {
  const dir = order === 'asc' ? 1 : -1;
  return [...summaries].sort((a, b) => {
    let cmp = 0;
    switch (sortField) {
      case 'cost':
        cmp = a.costUsd - b.costUsd;
        break;
      case 'tokens':
        cmp = a.totals.total - b.totals.total;
        break;
      case 'findings':
        cmp = a.findingsCount - b.findingsCount || a.wastedUsd - b.wastedUsd;
        break;
      case 'date':
      default:
        cmp = a.startedAt.localeCompare(b.startedAt);
        break;
    }
    return cmp !== 0 ? cmp * dir : a.id.localeCompare(b.id);
  });
}

/**
 * Creates a strictly local (`127.0.0.1`) HTTP server exposing the Local Auditor REST API
 * and serving prebuilt dashboard static assets from `dist/web/` with SPA fallback.
 */
export function createAuditorServer(opts: ServerOptions = {}): AuditorServer {
  const isDemo = Boolean(opts.isDemo);
  const forceRedact = Boolean(opts.redact);
  const configuredPort = opts.port ?? 4747;
  const staticRoot = path.resolve(opts.staticDir ?? resolveDefaultStaticDir());

  let snapshot: AuditSnapshot | null = null;
  let inFlightLoad: Promise<AuditSnapshot> | null = null;
  let loadGeneration = 0;

  async function loadSnapshot(forceNoCache = false): Promise<AuditSnapshot> {
    if (isDemo) {
      const sessions = createDemoSessions();
      const findings = auditSessions(sessions);
      const warnings = deduplicateWarnings(sessions.flatMap((s) => s.warnings));
      const parserStatuses = buildDemoParserStatuses(sessions);
      return { sessions, findings, warnings, parserStatuses };
    }

    const scanResult = await scanLocalSessions({
      scanDirs: opts.scanDirs,
      pricingPath: opts.pricingPath,
      noCache: Boolean(opts.noCache || forceNoCache),
    });
    const findings = auditSessions(scanResult.sessions);
    return {
      sessions: scanResult.sessions,
      findings,
      warnings: scanResult.warnings,
      parserStatuses: scanResult.parserStatuses,
    };
  }

  function startLoad(forceNoCache: boolean): Promise<AuditSnapshot> {
    const gen = ++loadGeneration;
    const promise = loadSnapshot(forceNoCache)
      .then((loaded) => {
        if (gen === loadGeneration) {
          snapshot = loaded;
        }
        return loaded;
      })
      .finally(() => {
        if (inFlightLoad === promise) {
          inFlightLoad = null;
        }
      });
    inFlightLoad = promise;
    return promise;
  }

  async function ensureSnapshot(): Promise<AuditSnapshot> {
    if (snapshot) {
      return snapshot;
    }
    return inFlightLoad ?? startLoad(false);
  }

  async function reloadSnapshot(forceNoCache: boolean): Promise<AuditSnapshot> {
    snapshot = null;
    return startLoad(forceNoCache);
  }

  function applyFiltersAndRedact(current: AuditSnapshot, query: ParsedQuery) {
    const filteredSessions = filterSessions(
      current.sessions,
      query.filters,
      isDemo ? DEMO_REFERENCE_DATE : undefined,
    );
    const sessionIds = new Set(filteredSessions.map((s) => s.id));
    const matchingFindings = current.findings.filter((f) => sessionIds.has(f.sessionId));

    const hasAgentFilter = Boolean(query.filters.agents && query.filters.agents.length > 0);
    const hasSessionNarrowingFilter = Boolean(
      query.filters.project || query.filters.since || query.filters.until,
    );

    let warnings: ParseWarning[];
    if (!hasAgentFilter && !hasSessionNarrowingFilter) {
      warnings = current.warnings;
    } else if (hasAgentFilter && !hasSessionNarrowingFilter) {
      const allowedAgents = new Set(query.filters.agents!.map((a) => a.toLowerCase()));
      warnings = current.warnings.filter((w) => allowedAgents.has(w.parserId.toLowerCase()));
    } else {
      warnings = deduplicateWarnings(filteredSessions.flatMap((s) => s.warnings));
    }

    if (!query.redact) {
      return {
        sessions: filteredSessions,
        findings: matchingFindings,
        warnings,
      };
    }

    const redacted = redactAll(filteredSessions, matchingFindings);
    const redactedWarnings = redactStandaloneWarnings(warnings, filteredSessions, redacted.sessions);
    return {
      sessions: redacted.sessions,
      findings: redacted.findings,
      warnings: redactedWarnings,
    };
  }

  async function handleApiRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    searchParams: URLSearchParams,
  ): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'POST' && pathname === '/api/rescan') {
      const nocache = isTruthyParam(
        searchParams.get('nocache') ?? searchParams.get('noCache'),
      );
      const next = await reloadSnapshot(nocache);
      sendJson(res, 200, {
        ok: true,
        isDemo,
        sessionsCount: next.sessions.length,
        findingsCount: next.findings.length,
        warningsCount: next.warnings.length,
      });
      return;
    }

    if (method !== 'GET') {
      sendJson(res, 404, { error: 'Not Found' });
      return;
    }

    const current = await ensureSnapshot();
    const query = parseQuery(searchParams, forceRedact);

    if (pathname === '/api/parsers') {
      const allowedAgents =
        query.filters.agents && query.filters.agents.length > 0
          ? new Set(query.filters.agents.map((a) => a.toLowerCase()))
          : null;
      const filteredParsers = allowedAgents
        ? current.parserStatuses.filter((p) => allowedAgents.has(p.id.toLowerCase()))
        : current.parserStatuses;

      const parsers = query.redact
        ? filteredParsers.map((p) => ({
            ...p,
            defaultPaths: p.defaultPaths.map(redactSourcePath),
            warnings: redactStandaloneWarnings(p.warnings, current.sessions),
          }))
        : filteredParsers;

      sendJson(res, 200, { parsers });
      return;
    }

    let data: { sessions: Session[]; findings: AuditFinding[]; warnings: ParseWarning[] };
    try {
      data = applyFiltersAndRedact(current, query);
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      return;
    }

    if (pathname === '/api/overview') {
      const overview = aggregateOverview(data.sessions, data.findings, data.warnings, isDemo);
      if (forceRedact) {
        overview.isRedacted = true;
      }
      sendJson(res, 200, overview);
      return;
    }

    if (pathname === '/api/sessions') {
      const sortField = parseSortField(searchParams.get('sort'));
      const order = parseSortOrder(searchParams.get('order'));
      const offset = parseNonNegativeInt(searchParams.get('offset'), 0);
      const limit = parseOptionalLimit(searchParams.get('limit'));

      const summaries = sortSessionSummaries(
        toSessionSummaries(data.sessions, data.findings),
        sortField,
        order,
      );
      const paged =
        limit !== undefined ? summaries.slice(offset, offset + limit) : summaries.slice(offset);

      sendJson(res, 200, {
        sessions: paged,
        totalCount: summaries.length,
      });
      return;
    }

    if (pathname.startsWith('/api/sessions/')) {
      const sessionId = pathname.slice('/api/sessions/'.length);
      if (!sessionId || sessionId.includes('/')) {
        sendJson(res, 404, { error: 'Session not found' });
        return;
      }

      const session = data.sessions.find((s) => s.id === sessionId);
      if (!session) {
        sendJson(res, 404, { error: 'Session not found' });
        return;
      }

      const sessionFindings = data.findings.filter((f) => f.sessionId === session.id);
      sendJson(res, 200, {
        session,
        findings: sessionFindings,
      });
      return;
    }

    if (pathname === '/api/findings') {
      const ruleFilter = new Set(parseCsvParam(searchParams, 'ruleId'));
      const severityFilter = new Set(parseCsvParam(searchParams, 'severity'));

      const findings = data.findings.filter((f) => {
        if (ruleFilter.size > 0 && !ruleFilter.has(f.ruleId)) {
          return false;
        }
        if (severityFilter.size > 0 && !severityFilter.has(f.severity)) {
          return false;
        }
        return true;
      });

      let totalWastedUsd = 0;
      let totalWastedTokens = 0;
      for (const f of findings) {
        totalWastedUsd += f.estimatedWastedUsd;
        totalWastedTokens += f.estimatedWastedTokens;
      }

      sendJson(res, 200, {
        findings,
        totalWastedUsd,
        totalWastedTokens,
      });
      return;
    }

    sendJson(res, 404, { error: 'Not Found' });
  }

  async function tryReadStaticFile(
    candidatePath: string,
    realStaticRoot: string,
  ): Promise<{ content: Buffer; contentType: string } | null> {
    if (!isPathInsideRoot(staticRoot, candidatePath)) {
      return null;
    }
    try {
      const stat = await fs.stat(candidatePath);
      if (!stat.isFile()) {
        return null;
      }
      const realTarget = await fs.realpath(candidatePath);
      if (!isPathInsideRoot(realStaticRoot, realTarget)) {
        return null;
      }
      const ext = path.extname(candidatePath).toLowerCase();
      const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
      const content = await fs.readFile(realTarget);
      return { content, contentType };
    } catch {
      return null;
    }
  }

  async function handleStaticRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
  ): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      sendText(res, 405, 'text/plain; charset=utf-8', 'Method Not Allowed');
      return;
    }
    const headOnly = method === 'HEAD';

    let realStaticRoot: string | null = null;
    try {
      const rootStat = await fs.stat(staticRoot);
      if (rootStat.isDirectory()) {
        realStaticRoot = await fs.realpath(staticRoot);
      }
    } catch {
      realStaticRoot = null;
    }

    if (!realStaticRoot) {
      sendText(
        res,
        404,
        'text/html; charset=utf-8',
        '<!doctype html><html><body><h1>Local Auditor</h1><p>Dashboard assets not found (<code>dist/web/</code> has not been built yet). Run <code>npm run build:web</code> to build the UI.</p></body></html>',
        headOnly,
      );
      return;
    }

    const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const candidatePath = path.resolve(staticRoot, relPath);
    if (!isPathInsideRoot(staticRoot, candidatePath)) {
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }

    const exactFile = await tryReadStaticFile(candidatePath, realStaticRoot);
    if (exactFile) {
      sendText(res, 200, exactFile.contentType, exactFile.content, headOnly);
      return;
    }

    const ext = path.extname(relPath).toLowerCase();
    const indexPath = path.resolve(staticRoot, 'index.html');
    const indexFile = await tryReadStaticFile(indexPath, realStaticRoot);

    if (indexFile && (!ext || ext === '.html') && !ASSET_EXTENSIONS.has(ext)) {
      sendText(res, 200, 'text/html; charset=utf-8', indexFile.content, headOnly);
      return;
    }

    if (!indexFile) {
      sendText(
        res,
        404,
        'text/html; charset=utf-8',
        '<!doctype html><html><body><h1>Local Auditor</h1><p>Dashboard assets not found (<code>dist/web/</code> has not been built yet). Run <code>npm run build:web</code> to build the UI.</p></body></html>',
        headOnly,
      );
      return;
    }

    sendText(res, 404, 'text/plain; charset=utf-8', 'Not Found', headOnly);
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        if (!isValidLocalHost(req.headers.host)) {
          sendJson(res, 403, { error: 'Forbidden: invalid Host header' });
          return;
        }

        const rawUrl = req.url ?? '/';
        if (rawUrl.length > MAX_URL_LENGTH) {
          sendJson(res, 414, { error: 'URI Too Long' });
          return;
        }

        const pathCheck = inspectRawPath(rawUrl);
        if (!pathCheck.ok) {
          sendJson(res, pathCheck.status, {
            error: pathCheck.status === 403 ? 'Forbidden' : 'Bad Request',
          });
          return;
        }

        let parsedUrl: URL;
        try {
          parsedUrl = new URL(rawUrl, 'http://127.0.0.1');
        } catch {
          sendJson(res, 400, { error: 'Bad Request' });
          return;
        }

        const pathname = pathCheck.pathname;
        const method = (req.method ?? 'GET').toUpperCase();
        if (
          (pathname === '/api' || pathname.startsWith('/api/') || (method !== 'GET' && method !== 'HEAD')) &&
          !isAllowedCrossOriginRequest(req)
        ) {
          sendJson(res, 403, { error: 'Forbidden: cross-origin request rejected' });
          return;
        }

        if (pathname === '/api' || pathname.startsWith('/api/')) {
          await handleApiRequest(req, res, pathname, parsedUrl.searchParams);
          return;
        }

        await handleStaticRequest(req, res, pathname);
      } catch (err) {
        process.stderr.write(
          `[local-auditor] server error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        if (!res.headersSent) {
          sendJson(res, 500, {
            error: 'Internal Server Error',
          });
        } else {
          res.end();
        }
      }
    })();
  });

  return {
    server,
    async start() {
      await ensureSnapshot();

      return new Promise<{ url: string; port: number }>((resolve, reject) => {
        const onError = (err: Error) => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          const addr = server.address();
          if (!addr || typeof addr === 'string') {
            reject(new Error('Failed to resolve bound server address'));
            return;
          }
          resolve({
            url: `http://127.0.0.1:${addr.port}`,
            port: addr.port,
          });
        };

        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(configuredPort, '127.0.0.1');
      });
    },
    async stop() {
      if (!server.listening) {
        return;
      }
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
        server.closeAllConnections?.();
      });
    },
  };
}
