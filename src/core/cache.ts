import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getCacheDir, normalizePath } from './paths.js';
import type { AgentId, ParseWarning, Session } from './types.js';

const FORBIDDEN_CACHE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface CacheSource {
  path: string;
  mtimeMs: number;
  size: number;
}

export interface CacheHit {
  sessions: Session[];
  warnings: ParseWarning[];
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  sessions: Session[];
  warnings?: ParseWarning[];
}

interface CacheFilePayload {
  version: 1;
  entries: Record<string, CacheEntry>;
}

const CACHE_FILENAME = 'cache-v1.json';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Persistent incremental parse cache stored in the OS cache directory.
 * Entries are keyed by `(parserId, source.path, parserVersion)` and validated
 * against `(source.mtimeMs, source.size)`.
 */
export class SessionCache {
  private readonly cacheDir: string;
  private readonly parserVersion: string;
  private entries: Map<string, CacheEntry> = new Map();
  private dirty = false;

  constructor(cacheDir: string = getCacheDir(), parserVersion: string = '1') {
    this.cacheDir = cacheDir;
    this.parserVersion = parserVersion;
  }

  get filePath(): string {
    return path.join(this.cacheDir, CACHE_FILENAME);
  }

  private makeKey(parserId: AgentId, sourcePath: string): string {
    return JSON.stringify([parserId, normalizePath(sourcePath), this.parserVersion]);
  }

  async load(): Promise<void> {
    this.entries.clear();
    this.dirty = false;

    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch {
      return;
    }

    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.entries)) {
        return;
      }

      for (const [key, entry] of Object.entries(parsed.entries)) {
        if (FORBIDDEN_CACHE_KEYS.has(key)) {
          continue;
        }
        if (
          isRecord(entry) &&
          typeof entry.mtimeMs === 'number' &&
          Number.isFinite(entry.mtimeMs) &&
          typeof entry.size === 'number' &&
          Number.isFinite(entry.size) &&
          Array.isArray(entry.sessions)
        ) {
          this.entries.set(key, {
            mtimeMs: entry.mtimeMs,
            size: entry.size,
            sessions: entry.sessions as Session[],
            ...(Array.isArray(entry.warnings)
              ? { warnings: entry.warnings as ParseWarning[] }
              : {}),
          });
        }
      }
    } catch {
      // Silently ignore corrupt cache files.
      this.entries.clear();
    }
  }

  getEntry(parserId: AgentId, source: CacheSource): CacheHit | null {
    const key = this.makeKey(parserId, source.path);
    const entry = this.entries.get(key);
    if (!entry) {
      return null;
    }

    if (entry.mtimeMs !== source.mtimeMs || entry.size !== source.size) {
      return null;
    }

    // Legacy 0-session entries written without `warnings` must be re-parsed so warnings are never lost.
    if (entry.warnings === undefined && entry.sessions.length === 0) {
      return null;
    }

    return {
      sessions: structuredClone(entry.sessions),
      warnings: structuredClone(entry.warnings ?? []),
    };
  }

  get(parserId: AgentId, source: CacheSource): Session[] | null {
    const hit = this.getEntry(parserId, source);
    return hit ? hit.sessions : null;
  }

  set(
    parserId: AgentId,
    source: CacheSource,
    sessions: Session[],
    warnings: ParseWarning[] = [],
  ): void {
    const key = this.makeKey(parserId, source.path);
    this.entries.set(key, {
      mtimeMs: source.mtimeMs,
      size: source.size,
      sessions: structuredClone(sessions),
      warnings: structuredClone(warnings),
    });
    this.dirty = true;
  }

  async save(): Promise<void> {
    if (!this.dirty) {
      return;
    }

    await fs.mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.cacheDir, 0o700).catch(() => undefined);

    const payload: CacheFilePayload = {
      version: 1,
      entries: Object.fromEntries(this.entries.entries()),
    };

    const tempPath = `${this.filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
    try {
      await fs.writeFile(tempPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
      await fs.chmod(tempPath, 0o600).catch(() => undefined);
      await fs.rename(tempPath, this.filePath);
      await fs.chmod(this.filePath, 0o600).catch(() => undefined);
      this.dirty = false;
    } catch (err) {
      await fs.rm(tempPath, { force: true }).catch(() => undefined);
      throw err;
    }
  }
}
