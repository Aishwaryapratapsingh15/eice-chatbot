import { config } from './config.js';

// Serializes chat inference calls so concurrent visitors queue cleanly
// instead of overloading CPU and RAM on the server.
let chatQueue = Promise.resolve();

function enqueueChat(task) {
  const next = chatQueue.then(task, task);
  chatQueue = next.catch(() => {});
  return next;
}

const CHAT_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    wants_demo: {
      type: 'boolean',
      description: 'True if the user wants a demo, call, quote, consultation, or leaves contact info.',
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
      description: 'Requested day, date, or time window such as "next Tuesday afternoon", or empty string if not given.',
    },
    reply: {
      type: 'string',
      description: 'Direct answer to any company question based only on Company Context.',
    },
  },
  required: [
    'wants_demo',
    'visitor_name',
    'visitor_email',
    'company_name',
    'project_scope',
    'preferred_slot',
    'reply',
  ],
};


/**
 * Converts an array of text strings into 768-dimensional float vectors
 * using Ollama's /api/embed endpoint.
 */
export async function embedTexts(texts) {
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

  const data = await response.json();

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
export function generateStructuredChat(messages) {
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
          temperature: 0,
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

    const data = await response.json();
    const rawContent = data?.message?.content;

    if (typeof rawContent !== 'string' || rawContent.trim().length === 0) {
      throw new Error('Ollama /api/chat returned an empty message');
    }

    return JSON.parse(rawContent);
  });
}
