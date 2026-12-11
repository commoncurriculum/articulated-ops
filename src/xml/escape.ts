import { checkXmlCharacters } from "./characters"

const ENTITIES: { readonly [char: string]: string } = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
}

function escape(value: string, special: RegExp): string {
  checkXmlCharacters(value)
  return value.replace(special, (char) => ENTITIES[char] ?? `&#${char.charCodeAt(0)};`)
}

const TEXT_SPECIAL = /[&<\r]|(?<=\]\])>/g
const TEXT_WITH_LF_SPECIAL = /[&<\r\n]|(?<=\]\])>/g
const DOUBLE_QUOTED_SPECIAL = /[&<\t\n\r]/g
const SINGLE_QUOTED_SPECIAL = /[&<'\t\n\r]/g

/** Text as XML: `>` only after `]]`, `\r` as `&#13;`, and `\n` as `&#10;` when `escapeNewlines`. */
export function xmlText(value: string, escapeNewlines = false): string {
  return escape(value, escapeNewlines ? TEXT_WITH_LF_SPECIAL : TEXT_SPECIAL)
}

/** ` name="value"`, in single quotes when the value holds double quotes, so JSON needs no escaping. */
export function xmlAttribute(name: string, value: string): string {
  return value.includes('"')
    ? ` ${name}='${escape(value, SINGLE_QUOTED_SPECIAL)}'`
    : ` ${name}="${escape(value, DOUBLE_QUOTED_SPECIAL)}"`
}

const LEADING_SPACE = /^[ \t\r\n]*/
// The lookbehind starts a run only at its first character, so a long run isn't retried at each.
const TRAILING_SPACE = /(?<![ \t\r\n])[ \t\r\n]*$/

export function edgeSpace(text: string, atEnd: boolean): string {
  return (atEnd ? TRAILING_SPACE : LEADING_SPACE).exec(text)![0]
}

export function trimXmlWhitespace(source: string): string {
  return source.slice(
    edgeSpace(source, false).length,
    source.length - edgeSpace(source, true).length,
  )
}
