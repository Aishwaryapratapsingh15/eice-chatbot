import pg from 'pg';
import pgvector from 'pgvector/pg';
import { config } from './config.js';

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 10,
  onConnect: async (client) => {
    await pgvector.registerTypes(client);
  },
});

pool.on('error', (err) => {
  console.error('Unexpected PostgreSQL pool error:', err.message);
});

export const toSql = pgvector.toSql;
