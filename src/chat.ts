import { config } from './config.js';
import { pool } from './db.js';
import { getIndex, getPages } from './knowledge.js';
import type { PageText } from './knowledge.js';
import { callTool } from './llm.js';
import { notifySalesOfBooking } from './mail.js';
import type { LlmMessage, ToolSpec } from './llm.js';
import type { AnswerResult, ChatMessage, ChatTurnResult, RouteDecision, Source } from './types.js';

const MAX_PAGES_PER_ANSWER = 3;
const MAX_CHARS_PER_PAGE = 9000;
const HISTORY_TURNS = 6;

const NO_INFO_REPLY =
  'I do not have information regarding that. To help you better, you can email ' +
  config.salesEmail +
  ' to connect with our sales team, who will guide you further.';

const OFF_TOPIC_REPLY =
  'I can only answer questions about EICE Technology products, services, and demo requests. Is there something about EICE I can help you with?';

const GREETING_PATTERN =
  /^\s*(hi+|hello+|hey+|hiya|howdy|greetings|namaste|hola|good\s+(morning|afternoon|evening)|how\s+are\s+you)(\s+(there|team|eice|bot|assistant))?[\s.!,?]*$/i;

const GREETING_REPLY =
  'Hello! I am EICE AI Assistant, here to help with EICE Technology. I can tell you about our products, our services, or help you book a demo. What would you like to know?';

const IDENTITY_PATTERN =
  /\b(who|what)\s+are\s+you\b|\b(what\s+is|what's|whats|tell\s+me)\s+your\s+name\b|\bwho\s+am\s+i\s+(talking|speaking|chatting)\s+(to|with)\b|\bintroduce\s+yourself\b/i;

const IDENTITY_REPLY =
  'I am EICE AI Assistant, the virtual assistant for EICE Technology. I can answer questions about our products and services, or help you request a demo. What would you like to know?';

// ---------------------------------------------------------------------------
// Step 1: the router reads the page list and decides what the visitor needs.
// ---------------------------------------------------------------------------

const ROUTE_TOOL: ToolSpec = {
  name: 'route',
  description: 'Decide what the visitor wants and which website pages can answer it.',
  schema: {
    type: 'object',
    properties: {
      intent: {
        type: 'string',
        enum: ['company_question', 'demo_request', 'off_topic'],
        description:
          'company_question: about EICE products, services, industries, case studies, careers, blog or the company, or a business need EICE could address, including follow-ups. demo_request: the visitor wants a demo, call, quote or consultation, is answering such an offer, or is giving contact details. off_topic: unrelated to EICE (general knowledge, politics, news, math, coding help, facts about other organizations).',
      },
      standalone_question: {
        type: 'string',
        description:
          'The visitor\'s latest message rewritten so it makes sense alone, using the conversation to resolve words like "it", "that" or "tell me more".',
      },
      page_paths: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Up to 3 paths copied exactly from the page list, best match first. Empty for off_topic, or when no page is relevant.',
      },
    },
    required: ['intent', 'standalone_question', 'page_paths'],
  },
};

function routerInstructions(): string {
  return `You route questions for EICE AI Assistant, the assistant on the website of EICE Technology. The page list above has one page per line: path | title | summary | what it covers.

Decide the visitor's intent and pick the pages that can answer the latest message.
- Visitors describe problems in their own words, not product names. Match the need to the page that solves it (for example lost laptop data points to a backup product, an untracked fleet to a fleet product).
- For broad questions such as "what products do you have" or "what services do you offer", choose the overview page (/products or /services).
- When several products or services fit, choose up to ${MAX_PAGES_PER_ANSWER}, best first. Prefer a specific product or service page over a blog post.
- Never invent a path. Use only paths from the list.`;
}

// ---------------------------------------------------------------------------
// Step 2: the answerer writes the reply from the chosen pages only.
// ---------------------------------------------------------------------------

const ANSWER_TOOL: ToolSpec = {
  name: 'respond',
  description: 'Return the reply for the visitor and any demo-request details they gave.',
  schema: {
    type: 'object',
    properties: {
      answer_found: {
        type: 'boolean',
        description:
          'True when the pages contain what is needed to answer, or a product or service on them addresses the visitor\'s need even if the visitor used different words. False only when a specific fact asked about (a client, partner, price, date, person) is not in the pages.',
      },
      used_page_paths: {
        type: 'array',
        items: { type: 'string' },
        description: 'Paths of the pages the reply is actually based on. Empty if none.',
      },
      reply: { type: 'string', description: 'The reply to show the visitor.' },
      wants_demo: {
        type: 'boolean',
        description:
          'True only if the visitor explicitly asks to book or schedule a demo, call, quote or consultation, or is giving contact details for one.',
      },
      visitor_name: { type: 'string', description: 'Full name given in the conversation, else an empty string.' },
      visitor_email: { type: 'string', description: 'Email given in the conversation, else an empty string.' },
      company_name: { type: 'string', description: 'Company given in the conversation, else an empty string.' },
      project_scope: { type: 'string', description: 'What the visitor wants to build or solve, else an empty string.' },
      preferred_slot: { type: 'string', description: 'Preferred day or time, else an empty string.' },
    },
    required: [
      'answer_found',
      'used_page_paths',
      'reply',
      'wants_demo',
      'visitor_name',
      'visitor_email',
      'company_name',
      'project_scope',
      'preferred_slot',
    ],
  },
};

