// An id-service replica the spec can steer: POST /__mode/{ok|503|hang|drop-idle}; GET /__hits counts mints it saw.
// drop-idle cuts a mint that arrives on a connection left idle for almost Node's 5s keep-alive, as a real
// replica does when the mint crosses its close.
// A mint whose body is not the one the spec sends is refused with 400, so a retry that lost its body shows.
// A mint's answer names the trace context the replica received.
const http = require('node:http');
const { hostname } = require('node:os');

const EXPECTED_BODY = JSON.stringify({ count: 1 });
const IDLE_LIMIT_MS = 4_500;

const lastUsedAt = new WeakMap();
let mode = 'ok';
let hits = 0;

http
  .createServer({ keepAliveTimeout: 30_000 }, (req, res) => {
    const idleMs = Date.now() - (lastUsedAt.get(req.socket) ?? Date.now());
    lastUsedAt.set(req.socket, Date.now());
    if (mode === 'drop-idle' && idleMs > IDLE_LIMIT_MS) {
      req.socket.destroy();
      return;
    }
    const control = /^\/__mode\/(ok|503|hang|drop-idle)$/.exec(req.url ?? '');
    if (control) {
      mode = control[1];
      // Declared text/plain so the echo cannot be sniffed as markup.
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(mode);
      return;
    }
    if (req.url === '/__hits') {
      res.end(String(hits));
      return;
    }
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      hits += 1;
      if (mode === 'hang') return;
      const status = body !== EXPECTED_BODY ? 400 : mode === '503' ? 503 : 200;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          replica: hostname(),
          code: status === 503 ? 'LEASE_NOT_HELD' : undefined,
          traceparent: req.headers.traceparent,
          tracestate: req.headers.tracestate,
        }),
      );
    });
  })
  .listen(3000);
