/**
 * Statements that leave server connection state after the transaction.
 * The START of each statement of the query code is checked (`sqlCode`, split by `;`):
 * `UPDATE t SET a = 1` and `SELECT 'SET x'` are not settings.
 */
export const POOLER_SESSION_STATEMENTS: ReadonlyArray<readonly [RegExp, string]> = Object.freeze([
  [/^SET\s+(?!LOCAL\b|TRANSACTION\b|CONSTRAINTS\b)/i, 'SET without LOCAL stays on the server connection'],
  [/^RESET\b/i, 'RESET changes the server connection settings'],
  [/^(?:UN)?LISTEN\b/i, 'LISTEN/UNLISTEN is a subscription of the server connection'],
  [/^PREPARE\b/i, 'PREPARE is a statement of the server connection'],
  [/^DEALLOCATE\b/i, 'DEALLOCATE removes statements of the server connection (including the pooler ones)'],
  [/^DECLARE\b[\s\S]*\bWITH\s+HOLD\b/i, 'a WITH HOLD cursor outlives the transaction'],
  [/^DISCARD\b/i, 'DISCARD changes the server connection'],
  [/^LOAD\b/i, 'LOAD loads a library into the server connection'],
  [
    /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL|LOCAL)\s+)?TEMP(?:ORARY)?\s+(?!TABLE\b)/i,
    'a temporary sequence or view lives until the end of the server connection (they have no ON COMMIT DROP)',
  ],
  [
    /^CREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?TEMP(?:ORARY)?\s+TABLE\b(?![\s\S]*\bON\s+COMMIT\s+DROP\b)/i,
    'a temporary table without ON COMMIT DROP lives until the end of the server connection',
  ],
  [
    /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:UNLOGGED\s+)?(?:MATERIALIZED\s+)?(?:RECURSIVE\s+)?(?!TABLE\b)\w+\s+(?:IF\s+NOT\s+EXISTS\s+)?pg_temp\s*\./i,
    'an object in pg_temp lives until the end of the server connection',
  ],
  [
    /^CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?pg_temp\s*\.(?![\s\S]*\bON\s+COMMIT\s+DROP\b)/i,
    'a table in pg_temp without ON COMMIT DROP lives until the end of the server connection',
  ],
  [
    /^(?:WITH\b|SELECT\b|\()[\s\S]*(?<!\b(?:INSERT|MERGE)\s+)\bINTO\s+(?:(?:(?:GLOBAL|LOCAL)\s+)?TEMP(?:ORARY)?\b|(?:TABLE\s+)?pg_temp\s*\.)/i,
    'SELECT … INTO TEMP is a temporary table without ON COMMIT DROP',
  ],
] as const);
