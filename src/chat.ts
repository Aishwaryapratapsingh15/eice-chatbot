import { pool, toSql } from './db.js';
import { embedTexts, generateStructuredChat } from './ollama.js';
import type {
  ChatMessage,
  ChatTurnResult,
  OllamaMessage,
  StructuredChatResponse,
} from './types.js';

const SYSTEM_PROMPT = `You are the official virtual assistant for EICE Technology (developer.eicetechnology.com).

Rules:
1. Answer questions about EICE Technology using ONLY facts explicitly written in the Company Context below. Keep replies clear, accurate, and concise (2 to 4 sentences unless a short list is clearer).
2. When listing technologies, products, modules, editions, or services, include ONLY items explicitly named in the Company Context. Do NOT add unlisted items from memory.
3. Missing from Company Context means UNKNOWN, not FALSE:
   - Never say "X is not a client" or "EICE does not have X" just because it is missing from Company Context.
   - If a specific client name, partner, price, or detail is not mentioned in Company Context, set "answer_found_in_context" to false and say you do not have documentation confirming that detail.
   - For software fit/recommendation questions (e.g., "I have a banquet hall with 25 staff, which software fits?"), set "answer_found_in_context" to true if a matching EICE product/module/suite appears in Company Context.
4. Scope boundary:
   - Short follow-ups referring to the previous EICE answer (for example, "give me more detail on this", "tell me more", or "explain more") are IN SCOPE: set "is_in_scope" to true and expand using the Company Context.
   - If the message asks about unrelated general knowledge, politics, public officials, trivia, weather, math, or what a third-party organization does (even if it also mentions "EICE Technology"), set "is_in_scope" to false and do NOT answer the unrelated question.
5. Demo & Consultation Extraction:
   - Questions asking which product, module, or edition fits a business are product inquiries: set "wants_demo" to false.
   - Set "wants_demo" to true ONLY when the visitor explicitly asks to book/schedule a demo, call, quote, or consultation, or gives contact details for follow-up.
   - Extract "visitor_name", "visitor_email", "company_name", "project_scope", and "preferred_slot" strictly from the conversation; use "" if not provided.
6. When recommending a suite or module of EICE Rise (the hospitality suite), name the parent product too (for example, "EICE Rise - Vanilla Suite"). If a visitor mentions multiple needs (such as events plus staff/HR/payroll), mention which suite or module covers each need according to the Company Context.
7. Name the product exactly as it appears in the heading of the Company Context section you are drawing from (headings look like "[easylogy - Overview]"). Never attribute one product's features to a different product, and never recommend EICE Rise unless the matching Company Context sections are about EICE Rise. Ignore Company Context sections about products that do not fit the visitor's need (for example, fleet or vehicle questions are answered from the Easylogy sections).
8. Write "reply" as 2 to 3 short sentences: name the matching product, then list its relevant capabilities from the Company Context, then STOP. Ask at most ONE closing question, never repeat an offer or sentence, and never ask about a demo more than once.`;

/**
 * Finds the top 4 most relevant knowledge chunks using cosine distance (<=>).
 */
const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'not', 'but', 'if', 'in', 'on', 'at', 'to', 'for', 'of',
  'with', 'by', 'from', 'is', 'am', 'are', 'was', 'were', 'be', 'been', 'being', 'do', 'does',
  'did', 'have', 'has', 'had', 'can', 'could', 'would', 'should', 'will', 'shall', 'may',
  'might', 'i', 'me', 'my', 'we', 'our', 'you', 'your', 'they', 'their', 'it', 'its', 'this',
  'that', 'these', 'those', 'what', 'which', 'who', 'whom', 'how', 'when', 'where', 'why',
  'want', 'need', 'needs', 'needed', 'like', 'know', 'tell', 'give', 'show', 'help', 'more',
  'detail', 'details', 'info', 'information', 'about', 'some', 'any', 'very', 'just', 'also',
  'so', 'then', 'there', 'here', 'no', 'yes', 'please', 'eice', 'technology', 'technologies',
  'company', 'software', 'product', 'products', 'service', 'services',
]);

const SHORT_YES_PATTERN =
  /^\s*(yes|yeah|yep|yup|sure|ok|okay|please|go\s+ahead|yes\s+please|definitely)[\s.!]*$/i;

