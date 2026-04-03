#!/usr/bin/env node
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { URL } = require('node:url');
const { SessionManager } = require('./lib/session.cjs');

const manager = new SessionManager();
const publicDir = path.join(__dirname, 'public');
const port = Number(process.env.PORT || 3080);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function json(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) {
    return {};
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON body: ${error.message}`);
  }
}

function notFound(res, message = 'Not found') {
  json(res, 404, { error: message });
}

function badRequest(res, message) {
  json(res, 400, { error: message });
}

function internalError(res, error) {
  json(res, 500, {
    error: error.message || String(error),
    stack: error.stack || '',
  });
}

async function serveStatic(req, res, pathname) {
  const safePath = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.join(publicDir, path.normalize(safePath));
  if (!filePath.startsWith(publicDir)) {
    return notFound(res);
  }
  try {
    const data = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  } catch (error) {
    if (error.code === 'ENOENT') {
      notFound(res);
      return;
    }
    throw error;
  }
}

async function routeApi(req, res, pathname) {
  if (pathname === '/api/health' && req.method === 'GET') {
    return json(res, 200, { ok: true });
  }

  if (pathname === '/api/sessions' && req.method === 'POST') {
    const session = manager.createSession();
    return json(res, 201, session.snapshot());
  }

  let match = pathname.match(/^\/api\/sessions\/([^/]+)$/);
  if (match) {
    const session = manager.getSession(match[1]);
    if (!session) {
      return notFound(res, 'Unknown session');
    }
    if (req.method === 'GET') {
      return json(res, 200, session.snapshot());
    }
  }

  match = pathname.match(/^\/api\/sessions\/([^/]+)\/reset$/);
  if (match && req.method === 'POST') {
    const session = manager.resetSession(match[1]);
    if (!session) {
      return notFound(res, 'Unknown session');
    }
    return json(res, 200, session.snapshot());
  }

  match = pathname.match(/^\/api\/sessions\/([^/]+)\/eval$/);
  if (match && req.method === 'POST') {
    const session = manager.getSession(match[1]);
    if (!session) {
      return notFound(res, 'Unknown session');
    }
    const body = await readBody(req);
    if (typeof body.source !== 'string') {
      return badRequest(res, 'Expected JSON body with a string field named source.');
    }
    const report = await session.evaluate(body.source);
    return json(res, 200, report);
  }

  match = pathname.match(/^\/api\/sessions\/([^/]+)\/cells\/([^/]+)$/);
  if (match && req.method === 'GET') {
    const session = manager.getSession(match[1]);
    if (!session) {
      return notFound(res, 'Unknown session');
    }
    const report = session.cellReport(Number(match[2]));
    if (!report) {
      return notFound(res, 'Unknown cell');
    }
    return json(res, 200, report);
  }

  match = pathname.match(/^\/api\/sessions\/([^/]+)\/bindings\/([^/]+)$/);
  if (match && req.method === 'GET') {
    const session = manager.getSession(match[1]);
    if (!session) {
      return notFound(res, 'Unknown session');
    }
    const binding = session.bindingDetails(decodeURIComponent(match[2]));
    if (!binding) {
      return notFound(res, 'Unknown binding');
    }
    return json(res, 200, binding);
  }

  notFound(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      await routeApi(req, res, url.pathname);
      return;
    }
    await serveStatic(req, res, url.pathname);
  } catch (error) {
    internalError(res, error);
  }
});

server.listen(port, () => {
  console.log(`js-repl-prototype listening on http://127.0.0.1:${port}`);
});
