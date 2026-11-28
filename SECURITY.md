# Security & Privacy Model

`local-auditor` inspects local AI coding transcripts, file paths, and prompts directly on a developer's machine. Security and privacy are treated as core invariants.

## Guarantees

1. **100% Offline Execution**
   - Zero outbound network requests, zero telemetry, zero update checks, and zero external CDN scripts or fonts in the embedded dashboard (`dist/web/`).
   - Zero runtime npm dependencies (`package.json` `"dependencies"` is empty) and zero native C++ build steps (`node:sqlite` built-in is used for Cursor).

2. **Local Web Server Hardening (`127.0.0.1` only)**
   - The HTTP server binds strictly to `127.0.0.1` (never `0.0.0.0`).
   - Every request validates the `Host` header (`127.0.0.1` / `localhost` with valid port `1–65535`) to block DNS-rebinding attacks.
   - `/api/*` endpoints reject `Sec-Fetch-Site: cross-site`, non-local `Origin` headers (including `Origin: null`), and non-local `Referer` headers on `POST` requests to block cross-site CSRF from untrusted browser tabs.
   - All responses include strict `Content-Security-Policy` (`default-src 'self'`, `script-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `Cross-Origin-Resource-Policy: same-origin`.
   - Static file serving inspects raw URLs (blocking `..`, `%2e%2e`, backslashes, control/null bytes) and verifies `realpath` containment to prevent directory-traversal and symlink escapes.

3. **Privacy Mode (`--redact` / `?redact=1` / Dashboard Toggle)**
   - Replaces project paths with deterministic aliases (`[project-1]`), project names with `project-<hash>`, prompt previews with `[redacted]`, file targets with `<repo>/.../<basename>`, shell commands with `cmd-<hash>`, and path-bearing IDs with `id-<hash>`.
   - Scrubs home directories, non-home drive paths, `.claude/projects/<encoded>/` segments, and common leaked secrets (API keys, GitHub tokens, AWS keys, JWTs, `Bearer` credentials, DB URL passwords, PEM private keys, `KEY=value` assignments) across error snippets, findings, and parser warnings.

4. **Read-Only Log Access & Local Cache Hygiene**
   - Agent log files are never modified; locked Cursor SQLite databases are copied read-only to a private temp directory (`0700`/`0600`) and deleted on completion or process exit.
   - The incremental cache (`cache-v1.json`) is stored only in the OS cache directory with restrictive permissions (`0700` dir, `0600` file) and can be bypassed entirely with `--no-cache`.

## Reporting a Vulnerability

If you discover a privacy leak (for example under `--redact`) or a local server/parser vulnerability, please open a private security advisory on GitHub rather than posting unredacted exploits or personal logs publicly.
