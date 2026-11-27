import fs from 'node:fs/promises';
import path from 'node:path';
import { getCacheDir, normalizePath } from './paths.js';
import type { AgentId, Session } from './types.js';

export interface CacheSource {
  path: string;
  mtimeMs: number;
  size: number;
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  sessions: Session[];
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

  private get filePath(): string {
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
          });
        }
      }
    } catch {
      // Silently ignore corrupt cache files.
      this.entries.clear();
    }
  }

  get(parserId: AgentId, source: CacheSource): Session[] | null {
    const key = this.makeKey(parserId, source.path);
    const entry = this.entries.get(key);
    if (!entry) {
      return null;
    }

    if (entry.mtimeMs !== source.mtimeMs || entry.size !== source.size) {
      return null;
    }

    return structuredClone(entry.sessions);
  }

  set(parserId: AgentId, source: CacheSource, sessions: Session[]): void {
    const key = this.makeKey(parserId, source.path);
    this.entries.set(key, {
      mtimeMs: source.mtimeMs,
      size: source.size,
      sessions: structuredClone(sessions),
    });
    this.dirty = true;
  }

  async save(): Promise<void> {
    if (!this.dirty) {
      return;
    }

    await fs.mkdir(this.cacheDir, { recursive: true });

    const payload: CacheFilePayload = {
      version: 1,
      entries: Object.fromEntries(this.entries.entries()),
    };

    const tempPath = `${this.filePath}.tmp.${process.pid}`;
    try {
      await fs.writeFile(tempPath, JSON.stringify(payload), 'utf8');
      await fs.rename(tempPath, this.filePath);
      this.dirty = false;
    } catch (err) {
      await fs.rm(tempPath, { force: true }).catch(() => undefined);
      throw err;
    }
  }
}
