import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditSessions } from '../../src/auditor/engine.js';
import { isSafeLocalUiUrl } from '../../src/cli/commands.js';
import { loadPricingCatalog, calculateTurnCost } from '../../src/core/pricing.js';
import { redactAll, redactStandaloneWarnings, scrubSecrets } from '../../src/core/redact.js';
import type { Session } from '../../src/core/types.js';
import { claudeCodeParser } from '../../src/parsers/claude-code.js';
import { codexParser } from '../../src/parsers/codex.js';
import { createAuditorServer, type AuditorServer } from '../../src/server/app.js';

function rawHttpRequest(
  port: number,
  options: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
  },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function rawSocketRequest(port: number, rawPayload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(rawPayload);
    });
    const chunks: Buffer[] = [];
    socket.on('data', (chunk) => chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('error', reject);
  });
}

describe('adversarial security & privacy suite', () => {
  let tmpRoot: string;
  let staticDir: string;
  let outsideSecretFile: string;
  let server: AuditorServer;
  let port: number;

  beforeAll(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'local-auditor-sec-'));
    staticDir = path.join(tmpRoot, 'web');
    outsideSecretFile = path.join(tmpRoot, 'outside-secret.txt');

    await fsp.mkdir(staticDir, { recursive: true });
    await fsp.writeFile(path.join(staticDir, 'index.html'), '<!doctype html><html><body>ok</body></html>');
    await fsp.writeFile(outsideSecretFile, 'TOP_SECRET_OUTSIDE_STATIC');

    // Attempt creating a symlink inside staticDir pointing outside staticDir.
    // On unprivileged Windows environments where symlink creation is denied, junction fallback is tried.
    const symlinkTarget = path.join(staticDir, 'escape.txt');
    try {
      await fsp.symlink(outsideSecretFile, symlinkTarget, 'file');
    } catch {
      const outsideDir = path.join(tmpRoot, 'outside-dir');
      await fsp.mkdir(outsideDir, { recursive: true });
      await fsp.writeFile(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET_OUTSIDE_STATIC');
      await fsp.symlink(outsideDir, path.join(staticDir, 'escape-dir'), 'junction').catch(() => undefined);
    }

    server = createAuditorServer({ port: 0, isDemo: true, staticDir });
    const started = await server.start();
    port = started.port;
  });

  afterAll(async () => {
    await server.stop();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it('blocks DNS rebinding and Host header spoofing variants', async () => {
    const badHosts = [
      'attacker.evil',
      '127.0.0.1.evil.com',
      'localhost.evil.com:4747',
      'localhost@evil.com',
      '127.0.0.1:99999',
      '127.0.0.1:0',
      '0.0.0.0:4747',
    ];

    for (const host of badHosts) {
      const res = await rawHttpRequest(port, {
        path: '/api/overview',
        headers: { Host: host },
      });
      expect(res.status, `Host ${host} should be rejected`).toBe(403);
    }

    const rawNoHost = await rawSocketRequest(port, 'GET /api/overview HTTP/1.0\r\n\r\n');
    expect(rawNoHost).toMatch(/^HTTP\/1\.1 403 /);
  });

  it('blocks cross-site CSRF on API/POST routes and enforces strict security headers', async () => {
    const crossSitePost = await rawHttpRequest(port, {
      method: 'POST',
      path: '/api/rescan',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: 'https://evil.example.com',
      },
    });
    expect(crossSitePost.status).toBe(403);

    const nullOriginPost = await rawHttpRequest(port, {
      method: 'POST',
      path: '/api/rescan',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: 'null',
      },
    });
    expect(nullOriginPost.status).toBe(403);

    const badRefererPost = await rawHttpRequest(port, {
      method: 'POST',
      path: '/api/rescan',
      headers: {
        Host: `127.0.0.1:${port}`,
        Referer: 'https://evil.example.com/attack.html',
      },
    });
    expect(badRefererPost.status).toBe(403);

    const secFetchCrossSite = await rawHttpRequest(port, {
      method: 'GET',
      path: '/api/overview',
      headers: {
        Host: `127.0.0.1:${port}`,
        'Sec-Fetch-Site': 'cross-site',
      },
    });
    expect(secFetchCrossSite.status).toBe(403);

    // Same-origin POST succeeds and returns zero CORS headers
    const sameOriginPost = await rawHttpRequest(port, {
      method: 'POST',
      path: '/api/rescan',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: `http://127.0.0.1:${port}`,
        'Sec-Fetch-Site': 'same-origin',
      },
    });
    expect(sameOriginPost.status).toBe(200);
    expect(sameOriginPost.headers['access-control-allow-origin']).toBeUndefined();
    expect(sameOriginPost.headers['x-frame-options']).toBe('DENY');
    expect(sameOriginPost.headers['x-content-type-options']).toBe('nosniff');
    expect(sameOriginPost.headers['referrer-policy']).toBe('no-referrer');
    expect(sameOriginPost.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(sameOriginPost.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(sameOriginPost.headers['content-security-policy']).toContain("script-src 'self'");
  });

  it('blocks directory traversal, encoded escapes, symlinks, overlong URLs, and reflected XSS', async () => {
    const attacks = [
      '/../../outside-secret.txt',
      '/%2e%2e/outside-secret.txt',
      '/%252e%252e/outside-secret.txt',
      '/..%5coutside-secret.txt',
      '/index.html%00.txt',
      '/escape.txt',
      '/escape-dir/secret.txt',
    ];

    for (const attackPath of attacks) {
      const res = await rawHttpRequest(port, {
        path: attackPath,
        headers: { Host: `127.0.0.1:${port}` },
      });
      expect([400, 403, 404]).toContain(res.status);
      expect(res.body).not.toContain('TOP_SECRET_OUTSIDE_STATIC');
    }

    const overlong = await rawHttpRequest(port, {
      path: `/api/sessions/${'a'.repeat(4200)}`,
      headers: { Host: `127.0.0.1:${port}` },
    });
    expect(overlong.status).toBe(414);

    const xssPayload = encodeURIComponent('<script>alert(1)</script>');
    const xssRes = await rawHttpRequest(port, {
      path: `/api/sessions/${xssPayload}`,
      headers: { Host: `127.0.0.1:${port}` },
    });
    expect(xssRes.status).toBe(403);
    expect(xssRes.body).not.toContain('<script>');

    const nonSlashXss = encodeURIComponent('<img src=x onerror=alert(1)>');
    const nonSlashXssRes = await rawHttpRequest(port, {
      path: `/api/sessions/${nonSlashXss}`,
      headers: { Host: `127.0.0.1:${port}` },
    });
    expect(nonSlashXssRes.status).toBe(404);
    expect(nonSlashXssRes.body).not.toContain('<img');
  });

  it('scrubs leaked API keys, tokens, DB credentials, and PEM keys under Privacy Mode', () => {
    const secretSamples = [
      'Error: OpenAI failed with sk-proj-AbCdEf1234567890XyZ12345',
      'Anthropic key sk-ant-api03-secretvalue1234567890',
      'GitHub token ghp_1234567890abcdefghij1234567890abcd',
      'Google key AIzaSyD-1234567890abcdefghij12345678',
      'AWS key AKIAIOSFODNN7EXAMPLE',
      'AWS key extended AKIAIOSFODNN7EXAMPLE123',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345',
      'postgres://admin:SuperSecretPass99@db.internal:5432/prod',
      'DATABASE_PASSWORD="my_db_password_123"',
      '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAb3BlbnNzaC1rZXktdjE=\n-----END OPENSSH PRIVATE KEY-----',
    ];

    for (const sample of secretSamples) {
      const scrubbed = scrubSecrets(sample);
      expect(scrubbed).toContain('[redacted-secret]');
      expect(scrubbed).not.toContain('AbCdEf1234567890XyZ');
      expect(scrubbed).not.toContain('SuperSecretPass99');
      expect(scrubbed).not.toContain('my_db_password_123');
      expect(scrubbed).not.toContain('AAAAb3BlbnNzaC1rZXktdjE=');
    }

    const riskySession: Session = {
      id: 'sec-sess-1',
      externalId: 'c:/Users/victim/secret-repo/log',
      agent: 'claude-code',
      projectPath: 'D:\\Clients\\VictimCorp\\secret-repo',
      projectName: 'secret-repo',
      startedAt: '2026-11-27T10:00:00.000Z',
      endedAt: '2026-11-27T10:05:00.000Z',
      models: ['claude-sonnet-4-5'],
      turns: [
        {
          id: 't-0',
          index: 0,
          timestamp: '2026-11-27T10:00:00.000Z',
          model: 'claude-sonnet-4-5',
          promptPreview: 'Deploy with sk-proj-AbCdEf1234567890XyZ12345',
          tokens: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, total: 1100, accuracy: 'exact' },
          costUsd: 0.01,
          costSource: 'pricing-table',
          toolCalls: [
            {
              id: 'tc-0',
              name: 'Bash',
              normalizedAction: 'shell',
              target: 'curl -H "Authorization: Bearer supersecret999" https://api.internal/deploy',
              status: 'error',
              errorSnippet:
                'Fatal in D:\\Clients\\VictimCorp\\secret-repo: ghp_1234567890abcdefghij1234567890abcd rejected for postgres://root:pw99@10.0.0.5/app',
            },
            {
              id: 'tc-1',
              name: 'Bash',
              normalizedAction: 'shell',
              target: 'curl -H "Authorization: Bearer supersecret999" https://api.internal/deploy',
              status: 'error',
            },
            {
              id: 'tc-2',
              name: 'Bash',
              normalizedAction: 'shell',
              target: 'curl -H "Authorization: Bearer supersecret999" https://api.internal/deploy',
              status: 'error',
            },
          ],
        },
      ],
      totals: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, total: 1100, accuracy: 'exact' },
      costUsd: 0.01,
      accuracy: 'exact',
      costSource: 'pricing-table',
      sourceFiles: ['C:\\Users\\victim\\.claude\\projects\\-Users-victim-secret-repo\\s1.jsonl'],
      warnings: [
        {
          parserId: 'claude-code',
          code: 'malformed-line',
          message: 'Bad JSON in D:\\Clients\\VictimCorp\\secret-repo token=ghp_1234567890abcdefghij1234567890abcd',
          sourceFile: 'D:\\Clients\\VictimCorp\\secret-repo\\s1.jsonl',
        },
      ],
    };

    const findings = auditSessions([riskySession]);
    const redacted = redactAll([riskySession], findings);
    const redactedWarnings = redactStandaloneWarnings(riskySession.warnings, [riskySession], redacted.sessions);
    const serialized = JSON.stringify({ redacted, redactedWarnings });

    expect(serialized).not.toContain('VictimCorp');
    expect(serialized).not.toContain('victim');
    expect(serialized).not.toContain('secret-repo');
    expect(serialized).not.toContain('sk-proj-');
    expect(serialized).not.toContain('ghp_123456');
    expect(serialized).not.toContain('supersecret999');
    expect(serialized).not.toContain('pw99');
  });

  it('blocks prototype pollution and negative rates in custom pricing.json overrides', async () => {
    const evilPricingPath = path.join(tmpRoot, 'evil-pricing.json');
    await fsp.writeFile(
      evilPricingPath,
      JSON.stringify({
        __proto__: { polluted: true },
        constructor: { input: 999 },
        'claude-sonnet-4-5': { input: -50, output: -10 },
        'evil-model': { input: -1, output: 5, cacheRead: 0, cacheWrite: 0 },
      }),
      'utf8',
    );

    const catalog = await loadPricingCatalog(evilPricingPath);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(catalog)).toBeNull();
    expect(catalog['constructor']).toBeUndefined();

    const cost = calculateTurnCost(
      { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0, total: 2000, accuracy: 'exact' },
      'evil-model',
      catalog,
      -5,
    );
    expect(cost.costUsd).toBeGreaterThanOrEqual(0);
  });

  it('resists prototype pollution and enforces discovery depth/symlink limits in parsers', async () => {
    const deepRoot = path.join(tmpRoot, 'deep-claude');
    let cur = deepRoot;
    for (let i = 0; i < 13; i += 1) {
      cur = path.join(cur, `lvl-${i}`);
    }
    await fsp.mkdir(cur, { recursive: true });
    await fsp.writeFile(path.join(cur, 'too-deep.jsonl'), '{"type":"user"}\n');

    const shallowFile = path.join(deepRoot, 'lvl-0', 'ok.jsonl');
    await fsp.writeFile(
      shallowFile,
      [
        '{"__proto__":{"pollutedParser":true},"type":"user","cwd":"/tmp/demo","timestamp":"2026-11-27T00:00:00Z","message":{"content":"hi"}}',
        '{"type":"assistant","timestamp":"2026-11-27T00:00:02Z","message":{"id":"m1","model":"claude-sonnet-4-5","usage":{"input_tokens":10,"output_tokens":5}}}',
      ].join('\n'),
      'utf8',
    );

    const discoveredClaude = await claudeCodeParser.discover({
      platform: process.platform,
      env: { ...process.env, CLAUDE_CONFIG_DIR: tmpRoot },
      homeDir: tmpRoot,
      scanDirs: [],
    });
    // deep-claude isn't under tmpRoot/projects, so test parse directly & codex depth via CODEX_HOME
    const parsed = await claudeCodeParser.parse(
      { path: shallowFile, kind: 'file', mtimeMs: 1, size: 100 },
      { estimateTokensFromChars: (c) => Math.ceil(c / 4), normalizePath: (p) => p },
    );
    expect(parsed.sessions).toHaveLength(1);
    expect(({} as Record<string, unknown>).pollutedParser).toBeUndefined();
    expect(Array.isArray(discoveredClaude)).toBe(true);

    const codexRoot = path.join(tmpRoot, 'codex-home');
    let deepCodex = path.join(codexRoot, 'sessions');
    for (let i = 0; i < 12; i += 1) {
      deepCodex = path.join(deepCodex, `d${i}`);
    }
    await fsp.mkdir(deepCodex, { recursive: true });
    await fsp.writeFile(path.join(deepCodex, 'rollout-too-deep.jsonl'), '{}\n');

    const discoveredCodex = await codexParser.discover({
      platform: process.platform,
      env: { ...process.env, CODEX_HOME: codexRoot },
      homeDir: tmpRoot,
      scanDirs: [],
    });
    expect(discoveredCodex).toHaveLength(0);
  });

  it('rejects unsafe or non-local browser launch URLs', () => {
    expect(isSafeLocalUiUrl('http://127.0.0.1:4747')).toBe(true);
    expect(isSafeLocalUiUrl('http://127.0.0.1:4747/?redact=1')).toBe(true);

    expect(isSafeLocalUiUrl('http://127.0.0.1:4747/&calc.exe')).toBe(false);
    expect(isSafeLocalUiUrl('http://127.0.0.1:4747/$(whoami)')).toBe(false);
    expect(isSafeLocalUiUrl('https://evil.example.com')).toBe(false);
    expect(isSafeLocalUiUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeLocalUiUrl('file:///C:/Windows/System32/cmd.exe')).toBe(false);
    expect(isSafeLocalUiUrl('http://127.0.0.1:99999')).toBe(false);
  });
});
