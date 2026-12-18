export const config = {
  port: Number(process.env.PORT || 8080),
  databaseUrl:
    process.env.DATABASE_URL ||
    'postgres://eice_dev:eice_local_password@localhost:5433/eice_chatbot',
  ollamaUrl: process.env.OLLAMA_URL || 'http://localhost:11434',
  chatModel: process.env.CHAT_MODEL || 'qwen2.5:3b',
  embedModel: process.env.EMBED_MODEL || 'nomic-embed-text',
  allowedOrigin: process.env.ALLOWED_ORIGIN || 'http://localhost:3000',
};
