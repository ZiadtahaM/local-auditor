import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createAuditorServer } from '../../src/server/app.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const DIST_WEB_DIR = path.join(REPO_ROOT, 'dist', 'web');
const INDEX_HTML_PATH = path.join(DIST_WEB_DIR, 'index.html');

describe('Web dashboard build and offline static serving', () => {
  const runningServers: Array<{ stop(): Promise<void> }> = [];

  afterEach(async () => {
    while (runningServers.length > 0) {
      const srv = runningServers.pop();
      if (srv) {
        await srv.stop();
      }
    }
  });

  it('produces a strictly offline dist/web/index.html with zero external https:// script or link tags', async () => {
    const html = await fs.readFile(INDEX_HTML_PATH, 'utf8');
    expect(html.length).toBeGreaterThan(0);

    // Strictly offline: zero external https:// <script> or <link> tags
    expect(html).not.toMatch(/<script\b[^>]*\bsrc=["']https?:\/\//i);
    expect(html).not.toMatch(/<link\b[^>]*\bhref=["']https?:\/\//i);
    expect(html).not.toMatch(/https:\/\//i);

    // Must reference a built JS module asset
    const scriptMatch = html.match(/<script\b[^>]*\bsrc=["']([^"']+\.js)["']/i);
    expect(scriptMatch?.[1]).toBeTruthy();
  });

  it('serves dist/web/index.html on GET / and referenced JS/CSS assets via createAuditorServer', async () => {
    const html = await fs.readFile(INDEX_HTML_PATH, 'utf8');
    const scriptMatch = html.match(/<script\b[^>]*\bsrc=["']([^"']+\.js)["']/i);
    const cssMatch = html.match(/<link\b[^>]*\brel=["']stylesheet["'][^>]*\bhref=["']([^"']+\.css)["']/i);

    const jsAssetPath = scriptMatch?.[1];
    expect(jsAssetPath).toBeTruthy();

    const server = createAuditorServer({ port: 0, isDemo: true, staticDir: DIST_WEB_DIR });
    runningServers.push(server);
    const { url } = await server.start();

    const indexRes = await fetch(`${url}/`);
    expect(indexRes.status).toBe(200);
    expect(indexRes.headers.get('content-type')).toMatch(/text\/html/);
    const servedHtml = await indexRes.text();
    expect(servedHtml).toBe(html);

    const normalizedJs = jsAssetPath!.startsWith('/') ? jsAssetPath! : `/${jsAssetPath!}`;
    const jsRes = await fetch(`${url}${normalizedJs}`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('content-type')).toMatch(/application\/javascript/);
    const jsBody = await jsRes.text();
    expect(jsBody.length).toBeGreaterThan(0);

    if (cssMatch?.[1]) {
      const normalizedCss = cssMatch[1].startsWith('/') ? cssMatch[1] : `/${cssMatch[1]}`;
      const cssRes = await fetch(`${url}${normalizedCss}`);
      expect(cssRes.status).toBe(200);
      expect(cssRes.headers.get('content-type')).toMatch(/text\/css/);
      const cssBody = await cssRes.text();
      expect(cssBody.length).toBeGreaterThan(0);
      expect(cssBody).not.toMatch(/@import\s+url\(["']?https?:\/\//i);
      expect(cssBody).not.toMatch(/url\(["']?https?:\/\//i);
    }

    // SPA fallback for client routes
    const spaRes = await fetch(`${url}/sessions`);
    expect(spaRes.status).toBe(200);
    expect(spaRes.headers.get('content-type')).toMatch(/text\/html/);
  });
});
