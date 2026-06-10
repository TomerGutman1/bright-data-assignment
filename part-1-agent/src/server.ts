import { createServer, type ServerResponse } from 'http';
import { readFileSync } from 'fs';
import { join, dirname, extname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { exec } from 'child_process';
import { bus } from './events.js';
import type { RunEvent } from './events.js';
import { PORT } from './config.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(__dirname, '..', 'public');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
};

// Buffer all events so a late-connecting browser still gets the full run history.
// Cleared on run:start so repeated runs in the same process don't accumulate.
const eventBuffer: RunEvent[] = [];
const sseClients = new Set<ServerResponse>();

bus.onRun(event => {
  if (event.type === 'run:start') eventBuffer.length = 0;
  eventBuffer.push(event);
  const data = `data: ${JSON.stringify(event)}\n\n`;
  for (const client of sseClients) {
    try { client.write(data); } catch { sseClients.delete(client); }
  }
});

let sigintRegistered = false;

// Start-signal: resolved when the dashboard's ▶ Start button POSTs /start.
let startResolve: (() => void) | null = null;
let alreadyStarted = false;
export function waitForStartSignal(): Promise<void> {
  return new Promise(resolve => {
    if (alreadyStarted) return resolve();
    startResolve = resolve;
  });
}

export function startServer(): void {
  const server = createServer((req, res) => {
    const url = req.url ?? '/';

    if (url === '/start' && req.method === 'POST') {
      alreadyStarted = true;
      if (startResolve) { startResolve(); startResolve = null; }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }

    if (url === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      });
      // Replay buffered history to late-connecting clients
      for (const event of eventBuffer) {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    const filePath = url === '/' ? '/index.html' : url;
    const ext = extname(filePath);
    const resolved = resolve(join(PUBLIC, filePath));
    // Prevent path traversal — reject any path that escapes the public directory
    if (!resolved.startsWith(resolve(PUBLIC) + '/') && resolved !== resolve(PUBLIC)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }
    try {
      const content = readFileSync(resolved);
      res.writeHead(200, { 'Content-Type': MIME[ext] ?? 'text/plain' });
      res.end(content);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    }
  });

  // Graceful EADDRINUSE: print a clear message instead of crashing with a stack trace
  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\n[error] Port ${PORT} is already in use.`);
      console.error(`  Kill the old process: lsof -ti :${PORT} | xargs kill\n`);
      process.exit(1);
    }
    throw err;
  });

  server.listen(PORT, () => {
    console.log(`\n  Dashboard → http://localhost:${PORT}\n`);
    if (process.platform === 'darwin') exec(`open http://localhost:${PORT}`);
  });

  // Keep server alive after the run finishes until Ctrl+C.
  // Guard prevents double-registration if startServer() is called more than once.
  if (!sigintRegistered) {
    sigintRegistered = true;
    process.on('SIGINT', () => {
      server.close();
      process.exit(0);
    });
  }
}
