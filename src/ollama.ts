import { config } from './config.js';
import type { OllamaMessage, StructuredChatResponse } from './types.js';

// Serializes chat inference calls so concurrent visitors queue cleanly
// instead of overloading CPU and RAM on the server.
let chatQueue: Promise<unknown> = Promise.resolve();

function enqueueChat<T>(task: () => Promise<T>): Promise<T> {
  const next = chatQueue.then(task, task);
  chatQueue = next.catch(() => {});
  return next;
}

const CHAT_RESPONSE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    is_in_scope: {
      type: 'boolean',
      description:
        'True if the message is about EICE Technology products, services, modules, or booking a demo, OR is a follow-up referring to the previous EICE answer (such as "give me more detail on this" or "tell me more"). False for unrelated general knowledge, politics, news, math, trivia, or third-party facts.',
    },
    answer_found_in_context: {
      type: 'boolean',
      description:
        'True if Company Context contains the product, service, module, or facts needed to answer or recommend a fit. False if a specific client name, partner, price, or fact asked about is absent from Company Context.',
    },
    wants_demo: {
      type: 'boolean',
      description:
        'True ONLY if the visitor explicitly asks to book/schedule a demo, call, quote, or consultation, or shares contact details for follow-up. False for product, feature, or recommendation questions.',
    },
    reply: {
      type: 'string',
      description:
        'Non-empty answer (2 to 4 sentences) grounded ONLY in Company Context. Write this whenever is_in_scope and answer_found_in_context are true.',
    },
    visitor_name: {
      type: 'string',
      description: 'Full name of the visitor, or empty string if not given.',
    },
    visitor_email: {
      type: 'string',
      description: 'Email address of the visitor, or empty string if not given.',
    },
    company_name: {
      type: 'string',
      description: 'Company or organization name, or empty string if not given.',
    },
    project_scope: {
      type: 'string',
      description: 'Short summary of what the visitor wants to build, or empty string if not given.',
    },
    preferred_slot: {
      type: 'string',
      description:
        'Requested day, date, or time window such as "next Tuesday afternoon", or empty string if not given.',
    },
  },
  required: [
    'is_in_scope',
    'answer_found_in_context',
    'wants_demo',
    'reply',
    'visitor_name',
    'visitor_email',
    'company_name',
    'project_scope',
    'preferred_slot',
  ],
};


/**
 * Converts an array of text strings into 768-dimensional float vectors
 * using Ollama's /api/embed endpoint.
 */
export async function embedTexts(texts: string[]): Promise<number[][]> {
  if (!Array.isArray(texts) || texts.length === 0) {
    return [];
  }

  const embedEndpoint = new URL('/api/embed', config.ollamaUrl);

  const response = await fetch(embedEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: config.embedModel,
      input: texts,
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error('Ollama /api/embed failed (' + response.status + '): ' + errorText);
  }

  const data = (await response.json()) as { embeddings?: number[][] };

  if (!Array.isArray(data.embeddings) || data.embeddings.length !== texts.length) {
    throw new Error(
      'Expected ' + texts.length + ' embeddings from Ollama, got ' + (data.embeddings?.length ?? 0)
    );
  }

  return data.embeddings;
}

/**
 * Sends a message list to Ollama's /api/chat endpoint and returns
 * a parsed JSON object matching CHAT_RESPONSE_SCHEMA.
 */
export function generateStructuredChat(
  messages: OllamaMessage[]
): Promise<StructuredChatResponse> {
  return enqueueChat(async () => {
    const chatEndpoint = new URL('/api/chat', config.ollamaUrl);

    const response = await fetch(chatEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: config.chatModel,
        stream: false,
        keep_alive: '5m',
        options: {
          temperature: 0.1,
          num_ctx: 4096,
        },
        format: CHAT_RESPONSE_SCHEMA,
        messages,
      }),
      signal: AbortSignal.timeout(60_000),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error('Ollama /api/chat failed (' + response.status + '): ' + errorText);
    }

    const data = (await response.json()) as { message?: { content?: unknown } };
    const rawContent = data?.message?.content;

    if (typeof rawContent !== 'string' || rawContent.trim().length === 0) {
      throw new Error('Ollama /api/chat returned an empty message');
    }

    return JSON.parse(rawContent) as StructuredChatResponse;
  });
}
