import { SQL_LEXEME } from './constants/sql-lexeme.constant';

/**
 * The tail of the parsed code on which `SQL_LEXEME.codePosition` answers the same
 * as on the whole text: trailing spaces and up to three words before them (a word is
 * identifier characters or the `''` of an empty string) together with the spaces between
 * them. A word ends at a non-identifier character, so the boundary
 * `(?<![\p{L}\p{N}_$])` at the start of the tail is the same as in the text. Checking the whole
 * accumulated text at every `$` quote was quadratic: thousands of
 * `$$` strings meant tens of milliseconds of parsing per query.
 */
export function codeTail(out: string): string {
  // How many words from the end `SQL_LEXEME.codePosition` may take: `DO LANGUAGE name`.
  const codePositionWords = 3;
  const isSpace = (char: string): boolean => /\s/u.test(char);
  let start = out.length;
  const skipSpaces = (): void => {
    while (start > 0 && isSpace(out[start - 1] as string)) {
      start -= 1;
    }
  };
  skipSpaces();
  for (let word = 0; word < codePositionWords && start > 0; word += 1) {
    const end = start;
    if (out[start - 1] === "'" && out[start - 2] === "'") {
      start -= 2;
    } else {
      while (start > 0 && SQL_LEXEME.identifierChar.test(out[start - 1] as string)) {
        start -= 1;
      }
    }
    if (start === end) {
      break;
    }
    skipSpaces();
  }
  return out.slice(start);
}
