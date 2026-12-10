const ENTITIES: { readonly [char: string]: string } = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
}

/** XML parsers turn a literal `\r` into `\n`, and one in an attribute into a space, as with `\t\n`. */
function escape(value: string, special: RegExp): string {
  return value.replace(special, (char) => ENTITIES[char] ?? `&#${char.charCodeAt(0)};`)
}

/** Text as XML: `>` only after `]]`, where it would close a CDATA section. */
export function xmlText(value: string): string {
  return escape(value, /[&<\r]|(?<=\]\])>/g)
}

/** ` name="value"`, in single quotes when the value holds double quotes, so JSON needs no escaping. */
export function xmlAttribute(name: string, value: string): string {
  const quote = value.includes('"') ? "'" : '"'
  return ` ${name}=${quote}${escape(value, new RegExp(`[&<${quote}\\t\\n\\r]`, "g"))}${quote}`
}