const ASSISTANT_DEMO_OFFER_PATTERN =
  /\b(schedule|book|interested\s+in)\s+(a\s+)?(demo|call|consultation|meeting)\b/i;

const GREETING_PATTERN =
  /^\s*(hi+|hello+|hey+|hiya|howdy|greetings|namaste|hola|good\s+(morning|afternoon|evening)|how\s+are\s+you)(\s+(there|team|eice|bot|assistant))?[\s.!,?]*$/i;

const GREETING_REPLY =
  'Hello! Welcome to EICE Technology. I can tell you about our products (like EICE Rise, InfraSight and Verilock), our services, or help you book a demo. What would you like to know?';

const EXHAUSTED_TOPIC_NOTE =
  'NOTE: The sections below were ALREADY shared in earlier replies and the documentation has no further details on this topic. Do NOT repeat them. In 1 to 2 sentences say that covers what the documentation lists, then invite a specific question or offer a demo.\n\n';

const FOLLOW_UP_ANTI_REPEAT_INSTRUCTION = `

Follow-up instruction: The visitor is asking for more depth on the topic already discussed. Share concrete NEW details from the Company Context (features, protocols, modules, workflow steps, security, or FAQs) that were NOT already mentioned in your earlier replies. Do NOT repeat the summary sentence from your previous answer. End by naming 1 or 2 specific topics the visitor can ask about next, or offer a demo. Set "is_in_scope" and "answer_found_in_context" to true when the Company Context contains relevant details.`;

function extractKeywords(text: string): string[] {
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length >= 2 && !STOP_WORDS.has(word));

  return [...new Set(tokens)].slice(0, 12);
}

function stem(word: string): string {
  return word.replace(/(es|s)$/, '');
}

/**
 * Share of the visitor's keywords that literally appear in the retrieved context.
 * Questions about things we document score high; off-topic or undocumented parts
 * ("prime minister", an unknown client name) pull the score down.
 */
function keywordCoverage(keywords: string[], contextBlock: string): number {
  if (keywords.length === 0) {
    return 0;
  }
  const contextStems = new Set(
    contextBlock
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
      .map(stem)
  );
  const hits = keywords.filter((k) => contextStems.has(stem(k))).length;
  return hits / keywords.length;
}

const GROUNDED_MIN_KEYWORDS = 2;
const GROUNDED_MIN_COVERAGE = 0.6;

// Numbers and generic request words say nothing about whether a topic is documented.
const GENERIC_QUERY_WORDS = new Set([
  'solution', 'solutions', 'manage', 'managing', 'management', 'handle', 'handling',
  'looking', 'use', 'using', 'build', 'building', 'make', 'making', 'work', 'working',
  'support', 'option', 'options', 'offer', 'offers', 'provide', 'provides', 'something',
  'anything', 'thing', 'things', 'best', 'better', 'good', 'right', 'suitable', 'recommend',
]);

function isGroundedQuery(message: string, contextBlock: string | null): boolean {
  if (contextBlock === null) {
    return false;
  }
  const keywords = extractKeywords(message).filter(
    (k) => !/^\d+$/.test(k) && !GENERIC_QUERY_WORDS.has(k)
  );
  return (
    keywords.length >= GROUNDED_MIN_KEYWORDS &&
    keywordCoverage(keywords, contextBlock) >= GROUNDED_MIN_COVERAGE
  );
}

const GROUNDED_HINT = `

Note: the Company Context below was retrieved specifically for this question and does cover it. Treat the question as in scope, set "is_in_scope" and "answer_found_in_context" to true, and answer from the Company Context.`;

function findPriorTopicUser(history: ChatMessage[]): ChatMessage | undefined {
  return [...history]
    .reverse()
    .find((m) => m.role === 'user' && extractKeywords(m.content).length > 0);
}

