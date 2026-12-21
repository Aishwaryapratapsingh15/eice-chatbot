export type ChatRole = 'user' | 'assistant';

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

export interface OllamaMessage {
  role: 'system' | ChatRole;
  content: string;
}

/** Shape of the JSON the LLM is forced to return (see CHAT_RESPONSE_SCHEMA). */
export interface StructuredChatResponse {
  is_in_scope: boolean;
  answer_found_in_context: boolean;
  wants_demo: boolean;
  reply: string;
  visitor_name: string;
  visitor_email: string;
  company_name: string;
  project_scope: string;
  preferred_slot: string;
}

export interface BookingStatus {
  wantsDemo: boolean;
  saved: boolean;
  bookingId: number | null;
}

export interface ChatTurnResult {
  reply: string;
  booking: BookingStatus;
}

export interface MarkdownChunk {
  section: string;
  content: string;
}
