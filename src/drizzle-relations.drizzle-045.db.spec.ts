import { type ExtractTablesWithRelations, relations } from 'drizzle-orm';
import { drizzle, type NodePgTransaction } from 'drizzle-orm/node-postgres';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';

import { createTestDatabase } from './testing/test-database';
import { transactionKeepingFailure } from './transaction-keeping-failure';

const adminUrl = process.env.PG_TEST_URL;
const describeDb = adminUrl ? describe : describe.skip;

/**
 * drizzle-orm 0.45 only (jest.drizzle-1.config.js leaves `*.drizzle-045.*` out): relations v1
 * (`relations(...)` + `schema`) and the database-level `casing` do not exist in 1.0; the 1.0
 * counterpart is test-deps/drizzle-1/specs/drizzle-relations.drizzle-1.db.spec.ts.
 *
 * The `fullName` column has no explicit name: its name in the database comes only from the
 * database `casing: 'snake_case'` (`full_name`).
 */
const authors = pgTable('rel_authors', { id: integer('id').primaryKey(), fullName: text() });
const books = pgTable('rel_books', { id: integer('id').primaryKey(), authorId: integer('author_id') });
const authorsRelations = relations(authors, ({ many }) => ({ books: many(books) }));
const booksRelations = relations(books, ({ one }) => ({
  author: one(authors, { fields: [books.authorId], references: [authors.id] }),
}));
const relationalSchema = { authors, books, authorsRelations, booksRelations };
type RelationalTransaction = NodePgTransaction<
  typeof relationalSchema,
  ExtractTablesWithRelations<typeof relationalSchema>
>;

describeDb(
  'drizzle-orm 0.45: the transaction inherits schema, casing and logger [requires PG_TEST_URL]',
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

    /**
     * The transaction was built with `new PgDialect()` and schema `undefined`: `tx.query`
     * was empty (TypeError on `tx.query.authors`), the nested one's too, the database `casing`
     * was lost (the query went to the "fullName" column), the database logger was silent.
     * drizzle `db.transaction` takes all of this from the database session, and so does the package.
     */
    it('tx.query.* with relations, the nested one, casing and the database logger work', async () => {
      const pool = new Pool({ connectionString: database.url, max: 1 });
      const logged: string[] = [];
      const db = drizzle({
        client: pool,
        schema: relationalSchema,
        casing: 'snake_case',
        logger: { logQuery: (query) => logged.push(query) },
      });
      try {
        const [withBooks, nestedRows, selected] = await transactionKeepingFailure(
          db,
          async (tx: RelationalTransaction) => [
            await tx.query.authors.findMany({ with: { books: true } }),
            await tx.transaction(async (nested) => nested.query.authors.findMany()),
            await tx.select({ name: authors.fullName }).from(authors),
          ],
        );
        expect(withBooks).toEqual([{ id: 1, fullName: 'author', books: [{ id: 10, authorId: 1 }] }]);
        expect(nestedRows).toEqual([{ id: 1, fullName: 'author' }]);
        expect(selected).toEqual([{ name: 'author' }]);
        expect(logged.some((query) => query.includes('"full_name"'))).toBe(true);
        expect(pool.totalCount - pool.idleCount).toBe(0);
      } finally {
        await pool.end();
      }
    });
  },
);
