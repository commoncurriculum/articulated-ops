const XML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

/**
 * Tabs, line breaks, and every space after the first in a run become character references:
 * XML parsers normalize literal tabs and line breaks in attributes to spaces.
 */
export function escapeXmlAttribute(value: string): string {
  return escapeXml(value).replace(/[\t\n\r]|(?<= ) /g, (char) => `&#${char.charCodeAt(0)};`)
}

export function unescapeXml(value: string): string {
  return value.replace(
    /&(?:(amp|lt|gt|quot|apos)|#(\d+)|#x([\da-f]+));/gi,
    (match, name, dec, hex) => {
      if (name) return XML_ENTITIES[name] ?? match
      const codePoint = dec ? Number(dec) : parseInt(hex, 16)
      return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match
    },
  )
}
