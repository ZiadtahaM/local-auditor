import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { estimateTokensFromChars, normalizePath } from '../../src/core/paths.js';
import {
  cursorParser,
  parseCursorDatabase,
  type CursorSqliteDeps,
} from '../../src/parsers/cursor.js';
import {
  getBuiltInParsers,
  getParserById,
  scanLocalSessions,
} from '../../src/parsers/registry.js';
import type { DiscoveredSource, ParseContext } from '../../src/parsers/types.js';

const parseCtx: ParseContext = {
  estimateTokensFromChars,
  normalizePath,
};

async function sourceFor(filePath: string): Promise<DiscoveredSource> {
  const stat = await fs.stat(filePath);
  return {
    path: filePath,
    kind: 'sqlite',
    mtimeMs: stat.mtimeMs,
    size: stat.size,
  };
}

function seedCursorDb(
  dbPath: string,
  entries: Array<{ key: string; value: unknown }>,
): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS cursorDiskKV (
        key TEXT PRIMARY KEY,
        value BLOB
      );
    `);
    const stmt = db.prepare('INSERT OR REPLACE INTO cursorDiskKV (key, value) VALUES (?, ?)');
    for (const entry of entries) {
      const serialized =
        typeof entry.value === 'string' ? entry.value : JSON.stringify(entry.value);
      stmt.run(entry.key, serialized);
    }
  } finally {
    db.close();
  }
}

describe('cursorParser & registry', () => {
  it('registers cursor in built-in parser registry', () => {
    const parsers = getBuiltInParsers();
    expect(parsers.map((p) => p.id)).toContain('cursor');
    expect(getParserById('cursor')).toBe(cursorParser);
  });

  it('resolves cross-platform defaultLocations for win32, darwin, and linux', () => {
    expect(
      cursorParser.defaultLocations(
        'win32',
        { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' },
        'C:\\Users\\alice',
      ),
    ).toEqual([
      'C:\\Users\\alice\\AppData\\Roaming\\Cursor\\User\\globalStorage\\state.vscdb',
    ]);

    expect(cursorParser.defaultLocations('win32', {}, 'C:\\Users\\alice')).toEqual([
      'C:\\Users\\alice\\AppData\\Roaming\\Cursor\\User\\globalStorage\\state.vscdb',
    ]);

    expect(cursorParser.defaultLocations('darwin', {}, '/Users/alice')).toEqual([
      '/Users/alice/Library/Application Support/Cursor/User/globalStorage/state.vscdb',
    ]);

    expect(
      cursorParser.defaultLocations(
        'linux',
        { XDG_CONFIG_HOME: '/home/alice/.xdg-config' },
        '/home/alice',
      ),
    ).toEqual(['/home/alice/.xdg-config/Cursor/User/globalStorage/state.vscdb']);

    expect(cursorParser.defaultLocations('linux', {}, '/home/alice')).toEqual([
      '/home/alice/.config/Cursor/User/globalStorage/state.vscdb',
    ]);
  });

  it('parses Composer A (estimated zeroed tokens + tool mapping) and Composer B (exact tokens)', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'la-cursor-test-'));
    try {
      const dbPath = path.join(tmpRoot, 'state.vscdb');
      const composerA = 'comp-a-001';
      const composerB = 'comp-b-002';

      seedCursorDb(dbPath, [
        {
          key: `composerData:${composerA}`,
          value: {
            composerId: composerA,
            createdAt: '2026-11-26T10:00:00.000Z',
            modelConfig: { modelName: 'default' },
            trackedGitRepos: ['C:\\Users\\dev\\workspace\\api-gateway'],
            fullConversationHeadersOnly: [
              { bubbleId: 'b-a-1', type: 1 },
              { bubbleId: 'b-a-2', type: 2 },
              { bubbleId: 'b-a-3', type: 2 },
            ],
            text: 'Fallback composer prompt',
          },
        },
        {
          key: `bubbleId:${composerA}:b-a-1`,
          value: {
            bubbleId: 'b-a-1',
            type: 1,
            createdAt: '2026-11-26T10:00:01.000Z',
            text: 'Read auth middleware, update validation, and run tests.',
            relevantFiles: ['C:\\Users\\dev\\workspace\\api-gateway\\src\\auth.ts'],
          },
        },
        {
          key: `bubbleId:${composerA}:b-a-2`,
          value: {
            bubbleId: 'b-a-2',
            type: 2,
            createdAt: '2026-11-26T10:00:03.000Z',
            modelInfo: { modelName: 'composer-2.5' },
            tokenCount: { inputTokens: 0, outputTokens: 0 },
            text: 'Let me inspect auth.ts first.',
            relevantFiles: ['C:\\Users\\dev\\workspace\\api-gateway\\src\\auth.ts'],
            toolFormerData: {
              toolCallId: 'tc-read-1',
              name: 'read_file_v2',
              status: 'completed',
              rawArgs: JSON.stringify({
                target_file: 'C:\\Users\\dev\\workspace\\api-gateway\\src\\auth.ts',
              }),
              result: JSON.stringify({ contents: 'export function verifyToken() { return true; }' }),
            },
          },
        },
        {
          key: `bubbleId:${composerA}:b-a-3`,
          value: {
            bubbleId: 'b-a-3',
            type: 2,
            createdAt: '2026-11-26T10:00:08.000Z',
            modelInfo: { modelName: 'composer-2.5' },
            tokenCount: { inputTokens: 0, outputTokens: 0 },
            text: 'Updated auth.ts and ran tests, but vitest failed.',
            codeBlocks: [{ content: 'export function verifyToken(tok: string) { return tok.length > 0; }' }],
            toolFormerData: [
              {
                toolCallId: 'tc-edit-1',
                name: 'edit_file_v2',
                status: 'completed',
                rawArgs: JSON.stringify({
                  target_file: 'C:\\Users\\dev\\workspace\\api-gateway\\src\\auth.ts',
                }),
                result: JSON.stringify({ ok: true }),
              },
              {
                toolCallId: 'tc-shell-1',
                name: 'run_terminal_command_v2',
                status: 'error',
                rawArgs: JSON.stringify({ command: 'npm test' }),
                result: JSON.stringify({
                  exitCode: 1,
                  error: 'FAIL tests/auth.test.ts: expected false to be true',
                }),
              },
            ],
          },
        },
        {
          key: `composerData:${composerB}`,
          value: {
            composerId: composerB,
            createdAt: 1795687800000,
            modelConfig: { modelName: 'claude-3-5-sonnet' },
            fullConversationHeadersOnly: [
              { bubbleId: 'b-b-1', type: 1 },
              { bubbleId: 'b-b-2', type: 2 },
            ],
          },
        },
        {
          key: `bubbleId:${composerB}:b-b-1`,
          value: {
            bubbleId: 'b-b-1',
            type: 1,
            createdAt: 1795687801000,
            text: 'Summarize the checkout pricing helper.',
            relevantFiles: [
              '/Users/dev/checkout-web/src/pricing.ts',
              '/Users/dev/checkout-web/tests/pricing.test.ts',
            ],
          },
        },
        {
          key: `bubbleId:${composerB}:b-b-2`,
          value: {
            bubbleId: 'b-b-2',
            type: 2,
            createdAt: 1795687805000,
            modelInfo: { modelName: 'claude-3-5-sonnet' },
            tokenCount: { inputTokens: 1200, outputTokens: 350 },
            text: 'calculateTotal applies discount then tax.',
            toolFormerData: {
              toolCallId: 'tc-search-1',
              name: 'ripgrep_raw_search',
              status: 'completed',
              rawArgs: JSON.stringify({ query: 'calculateTotal' }),
              result: JSON.stringify({ matches: 2 }),
            },
          },
        },
      ]);

      const result = await cursorParser.parse(await sourceFor(dbPath), parseCtx);
      expect(result.sessions).toHaveLength(2);

      const sessionA = result.sessions.find((s) => s.externalId === composerA)!;
      const sessionB = result.sessions.find((s) => s.externalId === composerB)!;
      expect(sessionA).toBeDefined();
      expect(sessionB).toBeDefined();

      // Deterministic ID
      const repeat = await cursorParser.parse(await sourceFor(dbPath), parseCtx);
      expect(repeat.sessions.find((s) => s.externalId === composerA)!.id).toBe(sessionA.id);
      expect(sessionA.id).toMatch(/^[a-f0-9]{16,}$/);

      // Composer A assertions
      expect(sessionA.agent).toBe('cursor');
      expect(sessionA.projectPath).toBe('c:/Users/dev/workspace/api-gateway');
      expect(sessionA.projectName).toBe('api-gateway');
      expect(sessionA.models).toEqual(['composer-2.5']);
      expect(sessionA.accuracy).toBe('estimated');
      expect(sessionA.totals.accuracy).toBe('estimated');
      expect(sessionA.totals.total).toBeGreaterThan(0);
      expect(sessionA.turns).toHaveLength(2);

      expect(sessionA.turns[0]!.tokens.accuracy).toBe('estimated');
      expect(sessionA.turns[0]!.promptPreview).toBe(
        'Read auth middleware, update validation, and run tests.',
      );
      expect(sessionA.turns[1]!.promptGroupId).toBe(sessionA.turns[0]!.promptGroupId);
      expect(sessionA.turns[1]!.promptPreview).toBeUndefined();

      expect(sessionA.turns[0]!.toolCalls).toHaveLength(1);
      expect(sessionA.turns[0]!.toolCalls[0]).toMatchObject({
        id: 'tc-read-1',
        name: 'read_file_v2',
        normalizedAction: 'read',
        target: 'c:/Users/dev/workspace/api-gateway/src/auth.ts',
        status: 'ok',
      });

      expect(sessionA.turns[1]!.toolCalls).toHaveLength(2);
      expect(sessionA.turns[1]!.toolCalls[0]).toMatchObject({
        id: 'tc-edit-1',
        name: 'edit_file_v2',
        normalizedAction: 'edit',
        target: 'c:/Users/dev/workspace/api-gateway/src/auth.ts',
        status: 'ok',
      });
      expect(sessionA.turns[1]!.toolCalls[1]).toMatchObject({
        id: 'tc-shell-1',
        name: 'run_terminal_command_v2',
        normalizedAction: 'shell',
        target: 'npm test',
        status: 'error',
      });
      expect(sessionA.turns[1]!.toolCalls[1]!.errorSnippet).toContain('FAIL tests/auth.test.ts');

      expect(sessionA.warnings.some((w) => w.code === 'estimated-tokens')).toBe(true);
      expect(result.warnings.some((w) => w.code === 'estimated-tokens')).toBe(true);

      // Composer B assertions
      expect(sessionB.agent).toBe('cursor');
      expect(sessionB.projectPath).toBe('/Users/dev/checkout-web');
      expect(sessionB.projectName).toBe('checkout-web');
      expect(sessionB.models).toEqual(['claude-3-5-sonnet']);
      expect(sessionB.accuracy).toBe('exact');
      expect(sessionB.totals).toEqual({
        input: 1200,
        output: 350,
        cacheRead: 0,
        cacheWrite: 0,
        total: 1550,
        accuracy: 'exact',
      });
      expect(sessionB.turns[0]!.toolCalls[0]).toMatchObject({
        id: 'tc-search-1',
        name: 'ripgrep_raw_search',
        normalizedAction: 'search',
        target: 'calculateTotal',
        status: 'ok',
      });
      expect(sessionB.warnings.some((w) => w.code === 'estimated-tokens')).toBe(false);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('resolves workspaceStorage/*/workspace.json and falls back to cursor-workspace, and integrates with scanLocalSessions', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'la-cursor-ws-'));
    try {
      const homeDir = path.join(tmpRoot, 'home');
      const configHome = path.join(tmpRoot, 'config');
      const cacheHome = path.join(tmpRoot, 'cache');
      const cursorUser = path.join(configHome, 'Cursor', 'User');
      const globalStorage = path.join(cursorUser, 'globalStorage');
      const wsDir = path.join(cursorUser, 'workspaceStorage', 'hash123');
      await fs.mkdir(globalStorage, { recursive: true });
      await fs.mkdir(wsDir, { recursive: true });

      await fs.writeFile(
        path.join(wsDir, 'workspace.json'),
        JSON.stringify({ folder: 'file:///Users/dev/my-cursor-repo' }),
        'utf8',
      );

      const dbPath = path.join(globalStorage, 'state.vscdb');
      seedCursorDb(dbPath, [
        {
          key: 'composerData:comp-ws',
          value: {
            createdAt: '2026-11-26T12:00:00.000Z',
            modelConfig: { modelName: 'composer-2.5' },
          },
        },
        {
          key: 'bubbleId:comp-ws:b1',
          value: {
            type: 1,
            createdAt: '2026-11-26T12:00:01.000Z',
            text: 'Check README',
            relevantFiles: ['README.md'],
          },
        },
        {
          key: 'bubbleId:comp-ws:b2',
          value: {
            type: 2,
            createdAt: '2026-11-26T12:00:02.000Z',
            tokenCount: { inputTokens: 0, outputTokens: 0 },
            text: 'Checked README.',
          },
        },
        {
          key: 'composerData:comp-fallback',
          value: {
            createdAt: '2026-11-26T13:00:00.000Z',
            modelConfig: { modelName: 'claude-3-5-sonnet' },
          },
        },
        {
          key: 'bubbleId:comp-fallback:b2',
          value: {
            type: 2,
            createdAt: '2026-11-26T13:00:02.000Z',
            tokenCount: { inputTokens: 500, outputTokens: 100 },
            text: 'Done.',
          },
        },
      ]);

      const scan = await scanLocalSessions({
        agents: ['cursor'],
        platform: 'linux',
        homeDir,
        env: {
          XDG_CONFIG_HOME: configHome,
          XDG_CACHE_HOME: cacheHome,
        },
      });

      expect(scan.parserStatuses[0]).toMatchObject({
        id: 'cursor',
        discoveredCount: 1,
        sessionsCount: 2,
      });
      expect(scan.sessions).toHaveLength(2);

      const wsSession = scan.sessions.find((s) => s.externalId === 'comp-ws')!;
      expect(wsSession.projectPath).toBe('/Users/dev/my-cursor-repo');
      expect(wsSession.projectName).toBe('my-cursor-repo');
      expect(wsSession.costSource).toBe('estimated-model');
      expect(wsSession.accuracy).toBe('estimated');
      expect(wsSession.costUsd).toBeGreaterThan(0);

      // Clean workspace.json to verify 'cursor-workspace' fallback when no workspaceStorage matches
      await fs.rm(wsDir, { recursive: true, force: true });
      const parsedWithoutWs = await cursorParser.parse(await sourceFor(dbPath), parseCtx);
      const fallbackSession = parsedWithoutWs.sessions.find(
        (s) => s.externalId === 'comp-fallback',
      )!;
      expect(fallbackSession.projectPath).toBe('cursor-workspace');
      expect(fallbackSession.projectName).toBe('cursor-workspace');
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('falls back to a temporary copy (including -wal/-shm) on SQLITE_BUSY and cleans up temp dir', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'la-cursor-lock-'));
    try {
      const dbPath = path.join(tmpRoot, 'state.vscdb');
      seedCursorDb(dbPath, [
        {
          key: 'composerData:comp-locked',
          value: {
            createdAt: '2026-11-26T14:00:00.000Z',
            trackedGitRepos: ['/Users/dev/locked-repo'],
            modelConfig: { modelName: 'claude-3-5-sonnet' },
          },
        },
        {
          key: 'bubbleId:comp-locked:b1',
          value: {
            type: 1,
            createdAt: '2026-11-26T14:00:01.000Z',
            text: 'Fix lock handling',
          },
        },
        {
          key: 'bubbleId:comp-locked:b2',
          value: {
            type: 2,
            createdAt: '2026-11-26T14:00:02.000Z',
            tokenCount: { inputTokens: 800, outputTokens: 200 },
            text: 'Done.',
          },
        },
      ]);
      // Create sidecar -wal and -shm files to verify they are copied cleanly
      await fs.writeFile(`${dbPath}-wal`, Buffer.from(''), 'utf8');
      await fs.writeFile(`${dbPath}-shm`, Buffer.from(''), 'utf8');

      const openedPaths: string[] = [];
      let tempCopyHadWal = false;
      let tempCopyHadShm = false;

      const deps: CursorSqliteDeps = {
        loadSqlite: async () => ({
          DatabaseSync: class {
            private realDb: DatabaseSync;
            constructor(targetPath: string, options?: { readOnly?: boolean }) {
              openedPaths.push(targetPath);
              if (path.resolve(targetPath) === path.resolve(dbPath)) {
                const err = new Error('SQLITE_BUSY: database is locked') as Error & {
                  code?: string;
                };
                err.code = 'SQLITE_BUSY';
                throw err;
              }
              tempCopyHadWal = fsSync.existsSync(`${targetPath}-wal`);
              tempCopyHadShm = fsSync.existsSync(`${targetPath}-shm`);
              this.realDb = new DatabaseSync(targetPath, options);
            }
            prepare(sql: string) {
              return this.realDb.prepare(sql);
            }
            close() {
              this.realDb.close();
            }
          },
        }),
      };

      const result = await parseCursorDatabase(await sourceFor(dbPath), parseCtx, deps);
      expect(result.sessions).toHaveLength(1);
      expect(result.sessions[0]!.externalId).toBe('comp-locked');
      expect(result.sessions[0]!.totals.total).toBe(1000);
      expect(result.warnings.some((w) => w.code === 'db-locked-fallback')).toBe(true);
      expect(openedPaths).toHaveLength(2);
      expect(openedPaths[1]).not.toBe(dbPath);
      expect(tempCopyHadWal).toBe(true);
      expect(tempCopyHadShm).toBe(true);

      // Verify temp directory was deleted in finally
      const tempDirCreated = path.dirname(openedPaths[1]!);
      await expect(fs.access(tempDirCreated)).rejects.toThrow();
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('emits missing-sqlite warning without crashing when node:sqlite is unavailable', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'la-cursor-nosqlite-'));
    try {
      const dbPath = path.join(tmpRoot, 'state.vscdb');
      await fs.writeFile(dbPath, 'placeholder', 'utf8');

      const result = await parseCursorDatabase(await sourceFor(dbPath), parseCtx, {
        loadSqlite: async () => {
          throw new Error('No such built-in module: node:sqlite');
        },
      });

      expect(result.sessions).toEqual([]);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toMatchObject({
        parserId: 'cursor',
        code: 'missing-sqlite',
      });
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
