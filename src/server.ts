import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { config } from './config.js';
import { pool } from './db.js';
import { handleChatTurn } from './chat.js';
import { ensureSchema } from './knowledge.js';
import {
  checkChatLimits,
  checkSessionStartLimit,
  clientIp,
  isValidSessionToken,
  issueSessionToken,
  sessionRequired,
  verifyTurnstile,
} from './security.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UI_FILE = path.resolve(__dirname, '../public/index.html');

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const MAX_BODY_BYTES = 16 * 1024; // 16 KB
interface ChatRequestBody {
  message?: unknown;
  history?: unknown;
}

function setCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  if (config.allowedOrigin === '*') {
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else if (origin && origin === config.allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Chat-Session');
}

function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  statusCode: number,
  payload: unknown
): void {
  setCorsHeaders(req, res);
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let totalBytes = 0;
    const chunks: Buffer[] = [];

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

async function handleHealth(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const result: { status: string; postgres: string; pages: number; llmConfigured: boolean } = {
    status: 'ok',
    postgres: 'connected',
    pages: 0,
    llmConfigured: config.llmApiKey.length > 0,
  };
  let statusCode = 200;

  try {
    const count = await pool.query('SELECT count(*)::int AS n FROM site_pages');
    result.pages = Number(count.rows[0]?.n ?? 0);
    if (result.pages === 0 || !result.llmConfigured) {
      result.status = 'degraded';
    }
  } catch (err) {
    result.status = 'degraded';
    result.postgres = errorMessage(err);
    statusCode = 503;
  }

  sendJson(req, res, statusCode, result);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://' + (req.headers.host || 'localhost'));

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

  if (req.method === 'POST' && url.pathname === '/api/session') {
    const ip = clientIp(req);
    if (!checkSessionStartLimit(ip)) {
      sendJson(req, res, 429, { error: 'Too many attempts. Please wait a few minutes and try again.' });
      return;
    }
    let sessionBody: { captchaToken?: unknown };
    try {
      sessionBody = (await readJsonBody(req)) as { captchaToken?: unknown };
    } catch {
      sendJson(req, res, 400, { error: 'Invalid JSON request body.' });
      return;
    }
    const verdict = await verifyTurnstile(sessionBody?.captchaToken, ip);
    if (verdict === 'failed') {
      sendJson(req, res, 403, { error: 'Please complete the verification and try again.' });
      return;
    }
    if (verdict === 'unavailable') {
      sendJson(req, res, 503, { error: 'Verification is unavailable right now. Please try again.' });
      return;
    }
    const session = issueSessionToken();
    sendJson(req, res, 200, { sessionToken: session.token, expiresInSeconds: session.expiresInSeconds });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/chat') {
    const ip = clientIp(req);

    if (sessionRequired() && !isValidSessionToken(req.headers['x-chat-session'])) {
      sendJson(req, res, 401, { error: 'Please verify and start a new chat session.', code: 'SESSION_REQUIRED' });
      return;
    }

    const limit = checkChatLimits(ip);
    if (limit !== 'ok') {
      console.warn('Chat limit hit:', limit);
      sendJson(req, res, 429, {
        error:
          limit === 'per-minute'
            ? 'Too many requests. Please wait a minute and try again.'
            : 'The assistant is very busy right now. Please try again later or email ' + config.salesEmail + '.',
        code: limit,
      });
      return;
    }

    let body: ChatRequestBody;
    try {
      body = (await readJsonBody(req)) as ChatRequestBody;
    } catch (err) {
      if (errorMessage(err) === 'PAYLOAD_TOO_LARGE') {
        sendJson(req, res, 413, { error: 'Request payload exceeds 16 KB limit.' });
        return;
      }
      sendJson(req, res, 400, { error: 'Invalid JSON request body.' });
      return;
    }

    if (body === null || typeof body !== 'object') {
      sendJson(req, res, 400, { error: 'Request body must be a JSON object.' });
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
      console.error('Chat error:', errorMessage(err));
      sendJson(req, res, 502, { error: 'Assistant temporarily unavailable. Please try again.' });
    }
    return;
  }
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
  try {
    const html = await fs.readFile(UI_FILE, 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  } catch {
    sendJson(req, res, 500, { error: 'UI file not found at public/index.html' });
  }
  return;
}


  sendJson(req, res, 404, { error: 'Not found' });
});

ensureSchema().catch((err: unknown) => console.error('Schema check failed:', errorMessage(err)));

if (config.turnstileEnforce && (!config.turnstileSecret || !config.sessionSecret)) {
  console.error('TURNSTILE_ENFORCE is on but TURNSTILE_SECRET_KEY or SESSION_SECRET is missing.');
}

server.listen(config.port, () => {
  console.log('Server listening on http://localhost:' + config.port);
});

async function shutdown(signal: string): Promise<void> {
  console.log('Received ' + signal + ', shutting down gracefully...');
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
