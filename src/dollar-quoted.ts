/**
 * An SQL string constant in `$` quotes: it does not depend on
 * `standard_conforming_strings` and needs no escaping. The tag is chosen
 * so that the first occurrence of the closing tag is exactly at the end of the value:
 * a value that itself contains `$q$` or ends with `$q` gets a different tag.
 */
export function dollarQuoted(value: string): string {
  for (let index = 0; ; index += 1) {
    const tag = index === 0 ? '$q$' : `$q${index}$`;
    if (`${value}${tag}`.indexOf(tag) === value.length) {
      return `${tag}${value}${tag}`;
    }
  }
}
