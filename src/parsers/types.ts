import type { AgentId, ParseWarning, Session } from '../core/types.js';

export interface DiscoverOptions {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  scanDirs: string[];
}

export interface DiscoveredSource {
  path: string;
  kind: 'file' | 'sqlite';
  mtimeMs: number;
  size: number;
}

export interface ParseContext {
  estimateTokensFromChars: (chars: number) => number;
  normalizePath: (rawPath: string) => string;
}

export interface ParseResult {
  sessions: Session[];
  warnings: ParseWarning[];
}

export interface AgentParser {
  readonly id: AgentId;
  readonly displayName: string;
  readonly description: string;
  defaultLocations(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, homeDir: string): string[];
  discover(opts: DiscoverOptions): Promise<DiscoveredSource[]>;
  parse(source: DiscoveredSource, ctx: ParseContext): Promise<ParseResult>;
}
