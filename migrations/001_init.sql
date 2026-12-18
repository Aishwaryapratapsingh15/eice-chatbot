CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS knowledge_chunks (
    id          BIGSERIAL PRIMARY KEY,
    source_file TEXT NOT NULL,
    section     TEXT NOT NULL DEFAULT '',
    content     TEXT NOT NULL,
    embedding   vector(768) NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS demo_bookings (
    id              BIGSERIAL PRIMARY KEY,
    visitor_name    TEXT NOT NULL,
    visitor_email   TEXT NOT NULL,
    company_name    TEXT NOT NULL DEFAULT '',
    project_scope   TEXT NOT NULL DEFAULT '',
    preferred_slot  TEXT NOT NULL DEFAULT '',
    status          TEXT NOT NULL DEFAULT 'new',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
