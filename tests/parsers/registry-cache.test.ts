import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SessionCache } from '../../src/core/cache.js';
import { scanLocalSessions } from '../../src/parsers/registry.js';

describe('scanLocalSessions & SessionCache warning preservation and error resilience', () => {
  it('preserves warnings for 0-session files across cached scans', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'la-cache-warn-'));
    try {
      const repoDir = path.join(tmpRoot, 'bad-analytics-repo');
      const cacheHome = path.join(tmpRoot, 'cache');
      const configHome = path.join(tmpRoot, 'config');
      await fs.mkdir(repoDir, { recursive: true });
      await fs.mkdir(cacheHome, { recursive: true });
      await fs.mkdir(configHome, { recursive: true });

      // File has only malformed lines -> 0 sessions, 2 malformed-line warnings
      const analyticsPath = path.join(repoDir, '.aider.analytics.jsonl');
      await fs.writeFile(analyticsPath, '{not valid json\n[]\n', 'utf8');

      const env: NodeJS.ProcessEnv = {
        XDG_CACHE_HOME: cacheHome,
        XDG_CONFIG_HOME: configHome,
      };

      const firstScan = await scanLocalSessions({
        agents: ['aider'],
        scanDirs: [tmpRoot],
        homeDir: tmpRoot,
        platform: 'linux',
        env,
      });

      expect(firstScan.sessions).toEqual([]);
      expect(firstScan.warnings).toHaveLength(2);
      expect(firstScan.warnings.every((w) => w.code === 'malformed-line')).toBe(true);

      // Corrupt the original file on disk WITHOUT changing size/mtime? No, keep identical file:
      // Second scan hits SessionCache and MUST still return the 2 malformed-line warnings!
      const secondScan = await scanLocalSessions({
        agents: ['aider'],
        scanDirs: [tmpRoot],
        homeDir: tmpRoot,
        platform: 'linux',
        env,
      });

      expect(secondScan.sessions).toEqual([]);
      expect(secondScan.warnings).toEqual(firstScan.warnings);
      expect(secondScan.parserStatuses[0]?.warnings).toEqual(firstScan.parserStatuses[0]?.warnings);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('misses legacy 0-session cache entries written without warnings field', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'la-cache-legacy-'));
    try {
      const source = { path: '/tmp/empty.jsonl', mtimeMs: 1234, size: 10 };
      await fs.writeFile(
        path.join(tmpDir, 'cache-v1.json'),
        JSON.stringify({
          version: 1,
          entries: {
            [JSON.stringify(['aider', '/tmp/empty.jsonl', '1'])]: {
              mtimeMs: 1234,
              size: 10,
              sessions: [],
            },
          },
        }),
        'utf8',
      );

      const cache = new SessionCache(tmpDir, '1');
      await cache.load();
      expect(cache.getEntry('aider', source)).toBeNull();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('emits a non-fatal io-error ParseWarning and returns parsed sessions when cache dir is unwritable', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'la-cache-unwritable-'));
    try {
      const repoDir = path.join(tmpRoot, 'my-aider-repo');
      const configHome = path.join(tmpRoot, 'config');
      await fs.mkdir(repoDir, { recursive: true });
      await fs.mkdir(configHome, { recursive: true });

      await fs.writeFile(
        path.join(repoDir, '.aider.chat.history.md'),
        [
          '# aider chat started at 2026-11-26 10:00:00',
          '',
          '#### Check unwritable cache fallback',
          '',
          'Updated src/index.ts.',
          '',
          '> Tokens: 2k sent, 200 received. Cost: $0.01 message, $0.01 session.',
          '',
        ].join('\n'),
        'utf8',
      );

      // Place a regular file where cache parent directory expects to mkdir -> fails reliably on Windows & POSIX
      const blockingFile = path.join(tmpRoot, 'not-a-directory');
      await fs.writeFile(blockingFile, 'blocker', 'utf8');

      const scan = await scanLocalSessions({
        agents: ['aider'],
        scanDirs: [tmpRoot],
        homeDir: tmpRoot,
        platform: 'linux',
        env: {
          XDG_CACHE_HOME: blockingFile,
          XDG_CONFIG_HOME: configHome,
        },
      });

      expect(scan.sessions).toHaveLength(1);
      expect(scan.sessions[0]!.projectName).toBe('my-aider-repo');
      expect(
        scan.warnings.some((w) => w.code === 'io-error' && /cache/i.test(w.message)),
      ).toBe(true);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
