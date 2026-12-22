import { config } from './config.js';

export interface LlmMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface SystemBlock {
  text: string;
  /** Mark large, rarely changing text so the API can cache it between requests. */
  cache?: boolean;
}

export interface ToolSpec {
  name: string;
  description: string;
  schema: Record<string, unknown>;
}

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 529]);

/** Removes anything that looks like an API key from text before it is logged or thrown. */
function redactSecrets(text: string): string {
  return text.replace(/sk-[A-Za-z0-9_-]{8,}/g, '[redacted]');
}

/** The API needs alternating turns that start with a user turn. */
function normalizeTurns(messages: LlmMessage[]): LlmMessage[] {
  const turns: LlmMessage[] = [];
  for (const m of messages) {
    if (m.content.trim().length === 0) {
      continue;
    }
    const last = turns[turns.length - 1];
    if (last && last.role === m.role) {
      last.content += '\n\n' + m.content;
    } else {
      turns.push({ role: m.role, content: m.content });
    }
  }
  while (turns.length > 0 && turns[0]?.role !== 'user') {
    turns.shift();
  }
  return turns;
}

/**
 * Calls Claude and forces it to answer through one tool, so the result is JSON that
 * matches the tool's schema. The API key is read from the environment, sent only to the
 * Anthropic API, and never logged or returned to a visitor.
 */
export async function callTool<T>(options: {
  system: SystemBlock[];
  messages: LlmMessage[];
  tool: ToolSpec;
  maxTokens: number;
  timeoutMs?: number;
}): Promise<T> {
  if (!config.llmApiKey) {
    throw new Error('LLM API key is not configured (set llm_api_key in .env)');
  }

  const body = JSON.stringify({
    model: config.chatModel,
    max_tokens: options.maxTokens,
    system: options.system.map((block) => ({
      type: 'text',
      text: block.text,
      ...(block.cache ? { cache_control: { type: 'ephemeral' } } : {}),
    })),
    messages: normalizeTurns(options.messages),
    tools: [
      {
        name: options.tool.name,
        description: options.tool.description,
        input_schema: options.tool.schema,
      },
    ],
    tool_choice: { type: 'tool', name: options.tool.name },
  });

  for (let attempt = 1; ; attempt++) {
    const response = await fetch(config.llmUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': config.llmApiKey,
        'anthropic-version': config.llmApiVersion,
      },
      body,
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    });

    if (!response.ok) {
      if (attempt === 1 && RETRYABLE_STATUS.has(response.status)) {
        await new Promise((resolve) => setTimeout(resolve, 800));
        continue;
      }
      const errorText = redactSecrets(await response.text());
      throw new Error('LLM request failed (' + response.status + '): ' + errorText.slice(0, 300));
    }

    const data = (await response.json()) as { content?: { type: string; input?: unknown }[] };
    const block = data.content?.find((item) => item.type === 'tool_use');
    if (!block || typeof block.input !== 'object' || block.input === null) {
      throw new Error('LLM response had no structured result');
    }
    return block.input as T;
  }
}
