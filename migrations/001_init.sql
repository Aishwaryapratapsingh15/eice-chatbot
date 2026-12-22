-- Pages crawled from the EICE website. The chatbot answers from these.
CREATE TABLE IF NOT EXISTS site_pages (
    path          TEXT PRIMARY KEY,
    url           TEXT NOT NULL,
    title         TEXT NOT NULL,
    description   TEXT NOT NULL DEFAULT '',
    headings      TEXT NOT NULL DEFAULT '',
    kind          TEXT NOT NULL DEFAULT 'other',
    content       TEXT NOT NULL,
    content_hash  TEXT NOT NULL,
    crawled_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS demo_bookings (
    id              BIGSERIAL PRIMARY KEY,
    visitor_name    TEXT NOT NULL,
    visitor_email   TEXT NOT NULL,
    company_name    TEXT NOT NULL DEFAULT '',
    project_scope   TEXT NOT NULL DEFAULT '',
    preferred_slot  TEXT NOT NULL DEFAULT '',
    status          TEXT NOT NULL DEFAULT 'new',
    -- Set when the sales notification email was sent; NULL means it still needs attention.
    notified_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
