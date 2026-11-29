import { callArguments } from './call-arguments';
import { SET_CONFIG_LOCAL } from './constants/set-config-local.constant';

/**
 * `set_config(name, value, is_local)` whose `is_local` is not proven to be
 * true: the literal `true` or a `$n` parameter with the value `true` (`'true'`,
 * `'t'`, `'on'`, `'yes'`, `'y'`, `'1'`, as the server reads it). Everything else,
 * `false`, `'f'`, an expression, a parameter with a different value or without a value,
 * an unparsed call, is refused: the text does not prove the setting goes away together
 * with the transaction, and "not proven" here means a session setting at a pooler neighbour.
 * `code` is the result of `sqlCode` (strings already without contents).
 */
export function setConfigViolations(code: string, values: readonly unknown[] | undefined): string[] {
  const problems: string[] = [];
  for (const match of code.matchAll(SET_CONFIG_LOCAL.call)) {
    const args = callArguments(code, match.index + match[0].length - 1);
    const isLocal = args?.length === 3 ? args[2] : undefined;
    if (isLocal === undefined) {
      problems.push('set_config: call not parsed; the third argument (is_local) cannot be checked');
      continue;
    }
    if (SET_CONFIG_LOCAL.literal.test(isLocal)) {
      continue;
    }
    const parameter = SET_CONFIG_LOCAL.parameter.exec(isLocal);
    if (parameter !== null) {
      const value = values?.[Number(parameter[1]) - 1];
      if (value === true || (typeof value === 'string' && SET_CONFIG_LOCAL.trueText.test(value))) {
        continue;
      }
      problems.push(
        `set_config(…, $${parameter[1]}): the is_local parameter value is ${JSON.stringify(value) ?? 'missing'}, ` +
          'not true: a session setting',
      );
      continue;
    }
    problems.push(`set_config(…, ${isLocal}): is_local is not the literal true: a session setting`);
  }
  return problems;
}
