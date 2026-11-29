/**
 * SQL lexemes for `sqlCode`: an identifier character (letters of any alphabet,
 * digits, `_`, `$`), an opening `$` quote (`$$`, `$tag$`; the tag does not start with a digit,
 * `$1` is a parameter), a simple identifier that means the same quoted as
 * unquoted, the place where a `$` quote is executable code rather than a string (after
 * `DO`, `DO LANGUAGE name`, the `AS` of a function body and PL/pgSQL `EXECUTE`), and the PL/pgSQL
 * keywords after which a statement starts in the body (`BEGIN SET …`).
 */
export const SQL_LEXEME = Object.freeze({
  identifierChar: /[\p{L}\p{N}_$]/u,
  dollarTag: /^\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/u,
  simpleIdentifier: /^[\p{L}_][\p{L}\p{N}_$]*$/u,
  codePosition: /(?<![\p{L}\p{N}_$])(?:DO|AS|EXECUTE|DO\s+LANGUAGE\s+(?:[\p{L}_][\p{L}\p{N}_$]*|''))\s*$/iu,
  blockKeyword: /(?<![\p{L}\p{N}_$])(BEGIN|THEN|ELSE|LOOP)(?![\p{L}\p{N}_$])/giu,
});