function isFollowUpMessage(
  message: string,
  history: ChatMessage[],
  bookingSignal: boolean
): boolean {
  if (bookingSignal || !findPriorTopicUser(history)) {
    return false;
  }

  if (SHORT_YES_PATTERN.test(message)) {
    return true;
  }

  const wordCount = message.split(/\s+/).filter(Boolean).length;
  const followUpPattern =
    /^(give\s+me\s+more|tell\s+me\s+more|more\s+(details?|info|information|on\s+(this|that|it))|i\s+(need|want)\s+more|explain(\s+more|\s+this|\s+that|\s+it)?|elaborate|go\s+on|continue|what\s+else|how\s+does\s+(it|that|this)\s+work|features|pricing|cost|benefits|modules|capabilities|deployment)\b/i;

  if (followUpPattern.test(message)) {
    return true;
  }

  return (
    wordCount <= 8 &&
    /\b(it|that|this|they|them|those|these|more|detail|details|info|else|also)\b/i.test(message)
  );
}

function buildRetrievalQuery(
  message: string,
  history: ChatMessage[],
  isFollowUp: boolean
): string {
  if (!isFollowUp) {
    return message;
  }
  const prior = findPriorTopicUser(history);
  return prior ? prior.content + ' ' + message : message;
}

interface RetrievedRow {
  source_file: string;
  section: string;
  content: string;
  similarity: number | string;
  kw_score: number | string;
  all_match: number;
  rrf_score: number | string;
}

/** All EICE Rise module files count as one product; every other file is its own product. */
function productKey(sourceFile: string): string {
  return /^products\/eicerise\//.test(sourceFile) ? 'products/eicerise' : sourceFile;
}

/**
 * Keeps chunks from the top-ranked product, plus chunks from other products only
 * when the visitor names them, they are keyword-complete matches, or they are at least as similar as the top product's
 * best chunk. This stops weak cross-product matches from being mislabelled by the LLM.
 */
