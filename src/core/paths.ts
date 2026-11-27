import os from 'node:os';
import path from 'node:path';

/**
 * Normalizes Windows and POSIX paths to a canonical forward-slash representation:
 * - Converts backslashes to '/'
 * - Collapses consecutive slashes
 * - Lowercases Windows drive letters (e.g. C:\Repo -> c:/Repo)
 * - Strips trailing slashes except for root ('/' or 'c:/')
 */
export function normalizePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return '';
  }

  let normalized = trimmed.replace(/\\/g, '/').replace(/\/+/g, '/');

  if (/^[A-Za-z]:(?:\/|$)/.test(normalized)) {
    normalized = normalized[0]!.toLowerCase() + normalized.slice(1);
    if (normalized.length === 2) {
      normalized += '/';
    }
  }

  if (normalized.length > 1 && !/^[a-z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '');
  }

  return normalized;
}

/**
 * Deterministic character-based token estimate (~4 characters per token).
 */
export function estimateTokensFromChars(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) {
    return 0;
  }
  return Math.ceil(chars / 4);
}

/**
 * Resolves the OS-appropriate local-auditor cache directory.
 */
export function getCacheDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.win32.join(homeDir, 'AppData', 'Local');
    return path.win32.join(localAppData, 'local-auditor', 'cache');
  }

  if (platform === 'darwin') {
    return path.posix.join(homeDir, 'Library', 'Caches', 'local-auditor');
  }

  const xdgCache = env.XDG_CACHE_HOME || path.posix.join(homeDir, '.cache');
  return path.posix.join(xdgCache, 'local-auditor');
}

/**
 * Resolves the OS-appropriate local-auditor config directory.
 */
export function getConfigDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  if (platform === 'win32') {
    const appData = env.APPDATA || path.win32.join(homeDir, 'AppData', 'Roaming');
    return path.win32.join(appData, 'local-auditor');
  }

  const xdgConfig = env.XDG_CONFIG_HOME || path.posix.join(homeDir, '.config');
  return path.posix.join(xdgConfig, 'local-auditor');
}
