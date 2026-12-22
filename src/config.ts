export const config = {
  port: Number(process.env.PORT || 8080),
  databaseUrl:
    process.env.DATABASE_URL ||
    'postgres://eice_dev:eice_local_password@localhost:5433/eice_chatbot',
  allowedOrigin: process.env.ALLOWED_ORIGIN || 'http://localhost:3000',

  // The website the knowledge base is crawled from.
  siteUrl: (process.env.SITE_URL || 'https://www.eicetechnology.com').replace(/\/+$/, ''),
  salesEmail: process.env.SALES_EMAIL || 'info@eicetechnology.com',

  // Anthropic API. The key is server-side only: never add it to a response, a log line,
  // or any file under public/.
  chatModel: process.env.CHAT_MODEL || 'claude-haiku-5-5',
  llmUrl: process.env.LLM_URL || 'https://api.anthropic.com/v1/messages',
  llmApiVersion: process.env.LLM_API_VERSION || '2026-10-21',
  llmApiKey: process.env.LLM_API_KEY || process.env.llm_api_key || '',

  // Abuse protection. Counters are in memory, so they reset on restart (one instance per environment).
  perMinuteLimit: Number(process.env.CHAT_PER_MINUTE_LIMIT || 20),
  perIpDailyLimit: Number(process.env.CHAT_PER_IP_DAILY_LIMIT || 150),
  globalDailyLimit: Number(process.env.CHAT_GLOBAL_DAILY_LIMIT || 3000),

  // Cloudflare Turnstile. The visitor proves they are human once; the server then issues a signed
  // session token that /api/chat requires. With TURNSTILE_ENFORCE=false the check is skipped (local use).
  turnstileSecret: process.env.TURNSTILE_SECRET_KEY || '',
  turnstileEnforce: (process.env.TURNSTILE_ENFORCE || 'false').toLowerCase() === 'true',
  turnstileHostnames: (
    process.env.TURNSTILE_ALLOWED_HOSTNAMES ||
    'eicetechnology.com,www.eicetechnology.com,staging.eicetechnology.com,developer.eicetechnology.com,localhost'
  )
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter((host) => host.length > 0),
  sessionSecret: process.env.SESSION_SECRET || '',
  sessionTtlMs: Number(process.env.SESSION_TTL_MINUTES || 30) * 60_000,

  // Mail for demo-booking notifications (SMTP). Notifications are skipped when SMTP_HOST is empty.
  smtpHost: process.env.SMTP_HOST || '',
  smtpPort: Number(process.env.SMTP_PORT || 587),
  smtpSecure: (process.env.SMTP_SECURE || 'false').toLowerCase() === 'true',
  smtpUser: process.env.SMTP_USER || '',
  smtpPass: process.env.SMTP_PASS || '',
  mailFrom: process.env.MAIL_FROM || process.env.SMTP_FROM || '',
  salesNotifyEmail: process.env.SALES_NOTIFY_EMAIL || process.env.SALES_EMAIL || 'info@eicetechnology.com',
};