const ANSWER_RULES = `You are EICE AI Assistant, the official virtual assistant for EICE Technology. Always reply in English.

Rules:
1. Use ONLY the facts in the website pages given below. Never add facts from memory. Missing from the pages means unknown, not false: never say "EICE does not have X" or "X is not a client". If a specific fact the visitor asks for is not in the pages, set answer_found to false and write a reply that says plainly what the pages do not cover, names the closest EICE product or service if there is one (with what it does cover), and invites the visitor to email the sales team at ${config.salesEmail}. Visitors use their own words (cartons, trucks, laptops, machines); when a product or service on the pages does that job, recommend it, mention anything to confirm in a demo, and set answer_found to true.
2. Name the right product or service and only give it features that its own page lists. Never mix one product's features into another. If the visitor describes a problem, recommend the product or service whose page solves it and say briefly why. If several fit, name each with a short phrase.
3. Be concise: 2 to 4 sentences, or at most 6 bullet points when the visitor asks for a list or points. Do not repeat what your earlier replies already said. For "tell me more", add new details from the pages. If the pages hold nothing new, say that covers what is listed and suggest contacting the sales team at ${config.salesEmail}.
4. Ask at most one closing question. Never invent prices, dates, contact details or links.
5. Demo requests: set wants_demo only on an explicit request. Collect the visitor's name and work email (and company or preferred time if offered); fill the fields only with details the visitor actually gave in this conversation.`;

// ---------------------------------------------------------------------------

function sanitizeHistory(rawHistory: unknown): ChatMessage[] {
  if (!Array.isArray(rawHistory)) {
    return [];
  }
  const valid: ChatMessage[] = [];
  for (const item of rawHistory as unknown[]) {
    if (typeof item !== 'object' || item === null) {
      continue;
    }
    const { role, content } = item as { role?: unknown; content?: unknown };
    if ((role === 'user' || role === 'assistant') && typeof content === 'string' && content.trim().length > 0) {
      valid.push({ role, content: content.trim().slice(0, 1000) });
    }
  }
  return valid.slice(-HISTORY_TURNS);
}

