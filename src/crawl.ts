import { createHash } from 'node:crypto';
import * as cheerio from 'cheerio';
import { config } from './config.js';
import { pool } from './db.js';
import { ensureSchema } from './knowledge.js';

/** Pages that carry no product knowledge. */
const EXCLUDED_PATHS = [
  /^\/(privacy-policy|terms-of-use)(\/|$)/,
  /\/apply(\/|$)/,
  /^\/blog\/(category|\[category\])(\/|$)/,
];

const CONCURRENCY = 6;
const MIN_CONTENT_CHARS = 150;
const MAX_CONTENT_CHARS = 20_000;

async function fetchText(url: string): Promise<string | null> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { 'user-agent': 'EICE-Assistant-Crawler/1.0', accept: 'text/html,application/xml' },
        redirect: 'follow',
        signal: AbortSignal.timeout(30_000),
      });
      if (response.ok) {
        return await response.text();
      }
      if (response.status === 404) {
        return null;
      }
    } catch {
      // Network hiccup or timeout: try again below.
    }
    await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
  }
  return null;
}

/** Walks sitemap.xml (and any sitemaps it lists) and returns every page path. */
async function collectPaths(sitemapUrl: string, seen = new Set<string>()): Promise<Set<string>> {
  const paths = new Set<string>();
  if (seen.has(sitemapUrl)) {
    return paths;
  }
  seen.add(sitemapUrl);

  const xml = await fetchText(sitemapUrl);
  if (!xml) {
    console.warn('Could not read sitemap:', sitemapUrl);
    return paths;
  }
  const locations = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1] ?? '');

  for (const location of locations) {
    let parsed: URL;
    try {
      parsed = new URL(location);
    } catch {
      continue;
    }
    if (parsed.pathname.endsWith('.xml')) {
      for (const path of await collectPaths(config.siteUrl + parsed.pathname, seen)) {
        paths.add(path);
      }
    } else {
      paths.add(parsed.pathname.replace(/\/+$/, '') || '/');
    }
  }
  return paths;
}

function kindOf(path: string): string {
  if (path === '/') return 'home';
  const first = path.split('/')[1] ?? '';
  return ['products', 'services', 'industries', 'case-studies', 'blog', 'careers', 'about', 'contact'].includes(first)
    ? first
    : 'other';
}

interface ParsedPage {
  title: string;
  description: string;
  headings: string;
  content: string;
}

function parsePage(html: string): ParsedPage {
  const $ = cheerio.load(html);
  const description = ($('meta[name="description"]').attr('content') ?? '').trim();
  const pageTitle = $('title').first().text().trim();

  $('script, style, noscript, svg, iframe, form, nav, header, footer, template, [aria-hidden="true"]').remove();
  const root = $('main').length > 0 ? $('main').first() : $('body');

  const h1 = root.find('h1').first().text().replace(/\s+/g, ' ').trim();
  const headings = root
    .find('h2')
    .map((_, el) => $(el).text().replace(/\s+/g, ' ').trim())
    .get()
    .filter((text) => text.length > 0)
    .join('; ');

  root.find('h1, h2, h3, h4').each((_, el) => {
    $(el).prepend('\n\n## ');
    $(el).append('\n');
  });
  root.find('li').each((_, el) => {
    $(el).prepend('\n- ');
  });
  root.find('p, div, section, article, tr, br, dt, dd').each((_, el) => {
    $(el).append('\n');
  });

  const seenLines = new Set<string>();
  const lines: string[] = [];
  for (const rawLine of root.text().split('\n')) {
    const line = rawLine.replace(/\s+/g, ' ').trim();
    if (line.length === 0 || line === '-' || line === '##') {
      continue;
    }
    // Carousels and repeated blocks print the same text twice; keep the first copy.
    if (line.length > 25 && seenLines.has(line)) {
      continue;
    }
    seenLines.add(line);
    lines.push(line);
  }

  return {
    title: h1 || pageTitle.split('|')[0]?.trim() || pageTitle,
    description,
    headings,
    content: lines.join('\n').slice(0, MAX_CONTENT_CHARS),
  };
}

async function mapLimit<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const item = items[next++] as T;
        await worker(item);
      }
    })
  );
}

async function main(): Promise<void> {
  await ensureSchema();
  console.log('Crawling', config.siteUrl);

  const allPaths = await collectPaths(config.siteUrl + '/sitemap.xml');
  const paths = [...allPaths].filter((p) => !EXCLUDED_PATHS.some((pattern) => pattern.test(p))).sort();
  console.log('Sitemap lists', allPaths.size, 'pages;', paths.length, 'after exclusions.');
  if (paths.length === 0) {
    throw new Error('No pages found. Check SITE_URL and that the sitemap is reachable.');
  }

  const stored = new Map<string, string>(
    (await pool.query<{ path: string; content_hash: string }>('SELECT path, content_hash FROM site_pages')).rows.map(
      (row) => [row.path, row.content_hash]
    )
  );

  const crawled = new Set<string>();
  const counts = { added: 0, updated: 0, unchanged: 0, skipped: 0 };

  await mapLimit(paths, CONCURRENCY, async (path) => {
    const url = config.siteUrl + (path === '/' ? '' : path);
    const html = await fetchText(url);
    if (!html) {
      counts.skipped++;
      console.warn('  skipped (not reachable):', path);
      return;
    }
    const page = parsePage(html);
    if (page.content.length < MIN_CONTENT_CHARS) {
      counts.skipped++;
      console.warn('  skipped (too little text):', path);
      return;
    }

    crawled.add(path);
    const hash = createHash('sha256').update(page.title + page.description + page.content).digest('hex');
    const previous = stored.get(path);
    if (previous === hash) {
      counts.unchanged++;
      return;
    }
    await pool.query(
      `INSERT INTO site_pages (path, url, title, description, headings, kind, content, content_hash, crawled_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
       ON CONFLICT (path) DO UPDATE SET
         url = EXCLUDED.url, title = EXCLUDED.title, description = EXCLUDED.description,
         headings = EXCLUDED.headings, kind = EXCLUDED.kind, content = EXCLUDED.content,
         content_hash = EXCLUDED.content_hash, crawled_at = now()`,
      [path, url, page.title, page.description, page.headings, kindOf(path), page.content, hash]
    );
    previous === undefined ? counts.added++ : counts.updated++;
  });

  // Drop pages that left the website, but only after a healthy crawl so one outage cannot wipe the data.
  let removed = 0;
  if (crawled.size >= Math.max(20, paths.length * 0.7)) {
    const gone = [...stored.keys()].filter((path) => !crawled.has(path));
    if (gone.length > 0) {
      await pool.query('DELETE FROM site_pages WHERE path = ANY($1)', [gone]);
      removed = gone.length;
    }
  } else {
    console.warn('Crawl looked incomplete; not removing old pages.');
  }

  const kinds = await pool.query<{ kind: string; n: string }>(
    'SELECT kind, count(*) AS n FROM site_pages GROUP BY kind ORDER BY kind'
  );
  console.log('Done:', { ...counts, removed });
  console.log('Pages by section:', Object.fromEntries(kinds.rows.map((row) => [row.kind, Number(row.n)])));
}

main()
  .catch((err: unknown) => {
    console.error('Crawl failed:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
