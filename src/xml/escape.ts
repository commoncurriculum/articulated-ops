const ENTITIES: { readonly [char: string]: string } = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
}

/**
 * Parsers turn a literal `\r` into `\n`, and one in an attribute into a space, as with `\t\n`;
 * xmldom does the same to U+0085, U+2028 and U+2029.
 */
function escape(value: string, special: RegExp): string {
  return value.replace(special, (char) => ENTITIES[char] ?? `&#${char.charCodeAt(0)};`)
}

const LINE_ENDS = `\\r${String.fromCharCode(0x85, 0x2028, 0x2029)}`
const TEXT_SPECIAL = new RegExp(`[&<${LINE_ENDS}]|(?<=\\]\\])>`, "g")
const DOUBLE_QUOTED_SPECIAL = new RegExp(`[&<"\\t\\n${LINE_ENDS}]`, "g")
const SINGLE_QUOTED_SPECIAL = new RegExp(`[&<'\\t\\n${LINE_ENDS}]`, "g")

/** Text as XML: `>` only after `]]`, where it would close a CDATA section. */
export function xmlText(value: string): string {
  return escape(value, TEXT_SPECIAL)
}

/** ` name="value"`, in single quotes when the value holds double quotes, so JSON needs no escaping. */
export function xmlAttribute(name: string, value: string): string {
  return value.includes('"')
    ? ` ${name}='${escape(value, SINGLE_QUOTED_SPECIAL)}'`
    : ` ${name}="${escape(value, DOUBLE_QUOTED_SPECIAL)}"`
}