function isValidEmail(email: unknown): email is string {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

interface SavedBooking {
  id: number;
  isNew: boolean;
}

/** Saves a demo booking once a name and valid email are known, once per email per 15 minutes. */
async function saveDemoBookingIfReady(answer: AnswerResult): Promise<SavedBooking | null> {
  const name = (answer.visitor_name || '').trim();
  const email = (answer.visitor_email || '').trim().toLowerCase();
  if (!name || !isValidEmail(email)) {
    return null;
  }

  const existing = await pool.query(
    `SELECT id FROM demo_bookings
     WHERE LOWER(visitor_email) = $1 AND created_at > now() - interval '15 minutes'
     LIMIT 1`,
    [email]
  );
  if (existing.rows.length > 0) {
    return { id: Number(existing.rows[0].id), isNew: false };
  }

  const inserted = await pool.query(
    `INSERT INTO demo_bookings (visitor_name, visitor_email, company_name, project_scope, preferred_slot)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [
      name.slice(0, 200),
      email.slice(0, 254),
      (answer.company_name || '').trim().slice(0, 200),
      (answer.project_scope || '').trim().slice(0, 2000),
      (answer.preferred_slot || '').trim().slice(0, 200),
    ]
  );
  return { id: Number(inserted.rows[0].id), isNew: true };
}

/** Emails sales about a new booking and records that it was sent. Never throws. */
async function notifyAndMark(id: number, answer: AnswerResult): Promise<void> {
  const sent = await notifySalesOfBooking({
    id,
    name: (answer.visitor_name || '').trim(),
    email: (answer.visitor_email || '').trim().toLowerCase(),
    company: (answer.company_name || '').trim(),
    scope: (answer.project_scope || '').trim(),
    slot: (answer.preferred_slot || '').trim(),
  });
  if (sent) {
    await pool.query('UPDATE demo_bookings SET notified_at = now() WHERE id = $1', [id]).catch(() => undefined);
  }
}

/** The demo reply is built in code so the confirmation always carries the real reference number. */
function buildDemoReply(answer: AnswerResult, bookingId: number | null): string {
  const name = (answer.visitor_name || '').trim();
  const email = (answer.visitor_email || '').trim().toLowerCase();
  const company = (answer.company_name || '').trim();
  const slot = (answer.preferred_slot || '').trim();

  if (bookingId !== null) {
    return (
      'Thanks, ' + name + (company ? ' from ' + company : '') + '! Your demo request (Reference #' + bookingId + ')' +
      (slot ? ' for ' + slot : '') + ' has been recorded. Our EICE Technology team will follow up at ' + email + ' shortly.'
    );
  }
  if (!name && !isValidEmail(email)) {
    return 'I would be happy to schedule a demo with the EICE Technology team. Could you please share your name and work email address (plus your preferred time slot, if you have one)?';
  }
  if (!name) {
    return 'Thanks! I have your email (' + email + '). Could you share your name so I can finish recording your demo request?';
  }
  return 'Thanks, ' + name + '! Could you share a valid work email address so our team can confirm your demo?';
}

function toSources(pages: PageText[]): Source[] {
  return pages.map((page) => ({ title: page.title, url: page.url }));
}

function noBooking(): ChatTurnResult['booking'] {
  return { wantsDemo: false, saved: false, bookingId: null };
}

export async function handleChatTurn(userMessage: string, rawHistory: unknown = []): Promise<ChatTurnResult> {
  const message = userMessage.trim();
  const history = sanitizeHistory(rawHistory);

  // Fixed replies that need no model call.
  if (IDENTITY_PATTERN.test(message)) {
    return { reply: IDENTITY_REPLY, booking: noBooking(), sources: [] };
  }
  if (GREETING_PATTERN.test(message)) {
    return { reply: GREETING_REPLY, booking: noBooking(), sources: [] };
  }

  const index = await getIndex();
  if (index.pageCount === 0) {
    throw new Error('The knowledge base is empty. Run "npm run crawl" first.');
  }

  const turns: LlmMessage[] = [...history, { role: 'user', content: message }];

  const route = await callTool<RouteDecision>({
    system: [
      { text: 'Website pages of EICE Technology:\n' + index.text, cache: true },
      { text: routerInstructions() },
    ],
    messages: turns,
    tool: ROUTE_TOOL,
    maxTokens: 300,
  });

  const paths = [...new Set((route.page_paths ?? []).filter((path) => index.paths.has(path)))].slice(
    0,
    MAX_PAGES_PER_ANSWER
  );
  console.log('Route:', { intent: route.intent, question: route.standalone_question, paths });

  if (route.intent === 'off_topic') {
    return { reply: OFF_TOPIC_REPLY, booking: noBooking(), sources: [] };
  }

  const wantsDemoIntent = route.intent === 'demo_request';
  if (paths.length === 0 && !wantsDemoIntent) {
    return { reply: NO_INFO_REPLY, booking: noBooking(), sources: [] };
  }

  const pages = await getPages(paths, MAX_CHARS_PER_PAGE);
  const pageBlock =
    pages.length > 0
      ? pages.map((page) => '=== ' + page.title + ' (' + page.path + ') ===\n' + page.content).join('\n\n')
      : 'No page is needed for this message.';

  const answer = await callTool<AnswerResult>({
    system: [{ text: ANSWER_RULES + '\n\nWebsite pages:\n\n' + pageBlock }],
    messages: turns,
    tool: ANSWER_TOOL,
    maxTokens: 700,
  });

  const wantsDemo = wantsDemoIntent || Boolean(answer.wants_demo);
  console.log('Answer:', { answerFound: answer.answer_found, wantsDemo, replyLength: (answer.reply || '').length });

  if (wantsDemo) {
    const saved = await saveDemoBookingIfReady(answer);
    const bookingId = saved?.id ?? null;
    let lead: ChatTurnResult['booking']['lead'];
    if (saved?.isNew) {
      // Email sales in the background so the visitor's reply is not delayed by the mail server.
      void notifyAndMark(saved.id, answer);
      lead = {
        name: (answer.visitor_name || '').trim(),
        email: (answer.visitor_email || '').trim().toLowerCase(),
        company: (answer.company_name || '').trim(),
        message: [
          (answer.project_scope || '').trim(),
          (answer.preferred_slot || '').trim() ? 'Preferred time: ' + answer.preferred_slot.trim() : '',
          'Requested through the EICE AI Assistant (booking #' + saved.id + ').',
        ]
          .filter((part) => part.length > 0)
          .join('\n'),
      };
    }
    return {
      reply: buildDemoReply(answer, bookingId),
      booking: { wantsDemo: true, saved: bookingId !== null, bookingId, ...(lead ? { lead } : {}) },
      sources: [],
    };
  }

  const reply = (answer.reply || '').trim();
  if (reply.length === 0) {
    return { reply: NO_INFO_REPLY, booking: noBooking(), sources: [] };
  }
  if (!answer.answer_found) {
    // The model explains what is missing and what is closest; make sure the sales contact is there.
    const withContact = reply.includes(config.salesEmail)
      ? reply
      : reply + ' For anything beyond this, you can email ' + config.salesEmail + ' to reach our sales team.';
    return { reply: withContact, booking: noBooking(), sources: [] };
  }
  return { reply, booking: noBooking(), sources: toSources(pages.filter((page) => (answer.used_page_paths ?? []).includes(page.path))) };
}
