export type ChatRole = 'user' | 'assistant';

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

/** Details the website widget forwards to the LMS when a new demo request is recorded. */
export interface Lead {
  name: string;
  email: string;
  company: string;
  message: string;
}

export interface BookingStatus {
  wantsDemo: boolean;
  saved: boolean;
  bookingId: number | null;
  /** Set only on the turn a new request was recorded, so the widget forwards it once. */
  lead?: Lead;
}

export interface Source {
  title: string;
  url: string;
}

export interface ChatTurnResult {
  reply: string;
  booking: BookingStatus;
  /** Website pages the answer was based on, so the UI can link to them. */
  sources: Source[];
}

/** What the router decides about a visitor message. */
export interface RouteDecision {
  intent: 'company_question' | 'demo_request' | 'off_topic';
  standalone_question: string;
  page_paths: string[];
}

/** What the answering step returns. */
export interface AnswerResult {
  answer_found: boolean;
  used_page_paths: string[];
  reply: string;
  wants_demo: boolean;
  visitor_name: string;
  visitor_email: string;
  company_name: string;
  project_scope: string;
  preferred_slot: string;
}
