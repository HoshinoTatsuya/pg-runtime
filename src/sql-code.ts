import { codeTail } from './code-tail';
import { SQL_LEXEME } from './constants/sql-lexeme.constant';

/**
 * Query code without data: comments (nested `/* … *\/` too) become a space,
 * the contents of single-quoted strings (and `E'…'` with `\'`) become `''`, a simple
 * quoted identifier loses its quotes (`"set_config"` is the same call),
 * other ones become `_`. A body in `$…$` quotes where Postgres executes it
 * (`DO`, the `AS` of a function body, `EXECUTE` in PL/pgSQL) is code: it is parsed the same way and
 * wrapped in `;`, and after PL/pgSQL `BEGIN`/`THEN`/`ELSE`/`LOOP` a `;` is inserted
 * so that the statements inside start as statements; a body that does not parse as
 * code (`DO $$it's$$`) becomes `''`. Anywhere else `$…$` is a string,
 * like `'…'`: `SELECT $q$SET x$q$` does not change state.
 *
 * `undefined` means the text was not parsed: an unclosed string, identifier,
 * comment or `$` quote. The server rejects such text too, and the check
 * must treat "not parsed" as a refusal, not as "safe". Strings are read
 * the way the server reads them with `standard_conforming_strings = on` (the default
 * since 9.1): `\` in a plain string is just a character.
 */
export function sqlCode(text: string): string | undefined {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const char = text[i] as string;
    const next = text[i + 1];
    if (char === '-' && next === '-') {
      const end = text.indexOf('\n', i);
      i = end === -1 ? text.length : end;
      out += ' ';
      continue;
    }
    if (char === '/' && next === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < text.length && depth > 0) {
        if (text[j] === '/' && text[j + 1] === '*') {
          depth += 1;
          j += 2;
        } else if (text[j] === '*' && text[j + 1] === '/') {
          depth -= 1;
          j += 2;
        } else {
          j += 1;
        }
      }
      if (depth > 0) {
        return undefined;
      }
      i = j;
      out += ' ';
      continue;
    }
    if (char === "'") {
      const before = text[i - 1];
      const escapes =
        (before === 'e' || before === 'E') &&
        (i < 2 || !SQL_LEXEME.identifierChar.test(text[i - 2] as string));
      let j = i + 1;
      let closed = false;
      while (j < text.length) {
        if (escapes && text[j] === '\\') {
          j += 2;
        } else if (text[j] === "'" && text[j + 1] === "'") {
          j += 2;
        } else if (text[j] === "'") {
          closed = true;
          break;
        } else {
          j += 1;
        }
      }
      if (!closed) {
        return undefined;
      }
      i = j + 1;
      out += "''";
      continue;
    }
    if (char === '"') {
      let j = i + 1;
      let name = '';
      let closed = false;
      while (j < text.length) {
        if (text[j] === '"' && text[j + 1] === '"') {
          name += '"';
          j += 2;
        } else if (text[j] === '"') {
          closed = true;
          break;
        } else {
          name += text[j];
          j += 1;
        }
      }
      if (!closed) {
        return undefined;
      }
      i = j + 1;
      out += SQL_LEXEME.simpleIdentifier.test(name) ? name : '_';
      continue;
    }
    if (char === '$' && (i === 0 || !SQL_LEXEME.identifierChar.test(text[i - 1] as string))) {
      const tag = SQL_LEXEME.dollarTag.exec(text.slice(i))?.[0];
      if (tag !== undefined) {
        const end = text.indexOf(tag, i + tag.length);
        if (end === -1) {
          return undefined;
        }
        const body = SQL_LEXEME.codePosition.test(codeTail(out))
          ? sqlCode(text.slice(i + tag.length, end))
          : undefined;
        out += body === undefined ? "''" : `;${body.replace(SQL_LEXEME.blockKeyword, '$1;')};`;
        i = end + tag.length;
        continue;
      }
    }
    out += char;
    i += 1;
  }
  return out;
}
