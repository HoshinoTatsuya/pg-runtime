import { defineRelations } from 'drizzle-orm';
import { drizzle, type NodePgTransaction } from 'drizzle-orm/node-postgres';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';

import { createTestDatabase } from '../../../src/testing/test-database';
import { transactionKeepingFailure } from '../../../src/transaction-keeping-failure';

const adminUrl = process.env.PG_TEST_URL;
const describeDb = adminUrl ? describe : describe.skip;

/**
 * drizzle-orm 1.0 only (runs in jest.drizzle-1.config.js, typechecked by tsconfig.drizzle-1.json):
 * relations v2 (`defineRelations` + `relations`). 1.0 keeps them in `session.relations`, where
 * 0.45 kept `session.schema`; the 0.45 counterpart is src/drizzle-relations.drizzle-045.db.spec.ts.
 * 1.0 has no database-level `casing` (it moved to the table definitions), so the dialect is
 * checked by identity: the transaction's is the database's.
 */
const authors = pgTable('rel_authors', { id: integer('id').primaryKey(), fullName: text('full_name') });
const books = pgTable('rel_books', { id: integer('id').primaryKey(), authorId: integer('author_id') });
const relations = defineRelations({ authors, books }, (r) => ({
  authors: { books: r.many.books() },
  books: { author: r.one.authors({ from: r.books.authorId, to: r.authors.id }) },
}));
type RelationalTransaction = NodePgTransaction<typeof relations>;

describeDb(
  'drizzle-orm 1.0: the transaction inherits relations, dialect and logger [requires PG_TEST_URL]',
  () => {
    let database: { url: string; drop(): Promise<void> };

    beforeAll(async () => {
      database = await createTestDatabase(adminUrl as string, [
        'CREATE TABLE rel_authors (id integer PRIMARY KEY, full_name text)',
        'CREATE TABLE rel_books (id integer PRIMARY KEY, author_id integer)',
        "INSERT INTO rel_authors VALUES (1, 'author')",
        'INSERT INTO rel_books VALUES (10, 1)',
      ]);
    });
    afterAll(async () => {
      await database?.drop();
    });

    it('tx.query.* with relations, the nested one, the dialect and the database logger work', async () => {
      const pool = new Pool({ connectionString: database.url, max: 1 });
      const logged: string[] = [];
      const db = drizzle({ client: pool, relations, logger: { logQuery: (query) => logged.push(query) } });
      try {
        const [withBooks, nestedRows, selected, dialect] = await transactionKeepingFailure(
          db,
          async (tx: RelationalTransaction) => [
            await tx.query.authors.findMany({ with: { books: true } }),
            await tx.transaction(async (nested) => nested.query.authors.findMany()),
            await tx.select({ name: authors.fullName }).from(authors),
            (tx as unknown as { dialect: unknown }).dialect,
          ],
        );
        expect(withBooks).toEqual([{ id: 1, fullName: 'author', books: [{ id: 10, authorId: 1 }] }]);
        expect(nestedRows).toEqual([{ id: 1, fullName: 'author' }]);
        expect(selected).toEqual([{ name: 'author' }]);
        expect(dialect).toBe((db as unknown as { dialect: unknown }).dialect);
        expect(logged.some((query) => query.includes('"rel_books"'))).toBe(true);
        expect(pool.totalCount - pool.idleCount).toBe(0);
      } finally {
        await pool.end();
      }
    });

    /**
     * drizzle-orm 1.0 reads the pool only from `drizzle({ client })`: `drizzle(pool)` takes the
     * pool as a config object and builds a NEW pool from the default settings
     * (node-postgres/driver.js), so the caller's pool, its limits and `query_timeout` are not used.
     */
    it('drizzle(pool) builds a separate pool with default settings; drizzle({ client: pool }) uses the given one', async () => {
      const pool = new Pool({ connectionString: database.url, max: 1 });
      try {
        const positional = (drizzle as unknown as (client: Pool) => { $client: unknown })(pool);
        expect(positional.$client).not.toBe(pool);
        expect(positional.$client).toBeInstanceOf(Pool);
        await (positional.$client as Pool).end();
        expect(drizzle({ client: pool }).$client).toBe(pool);
      } finally {
        await pool.end();
      }
    });
  },
);
