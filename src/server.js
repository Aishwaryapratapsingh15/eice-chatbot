import http from 'node:http';
import { config } from './config.js';
import { pool } from './db.js';
import { handleChatTurn } from './chat.js';

const MAX_BODY_BYTES = 16 * 1024; // 16 KB
const RATE_LIMIT_WINDOW_MS = 60_000; // 1 minute
const RATE_LIMIT_MAX_REQUESTS = 20;
const ipBuckets = new Map();

function isRateLimited(ip) {
  const now = Date.now();
  const entry = ipBuckets.get(ip);

  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    ipBuckets.set(ip, { windowStart: now, count: 1 });
    return false;
  }

  entry.count += 1;
  return entry.count > RATE_LIMIT_MAX_REQUESTS;
}

// Periodically clear expired IP entries so memory stays flat.
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of ipBuckets.entries()) {
    if (now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
      ipBuckets.delete(ip);
    }
  }
}, RATE_LIMIT_WINDOW_MS).unref();

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (config.allowedOrigin === '*') {
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else if (origin && origin === config.allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function sendJson(req, res, statusCode, payload) {
  setCorsHeaders(req, res);
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let totalBytes = 0;
    const chunks = [];

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });

    req.on('error', reject);
  });
}

async function handleHealth(req, res) {
  const result = {
    status: 'ok',
    postgres: 'connected',
    ollama: 'connected',
  };
  let statusCode = 200;

  try {
    await pool.query('SELECT 1');
  } catch (err) {
    result.status = 'degraded';
    result.postgres = err.message;
    statusCode = 503;
  }

  try {
    const tagsEndpoint = new URL('/api/tags', config.ollamaUrl);
    const resp = await fetch(tagsEndpoint, {
      signal: AbortSignal.timeout(2000),
    });
    if (!resp.ok) {
      throw new Error('HTTP ' + resp.status);
    }
  } catch (err) {
    result.status = 'degraded';
    result.ollama = err.message;
    statusCode = 503;
  }

  sendJson(req, res, statusCode, result);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));

  if (req.method === 'OPTIONS') {
    setCorsHeaders(req, res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/health') {
    await handleHealth(req, res);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/chat') {
    const clientIp =
      (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
      req.socket.remoteAddress ||
      'unknown';

    if (isRateLimited(clientIp)) {
      sendJson(req, res, 429, { error: 'Too many requests. Please wait a minute and try again.' });
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      if (err.message === 'PAYLOAD_TOO_LARGE') {
        sendJson(req, res, 413, { error: 'Request payload exceeds 16 KB limit.' });
        return;
      }
      sendJson(req, res, 400, { error: 'Invalid JSON request body.' });
      return;
    }

    if (typeof body.message !== 'string' || body.message.trim().length === 0) {
      sendJson(req, res, 400, { error: 'Field "message" must be a non-empty string.' });
      return;
    }

    if (body.message.length > 2000) {
      sendJson(req, res, 400, { error: 'Message exceeds 2000 character limit.' });
      return;
    }

    try {
      const result = await handleChatTurn(body.message, body.history);
      sendJson(req, res, 200, result);
    } catch (err) {
      console.error('Chat error:', err.message);
      sendJson(req, res, 502, { error: 'Assistant temporarily unavailable. Please try again.' });
    }
    return;
  }

  sendJson(req, res, 404, { error: 'Not found' });
});

server.listen(config.port, () => {
  console.log('Server listening on http://localhost:' + config.port);
});

async function shutdown(signal) {
  console.log('Received ' + signal + ', shutting down gracefully...');
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
