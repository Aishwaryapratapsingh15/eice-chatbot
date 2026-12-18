import { pool, toSql } from './db.js';
import { embedTexts, generateStructuredChat } from './ollama.js';

const SYSTEM_PROMPT = `You are the official virtual assistant for EICE Technology (developer.eicetechnology.com).

Rules:
1. Answer questions about EICE Technology using ONLY the Company Context provided below. Keep replies clear, accurate, and concise (2 to 4 sentences unless a short list is clearer).
2. When listing technologies, services, or tools, include ONLY items explicitly named in the Company Context. Do NOT add unlisted frameworks, languages, databases, or cloud providers from memory.
3. Demo & Consultation Booking:
   - Set "wants_demo" to true whenever the visitor asks to book a demo, schedule a call, request a quote/consultation, or shares contact details for follow-up.
   - Extract "visitor_name", "visitor_email", "company_name", "project_scope", and "preferred_slot" from the conversation if provided; otherwise use "".
   - If "wants_demo" is true and either "visitor_name" or "visitor_email" is missing, politely ask for the missing details in "reply".
   - Once both "visitor_name" and "visitor_email" are provided, confirm in "reply" that their demo request has been recorded and the EICE Technology team will follow up shortly.`;

/**
 * Finds the top 4 most relevant knowledge chunks using cosine distance (<=>).
 */
async function retrieveContext(queryText) {
  const [queryEmbedding] = await embedTexts(['search_query: ' +queryText]);

  const { rows } = await pool.query(
    `SELECT source_file, section, content, 1 - (embedding <=> $1) AS similarity
     FROM knowledge_chunks
     ORDER BY embedding <=> $1 ASC
     LIMIT 4`,
    [toSql(queryEmbedding)]
  );

  console.log(
  'RAG matches for "' + queryText.slice(0, 60) + '":',
  rows.map((r) => ({
    section: r.section,
    similarity: Number(r.similarity).toFixed(3),
  }))
);

  // Filter out weak matches (similarity below 0.35) so unrelated chit-chat
  // does not get polluted with irrelevant paragraphs.
  const relevant = rows.filter((row) => Number(row.similarity) >= 0.55);

  if (relevant.length === 0) {
    return null;
  }

 return relevant
  .map((row) => '[' + row.section + ']\n' + row.content)
  .join('\n\n---\n\n');
}

/**
 * Sanitizes client-provided conversation history and caps it to the last 6 turns.
 */
function sanitizeHistory(rawHistory) {
  if (!Array.isArray(rawHistory)) {
    return [];
  }

  return rawHistory
    .filter(
      (item) =>
        item &&
        (item.role === 'user' || item.role === 'assistant') &&
        typeof item.content === 'string' &&
        item.content.trim().length > 0
    )
    .slice(-6)
    .map((item) => ({
      role: item.role,
      content: item.content.trim().slice(0, 1000),
    }));
}

function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

/**
 * Saves a demo booking if valid contact info is present and not already
 * recorded for the same email within the last 15 minutes.
 */
async function saveDemoBookingIfReady(structured) {
  if (!structured.wants_demo) {
    return null;
  }

  const name = (structured.visitor_name || '').trim();
  const email = (structured.visitor_email || '').trim().toLowerCase();

  if (!name || !isValidEmail(email)) {
    return null;
  }

  const existing = await pool.query(
    `SELECT id FROM demo_bookings
     WHERE LOWER(visitor_email) = $1
       AND created_at > now() - interval '15 minutes'
     LIMIT 1`,
    [email]
  );

  if (existing.rows.length > 0) {
    return Number(existing.rows[0].id);
  }

  const inserted = await pool.query(
    `INSERT INTO demo_bookings
       (visitor_name, visitor_email, company_name, project_scope, preferred_slot)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [
      name,
      email,
      (structured.company_name || '').trim(),
      (structured.project_scope || '').trim(),
      (structured.preferred_slot || '').trim(),
    ]
  );

  return Number(inserted.rows[0].id);
}

function hasBookingSignal(message, history) {
  const pattern = /@|\b(demo|call|consult|consultation|quote|schedule|meeting|book|contact)\b/i;
  if (pattern.test(message)) {
    return true;
  }
  return history.some((m) => pattern.test(m.content));
}

function buildFinalReply(structured, bookingId) {
  if (!structured.wants_demo) {
    return structured.reply;
  }

  const name = (structured.visitor_name || '').trim();
  const email = (structured.visitor_email || '').trim().toLowerCase();
  const company = (structured.company_name || '').trim();
  const slot = (structured.preferred_slot || '').trim();

  if (bookingId !== null) {
    const companyPart = company ? ' from ' + company : '';
    const slotPart = slot ? ' for ' + slot : '';
    return (
      'Thanks, ' +
      name +
      companyPart +
      '! Your demo request (Reference #' +
      bookingId +
      ')' +
      slotPart +
      ' has been recorded. Our EICE Technology team will follow up at ' +
      email +
      ' shortly.'
    );
  }

  const hasName = name.length > 0;
  const hasValidEmail = isValidEmail(email);

  if (!hasName && !hasValidEmail) {
    return 'I would be happy to schedule a demo with the EICE Technology team. Could you please share your name and work email address (plus your preferred time slot, if you have one)?';
  }
  if (!hasName) {
    return (
      'Thanks! I have your email (' +
      email +
      '). Could you share your name so I can finish recording your demo request?'
    );
  }
  return (
    'Thanks, ' +
    name +
    '! Could you share a valid work email address so our team can confirm your demo?'
  );
}


export async function handleChatTurn(userMessage, rawHistory = []) {
  const cleanedMessage = userMessage.trim();
  const contextBlock = await retrieveContext(cleanedMessage);
  const history = sanitizeHistory(rawHistory);

  // Stop before calling Ollama when no docs match and there is no booking intent.
  if (contextBlock === null && !hasBookingSignal(cleanedMessage, history)) {
    return {
      reply:
        'I do not have that specific detail in our EICE Technology documentation yet. I can connect you with our team for a demo or consultation—just share your name, work email, and what you are looking to build.',
      booking: {
        wantsDemo: false,
        saved: false,
        bookingId: null,
      },
    };
  }

  const contextForPrompt =
    contextBlock ?? 'No matching company documentation found for this query.';

  const messages = [
    {
      role: 'system',
      content: SYSTEM_PROMPT + '\n\nCompany Context:\n' + contextForPrompt,
    },
    ...history,
    {
      role: 'user',
      content: cleanedMessage,
    },
  ];

  const structured = await generateStructuredChat(messages);
  const bookingId = await saveDemoBookingIfReady(structured);
  const finalReply = buildFinalReply(structured, bookingId);

  return {
    reply: finalReply,
    booking: {
      wantsDemo: Boolean(structured.wants_demo),
      saved: bookingId !== null,
      bookingId,
    },
  };
}

