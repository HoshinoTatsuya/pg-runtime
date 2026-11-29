import { POOLER_SESSION_FUNCTIONS } from './constants/pooler-session-functions.constant';
import { POOLER_SESSION_STATEMENTS } from './constants/pooler-session-statements.constant';
import { setConfigViolations } from './set-config-violations';
import { sqlCode } from './sql-code';

/**
 * What in the query breaks behind a pooler in transaction mode. `query` is the first
 * argument of `client.query`: text or a configuration (`{ text, name, values }`),
 * `values` is the second (the `$n` values; without it, `query.values`).
 *
 * Recognized by text: against common mistakes, not a full SQL parse. Comments
 * and string contents are not parsed (`SELECT '--'; SET …` does not hide SET),
 * unparsed text is refused. The text by design does not see state that a
 * function or DO block changes from the inside (`EXECUTE 'SET …'`); that is caught by the
 * server connection state check after the transaction (`transactionPooler`).
 */
export function poolerViolations(query: unknown, values?: unknown): string[] {
  const config =
    typeof query === 'string'
      ? { text: query }
      : (query as { text?: unknown; name?: unknown; values?: unknown });
  const problems: string[] = [];
  if (typeof config?.name === 'string' && config.name !== '') {
    problems.push(`named prepared statement "${config.name}" lives on one server connection`);
  }
  if (typeof config?.text !== 'string') {
    return problems;
  }
  const code = sqlCode(config.text);
  if (code === undefined) {
    problems.push(
      'query text not parsed (unclosed string, comment or $ quote); session state cannot be checked',
    );
    return problems;
  }
  const statements = code.split(';').map((statement) => statement.trim());
  for (const [pattern, problem] of POOLER_SESSION_STATEMENTS) {
    if (statements.some((statement) => pattern.test(statement))) {
      problems.push(problem);
    }
  }
  for (const [pattern, problem] of POOLER_SESSION_FUNCTIONS) {
    if (pattern.test(code)) {
      problems.push(problem);
    }
  }
  const parameters = Array.isArray(values)
    ? values
    : Array.isArray(config.values)
      ? config.values
      : undefined;
  problems.push(...setConfigViolations(code, parameters));
  return problems;
}
