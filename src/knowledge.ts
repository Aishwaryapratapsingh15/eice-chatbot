import { pool } from './db.js';
import type { Source } from './types.js';

export async function ensureSchema(): Promise<void> {
  await pool.query(`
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
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS demo_bookings (
      id              BIGSERIAL PRIMARY KEY,
      visitor_name    TEXT NOT NULL,
      visitor_email   TEXT NOT NULL,
      company_name    TEXT NOT NULL DEFAULT '',
      project_scope   TEXT NOT NULL DEFAULT '',
      preferred_slot  TEXT NOT NULL DEFAULT '',
      status          TEXT NOT NULL DEFAULT 'new',
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  await pool.query('ALTER TABLE demo_bookings ADD COLUMN IF NOT EXISTS notified_at TIMESTAMPTZ');
}

interface IndexRow {
  path: string;
  url: string;
  title: string;
  description: string;
  headings: string;
  kind: string;
}

interface KnowledgeIndex {
  text: string;
  paths: Set<string>;
  pageCount: number;
  loadedAt: number;
}

const INDEX_TTL_MS = 10 * 60 * 1000;
let cached: KnowledgeIndex | null = null;

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max - 1).trimEnd() + '…' : clean;
}

/** One compact line per page. The router reads these to decide which pages to open. */
function indexLine(row: IndexRow): string {
  const longForm = row.kind === 'blog' || row.kind === 'case-studies';
  const parts = [row.path, clip(row.title, 90), clip(row.description, longForm ? 110 : 170)];
  if (!longForm && row.headings) {
    parts.push('covers: ' + clip(row.headings, 170));
  }
  return parts.filter((part) => part.length > 0).join(' | ');
}

/** The page list sent to the router. It is rebuilt every 10 minutes, so a new crawl shows up on its own. */
export async function getIndex(): Promise<KnowledgeIndex> {
  if (cached && Date.now() - cached.loadedAt < INDEX_TTL_MS) {
    return cached;
  }
  const { rows } = await pool.query<IndexRow>(
    `SELECT path, url, title, description, headings, kind FROM site_pages ORDER BY kind, path`
  );
  cached = {
    text: rows.map(indexLine).join('\n'),
    paths: new Set(rows.map((row) => row.path)),
    pageCount: rows.length,
    loadedAt: Date.now(),
  };
  return cached;
}

export function resetIndexCache(): void {
  cached = null;
}

export interface PageText extends Source {
  path: string;
  content: string;
}

export async function getPages(paths: string[], maxCharsEach: number): Promise<PageText[]> {
  if (paths.length === 0) {
    return [];
  }
  const { rows } = await pool.query<{ path: string; url: string; title: string; content: string }>(
    `SELECT path, url, title, content FROM site_pages WHERE path = ANY($1)`,
    [paths]
  );
  const byPath = new Map(rows.map((row) => [row.path, row]));
  const pages: PageText[] = [];
  for (const path of paths) {
    const row = byPath.get(path);
    if (row) {
      pages.push({
        path,
        url: row.url,
        title: row.title,
        content: row.content.length > maxCharsEach ? row.content.slice(0, maxCharsEach) + ' …' : row.content,
      });
    }
  }
  return pages;
}