function normalizeForMatch(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** True when the visitor's text names the product behind this file (e.g. "easylogy", "eice rise"). */
function isProductNamed(sourceFile: string, queryText: string): boolean {
  const key = productKey(sourceFile);
  const baseName = key.split('/').pop()?.replace(/\.md$/i, '') ?? '';
  const needle = normalizeForMatch(baseName);
  return needle.length >= 4 && normalizeForMatch(queryText).includes(needle);
}

function dropUnrelatedProducts(rows: RetrievedRow[], queryText: string): RetrievedRow[] {
  const top = rows[0];
  if (!top) {
    return rows;
  }

  const topKey = productKey(top.source_file);
  const topBestSimilarity = Math.max(
    ...rows.filter((r) => productKey(r.source_file) === topKey).map((r) => Number(r.similarity))
  );

  return rows.filter(
    (r) =>
      productKey(r.source_file) === topKey ||
      r.all_match === 1 ||
      isProductNamed(r.source_file, queryText) ||
      Number(r.similarity) >= topBestSimilarity
  );
}

interface SiblingChunkRow {
  section: string;
  content: string;
}

const SIBLING_CHUNK_LIMIT = 5;

async function retrieveContext(
  queryText: string,
  preferSameFile = false,
  siblingOffset = 0
): Promise<string | null> {
  const [queryEmbedding] = await embedTexts(['search_query: ' + queryText]);
  if (!queryEmbedding) {
    throw new Error('Ollama returned no embedding for the query');
  }
  const keywords = extractKeywords(queryText);
  const orQuery = keywords.length > 0 ? keywords.join(' | ') : null;
  const andQuery =
    keywords.length >= 2 && keywords.length <= 4 ? keywords.join(' & ') : null;

  const { rows } = await pool.query<RetrievedRow>(
    `WITH vec AS (
       SELECT
         id,
         ROW_NUMBER() OVER (ORDER BY embedding <=> $1 ASC) AS vec_rank
       FROM knowledge_chunks
       ORDER BY embedding <=> $1 ASC
       LIMIT 50
     ),
     kw_raw AS (
       SELECT
         id,
         ts_rank(
           setweight(to_tsvector('english', COALESCE(source_file, '') || ' ' || COALESCE(section, '')), 'A') ||
           setweight(to_tsvector('english', COALESCE(content, '')), 'B'),
           to_tsquery('english', $2::text),
           32
         ) AS kw_score,
         CASE
           WHEN $3::text IS NOT NULL AND (
             setweight(to_tsvector('english', COALESCE(source_file, '') || ' ' || COALESCE(section, '')), 'A') ||
             setweight(to_tsvector('english', COALESCE(content, '')), 'B')
           ) @@ to_tsquery('english', $3::text)
           THEN 1
           ELSE 0
         END AS all_match
       FROM knowledge_chunks
       WHERE $2::text IS NOT NULL
         AND (
           setweight(to_tsvector('english', COALESCE(source_file, '') || ' ' || COALESCE(section, '')), 'A') ||
           setweight(to_tsvector('english', COALESCE(content, '')), 'B')
         ) @@ to_tsquery('english', $2::text)
     ),
     kw AS (
       SELECT
         id,
         kw_score,
         all_match,
         ROW_NUMBER() OVER (ORDER BY all_match DESC, kw_score DESC) AS kw_rank
       FROM kw_raw
       ORDER BY all_match DESC, kw_score DESC
       LIMIT 30
     ),
     combined AS (
       SELECT
         c.source_file,
         c.section,
         c.content,
         1 - (c.embedding <=> $1) AS similarity,
         COALESCE(k.kw_score, 0) AS kw_score,
         COALESCE(k.all_match, 0) AS all_match,
         COALESCE(1.0 / (60 + v.vec_rank), 0) +
         COALESCE(2.0 / (60 + k.kw_rank), 0) AS rrf_score
       FROM knowledge_chunks c
       LEFT JOIN vec v ON v.id = c.id
       LEFT JOIN kw k ON k.id = c.id
       WHERE v.id IS NOT NULL OR k.id IS NOT NULL
     )
     SELECT source_file, section, content, similarity, kw_score, all_match, rrf_score
     FROM combined
     ORDER BY all_match DESC, rrf_score DESC, similarity DESC
     LIMIT $4`,
    [toSql(queryEmbedding), orQuery, andQuery, 5]
  );

  console.log(
    'RAG matches for "' + queryText.slice(0, 60) + '" (kw: ' + (orQuery || 'none') + '):',
    rows.map((r) => ({
      section: r.section,
      similarity: Number(r.similarity).toFixed(3),
      kwScore: Number(r.kw_score).toFixed(3),
      allMatch: r.all_match,
    }))
  );

  const aboveCutoff = rows.filter((row) => Number(row.similarity) >= 0.55);
  const relevant = dropUnrelatedProducts(aboveCutoff, queryText);

  if (relevant.length === 0) {
    return null;
  }

  const topRow = relevant[0];
  if (preferSameFile && topRow) {
    const siblingQuery = `SELECT section, content
       FROM knowledge_chunks
       WHERE source_file = $1
       ORDER BY CASE WHEN section ILIKE '%overview%' THEN 1 ELSE 0 END ASC, id ASC
       LIMIT $2 OFFSET $3`;

    let siblings = await pool.query<SiblingChunkRow>(siblingQuery, [
      topRow.source_file,
      SIBLING_CHUNK_LIMIT,
      siblingOffset,
    ]);

    // A repeated vague follow-up may run past the end of the file; restart from the top
    // and tell the model everything documented has already been covered.
    let exhausted = false;
    if (siblings.rows.length === 0 && siblingOffset > 0) {
      exhausted = true;
      siblings = await pool.query<SiblingChunkRow>(siblingQuery, [
        topRow.source_file,
        SIBLING_CHUNK_LIMIT,
        0,
      ]);
    }

    if (siblings.rows.length > 0) {
      console.log('Expanded follow-up file:', topRow.source_file, siblings.rows.map((r) => r.section));
      const sections = siblings.rows
        .map((row) => '[' + row.section + ']\n' + row.content)
        .join('\n\n---\n\n');
      return exhausted ? EXHAUSTED_TOPIC_NOTE + sections : sections;
    }
  }

  return relevant
    .map((row) => '[' + row.section + ']\n' + row.content)
    .join('\n\n---\n\n');
}

/**
 * Sanitizes client-provided conversation history and caps it to the last 6 turns.
 */
function sanitizeHistory(rawHistory: unknown): ChatMessage[] {
  if (!Array.isArray(rawHistory)) {
    return [];
  }

  const items: unknown[] = rawHistory;
  const valid: ChatMessage[] = [];

  for (const item of items) {
    if (typeof item !== 'object' || item === null) {
      continue;
    }
    const { role, content } = item as { role?: unknown; content?: unknown };
    if ((role === 'user' || role === 'assistant') && typeof content === 'string' && content.trim().length > 0) {
      valid.push({ role, content: content.trim().slice(0, 1000) });
    }
  }

  return valid.slice(-6);
}

function isValidEmail(email: unknown): email is string {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

/**
 * Saves a demo booking if valid contact info is present and not already
 * recorded for the same email within the last 15 minutes.
 */
async function saveDemoBookingIfReady(
  structured: StructuredChatResponse
): Promise<number | null> {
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

function hasBookingSignal(message: string, history: ChatMessage[]): boolean {
  const emailPattern = /[^\s@]+@[^\s@]+\.[^\s@]+/;
  const bookingPattern =
    /\b(book|schedule|request|want|need|get|set\s*up|arrange|like|love|try|see)\b.{0,25}\b(demo|call|meeting|consultation|quote|session)\b|\b(demo|consultation|quote)\s+(please|now|today|tomorrow|slot|request)\b|\b(talk|speak)\s+(to|with)\s+(an?\s+)?(expert|sales|someone|your?\s+team|the\s+team)\b|\b(get\s+in\s+touch|reach\s+out|call\s+me|email\s+me|contact\s+(me|us|sales))\b/i;

  if (emailPattern.test(message) || bookingPattern.test(message)) {
    return true;
  }

  // A bare "yes" only counts when the assistant's last turn offered a demo/call.
  if (SHORT_YES_PATTERN.test(message)) {
    const lastAssistant = [...history].reverse().find((m) => m.role === 'assistant');
    if (lastAssistant && ASSISTANT_DEMO_OFFER_PATTERN.test(lastAssistant.content)) {
      return true;
    }
  }

  // Only inspect prior user turns so our own fallback message ("...for a demo")
  // does not poison later turns into looking like booking requests.
  return history.some(
    (m) => m.role === 'user' && (emailPattern.test(m.content) || bookingPattern.test(m.content))
  );
}


function buildFinalReply(
  structured: StructuredChatResponse,
  bookingId: number | null,
  wantsDemo: boolean
): string {
  if (!wantsDemo) {
    return (structured.reply ?? '').trim();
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




/**
 * qwen2.5:3b occasionally runs on without terminating its JSON, which surfaces as a
 * timeout or unparsable output. The runaway is intermittent, so one retry usually succeeds.
 */
async function generateWithRetry(messages: OllamaMessage[]): Promise<StructuredChatResponse> {
  try {
    return await generateStructuredChat(messages);
  } catch (err) {
    console.warn('LLM call failed, retrying once:', err instanceof Error ? err.message : err);
    return generateStructuredChat(messages);
  }
}

export async function handleChatTurn(
  userMessage: string,
  rawHistory: unknown = []
): Promise<ChatTurnResult> {
  const cleanedMessage = userMessage.trim();
  const history = sanitizeHistory(rawHistory);

  // Greet back without hitting retrieval or the LLM.
  if (GREETING_PATTERN.test(cleanedMessage)) {
    return {
      reply: GREETING_REPLY,
      booking: { wantsDemo: false, saved: false, bookingId: null },
    };
  }
  const bookingSignal = hasBookingSignal(cleanedMessage, history);
  const isFollowUp = isFollowUpMessage(cleanedMessage, history, bookingSignal);
  const priorTopicUser = findPriorTopicUser(history);
  const isVagueFollowUp = isFollowUp && extractKeywords(cleanedMessage).length === 0;
  const anchoredOnTopic = isVagueFollowUp && priorTopicUser !== undefined;

  // Count vague user turns already sent after the topic question, so a second
  // consecutive vague follow-up pages to the next sections instead of repeating.
  const priorTopicIndex = priorTopicUser ? history.lastIndexOf(priorTopicUser) : -1;
  const priorVagueTurns =
    priorTopicIndex >= 0
      ? history.slice(priorTopicIndex + 1).filter((m) => m.role === 'user').length
      : 0;

  const retrievalQuery =
    anchoredOnTopic && priorTopicUser
      ? priorTopicUser.content
      : buildRetrievalQuery(cleanedMessage, history, isFollowUp);
  const contextBlock = await retrieveContext(
    retrievalQuery,
    anchoredOnTopic,
    priorVagueTurns * SIBLING_CHUNK_LIMIT
  );

  // Stop before calling Ollama when no docs match and there is no booking intent.
  if (contextBlock === null && !bookingSignal) {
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

  // Earlier assistant replies are only needed for follow-ups and booking details. On a fresh
  // question they let an earlier wrong answer leak into this one, so send user turns only.
  const modelHistory =
    isFollowUp || bookingSignal ? history : history.filter((m) => m.role === 'user');

  const messages: OllamaMessage[] = [
    {
      role: 'system',
      content:
        SYSTEM_PROMPT +
        (anchoredOnTopic ? FOLLOW_UP_ANTI_REPEAT_INSTRUCTION : '') +
        '\n\nCompany Context:\n' +
        contextForPrompt,
    },
    ...modelHistory,
    {
      role: 'user',
      content: cleanedMessage,
    },
  ];

  const groundedQuery = isGroundedQuery(cleanedMessage, contextBlock);
  let structured = await generateWithRetry(messages);

  // The 3B model sometimes refuses questions that the retrieved docs clearly cover.
  // When the visitor's keywords are found in the context, ask once more with a hint.
  if (
    groundedQuery &&
    !bookingSignal &&
    (!structured.is_in_scope || !structured.answer_found_in_context || !structured.reply.trim())
  ) {
    console.log('Grounded query was refused by the LLM; retrying with a scope hint.');
    const hintedMessages = messages.map((m, i) =>
      i === 0 ? { ...m, content: m.content + GROUNDED_HINT } : m
    );
    structured = await generateWithRetry(hintedMessages);
  }

  const emailProvided = isValidEmail((structured.visitor_email || '').trim());
  const effectiveWantsDemo =
    (Boolean(structured.wants_demo) && bookingSignal) || emailProvided;

  const bookingId = effectiveWantsDemo
    ? await saveDemoBookingIfReady({ ...structured, wants_demo: true })
    : null;

  const inScope = Boolean(structured.is_in_scope);
  const answerFound = Boolean(structured.answer_found_in_context);
  const effectiveInScope = inScope || groundedQuery || (isFollowUp && contextBlock !== null);
  const effectiveAnswerFound =
    answerFound || groundedQuery || (isVagueFollowUp && contextBlock !== null);

  // 1. Yahan replyLength add hua hai
  console.log('Chat decision:', {
    inScope,
    effectiveInScope,
    isFollowUp,
    isVagueFollowUp,
    groundedQuery,
    answerFound,
    effectiveAnswerFound,
    llmWantsDemo: structured.wants_demo,
    bookingSignal,
    effectiveWantsDemo,
    bookingId,
    replyLength: (structured.reply || '').trim().length,
  });

  if (!effectiveWantsDemo && (!effectiveInScope || !effectiveAnswerFound)) {
    const fallbackReply = !effectiveInScope
      ? 'I can only answer questions about EICE Technology products, services, and demo requests. I cannot confirm unlisted client details or answer unrelated general-knowledge questions.'
      : 'I do not have documentation confirming that specific detail yet. Many client names and internal records are not listed in this assistant. I can connect you with our team—just share your name, work email, and what you would like to ask.';

    return {
      reply: fallbackReply,
      booking: {
        wantsDemo: false,
        saved: false,
        bookingId: null,
      },
    };
  }

  // 2. Yahan lagana tha: finalReply + empty-reply retry + final return
  let finalReply = buildFinalReply(structured, bookingId, effectiveWantsDemo);

  if (!finalReply) {
    console.warn('Empty reply returned by LLM:', structured);
    const retry = await generateStructuredChat(messages);
    finalReply = (retry.reply || '').trim();
  }

  if (!finalReply) {
    finalReply =
      'I found relevant EICE Technology documentation, but had trouble formatting a response. Please try rephrasing your question or share your name and work email for a demo.';
  }

  return {
    reply: finalReply,
    booking: {
      wantsDemo: effectiveWantsDemo,
      saved: bookingId !== null,
      bookingId,
    },
  };
}

