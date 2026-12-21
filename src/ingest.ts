import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, toSql } from './db.js';
import { embedTexts } from './ollama.js';
import type { MarkdownChunk } from './types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const KNOWLEDGE_DIR = path.resolve(__dirname, '../knowledge');

const MAX_CHUNK_CHARS = 1200;
const EMBED_BATCH_SIZE = 10;

/**
 * Recursively finds all .md files inside knowledge/ and its subfolders.
 */
async function findMarkdownFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const results: string[] = [];

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = await findMarkdownFiles(fullPath);
      results.push(...nested);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      results.push(fullPath);
    }
  }

  return results.sort();
}

function titleFromFileName(relativePath: string): string {
  return path
    .basename(relativePath, path.extname(relativePath))
    .replace(/[-_]+/g, ' ')
    .trim();
}

/**
 * Splits long section bodies on blank lines so chunks stay focused
 * around ~1,200 characters without cutting mid-sentence.
 */
function splitIntoParts(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) {
    return [text];
  }

  const paragraphs = text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const parts: string[] = [];
  let current = '';

  for (const para of paragraphs) {
    if (current && current.length + 2 + para.length > maxChars) {
      parts.push(current);
      current = para;
    } else {
      current = current ? current + '\n\n' + para : para;
    }
  }

  if (current) {
    parts.push(current);
  }

  return parts;
}

/**
 * Tracks the top-level # Title and ##/### section headings so repeated
 * headings (like "Key Features") stay distinguishable across files.
 */
function chunkMarkdown(markdownText: string, fallbackTitle: string): MarkdownChunk[] {
  const lines = markdownText.split(/\r?\n/);
  const chunks: MarkdownChunk[] = [];
  let docTitle = fallbackTitle;
  let currentSection = 'Overview';
  let buffer: string[] = [];

  function flushBuffer(): void {
    const rawBody = buffer.join('\n').trim();
    buffer = [];
    if (!rawBody) {
      return;
    }

    const sectionLabel =
      docTitle && docTitle.toLowerCase() !== currentSection.toLowerCase()
        ? docTitle + ' - ' + currentSection
        : docTitle || currentSection;

    const parts = splitIntoParts(rawBody, MAX_CHUNK_CHARS);
    for (let i = 0; i < parts.length; i++) {
      const partLabel =
        parts.length > 1 ? sectionLabel + ' (Part ' + (i + 1) + ')' : sectionLabel;

      chunks.push({
        section: partLabel,
        content: 'EICE Technology - ' + partLabel + '\n' + parts[i],
      });
    }
  }

  for (const line of lines) {
    const h1Title = line.match(/^#\s+(.+)$/)?.[1];
    if (h1Title !== undefined) {
      flushBuffer();
      docTitle = h1Title.trim();
      currentSection = 'Overview';
      continue;
    }

    const sectionTitle = line.match(/^#{2,3}\s+(.+)$/)?.[1];
    if (sectionTitle !== undefined) {
      flushBuffer();
      currentSection = sectionTitle.trim();
      continue;
    }

    buffer.push(line);
  }

  flushBuffer();
  return chunks;
}

async function embedInBatches(texts: string[], batchSize: number): Promise<number[][]> {
  const allEmbeddings: number[][] = [];
  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize);
    const vectors = await embedTexts(batch);
    allEmbeddings.push(...vectors);
  }
  return allEmbeddings;
}

async function ingestFile(fullPath: string, sourceFile: string): Promise<number> {
  const rawText = await fs.readFile(fullPath, 'utf8');
  const chunks = chunkMarkdown(rawText, titleFromFileName(sourceFile));

  if (chunks.length === 0) {
    console.log('Skipping ' + sourceFile + ': no content found.');
    return 0;
  }

  const embeddings = await embedInBatches(
    chunks.map((c) => 'search_document: ' + c.content),
    EMBED_BATCH_SIZE
  );

  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM knowledge_chunks WHERE source_file = $1', [sourceFile]);

    for (const [i, chunk] of chunks.entries()) {
      const embedding = embeddings[i];
      if (!embedding) {
        throw new Error('Missing embedding for chunk ' + i + ' of ' + sourceFile);
      }
      await client.query(
        `INSERT INTO knowledge_chunks (source_file, section, content, embedding)
         VALUES ($1, $2, $3, $4)`,
        [sourceFile, chunk.section, chunk.content, toSql(embedding)]
      );
    }

    await client.query('COMMIT');
    return chunks.length;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function main(): Promise<void> {
  const fullPaths = await findMarkdownFiles(KNOWLEDGE_DIR);

  if (fullPaths.length === 0) {
    console.log('No .md files found in knowledge/. Exiting without deleting existing rows.');
    return;
  }

  const activeSourceFiles = [];
  let totalChunks = 0;

  for (const fullPath of fullPaths) {
    // Normalize backslashes to "/" so Windows and Linux VPS store identical source_file keys.
    const sourceFile = path.relative(KNOWLEDGE_DIR, fullPath).replace(/\\/g, '/');
    activeSourceFiles.push(sourceFile);

    const count = await ingestFile(fullPath, sourceFile);
    console.log('Ingested ' + sourceFile + ': ' + count + ' chunks');
    totalChunks += count;
  }

  // Delete chunks left behind by renamed or removed Markdown files.
  const removed = await pool.query(
    'DELETE FROM knowledge_chunks WHERE NOT (source_file = ANY($1::text[]))',
    [activeSourceFiles]
  );

  if ((removed.rowCount ?? 0) > 0) {
    console.log('Removed ' + removed.rowCount + ' stale chunk(s) from deleted/renamed files.');
  }

  console.log(
    'Done. Active files: ' + activeSourceFiles.length + ', total chunks stored: ' + totalChunks
  );
}

try {
  await main();
} catch (err) {
  console.error('Ingestion failed:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await pool.end();
}
