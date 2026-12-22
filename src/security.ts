import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { config } from './config.js';

// ---------------------------------------------------------------------------
// Visitor IP
// ---------------------------------------------------------------------------

function isPrivateAddress(address: string): boolean {
  const ip = address.replace(/^::ffff:/, '');
  return (
    ip === '::1' ||
    ip.startsWith('127.') ||
    ip.startsWith('10.') ||
    ip.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
    ip.startsWith('fc') ||
    ip.startsWith('fd')
  );
}

/**
 * The visitor's IP. Nginx sets X-Real-IP from the connection it accepted, so it cannot be faked by the
 * visitor. It is only believed when the request really came from a private address (Nginx on the same
 * VPS or Docker network); a direct public connection is identified by its own address.
 */
export function clientIp(req: IncomingMessage): string {
  const remote = (req.socket.remoteAddress ?? 'unknown').replace(/^::ffff:/, '');
  if (isPrivateAddress(remote)) {
    const real = req.headers['x-real-ip'];
    if (typeof real === 'string' && real.trim().length > 0) {
      return real.trim();
    }
  }
  return remote;
}

// ---------------------------------------------------------------------------
// Rate limits: per minute, per day, and one daily budget for the whole service
// ---------------------------------------------------------------------------

interface Counter {
  windowStart: number;
  count: number;
}

const minuteCounters = new Map<string, Counter>();
const dayCounters = new Map<string, number>();
let dayKey = new Date().toISOString().slice(0, 10);
let globalToday = 0;

const MINUTE_MS = 60_000;

function rollDay(): void {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== dayKey) {
    dayKey = today;
    dayCounters.clear();
    globalToday = 0;
  }
}

export type LimitResult = 'ok' | 'per-minute' | 'per-ip-day' | 'global-day';

/** Counts one chat request from this IP and says which limit, if any, it hit. */
export function checkChatLimits(ip: string): LimitResult {
  rollDay();
  const now = Date.now();

  const counter = minuteCounters.get(ip);
  if (!counter || now - counter.windowStart > MINUTE_MS) {
    minuteCounters.set(ip, { windowStart: now, count: 1 });
  } else {
    counter.count += 1;
    if (counter.count > config.perMinuteLimit) {
      return 'per-minute';
    }
  }

  const ipToday = (dayCounters.get(ip) ?? 0) + 1;
  dayCounters.set(ip, ipToday);
  if (ipToday > config.perIpDailyLimit) {
    return 'per-ip-day';
  }

  globalToday += 1;
  if (globalToday > config.globalDailyLimit) {
    return 'global-day';
  }
  return 'ok';
}

const sessionCounters = new Map<string, Counter>();

/** A visitor may start at most 10 chat sessions per 15 minutes. */
export function checkSessionStartLimit(ip: string): boolean {
  const now = Date.now();
  const counter = sessionCounters.get(ip);
  if (!counter || now - counter.windowStart > 15 * MINUTE_MS) {
    sessionCounters.set(ip, { windowStart: now, count: 1 });
    return true;
  }
  counter.count += 1;
  return counter.count <= 10;
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, counter] of minuteCounters) {
    if (now - counter.windowStart > MINUTE_MS) minuteCounters.delete(ip);
  }
  for (const [ip, counter] of sessionCounters) {
    if (now - counter.windowStart > 15 * MINUTE_MS) sessionCounters.delete(ip);
  }
}, MINUTE_MS).unref();

// ---------------------------------------------------------------------------
// Turnstile and chat session tokens
// ---------------------------------------------------------------------------

// Without a configured secret, tokens last only until the next restart.
const signingKey = config.sessionSecret || randomBytes(32).toString('hex');

function sign(payload: string): string {
  return createHmac('sha256', signingKey).update(payload).digest('base64url');
}

export function issueSessionToken(): { token: string; expiresInSeconds: number } {
  const payload = Buffer.from(JSON.stringify({ exp: Date.now() + config.sessionTtlMs })).toString('base64url');
  return { token: payload + '.' + sign(payload), expiresInSeconds: Math.floor(config.sessionTtlMs / 1000) };
}

export function isValidSessionToken(token: unknown): boolean {
  if (typeof token !== 'string') {
    return false;
  }
  const [payload, signature] = token.split('.');
  if (!payload || !signature) {
    return false;
  }
  const expected = Buffer.from(sign(payload));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return false;
  }
  try {
    const { exp } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof exp === 'number' && exp > Date.now();
  } catch {
    return false;
  }
}

/** Whether chat requests must carry a session token. */
export function sessionRequired(): boolean {
  return config.turnstileEnforce;
}

export type CaptchaResult = 'ok' | 'failed' | 'unavailable';

/** Asks Cloudflare whether the Turnstile token is genuine and was issued on one of our domains. */
export async function verifyTurnstile(token: unknown, ip: string): Promise<CaptchaResult> {
  if (!config.turnstileEnforce) {
    return 'ok';
  }
  if (typeof token !== 'string' || token.length === 0 || token.length > 4096 || !config.turnstileSecret) {
    return 'failed';
  }
  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: new URLSearchParams({ secret: config.turnstileSecret, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(5000),
    });
    const result = (await response.json()) as { success?: boolean; hostname?: string };
    if (!result.success) {
      return 'failed';
    }
    const hostname = (result.hostname ?? '').toLowerCase();
    return config.turnstileHostnames.includes(hostname) ? 'ok' : 'failed';
  } catch {
    return 'unavailable';
  }
}
