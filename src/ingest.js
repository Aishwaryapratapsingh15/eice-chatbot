import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, toSql } from './db.js';
import { embedTexts } from './ollama.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const KNOWLEDGE_DIR = path.resolve(__dirname, '../knowledge');

/**
 * Splits a Markdown document by ## or ### headings so every chunk
 * retains its section context and stays focused on a single topic.
 */
function chunkMarkdown(markdownText, fallbackSection) {
  const lines = markdownText.split(/\r?\n/);
  const chunks = [];
  let currentSection = fallbackSection;
  let buffer = [];

  function flushBuffer() {
    const body = buffer.join('\n').trim();
    if (body.length > 0) {
      chunks.push({
        section: currentSection,
        content: 'EICE Technology - ' + currentSection + '\n' + body,
      });
    }
    buffer = [];
  }

  for (const line of lines) {
    const headingMatch = line.match(/^#{1,3}\s+(.+)$/);
    if (headingMatch) {
      flushBuffer();
      currentSection = headingMatch[1].trim();
    } else {
      buffer.push(line);
    }
  }
  flushBuffer();

  return chunks;
}

async function ingestFile(fileName) {
  const fullPath = path.join(KNOWLEDGE_DIR, fileName);
  const rawText = await fs.readFile(fullPath, 'utf8');
  const chunks = chunkMarkdown(rawText, fileName.replace(/\.md$/i, ''));

  if (chunks.length === 0) {
    console.log(`Skipping ${fileName}: no content found.`);
    return 0;
  }

  const embeddings = await embedTexts(chunks.map((c) => 'search_document:' + c.content));
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM knowledge_chunks WHERE source_file = $1', [fileName]);

    for (let i = 0; i < chunks.length; i++) {
      await client.query(
        `INSERT INTO knowledge_chunks (source_file, section, content, embedding)
         VALUES ($1, $2, $3, $4)`,
        [fileName, chunks[i].section, chunks[i].content, toSql(embeddings[i])]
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

async function main() {
  const entries = await fs.readdir(KNOWLEDGE_DIR);
  const mdFiles = entries.filter((name) => name.toLowerCase().endsWith('.md')).sort();

  if (mdFiles.length === 0) {
    console.log('No .md files found in knowledge/ directory.');
    return;
  }

  let totalChunks = 0;
  for (const fileName of mdFiles) {
    const count = await ingestFile(fileName);
    console.log(`Ingested ${fileName}: ${count} chunks`);
    totalChunks += count;
  }

  console.log(`Done. Total chunks stored: ${totalChunks}`);
}

try {
  await main();
} catch (err) {
  console.error('Ingestion failed:', err.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
